/**
 * Idempotence persistante du débit des prises de lot.
 * La marque (identifiants de génération) et le débit du crédit sont écrits
 * dans la même transaction Turso / libsql : deux conteneurs blue-green
 * ne peuvent pas débiter deux fois la même prise, et un échec n’écrit
 * ni la marque sans le débit, ni le débit sans la marque.
 */

const BUSY_RETRIES = 8;
const BUSY_WAIT_MS = 40;
/** Conservation longue : un re-poll après redémarrage ne doit pas re-débiter. */
export const CHARGED_GENERATION_RETENTION_MS = 30 * 24 * 60 * 60_000;

function nowIso() {
  return new Date().toISOString();
}

function creditsError(message) {
  const err = new Error(message);
  err.code = "CREDITS";
  err.status = 402;
  return err;
}

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

export function normalizeGenerationIds(ids = []) {
  return [...new Set((Array.isArray(ids) ? ids : [ids]).map((x) => String(x || "").trim()).filter(Boolean))];
}

function isBusyError(err) {
  const code = String(err?.code || err?.extendedCode || "");
  const msg = String(err?.message || "");
  return code.includes("SQLITE_BUSY") || /database is locked/i.test(msg);
}

function isUniqueError(err) {
  const code = String(err?.code || err?.extendedCode || "");
  const msg = String(err?.message || "");
  return code.includes("SQLITE_CONSTRAINT") || /UNIQUE constraint failed/i.test(msg);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Crée la table d’idempotence si besoin (appelé au démarrage via ensureSchema). */
export async function ensureChargedGenerationsTable(db) {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS charged_generations (
      generation_id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      charged_at TEXT NOT NULL
    )
  `);
  try {
    await db.execute(
      `CREATE INDEX IF NOT EXISTS idx_charged_generations_charged_at ON charged_generations(charged_at)`,
    );
  } catch {
    /* ok */
  }
}

async function readBalance(txOrDb, email) {
  const res = await txOrDb.execute({
    sql: `SELECT credits_balance FROM users WHERE email = ? LIMIT 1`,
    args: [email],
  });
  return Number(res.rows[0]?.credits_balance || 0) || 0;
}

async function findChargedIds(tx, ids) {
  if (!ids.length) return [];
  const placeholders = ids.map(() => "?").join(", ");
  const res = await tx.execute({
    sql: `SELECT generation_id FROM charged_generations WHERE generation_id IN (${placeholders})`,
    args: ids,
  });
  return res.rows.map((row) => String(row.generation_id));
}

async function insertGenerationIds(tx, ids, email, chargedAt) {
  for (const id of ids) {
    await tx.execute({
      sql: `INSERT INTO charged_generations (generation_id, email, charged_at) VALUES (?, ?, ?)`,
      args: [id, email, chargedAt],
    });
  }
}

async function insertMissingGenerationIds(tx, ids, email, chargedAt) {
  for (const id of ids) {
    await tx.execute({
      sql: `INSERT OR IGNORE INTO charged_generations (generation_id, email, charged_at) VALUES (?, ?, ?)`,
      args: [id, email, chargedAt],
    });
  }
}

async function pruneExpired(db, now = Date.now()) {
  const cutoff = new Date(now - CHARGED_GENERATION_RETENTION_MS).toISOString();
  try {
    await db.execute({
      sql: `DELETE FROM charged_generations WHERE charged_at < ?`,
      args: [cutoff],
    });
  } catch {
    /* prune non bloquant */
  }
}

async function settleOnce(db, email, ids) {
  const chargedAt = nowIso();
  const tx = await db.transaction("write");
  let finished = false;
  try {
    const already = await findChargedIds(tx, ids);
    if (already.length) {
      await insertMissingGenerationIds(tx, ids, email, chargedAt);
      const balance = await readBalance(tx, email);
      await tx.commit();
      finished = true;
      return { already: true, charged: false, balance };
    }

    const current = await readBalance(tx, email);
    if (current < 1) {
      throw creditsError(
        `Crédits insuffisants (${current} restant${current > 1 ? "s" : ""}). Passe Pro ou achète un pack.`,
      );
    }

    const upd = await tx.execute({
      sql: `UPDATE users
            SET credits_balance = credits_balance - 1,
                billing_updated_at = ?,
                updated_at = ?
            WHERE email = ?
              AND COALESCE(credits_balance, 0) >= 1`,
      args: [chargedAt, chargedAt, email],
    });
    if (!upd.rowsAffected) {
      throw creditsError(
        `Crédits insuffisants (${current} restant${current > 1 ? "s" : ""}). Passe Pro ou achète un pack.`,
      );
    }

    if (ids.length) {
      await insertGenerationIds(tx, ids, email, chargedAt);
    }

    const balance = await readBalance(tx, email);
    await tx.commit();
    finished = true;
    return { already: false, charged: true, balance };
  } catch (err) {
    if (!finished) {
      try {
        await tx.rollback();
      } catch {
        /* déjà close / rollback */
      }
    }
    throw err;
  } finally {
    try {
      tx.close();
    } catch {
      /* ok */
    }
  }
}

/**
 * Débite 1 crédit et enregistre les identifiants, de façon atomique et idempotente.
 * @returns {{ already: boolean, charged: boolean, balance: number }}
 */
export async function settleChargedTake(db, email, ids = []) {
  const normalized = normalizeEmail(email);
  if (!normalized) throw new Error("Email requis");
  if (!db) throw new Error("Base requise");
  const keys = normalizeGenerationIds(ids);
  await ensureChargedGenerationsTable(db);

  let lastErr;
  for (let attempt = 0; attempt < BUSY_RETRIES; attempt += 1) {
    try {
      const result = await settleOnce(db, normalized, keys);
      await pruneExpired(db);
      return result;
    } catch (err) {
      lastErr = err;
      if (isUniqueError(err) || isBusyError(err)) {
        await sleep(BUSY_WAIT_MS * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}
