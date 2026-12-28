/**
 * Prises multiples : un seul lancement génère 1, 2 ou 3 prises (graines différentes),
 * chacune enregistrée comme sa propre version. L’utilisateur choisit ensuite dans « Versions ».
 */
import { getVersions, MAX_VERSIONS_PER_KIND } from "./versionsModel.js";

export const TAKE_CHOICES = [1, 2, 3];
/** Défaut pour une génération audio complète. */
export const DEFAULT_TAKES = 2;
export const MAX_TAKES = 3;

/** Ramène une valeur quelconque à 1, 2 ou 3 (sinon `fallback`). */
export function normalizeTakes(value, fallback = 1) {
  const n = Math.floor(Number(value));
  if (TAKE_CHOICES.includes(n)) return n;
  return TAKE_CHOICES.includes(fallback) ? fallback : 1;
}

/** Nombre d’entrées de versions audio (même décompte que le plafond d’appendVersion). */
export function countTrackVersions(project = {}) {
  return getVersions(project || {}, "track").length;
}

export function freeTrackVersionSlots(project = {}) {
  return Math.max(0, MAX_VERSIONS_PER_KIND - countTrackVersions(project));
}

/**
 * Message clair si le plafond de versions ne laisse pas la place pour toutes les prises.
 * @returns {string|null}
 */
export function takesRoomError(project = {}, takes = 1) {
  const n = normalizeTakes(takes, 1);
  const free = freeTrackVersionSlots(project);
  if (free >= n) return null;
  const used = MAX_VERSIONS_PER_KIND - free;
  if (free === 0) {
    return `Maximum ${MAX_VERSIONS_PER_KIND} versions atteint (${used}/${MAX_VERSIONS_PER_KIND}) — supprime des versions avant d’en générer de nouvelles.`;
  }
  return `Pas assez de place pour ${n} prises : il reste ${free} emplacement${free > 1 ? "s" : ""} libre${free > 1 ? "s" : ""} sur ${MAX_VERSIONS_PER_KIND} versions (${used} utilisée${used > 1 ? "s" : ""}). Choisis ${free} prise${free > 1 ? "s" : ""} ou supprime des versions.`;
}

/** `count` graines entières distinctes (31 bits), pour que chaque prise soit différente. */
export function distinctSeeds(count, rng = Math.random) {
  const n = Math.max(1, Math.floor(Number(count) || 1));
  const seeds = [];
  let guard = 0;
  while (seeds.length < n && guard < 1000) {
    guard += 1;
    const s = Math.floor(rng() * 2_147_483_646) + 1;
    if (!seeds.includes(s)) seeds.push(s);
  }
  while (seeds.length < n) seeds.push(seeds.length + 1);
  return seeds;
}

/** Préfixe de progression « prise 2 sur 3 ». */
export function takeProgressLabel(index, total) {
  return `prise ${index} sur ${total}`;
}
