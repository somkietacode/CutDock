import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { probeMedia } from '../engine/ffmpeg.js';
import { DEFAULT_TARGET_LUFS, measureLevels } from './levels.js';

const execFileAsync = promisify(execFile);

const FFMPEG_BIN = process.env.FFMPEG_PATH || 'ffmpeg';

/** Nombre maximal de synthèses TTS lancées simultanément. */
export const DEFAULT_CONCURRENCY = 3;

/** Chaîne de nettoyage appliquée en une passe FFmpeg après synthèse. */
export const CLEANUP_HIGHPASS_HZ = 85;

export type TtsEngineKind = 'kokoro' | 'piper' | 'none';

export interface TtsEngineDetection {
  engine: TtsEngineKind;
  available: boolean;
  hint: string;
  /** URL d'endpoint (kokoro) ou chemin du binaire (piper) — `null` si none. */
  endpointOrBin: string | null;
}

export interface NarrationSegmentInput {
  id: string;
  text: string;
  subtitle?: string;
}

export interface NarrationSegmentResult {
  id: string;
  filePath: string;
  duration: number;
  subtitle: string | null;
}

export interface NarrationOptions {
  segments: NarrationSegmentInput[];
  outDir: string;
  /** Voix TTS (ex: `ff_siwis` pour Kokoro). */
  voice?: string;
  /** Vitesse de la voix (0.5 .. 2). */
  rate?: number;
  /** Cible LUFS pour le `loudnorm` post-traitement. */
  targetLufs?: number;
  /** Nombre de tentatives supplémentaires après échec (défaut : 2). */
  retries?: number;
  /** Callback de progression (appelé à chaque segment terminé). */
  onProgress?: (info: { id: string; completed: number; total: number; ok: boolean; error?: string }) => void;
  /** Concurrence maximale (défaut : 3). */
  concurrency?: number;
}

/**
 * Détecte le moteur TTS local disponible à partir des variables d'environnement
 * (celles consommées par `intelligence.ts`).
 *
 * Priorité : Kokoro-FastAPI/Speaches (HTTP OpenAI-compatible) > Piper CLI > aucun.
 */
export function detectTtsEngine(): TtsEngineDetection {
  const ttsUrl = process.env.CUTDOCK_TTS_URL?.trim();
  const piperBin = process.env.CUTDOCK_PIPER_BIN?.trim();
  const piperModel = process.env.CUTDOCK_PIPER_MODEL?.trim();

  if (ttsUrl) {
    // Kokoro-FastAPI et Speaches exposent la même route OpenAI-compatible
    // (`/v1/audio/speech`) : les deux relèvent du moteur "kokoro".
    return {
      engine: 'kokoro',
      available: true,
      hint: `Serveur TTS HTTP local détecté (${ttsUrl}).`,
      endpointOrBin: ttsUrl,
    };
  }
  if (piperBin && piperModel) {
    return {
      engine: 'piper',
      available: true,
      hint: `Piper CLI détecté (${piperBin}).`,
      endpointOrBin: piperBin,
    };
  }
  return {
    engine: 'none',
    available: false,
    hint:
      'Aucun moteur TTS local. Définissez CUTDOCK_TTS_URL (Kokoro-FastAPI : http://127.0.0.1:8880/v1/audio/speech) ' +
      'ou CUTDOCK_PIPER_BIN + CUTDOCK_PIPER_MODEL.',
    endpointOrBin: null,
  };
}

/**
 * Synthétise un lot de segments de narration, en parallèle borné, avec retry,
 * nettoyage FFmpeg en une passe et normalisation LUFS.
 *
 * Le tableau retourné suit strictement l'ordre de `segments`.
 */
export async function generateNarration(
  options: NarrationOptions,
): Promise<NarrationSegmentResult[]> {
  const {
    segments,
    outDir,
    voice = 'ff_siwis',
    rate = 1,
    targetLufs = DEFAULT_TARGET_LUFS,
    retries = 2,
    onProgress,
    concurrency = DEFAULT_CONCURRENCY,
  } = options;

  const detection = detectTtsEngine();
  if (!detection.available) {
    throw new Error(detection.hint);
  }
  if (!Array.isArray(segments) || segments.length === 0) {
    return [];
  }
  if (!Number.isFinite(targetLufs) || targetLufs > 0) {
    throw new Error('targetLufs doit être un nombre négatif (LUFS).');
  }
  const safeRetries = Math.max(0, Math.floor(retries));
  const safeRate = Math.max(0.5, Math.min(2, Number.isFinite(rate) ? rate : 1));

  const ids = new Set<string>();
  for (const s of segments) {
    if (!s.id?.trim()) throw new Error('Chaque segment doit posséder un id non vide.');
    if (ids.has(s.id)) throw new Error(`Id de segment dupliqué : ${s.id}`);
    ids.add(s.id);
    if (!s.text?.trim()) throw new Error(`Le texte du segment "${s.id}" est vide.`);
  }

  await fs.mkdir(outDir, { recursive: true });

  const results: NarrationSegmentResult[] = new Array(segments.length);
  const errors: { index: number; error: unknown }[] = [];
  let completed = 0;
  let cursor = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= segments.length) return;
      const segment = segments[index];
      try {
        const filePath = await withRetry(
          () => synthesizeAndClean(segment, outDir, voice, safeRate, targetLufs, detection),
          safeRetries,
        );
        const probe = await probeMedia(filePath);
        results[index] = {
          id: segment.id,
          filePath,
          duration: probe.duration,
          subtitle: segment.subtitle?.trim() || null,
        };
        completed += 1;
        onProgress?.({ id: segment.id, completed, total: segments.length, ok: true });
      } catch (err) {
        errors.push({ index, error: err });
        completed += 1;
        onProgress?.({
          id: segment.id,
          completed,
          total: segments.length,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };

  const workerCount = Math.max(1, Math.min(Math.floor(concurrency) || DEFAULT_CONCURRENCY, segments.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (errors.length > 0) {
    errors.sort((a, b) => a.index - b.index);
    const detail = errors
      .map((e) => `${segments[e.index].id}: ${e.error instanceof Error ? e.error.message : String(e.error)}`)
      .join(' | ');
    const summary = new Error(`${errors.length}/${segments.length} segment(s) de narration ont échoué : ${detail}`);
    (summary as NodeNarrationError).partialResults = results.filter(Boolean);
    throw summary;
  }

  return results;
}

interface NodeNarrationError extends Error {
  partialResults?: NarrationSegmentResult[];
}

async function withRetry<T>(task: () => Promise<T>, retries: number): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await task();
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        await sleep(300 * 2 ** attempt); // backoff 300 ms, 600 ms, 1200 ms…
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function synthesizeAndClean(
  segment: NarrationSegmentInput,
  outDir: string,
  voice: string,
  rate: number,
  targetLufs: number,
  detection: TtsEngineDetection,
): Promise<string> {
  const safeId = sanitizeId(segment.id);
  const stem = path.join(outDir, `narration-${safeId}`);
  const rawPath = `${stem}.raw.wav`;
  const outPath = `${stem}.wav`;

  try {
    if (detection.engine === 'kokoro') {
      await synthesizeKokoro(segment.text.trim(), voice, rate, rawPath);
    } else if (detection.engine === 'piper') {
      await synthesizePiper(segment.text.trim(), rate, rawPath);
    } else {
      throw new Error('Aucun moteur TTS disponible.');
    }
    await cleanupPass(rawPath, outPath, targetLufs);
    return outPath;
  } finally {
    await fs.rm(rawPath, { force: true }).catch(() => {});
  }
}

export async function synthesizeKokoro(
  text: string,
  voice: string,
  rate: number,
  outPath: string,
): Promise<void> {
  const url = process.env.CUTDOCK_TTS_URL?.trim();
  if (!url) throw new Error('CUTDOCK_TTS_URL n’est pas configuré.');
  const apiKey = process.env.CUTDOCK_TTS_API_KEY?.trim();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: process.env.CUTDOCK_TTS_MODEL || 'kokoro',
      input: text,
      voice,
      speed: rate,
      response_format: 'wav',
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Serveur TTS (${res.status}) : ${errText || res.statusText}`);
  }

  const arr = await res.arrayBuffer();
  if (arr.byteLength < 64) throw new Error('Le serveur TTS a renvoyé un fichier audio vide.');

  // En cas de réponse MP3, on transparente via ffmpeg vers un WAV mono 48 kHz.
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('mpeg') || contentType.includes('mp3')) {
    const tmpIn = `${outPath}.tmp.mp3`;
    await fs.writeFile(tmpIn, Buffer.from(arr));
    try {
      await execFileAsync(
        FFMPEG_BIN,
        ['-y', '-hide_banner', '-nostats', '-i', tmpIn, '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', outPath],
        { timeout: 60000 },
      );
    } finally {
      await fs.rm(tmpIn, { force: true }).catch(() => {});
    }
    return;
  }

  await fs.writeFile(outPath, Buffer.from(arr));
}

export async function synthesizePiper(text: string, rate: number, outPath: string): Promise<void> {
  const piperBin = process.env.CUTDOCK_PIPER_BIN?.trim();
  const piperModel = process.env.CUTDOCK_PIPER_MODEL?.trim();
  if (!piperBin || !piperModel) {
    throw new Error('CUTDOCK_PIPER_BIN / CUTDOCK_PIPER_MODEL ne sont pas configurés.');
  }

  await new Promise<void>((resolve, reject) => {
    const lengthScale = (1 / rate).toFixed(2);
    const child = spawn(
      piperBin,
      ['--model', piperModel, '--output_file', outPath, '--length_scale', lengthScale],
      { stdio: ['pipe', 'ignore', 'pipe'] },
    );
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString('utf8')).slice(-1200);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Piper a échoué (code ${code}) : ${stderr.trim()}`));
    });
    child.stdin.write(text);
    child.stdin.end();
  });
}

/** Nettoyage en une seule passe FFmpeg (highpass + silence trim + compression + loudnorm). */
export async function cleanupPass(inPath: string, outPath: string, targetLufs: number): Promise<void> {
  const target = Number.isFinite(targetLufs) ? targetLufs : DEFAULT_TARGET_LUFS;
  const filter =
    `highpass=f=${CLEANUP_HIGHPASS_HZ},` +
    'silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.05,' +
    'areverse,' +
    'silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.15,' +
    'areverse,' +
    'acompressor=threshold=-18dB:ratio=3:attack=5:release=120:makeup=2,' +
    `loudnorm=I=${target}:TP=-1.5:LRA=11`;

  await execFileAsync(
    FFMPEG_BIN,
    [
      '-y',
      '-hide_banner',
      '-nostats',
      '-i', inPath,
      '-vn',
      '-ac', '1',
      '-ar', '48000',
      '-af', filter,
      '-c:a', 'pcm_s16le',
      outPath,
    ],
    { timeout: 120000, maxBuffer: 8 * 1024 * 1024 },
  );

  // Garde-fou : vérifie que le fichier est lisible et non silencieux.
  const levels = await measureLevels(outPath).catch(() => null);
  if (levels && levels.lufsApprox <= -99) {
    throw new Error('Le fichier narré est silencieux après nettoyage.');
  }
}

function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 80) || 'segment';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
