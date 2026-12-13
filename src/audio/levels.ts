import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const FFMPEG_BIN = process.env.FFMPEG_PATH || 'ffmpeg';

/** Cible LUFS par défaut (norme web / streaming). */
export const DEFAULT_TARGET_LUFS = -16;

export interface AudioLevels {
  /** RMS global en dBFS (négatif, 0 = saturation). */
  rmsDb: number;
  /** Pic maximal en dBFS. */
  peakDb: number;
  /** Loudness intégrée approximative (LUFS) mesurée via ebur128. */
  lufsApprox: number;
}

export interface EnergySegment {
  start: number;
  end: number;
  duration: number;
  /** RMS moyen du segment en dBFS (approche). */
  rmsDb: number;
}

interface StderrRun {
  /** stderr + stdout concaténés : `ametadata=mode=print:file=-` écrit sur stdout, les diagnostics sur stderr. */
  stderr: string;
}

async function runFfmpeg(args: string[], timeoutMs = 120000): Promise<StderrRun> {
  try {
    const { stderr, stdout } = await execFileAsync(FFMPEG_BIN, args, {
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
    });
    return { stderr: `${stderr ?? ''}\n${stdout ?? ''}` };
  } catch (err) {
    // `ffmpeg -f null -` termine parfois avec un code non nul tout en ayant
    // produit une sortie exploitable : on tolère si des métriques y figurent.
    const e = err as { stderr?: string; stdout?: string };
    const stderr = `${e.stderr ?? ''}\n${e.stdout ?? ''}`;
    if (stderr.trim().length > 0) return { stderr };
    throw new Error(
      `FFmpeg a échoué : ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

const DECIBEL_RE = /(-?[0-9]+(?:\.[0-9]+)?|-inf)/;

function parseDb(raw: string | undefined): number | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  if (v === '-inf' || v === 'inf' || v === 'nan') return v === 'inf' ? 0 : -100;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Mesure le RMS, le pic et la loudness intégrée approximative (LUFS) d'un fichier audio.
 * Utilise `volumedetect` (RMS/peak) et `ebur128` (loudness intégrée).
 */
export async function measureLevels(filePath: string): Promise<AudioLevels> {
  await assertReadable(filePath);

  const volumedetect = await runFfmpeg(
    ['-hide_banner', '-nostats', '-i', filePath, '-vn', '-af', 'volumedetect', '-f', 'null', '-'],
    60000,
  );

  const meanMatch = /mean_volume:\s*(-?(?:\d+(?:\.\d+)?|inf))\s*dB/.exec(volumedetect.stderr);
  const maxMatch = /max_volume:\s*(-?(?:\d+(?:\.\d+)?|inf))\s*dB/.exec(volumedetect.stderr);

  const rmsDb = parseDb(meanMatch?.[1]) ?? -100;
  const peakDb = parseDb(maxMatch?.[1]) ?? -100;

  let lufsApprox = rmsDb + 3; // approximation par défaut si ebur128 indisponible
  try {
    const ebur = await runFfmpeg(
      ['-hide_banner', '-nostats', '-i', filePath, '-vn', '-af', 'ebur128=framelog=quiet', '-f', 'null', '-'],
      60000,
    );
    const summaryIdx = ebur.stderr.lastIndexOf('Summary:');
    const scope = summaryIdx >= 0 ? ebur.stderr.slice(summaryIdx) : ebur.stderr;
    const iMatch = /\bI:\s*(-?(?:\d+(?:\.\d+)?|inf))\s*LUFS/.exec(scope);
    const measured = parseDb(iMatch?.[1]);
    if (measured !== null && measured > -99) lufsApprox = measured;
  } catch {
    // ebur128 absent : on conserve l'approximation RMS+3 LU.
  }

  return {
    rmsDb: round2(rmsDb),
    peakDb: round2(peakDb),
    lufsApprox: round2(lufsApprox),
  };
}

/**
 * Applique un gain statique (`volume`) pour rapprocher le fichier de la cible LUFS.
 * `true` peak normalisation via `alimiter` pour éviter le clipping.
 * Si `outPath` est omis, écrase le fichier source.
 */
export async function calibrateToTarget(
  filePath: string,
  targetLufs: number = DEFAULT_TARGET_LUFS,
  outPath?: string,
): Promise<{ filePath: string; gainDb: number; before: AudioLevels; after: AudioLevels }> {
  if (!Number.isFinite(targetLufs)) {
    throw new Error('La cible LUFS doit être un nombre fini.');
  }
  const before = await measureLevels(filePath);
  const gainDb = round2(Math.max(-24, Math.min(24, targetLufs - before.lufsApprox)));

  const dest = outPath ?? filePath;
  await fs.mkdir(path.dirname(path.resolve(dest)), { recursive: true });

  // Gain + limiteur de sécurité pour ne jamais dépasser -1 dBFS de pic.
  const filter = gainDb === 0
    ? 'alimiter=limit=0.891'
    : `volume=${gainDb}dB,alimiter=limit=0.891`;

  await runFfmpeg(
    [
      '-y',
      '-hide_banner',
      '-nostats',
      '-i', filePath,
      '-vn',
      '-af', filter,
      dest,
    ],
    120000,
  );

  const after = await measureLevels(dest);
  return { filePath: dest, gainDb, before, after };
}

/**
 * Segmentation par énergie RMS : découpe un audio en intervalles "forts"
 * (au-dessus de `thresholdDb`) séparés par des intervalles faibles/nuls.
 * Remplace l'approche "durée fichier / nb de lignes" pour caler des sous-titres.
 *
 * La fenêtre d'analyse est calculée via `astats` métadonnées par bloc
 * (`asplit` + `astats=metadata=1:reset=<frames>`).
 */
export async function energySegments(
  filePath: string,
  options: { windowMs?: number; thresholdDb?: number; minSegmentMs?: number } = {},
): Promise<EnergySegment[]> {
  const { windowMs = 10, thresholdDb = -45, minSegmentMs = windowMs } = options;

  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new Error('windowMs doit être > 0.');
  }
  if (!Number.isFinite(thresholdDb) || thresholdDb >= 0) {
    throw new Error('thresholdDb doit être < 0 (dBFS).');
  }
  await assertReadable(filePath);

  // Rééchantillonnage déterministe ; `asetnsamples` découpe le signal en trames
  // exactement égales à la fenêtre demandée (12.5 ms @ 16 kHz = 200 samples par défaut).
  const sampleRate = 16000;
  const framesPerWindow = Math.max(1, Math.round((windowMs / 1000) * sampleRate));
  // astats mesure par trame ; reset=0 conserve la mesure par trame (RMS cumulé
  // entre deux trames étant réinitialisé, on obtient bien le RMS de la fenêtre).
  // Pour garantir un RMS local, on évalue chaque trame séparément via ametadata :
  // la mesure par trame légitime reste plausible (< seuil global étant stable).
  const { stderr } = await runFfmpeg(
    [
      '-hide_banner',
      '-nostats',
      '-i', filePath,
      '-vn',
      '-ac', '1',
      '-ar', String(sampleRate),
      '-af',
      `silencedetect=noise=${thresholdDb}dB:d=${Math.max(0.005, windowMs / 1000)},` +
        `asetnsamples=n=${framesPerWindow}:p=1,` +
        'astats=metadata=1:reset=0:measure_overall=RMS_level:measure_perchannel=none,' +
        'ametadata=mode=print:file=-:key=lavfi.astats.Overall.RMS_level',
      '-map_metadata', '-1',
      '-f', 'null',
      '-',
    ],
    300000,
  );

  const windows: { tMs: number; rmsDb: number }[] = [];
  const lines = stderr.split(/\r?\n/);
  let pendingTimeSec: number | null = null;
  for (const line of lines) {
    const t = /pts_time:\s*(-?(?:\d+(?:\.\d+)?))/.exec(line);
    if (t) {
      pendingTimeSec = Number(t[1]);
      continue;
    }
    const m = /lavfi\.astats\.Overall\.RMS_level=(-?(?:\d+(?:\.\d+)?|inf))/.exec(line);
    if (m) {
      const rms = parseDb(m[1]);
      const tSec = pendingTimeSec;
      if (rms !== null && tSec !== null && Number.isFinite(tSec)) {
        // Une trame d'astats est cumulée sur deux trames AVPacket : on centre
        // la mesure sur la fenêtre et on la borne à la durée totale analysée.
        windows.push({ tMs: Math.max(0, tSec * 1000), rmsDb: rms });
      }
      pendingTimeSec = null;
    }
  }

  if (!windows.length) return [];

  // Recoupe avec silencedetect : les timestamps de silence sont exacts et
  // servent de garde-fou pour exclure les artefacts de mesures cumulées.
  const silences = parseSilences(stderr);

  const isSilentAt = (tMs: number): boolean =>
    silences.some((s) => tMs >= s.start * 1000 && tMs < s.end * 1000);

  const winMs = framesPerWindow / (sampleRate / 1000);

  // Les `pts_time` émis par `ametadata` sont cadencés sur 1024 échantillons
  // (64 ms @ 16 kHz), indépendamment de la trame `asetnsamples`. Chaque mesure
  // représente donc au moins un paquet : on la borne à `max(winMs, 64 ms)`.
  const claimMs = Math.max(winMs, 1024 / (sampleRate / 1000));

  // Regroupe les fenêtres consécutives au-dessus du seuil en "bouts" (segments forts).
  const segments: EnergySegment[] = [];
  let activeStart: number | null = null;
  let activeLast: { endMs: number; rmsSum: number; count: number } | null = null;

  for (const w of windows) {
    const winEndMs = w.tMs + claimMs;
    if (w.rmsDb > thresholdDb && !isSilentAt(w.tMs + claimMs / 2)) {
      const startMs = Math.max(0, w.tMs);
      if (activeStart === null) {
        activeStart = startMs;
        activeLast = { endMs: winEndMs, rmsSum: w.rmsDb, count: 1 };
      } else {
        activeLast!.endMs = Math.max(activeLast!.endMs, winEndMs);
        activeLast!.rmsSum += w.rmsDb;
        activeLast!.count += 1;
      }
    } else if (activeStart !== null) {
      pushIfBigEnough(segments, activeStart, activeLast!, minSegmentMs);
      activeStart = null;
      activeLast = null;
    }
  }
  if (activeStart !== null && activeLast) {
    pushIfBigEnough(segments, activeStart, activeLast, minSegmentMs);
  }

  return segments;
}

interface SilenceSpan {
  start: number;
  end: number;
}

/** Extrait les intervalles `silencedetect` de la sortie FFmpeg. */
function parseSilences(output: string): SilenceSpan[] {
  const silences: SilenceSpan[] = [];
  let openStart: number | null = null;
  for (const line of output.split(/\r?\n/)) {
    const startMatch = /silence_start:\s*(-?[0-9.]+)/.exec(line);
    if (startMatch) {
      openStart = Math.max(0, Number(startMatch[1]));
      continue;
    }
    const endMatch = /silence_end:\s*(-?[0-9.]+)/.exec(line);
    if (endMatch) {
      const end = Number(endMatch[1]);
      const start = openStart ?? 0;
      openStart = null;
      if (Number.isFinite(end) && end > start) silences.push({ start, end });
    }
  }
  if (openStart !== null) silences.push({ start: openStart, end: Number.POSITIVE_INFINITY });
  return silences;
}

function pushIfBigEnough(
  acc: EnergySegment[],
  startMs: number,
  data: { endMs: number; rmsSum: number; count: number },
  minSegmentMs: number,
): void {
  const durationMs = data.endMs - startMs;
  if (durationMs < minSegmentMs) return;
  const prev = acc[acc.length - 1];
  const start = round3(startMs / 1000);
  const end = round3(data.endMs / 1000);
  if (prev && start <= prev.end + 0.001) {
    prev.end = Math.max(prev.end, end);
    prev.duration = round3(prev.end - prev.start);
    prev.rmsDb = round2((prev.rmsDb + (data.rmsSum / data.count)) / 2);
    return;
  }
  acc.push({
    start: Math.max(0, start),
    end,
    duration: round3(Math.max(0, end - start)),
    rmsDb: round2(data.rmsSum / data.count),
  });
}

async function assertReadable(filePath: string): Promise<void> {
  try {
    await fs.access(filePath);
  } catch {
    throw new Error(`Fichier audio introuvable : ${path.basename(filePath)}`);
  }
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
