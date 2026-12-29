/**
 * Worker de test : débite une prise de lot sur une base fichier isolée.
 * Utilisé pour simuler deux conteneurs blue-green concurrents.
 */
import { createClient } from "@libsql/client";
import { settleChargedTake } from "../../src/server/chargedGenerations.js";

const url = process.argv[2];
const email = process.argv[3];
const ids = String(process.argv[4] || "")
  .split(",")
  .map((x) => x.trim())
  .filter(Boolean);

if (!url || !email) {
  console.error("usage: settle-batch-take-worker.mjs <file-url> <email> <id,id>");
  process.exit(2);
}

const db = createClient({ url, timeout: 8000 });
try {
  const result = await settleChargedTake(db, email, ids);
  process.stdout.write(JSON.stringify(result));
} catch (err) {
  process.stderr.write(String(err?.message || err));
  process.exit(1);
} finally {
  db.close();
}
