import { api } from "../apiClient.js";
import { getJob, patchJob, upsertJob } from "../jobStore.js";
import { emptyProject, studioHref } from "../studio.js";
import { persistAudioRemote } from "../audioResolve.js";
import { stripClipsForDb, normalizeProjectClips } from "../clipsModel.js";
import { appendVersion, normalizeProjectVersions } from "../versionsModel.js";
import {
  distinctSeeds,
  freeTrackVersionSlots,
  normalizeTakes,
  takeProgressLabel,
  takesRoomError,
} from "../trackTakes.js";
import { trackAborts } from "./state.js";
import { ensureRunning } from "./runnerCore.js";

export function musicTrackJobId(projectId) {
  return `track-${projectId || "unknown"}`;
}

/** Évite de saturer localStorage avec le draft ACE/SongGen. */
function slimTrackDraft(draft) {
  if (!draft || typeof draft !== "object") return null;
  const { waveform: _w, audioUrl: _a, audioS3Key: _k, ...rest } = draft;
  try {
    const json = JSON.stringify(rest);
    if (json.length > 80_000) {
      return {
        isPreview: Boolean(rest.isPreview),
        status: rest.status,
        provider: rest.provider,
        bpm: rest.bpm,
        note: rest.note,
        title: rest.title,
        voiceGender: rest.voiceGender,
      };
    }
    return JSON.parse(json);
  } catch {
    return { isPreview: Boolean(draft.isPreview), status: draft.status };
  }
}

/**
 * Lance (ou reprend) un morceau unique / extrait en arrière-plan.
 * Survivt à la navigation MPA via localStorage + poll ACE/SongGen/Replicate.
 */
export function startMusicTrackJob({
  projectId,
  preview = false,
  href,
  label,
  takes = 1,
} = {}) {
  // Un extrait reste une seule prise.
  const takeCount = preview ? 1 : normalizeTakes(takes, 1);
  if (!projectId) throw new Error("projectId manquant pour le morceau");
  const id = musicTrackJobId(projectId);
  const existing = getJob(id);
  if (existing?.status === "running") {
    throw new Error("Une génération de morceau est déjà en cours — suis-la dans Tâches.");
  }
  upsertJob({
    id,
    type: "track",
    status: "running",
    phase: "running",
    label: label || (preview ? "Extrait audio" : takeCount > 1 ? `Morceau · ${takeCount} prises` : "Morceau"),
    message: preview ? "Démarrage extrait…" : "Démarrage génération audio…",
    progress: 4,
    projectId,
    preview: Boolean(preview),
    takes: takeCount,
    takeIndex: 0,
    takesSaved: 0,
    takeSeeds: takeCount > 1 ? distinctSeeds(takeCount) : null,
    generationId: null,
    musicKind: null,
    draft: null,
    href: href || studioHref(projectId, "tracks"),
  });
  ensureRunning(id);
  return id;
}

export function cancelMusicTrackJob(projectId) {
  if (!projectId) return;
  const id = musicTrackJobId(projectId);
  const abort = trackAborts.get(id);
  if (abort) abort.aborted = true;
  const job = getJob(id);
  if (job?.status === "running") {
    patchJob(id, {
      status: "interrupted",
      phase: "interrupted",
      message: "Génération audio arrêtée",
    });
  }
}

export async function runTrackBackgroundJob(job) {
  const id = job.id;
  const projectId = job.projectId;
  if (!projectId) throw new Error("Morceau sans projectId");

  const abortState = { aborted: false };
  trackAborts.set(id, abortState);

  try {
    const { project: saved } = await api.getProject(projectId);
    if (!saved?.id) throw new Error("Projet introuvable pour le morceau");
    if (abortState.aborted) return;

    let project = { ...emptyProject(), ...(saved.project || {}) };
    const seed = saved.seed || {};
    const preview = Boolean(job.preview);
    const live = getJob(id) || job;
    const takes = preview ? 1 : normalizeTakes(live.takes, 1);
    const batch = takes > 1;
    const seeds =
      batch && Array.isArray(live.takeSeeds) && live.takeSeeds.length >= takes
        ? live.takeSeeds
        : batch
          ? distinctSeeds(takes)
          : null;
    // takeIndex = prochaine prise à faire ; peut valoir `takes` (tout est fait, fin non écrite).
    let index = Math.max(0, Math.floor(Number(live.takeIndex) || 0));
    let savedCount = Math.max(0, Math.floor(Number(live.takesSaved) || 0));
    const failures = [];

    const patchIfAlive = (patch) => {
      if (getJob(id)) patchJob(id, patch);
    };
    const prefix = (i) => (batch ? `${takeProgressLabel(i + 1, takes)} · ` : "");

    patchIfAlive({
      message: live.generationId
        ? `${prefix(index)}${preview ? "Reprise extrait…" : "Reprise génération audio…"}`
        : `${prefix(index)}${preview ? "Extrait en arrière-plan…" : "Morceau en arrière-plan…"}`,
    });

    if (batch && index === 0 && savedCount === 0 && !live.generationId) {
      // Avant la première prise : place pour toutes les versions, puis solde pour tout le lot.
      const roomErr = takesRoomError(project, takes);
      if (roomErr) throw new Error(roomErr);
      patchIfAlive({ message: `${prefix(0)}vérification des crédits…` });
      await api.trackBatchCheck(takes);
    }

    for (; index < takes; index += 1) {
      if (abortState.aborted) break;
      const current = getJob(id) || {};
      // Reprise : la génération en cours appartient à la prise takeIndex seulement.
      const resumeId = index === (Math.floor(Number(live.takeIndex) || 0)) ? live.generationId : null;
      patchIfAlive({
        takeIndex: index,
        takesSaved: savedCount,
        generationId: resumeId || null,
        musicKind: resumeId ? current.musicKind || live.musicKind || null : null,
        draft: resumeId ? current.draft || live.draft || null : null,
        progress: Math.round((index / takes) * 100) + 2,
        message: `${prefix(index)}${resumeId ? "reprise…" : "démarrage…"}`,
      });

      try {
        // Recharge le projet pour ajouter la prise aux versions déjà enregistrées.
        const fresh = await api.getProject(projectId);
        project = { ...emptyProject(), ...(fresh?.project || project) };
        if (freeTrackVersionSlots(project) < 1) {
          throw new Error(
            takesRoomError(project, 1) ||
              "Maximum de versions atteint — supprime des versions avant d’en générer une nouvelle.",
          );
        }
        const result = await generateOneTake({
          id,
          projectId,
          project,
          seed,
          preview,
          abortState,
          resume: resumeId
            ? { generationId: resumeId, musicKind: live.musicKind, draft: live.draft }
            : null,
          takeSeed: batch ? seeds[index] : null,
          batch,
          takes,
          takeNumber: index + 1,
        });
        if (result?.saved) savedCount += 1;
        if (result?.aborted || abortState.aborted) {
          abortState.aborted = true;
          break;
        }
        patchIfAlive({ takesSaved: savedCount, takeIndex: index + 1, generationId: null, draft: null });
      } catch (e) {
        if (e?.name === "AbortError" || abortState.aborted) {
          abortState.aborted = true;
          break;
        }
        if (!batch) throw e;
        failures.push({ take: index + 1, message: e?.message || "erreur" });
        patchIfAlive({ generationId: null, draft: null });
        // Plus de crédits : inutile de tenter les prises suivantes.
        if (/crédit/i.test(String(e?.message || ""))) {
          failures.push({ take: null, message: "prises suivantes non lancées" });
          index = takes;
          break;
        }
      }
    }

    if (!getJob(id)) return;

    if (abortState.aborted) {
      patchIfAlive({
        status: "interrupted",
        phase: "interrupted",
        message: batch
          ? `Génération annulée — ${savedCount} prise${savedCount > 1 ? "s" : ""} conservée${savedCount > 1 ? "s" : ""}`
          : "Génération audio annulée",
        takesSaved: savedCount,
        generationId: null,
        draft: null,
      });
      return;
    }

    if (batch && failures.length) {
      const detail = failures
        .filter((f) => f.take != null)
        .map((f) => `prise ${f.take} : ${f.message}`)
        .join(" ; ");
      const stopped = failures.some((f) => f.take == null) ? " Prises suivantes non lancées." : "";
      patchIfAlive({
        status: savedCount > 0 ? "done" : "error",
        phase: savedCount > 0 ? "done" : "error",
        progress: 100,
        takesSaved: savedCount,
        partialError: true,
        message: `${savedCount} prise${savedCount > 1 ? "s" : ""} sur ${takes} enregistrée${savedCount > 1 ? "s" : ""} — ${detail}.${stopped}${savedCount > 0 ? " Choisis dans Versions." : ""}`,
        generationId: null,
        draft: null,
      });
      return;
    }

    patchIfAlive({
      status: "done",
      phase: "done",
      progress: 100,
      takesSaved: savedCount,
      message: batch
        ? `${savedCount} prises prêtes — écoute-les et choisis dans Versions`
        : preview
          ? "Extrait prêt — écoute le brouillon"
          : "Morceau terminé",
      generationId: null,
      draft: null,
    });
  } catch (e) {
    const wasAbort = e?.name === "AbortError" || abortState.aborted;
    if (getJob(id)) {
      patchJob(id, {
        status: wasAbort ? "interrupted" : "error",
        phase: wasAbort ? "interrupted" : "error",
        message: wasAbort ? "Génération audio annulée" : e?.message || "Morceau en erreur",
      });
    }
    if (!wasAbort) throw e;
  } finally {
    trackAborts.delete(id);
  }
}

/**
 * Une prise : génération (poll), persistance S3, ajout comme nouvelle version.
 * `resume` reprend une génération déjà lancée (navigation / rechargement).
 */
async function generateOneTake({
  id,
  projectId,
  project,
  seed,
  preview,
  abortState,
  resume = null,
  takeSeed = null,
  batch = false,
  takes = 1,
  takeNumber = 1,
}) {
  const live = {
    generationId: resume?.generationId || null,
    musicKind: resume?.musicKind || null,
    draft: resume?.draft || null,
  };
  const label = (msg) => (batch ? `${takeProgressLabel(takeNumber, takes)} · ${msg}` : msg);
  const span = batch ? 100 / takes : 100;
  const base = batch ? ((takeNumber - 1) / takes) * 100 : 0;
  {
    // Solo : le serveur choisit le plan (LLM si dispo). Album : rôle déjà imposé côté album job.
    const albumForced =
      project.albumMeta?.trackRole ||
      (project.albumMeta?.index === 1 ? "single" : null) ||
      null;
    const forcedRole = project.sonicRoleLocked
      ? project.sonicRole
      : albumForced || null;

    let result = await api.track(
      {
        preview,
        ...(takeSeed != null ? { seed: takeSeed } : {}),
        ...(batch ? { chargeOnSuccess: true, takes } : {}),
        lyrics: project.lyrics,
        artist: {
          ...project.artist,
          featArtist: project.featArtist || null,
          musicArrange: project.musicArrange || project.artist?.musicArrange,
          // Régénération : conserver le plan déjà figé.
          sonicRole: project.sonicRole || undefined,
          instrumentArc: project.instrumentArc || undefined,
          trackRoleForced: forcedRole || undefined,
          albumTrackRole: albumForced || undefined,
          albumTrackIndex: project.albumMeta?.index ?? undefined,
          albumTrackTotal: project.albumMeta?.total ?? undefined,
        },
      },
      (p) => {
        if (!p || abortState.aborted || !getJob(id)) return;
        patchJob(id, {
          progress: Math.max(
            2,
            Math.min(99, Math.round(base + (Math.max(8, Math.min(96, Number(p.percent) || 12)) / 100) * span)),
          ),
          message: label(p.message || (preview ? "Extrait…" : "Génération audio…")),
          phase: p.phase || "running",
          musicKind: p.musicKind || getJob(id)?.musicKind || undefined,
          model: p.model || p.modelLabel || undefined,
          modelLabel: p.modelLabel || undefined,
          gpu: p.gpu || undefined,
        });
      },
      {
        signal: abortState,
        onStarted: (started) => {
          if (!started?.generationId) return;
          try {
            const d = started.draft || {};
            if (d.sonicRole || d.instrumentArc || d.musicArrange) {
              project = {
                ...project,
                sonicRole: d.sonicRole || project.sonicRole,
                instrumentArc: d.instrumentArc || project.instrumentArc,
                musicArrange: d.musicArrange || project.musicArrange,
              };
            }
            patchJob(id, {
              generationId: started.generationId,
              musicKind: started.musicKind || null,
              draft: slimTrackDraft(started.draft),
              model: started.model || started.draft?.aceStepModel || undefined,
              modelLabel: started.quality || undefined,
              gpu: started.gpu || undefined,
              phase: "generating",
            });
          } catch {
            patchJob(id, {
              generationId: started.generationId,
              musicKind: started.musicKind || null,
              draft: null,
            });
          }
        },
        generationId: live.generationId || undefined,
        musicKind: live.musicKind || undefined,
        draft: live.draft || undefined,
      },
    );

    if (abortState.aborted) return { aborted: true, saved: false };

    if (result?.audioUrl) {
      patchJob(id, {
        progress: Math.round(base + 0.88 * span),
        phase: "saving",
        message: label("Persistance audio S3…"),
      });
      try {
        const persisted = await persistAudioRemote(result.audioUrl, projectId);
        if (persisted?.audioUrl) {
          result = {
            ...result,
            audioUrl: persisted.audioUrl,
            audioS3Key: persisted.s3Key,
            audioEphemeral: false,
            warning: persisted.persisted ? undefined : result.warning,
            note: persisted.persisted
              ? `${result.note || "Audio OK"} · sauvé sur S3`
              : result.note,
          };
        }
      } catch (persistErr) {
        result = {
          ...result,
          audioEphemeral: true,
          warning:
            persistErr.message ||
            "Audio non persisté (expire ~1 h) — configure S3 ou réimporte bientôt.",
        };
      }
    }

    if (result?.isPreview || result?.status === "preview-ready") {
      result = { ...result, status: "preview-ready", isPreview: true };
    } else if (result?.audioUrl) {
      result = { ...result, status: "audio-ready", isPreview: false };
    }

    const next = stripClipsForDb(
      normalizeProjectVersions(
        normalizeProjectClips(
          appendVersion(
            {
              ...project,
              sonicRole: result?.sonicRole || project.sonicRole || null,
              instrumentArc: result?.instrumentArc || project.instrumentArc || null,
              musicArrange: result?.musicArrange || project.musicArrange || null,
            },
            "track",
            result,
          ),
        ),
      ),
    );
    await api.saveProject({
      id: projectId,
      project: next,
      seed,
      event: {
        stepKey: "track",
        eventType: "step",
        message:
          result?.isPreview || result?.status === "preview-ready"
            ? "Extrait prêt — écoute le brouillon"
            : batch
              ? `Prise ${takeNumber} sur ${takes} enregistrée`
              : "Étape Morceau générée",
      },
    });

    // Fige le timbre depuis le nouveau morceau si le profil n’en a pas encore.
    if (
      result?.audioUrl &&
      !result?.isPreview &&
      result?.status !== "preview-ready" &&
      next?.artist?.slug
    ) {
      try {
        await api.ensureArtistTimbre(next.artist.slug, {
          force: false,
          audioUrl: result.audioUrl,
          profile: next.artist,
        });
      } catch (e) {
        console.warn("[timbre] post-track:", e?.message || e);
      }
    }

    return { aborted: Boolean(abortState.aborted), saved: true, result, project: next };
  }
}
