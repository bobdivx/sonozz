/**
 * Crédits des prises multiples.
 * - Une prise seule garde le comportement historique : 1 crédit débité au lancement.
 * - Un lot (2 ou 3 prises) : solde vérifié pour tout le lot avant de démarrer, puis
 *   1 crédit débité seulement quand une prise est livrée avec succès (jamais pour une prise ratée).
 * Admin et extraits (preview) restent exemptés.
 */
import { getSessionFromCookies, ROLE_ADMIN } from "./auth.js";
import {
  assertGenerationAllowed as defaultAssertGenerationAllowed,
  spendCredits as defaultSpendCredits,
} from "./credits.js";
import { getBillingState as defaultGetBillingState } from "./billing.js";
import { normalizeTakes } from "../lib/trackTakes.js";

const CHARGED_TTL_MS = 2 * 60 * 60_000;
/** Générations de lot déjà débitées (anti double débit si le client re-poll un résultat). */
const chargedGenerations = new Map();

function pruneCharged(now = Date.now()) {
  for (const [k, at] of chargedGenerations) {
    if (now - at > CHARGED_TTL_MS) chargedGenerations.delete(k);
  }
}

function creditsError(message) {
  const err = new Error(message);
  err.code = "CREDITS";
  err.status = 402;
  return err;
}

function requireSession(cookies) {
  const session = getSessionFromCookies(cookies);
  if (!session?.email) {
    const err = new Error("Non autorisé");
    err.status = 401;
    throw err;
  }
  return session;
}

/** Lot = génération complète demandée avec chargeOnSuccess et 2 ou 3 prises. */
export function isBatchTake(body) {
  if (!body?.chargeOnSuccess) return false;
  if (body?.preview) return false;
  return normalizeTakes(body?.takes, 1) > 1;
}

export async function chargeTrackIfNeeded(cookies, body, deps = {}) {
  const assertGenerationAllowed = deps.assertGenerationAllowed || defaultAssertGenerationAllowed;
  const spendCredits = deps.spendCredits || defaultSpendCredits;
  const session = requireSession(cookies);
  const isAdmin = session.role === ROLE_ADMIN;
  const preview = Boolean(body?.preview);
  if (preview || isAdmin) {
    return { session, charged: false, credits: null, chargeOnSuccess: false };
  }
  await assertGenerationAllowed(session.email, { isAdmin: false });
  if (isBatchTake(body)) {
    // Débit différé : seulement si la prise réussit.
    return { session, charged: false, credits: null, chargeOnSuccess: true };
  }
  const spent = await spendCredits(session.email, 1);
  return { session, charged: true, credits: spent.balance, chargeOnSuccess: false };
}

/** Vérifie le solde pour tout le lot avant de lancer la première prise. */
export async function checkBatchCredits(cookies, body, deps = {}) {
  const assertGenerationAllowed = deps.assertGenerationAllowed || defaultAssertGenerationAllowed;
  const getBillingState = deps.getBillingState || defaultGetBillingState;
  const session = requireSession(cookies);
  const takes = normalizeTakes(body?.takes, 1);
  const isAdmin = session.role === ROLE_ADMIN;
  if (isAdmin || body?.preview) {
    return { ok: true, takes, exempt: true, credits: null };
  }
  await assertGenerationAllowed(session.email, { isAdmin: false });
  const state = await getBillingState(session.email);
  const credits = Number(state?.credits || 0) || 0;
  if (credits < takes) {
    throw creditsError(
      `Crédits insuffisants pour ${takes} prises : ${takes} crédits nécessaires, ${credits} restant${credits > 1 ? "s" : ""}. Choisis moins de prises, passe Pro ou achète un pack.`,
    );
  }
  return { ok: true, takes, exempt: false, credits };
}

/** Contexte de facturation d’un lot sans rien débiter ni vérifier (livraison déjà faite). */
export function batchBillingContext(cookies, body) {
  const session = getSessionFromCookies(cookies);
  if (!session?.email) return { session: null, chargeOnSuccess: false };
  const exempt = session.role === ROLE_ADMIN || Boolean(body?.preview);
  return { session, chargeOnSuccess: !exempt && isBatchTake(body) };
}

/**
 * Débite 1 crédit pour une prise de lot livrée. Idempotent par identifiant de génération.
 * Un échec de débit ne fait pas perdre la prise : il est signalé dans `chargeWarning`.
 */
export async function settleBatchTake(bill, result, ids = [], deps = {}) {
  const spendCredits = deps.spendCredits || defaultSpendCredits;
  if (!bill?.chargeOnSuccess || !bill?.session?.email || !result || typeof result !== "object") return result;
  if (!result.done || !result.track) return result;
  pruneCharged();
  const keys = ids.map((x) => String(x || "").trim()).filter(Boolean);
  const already = keys.some((k) => chargedGenerations.has(k));
  if (already) return { ...result, charged: false };
  for (const k of keys) chargedGenerations.set(k, Date.now());
  try {
    const spent = await spendCredits(bill.session.email, 1);
    return { ...result, credits: spent.balance, charged: true };
  } catch (e) {
    return { ...result, charged: false, chargeWarning: e?.message || "Débit du crédit impossible" };
  }
}

export function _chargedSize() {
  return chargedGenerations.size;
}
