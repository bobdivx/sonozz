import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createClient } from "@libsql/client";
import { settleBatchTake } from "../src/server/trackTakeCredits.js";
import { ensureChargedGenerationsTable } from "../src/server/chargedGenerations.js";

function tempDbUrl() {
  const dir = mkdtempSync(join(tmpdir(), "sonozz-charged-"));
  return { dir, url: `file:${join(dir, "test.db")}` };
}

async function openDb(url) {
  const db = createClient({ url, timeout: 8000 });
  await db.execute("PRAGMA busy_timeout=8000");
  return db;
}

async function setupSchema(db, { email, credits }) {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS users (
      email TEXT PRIMARY KEY,
      credits_balance INTEGER NOT NULL DEFAULT 0,
      billing_updated_at TEXT,
      updated_at TEXT
    )
  `);
  await db.execute({
    sql: `INSERT INTO users (email, credits_balance) VALUES (?, ?)`,
    args: [email, credits],
  });
}

async function readBalance(db, email) {
  const res = await db.execute({
    sql: `SELECT credits_balance FROM users WHERE email = ? LIMIT 1`,
    args: [email],
  });
  return Number(res.rows[0]?.credits_balance || 0) || 0;
}

async function chargedCount(db) {
  const res = await db.execute(`SELECT COUNT(*) AS c FROM charged_generations`);
  return Number(res.rows[0]?.c || 0) || 0;
}

function runWorker(url, email, ids) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        join(process.cwd(), "tests/helpers/settle-batch-take-worker.mjs"),
        url,
        email,
        ids.join(","),
      ],
      { cwd: process.cwd() },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(err || `worker exit ${code}`));
        return;
      }
      resolve(JSON.parse(out));
    });
  });
}

describe("prises multiples : idempotence persistante du débit", () => {
  it("après redémarrage, re-poll d’une prise déjà livrée ne débite pas un second crédit", async () => {
    const { dir, url } = tempDbUrl();
    const email = "membre@example.com";
    const bill = { session: { email }, chargeOnSuccess: true };
    const done = { done: true, track: { audioUrl: "https://x/a.mp3" }, generationId: "ace-A" };
    let db = await openDb(url);
    try {
      await setupSchema(db, { email, credits: 5 });
      const first = await settleBatchTake(bill, done, ["sjob-A", "ace-A"], { db, skipGrant: true });
      assert.equal(first.charged, true);
      assert.equal(await readBalance(db, email), 4);
      db.close();

      // Simule un redémarrage : nouveau client, plus aucune Map mémoire.
      db = await openDb(url);
      const again = await settleBatchTake(bill, done, ["ace-A"], { db, skipGrant: true });
      assert.equal(again.charged, false);
      assert.equal(again.track.audioUrl, "https://x/a.mp3");
      assert.equal(await readBalance(db, email), 4);
      assert.equal(await chargedCount(db), 2);
    } finally {
      try {
        db.close();
      } catch {
        /* ok */
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("échec de débit : aucune marque, puis le retry peut débiter une seule fois", async () => {
    const { dir, url } = tempDbUrl();
    const email = "membre@example.com";
    const bill = { session: { email }, chargeOnSuccess: true };
    const done = { done: true, track: { audioUrl: "https://x/b.mp3" } };
    const db = await openDb(url);
    try {
      await setupSchema(db, { email, credits: 0 });
      const failed = await settleBatchTake(bill, done, ["ace-B"], { db, skipGrant: true });
      assert.equal(failed.charged, false);
      assert.match(failed.chargeWarning, /insuffisants/);
      assert.equal(await readBalance(db, email), 0);
      assert.equal(await chargedCount(db), 0);

      await db.execute({
        sql: `UPDATE users SET credits_balance = 2 WHERE email = ?`,
        args: [email],
      });
      const retry = await settleBatchTake(bill, done, ["ace-B"], { db, skipGrant: true });
      assert.equal(retry.charged, true);
      assert.equal(await readBalance(db, email), 1);
      const again = await settleBatchTake(bill, done, ["ace-B"], { db, skipGrant: true });
      assert.equal(again.charged, false);
      assert.equal(await readBalance(db, email), 1);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deux processus concurrents (bascule blue-green) ne débitent qu’une fois", async () => {
    const { dir, url } = tempDbUrl();
    const email = "membre@example.com";
    const db = await openDb(url);
    try {
      await setupSchema(db, { email, credits: 5 });
      await ensureChargedGenerationsTable(db);
      db.close();

      const [a, b] = await Promise.all([
        runWorker(url, email, ["sjob-C", "ace-C"]),
        runWorker(url, email, ["sjob-C", "ace-C"]),
      ]);
      const charged = [a, b].filter((r) => r.charged);
      const skipped = [a, b].filter((r) => r.already);
      assert.equal(charged.length, 1);
      assert.equal(skipped.length, 1);

      const db2 = await openDb(url);
      try {
        assert.equal(await readBalance(db2, email), 4);
        assert.equal(await chargedCount(db2), 2);
      } finally {
        db2.close();
      }
    } finally {
      try {
        db.close();
      } catch {
        /* ok */
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
