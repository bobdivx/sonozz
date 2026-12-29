import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_TAKES,
  distinctSeeds,
  freeTrackVersionSlots,
  normalizeTakes,
  takeProgressLabel,
  takesRoomError,
} from "../src/lib/trackTakes.js";
import { appendVersion, getVersions, selectVersion } from "../src/lib/versionsModel.js";
import { createSessionToken, SESSION_COOKIE, ROLE_ADMIN } from "../src/server/auth.js";
import {
  batchBillingContext,
  chargeTrackIfNeeded,
  checkBatchCredits,
  isBatchTake,
  settleBatchTake,
} from "../src/server/trackTakeCredits.js";

function cookiesFor(email, role) {
  const token = createSessionToken(email, role);
  return { get: (name) => (name === SESSION_COOKIE ? { value: token } : undefined) };
}

function fakeCredits(balance) {
  const state = { balance, spent: [] };
  const charged = new Set();
  return {
    state,
    deps: {
      assertGenerationAllowed: async () => {
        if (state.balance < 1) {
          const e = new Error("Plus de crédits ce mois-ci.");
          e.code = "CREDITS";
          throw e;
        }
        return { canGenerate: true };
      },
      getBillingState: async () => ({ credits: state.balance }),
      spendCredits: async (_email, n) => {
        if (state.balance < n) {
          const e = new Error("Crédits insuffisants");
          e.code = "CREDITS";
          throw e;
        }
        state.balance -= n;
        state.spent.push(n);
        return { balance: state.balance };
      },
      settleCharge: async (_email, ids = []) => {
        const keys = ids.map((x) => String(x || "").trim()).filter(Boolean);
        if (keys.some((k) => charged.has(k))) {
          return { already: true, charged: false, balance: state.balance };
        }
        if (state.balance < 1) {
          const e = new Error("Crédits insuffisants");
          e.code = "CREDITS";
          throw e;
        }
        state.balance -= 1;
        state.spent.push(1);
        for (const k of keys) charged.add(k);
        return { already: false, charged: true, balance: state.balance };
      },
    },
  };
}

describe("prises multiples : choix et place dans les versions", () => {
  it("défaut 2, valeurs ramenées à 1..3", () => {
    assert.equal(DEFAULT_TAKES, 2);
    assert.equal(normalizeTakes(3), 3);
    assert.equal(normalizeTakes("2"), 2);
    assert.equal(normalizeTakes(7), 1);
    assert.equal(normalizeTakes(undefined, DEFAULT_TAKES), 2);
  });

  it("graines distinctes et libellé de progression", () => {
    const seeds = distinctSeeds(3);
    assert.equal(seeds.length, 3);
    assert.equal(new Set(seeds).size, 3);
    assert.ok(seeds.every((s) => Number.isInteger(s) && s > 0));
    assert.equal(takeProgressLabel(2, 3), "prise 2 sur 3");
  });

  it("prévient clairement quand il ne reste pas assez de place (pas de suppression silencieuse)", () => {
    let p = {};
    for (let i = 0; i < 11; i += 1) {
      p = appendVersion(p, "track", { title: `v${i}`, audioUrl: `https://x/${i}.mp3` });
    }
    assert.equal(freeTrackVersionSlots(p), 1);
    assert.equal(takesRoomError(p, 1), null);
    const msg = takesRoomError(p, 2);
    assert.match(msg, /Pas assez de place pour 2 prises/);
    assert.match(msg, /1 emplacement libre/);
    p = appendVersion(p, "track", { title: "v11", audioUrl: "https://x/11.mp3" });
    assert.match(takesRoomError(p, 1), /Maximum 12 versions atteint/);
  });

  it("chaque prise réussie devient sa propre version, sans écraser les précédentes", () => {
    let p = appendVersion({}, "track", { title: "Ancienne", audioUrl: "https://x/old.mp3" });
    const before = getVersions(p, "track").map((v) => v.id);
    const seeds = distinctSeeds(3);
    for (let i = 0; i < 3; i += 1) {
      p = appendVersion(p, "track", {
        title: "Skarlvind",
        audioUrl: `https://x/take${i + 1}.mp3`,
        seed: seeds[i],
      });
    }
    const versions = getVersions(p, "track");
    assert.equal(versions.length, 4);
    assert.deepEqual(versions.slice(0, 1).map((v) => v.id), before);
    assert.deepEqual(
      versions.slice(1).map((v) => v.audioUrl),
      ["https://x/take1.mp3", "https://x/take2.mp3", "https://x/take3.mp3"],
    );
    // L’utilisateur choisit ensuite : sélectionner une prise ne supprime pas les autres.
    const pick = versions[1].id;
    const chosen = selectVersion(p, "track", pick);
    assert.equal(chosen.activeTrackId, pick);
    assert.equal(getVersions(chosen, "track").length, 4);
  });
});

describe("prises multiples : crédits", () => {
  const member = () => cookiesFor("membre@example.com", "member");

  it("une prise seule : débit immédiat d’1 crédit (comportement historique)", async () => {
    const f = fakeCredits(5);
    const bill = await chargeTrackIfNeeded(member(), { preview: false }, f.deps);
    assert.equal(bill.charged, true);
    assert.equal(bill.chargeOnSuccess, false);
    assert.equal(f.state.balance, 4);
  });

  it("lot : rien n’est débité au lancement, 1 crédit par prise livrée, pas deux fois", async () => {
    const f = fakeCredits(5);
    const body = { chargeOnSuccess: true, takes: 3 };
    assert.equal(isBatchTake(body), true);
    const bill = await chargeTrackIfNeeded(member(), body, f.deps);
    assert.equal(bill.chargeOnSuccess, true);
    assert.equal(f.state.balance, 5);

    const done = { done: true, track: { audioUrl: "https://x/a.mp3" }, generationId: "ace-A" };
    const s1 = await settleBatchTake(bill, done, ["sjob-A", "ace-A"], f.deps);
    assert.equal(s1.charged, true);
    assert.equal(f.state.balance, 4);
    const again = await settleBatchTake(bill, done, ["ace-A"], f.deps);
    assert.equal(again.charged, false);
    assert.equal(f.state.balance, 4);

    // Poll pas terminé : aucun débit.
    await settleBatchTake(bill, { done: false }, ["ace-B"], f.deps);
    assert.equal(f.state.balance, 4);
  });

  it("lot : vérification du solde pour tout le lot avant de démarrer", async () => {
    const f = fakeCredits(2);
    await assert.rejects(checkBatchCredits(member(), { takes: 3 }, f.deps), /Crédits insuffisants pour 3 prises/);
    assert.equal(f.state.balance, 2);
    const ok = await checkBatchCredits(member(), { takes: 2 }, f.deps);
    assert.equal(ok.ok, true);
    assert.equal(f.state.balance, 2);
  });

  it("admin et extrait : jamais débités", async () => {
    const f = fakeCredits(0);
    const admin = cookiesFor("admin@example.com", ROLE_ADMIN);
    const bill = await chargeTrackIfNeeded(admin, { chargeOnSuccess: true, takes: 3 }, f.deps);
    assert.equal(bill.chargeOnSuccess, false);
    const ctx = batchBillingContext(admin, { chargeOnSuccess: true, takes: 3 });
    assert.equal(ctx.chargeOnSuccess, false);
    await settleBatchTake(ctx, { done: true, track: {} }, ["ace-admin"], f.deps);
    const prev = await chargeTrackIfNeeded(member(), { preview: true, chargeOnSuccess: true, takes: 3 }, f.deps);
    assert.equal(prev.charged, false);
    assert.equal((await checkBatchCredits(admin, { takes: 3 }, f.deps)).exempt, true);
    assert.equal(f.state.balance, 0);
    assert.deepEqual(f.state.spent, []);
  });

  it("échec de débit après livraison : la prise est conservée avec un avertissement", async () => {
    const f = fakeCredits(0);
    const bill = { session: { email: "membre@example.com" }, chargeOnSuccess: true };
    const out = await settleBatchTake(bill, { done: true, track: { audioUrl: "u" } }, ["ace-Z"], f.deps);
    assert.equal(out.track.audioUrl, "u");
    assert.equal(out.charged, false);
    assert.match(out.chargeWarning, /insuffisants/);
  });

  it("non connecté : refusé", async () => {
    await assert.rejects(
      chargeTrackIfNeeded({ get: () => undefined }, {}, fakeCredits(3).deps),
      /Non autorisé/,
    );
  });
});
