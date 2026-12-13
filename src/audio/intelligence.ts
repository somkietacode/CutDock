import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { capturePosterDataUrl, probeMedia } from '../engine/ffmpeg.js';
import { MediaAsset, uid } from '../schema/timeline.js';

const execFileAsync = promisify(execFile);

const FFMPEG_BIN = process.env.FFMPEG_PATH || 'ffmpeg';

export interface SilenceInterval {
  start: number;
  end: number;
  duration: number;
}

export interface SpeechSegment {
  start: number;
  end: number;
  duration: number;
}

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}

export interface AudioAiCapabilities {
  silenceDetection: { available: boolean; engine: 'ffmpeg-silencedetect' };
  tts: {
    available: boolean;
    engine: 'openai-compatible-http' | 'piper-cli' | 'none';
    endpointOrBin: string | null;
    hint: string;
  };
  stt: {
    available: boolean;
    engine: 'openai-compatible-http' | 'whisper-cli' | 'none';
    endpointOrBin: string | null;
    hint: string;
  };
}

export async function getAudioAiCapabilities(): Promise<AudioAiCapabilities> {
  const ttsUrl = process.env.CUTDOCK_TTS_URL?.trim();
  const piperBin = process.env.CUTDOCK_PIPER_BIN?.trim();
  const piperModel = process.env.CUTDOCK_PIPER_MODEL?.trim();

  let tts: AudioAiCapabilities['tts'];
  if (ttsUrl) {
    tts = {
      available: true,
      engine: 'openai-compatible-http',
      endpointOrBin: ttsUrl,
      hint: 'Serveur TTS local configuré (ex: Kokoro-FastAPI ou Speaches).',
    };
  } else if (piperBin && piperModel) {
    tts = {
      available: true,
      engine: 'piper-cli',
      endpointOrBin: piperBin,
      hint: 'Piper CLI local configuré.',
    };
  } else {
    tts = {
      available: false,
      engine: 'none',
      endpointOrBin: null,
      hint: 'Configurez CUTDOCK_TTS_URL (ex: http://127.0.0.1:8880/v1/audio/speech avec Kokoro-FastAPI) ou CUTDOCK_PIPER_BIN + CUTDOCK_PIPER_MODEL.',
    };
  }

  const sttUrl = process.env.CUTDOCK_STT_URL?.trim();
  const whisperBin = process.env.CUTDOCK_WHISPER_BIN?.trim();

  let stt: AudioAiCapabilities['stt'];
  if (sttUrl) {
    stt = {
      available: true,
      engine: 'openai-compatible-http',
      endpointOrBin: sttUrl,
      hint: 'Serveur STT local configuré (ex: Speaches / faster-whisper / whisper.cpp server).',
    };
  } else if (whisperBin) {
    stt = {
      available: true,
      engine: 'whisper-cli',
      endpointOrBin: whisperBin,
      hint: 'CLI Whisper locale configurée.',
    };
  } else {
    stt = {
      available: false,
      engine: 'none',
      endpointOrBin: null,
      hint: 'Configurez CUTDOCK_STT_URL (ex: http://127.0.0.1:8000/v1/audio/transcriptions) ou CUTDOCK_WHISPER_BIN.',
    };
  }

  return {
    silenceDetection: { available: true, engine: 'ffmpeg-silencedetect' },
    tts,
    stt,
  };
}

/**
 * Détecte les silences et en déduit les segments parlés d'un fichier audio ou vidéo via FFmpeg.
 */
export async function detectSilences(options: {
  filePath: string;
  noiseDb?: number;
  minSilenceSec?: number;
  minSpeechSec?: number;
  paddingSec?: number;
}): Promise<{
  duration: number;
  silences: SilenceInterval[];
  speechSegments: SpeechSegment[];
}> {
  const {
    filePath,
    noiseDb = -35,
    minSilenceSec = 0.45,
    minSpeechSec = 0.25,
    paddingSec = 0.08,
  } = options;

  const probe = await probeMedia(filePath);
  if (!probe.hasAudio && probe.kind !== 'audio') {
    throw new Error(`Le média "${path.basename(filePath)}" ne contient aucune piste audio.`);
  }

  const totalDuration = probe.duration;
  const { stderr } = await execFileAsync(
    FFMPEG_BIN,
    [
      '-i', filePath,
      '-af', `silencedetect=noise=${noiseDb}dB:d=${minSilenceSec}`,
      '-f', 'null',
      '-',
    ],
    { timeout: 60000, maxBuffer: 8 * 1024 * 1024 },
  );

  const silences: SilenceInterval[] = [];
  let openStart: number | null = null;

  for (const line of stderr.split(/\r?\n/)) {
    const startMatch = /silence_start:\s*([0-9.+-]+)/.exec(line);
    if (startMatch) {
      openStart = Math.max(0, Number(startMatch[1]));
      continue;
    }
    const endMatch = /silence_end:\s*([0-9.+-]+)\s*\|\s*silence_duration:\s*([0-9.+-]+)/.exec(line);
    if (endMatch) {
      const end = Math.min(totalDuration, Number(endMatch[1]));
      const start = openStart !== null ? openStart : Math.max(0, end - Number(endMatch[2]));
      openStart = null;
      if (end > start) {
        silences.push({
          start: round3(start),
          end: round3(end),
          duration: round3(end - start),
        });
      }
    }
  }

  if (openStart !== null && totalDuration > openStart) {
    silences.push({
      start: round3(openStart),
      end: round3(totalDuration),
      duration: round3(totalDuration - openStart),
    });
  }

  // Convertit les intervalles de silence en segments parlés avec marge de confort (paddingSec)
  const rawSpeech: SpeechSegment[] = [];
  let cursor = 0;
  for (const s of silences) {
    if (s.start - cursor >= minSpeechSec) {
      const segStart = Math.max(0, cursor - paddingSec);
      const segEnd = Math.min(totalDuration, s.start + paddingSec);
      rawSpeech.push({ start: round3(segStart), end: round3(segEnd), duration: round3(segEnd - segStart) });
    }
    cursor = Math.max(cursor, s.end);
  }
  if (totalDuration - cursor >= minSpeechSec) {
    const segStart = Math.max(0, cursor - paddingSec);
    rawSpeech.push({
      start: round3(segStart),
      end: round3(totalDuration),
      duration: round3(totalDuration - segStart),
    });
  }

  // Fusionne deux segments qui se touchent après application du padding
  const speechSegments: SpeechSegment[] = [];
  for (const seg of rawSpeech) {
    const prev = speechSegments[speechSegments.length - 1];
    if (prev && seg.start <= prev.end + 0.02) {
      prev.end = Math.max(prev.end, seg.end);
      prev.duration = round3(prev.end - prev.start);
    } else {
      speechSegments.push(seg);
    }
  }

  return { duration: totalDuration, silences, speechSegments };
}

/**
 * Génère un fichier audio de voix off localement (Kokoro-FastAPI/Speaches HTTP ou Piper CLI)
 * et retourne un MediaAsset prêt à être posé sur la timeline.
 */
export async function generateVoiceoverAsset(options: {
  text: string;
  workspaceDir: string;
  voice?: string;
  model?: string;
  speed?: number;
  name?: string;
}): Promise<{ asset: MediaAsset; engine: string }> {
  const { text, workspaceDir, voice = 'ff_siwis', model = 'kokoro', speed = 1, name } = options;
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error('Le texte de la voix off ne peut pas être vide.');
  }

  const mediaDir = path.join(workspaceDir, 'media');
  await fs.mkdir(mediaDir, { recursive: true });

  const ttsUrl = process.env.CUTDOCK_TTS_URL?.trim();
  const piperBin = process.env.CUTDOCK_PIPER_BIN?.trim();
  const piperModel = process.env.CUTDOCK_PIPER_MODEL?.trim();
  const apiKey = process.env.CUTDOCK_TTS_API_KEY?.trim();

  let outPath = path.join(mediaDir, `voiceover-${uid()}.wav`);
  let engine = '';

  if (ttsUrl) {
    engine = 'openai-compatible-http';
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const res = await fetch(ttsUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: process.env.CUTDOCK_TTS_MODEL || model,
        input: trimmed,
        voice,
        speed,
        response_format: 'wav',
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Serveur TTS (${res.status}) : ${errText || res.statusText}`);
    }

    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('mpeg') || contentType.includes('mp3')) {
      outPath = outPath.replace(/\.wav$/, '.mp3');
    }

    const arr = await res.arrayBuffer();
    if (arr.byteLength < 64) {
      throw new Error('Le serveur TTS a renvoyé un fichier audio vide.');
    }
    await fs.writeFile(outPath, Buffer.from(arr));
  } else if (piperBin && piperModel) {
    engine = 'piper-cli';
    await runPiperCli(piperBin, piperModel, trimmed, outPath, speed);
  } else {
    throw new Error(
      'Aucun moteur TTS local configuré. Définissez CUTDOCK_TTS_URL (ex: http://127.0.0.1:8880/v1/audio/speech pour Kokoro-FastAPI) ou CUTDOCK_PIPER_BIN + CUTDOCK_PIPER_MODEL.',
    );
  }

  const probe = await probeMedia(outPath);
  const poster = await capturePosterDataUrl(outPath, 'audio');
  const id = uid();
  const asset: MediaAsset = {
    id,
    name: name?.trim() || `Voix off (${voice})`,
    kind: 'audio',
    sourcePath: outPath,
    url: `/media/${id}`,
    poster,
    duration: probe.duration,
    width: null,
    height: null,
    hasAudio: true,
  };

  return { asset, engine };
}

function runPiperCli(
  piperBin: string,
  modelPath: string,
  text: string,
  outWav: string,
  speed: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const lengthScale = (1 / Math.max(0.5, Math.min(2, speed))).toFixed(2);
    const child = spawn(
      piperBin,
      ['--model', modelPath, '--output_file', outWav, '--length_scale', lengthScale],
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

/**
 * Transcrit un fichier audio/vidéo en segments horodatés via Whisper local
 * (serveur OpenAI-compatible ou CLI whisper-cli / whisper).
 */
export async function transcribeMedia(options: {
  filePath: string;
  language?: string;
}): Promise<{ segments: TranscriptSegment[]; fullText: string; engine: string }> {
  const { filePath, language = 'fr' } = options;
  const sttUrl = process.env.CUTDOCK_STT_URL?.trim();
  const whisperBin = process.env.CUTDOCK_WHISPER_BIN?.trim();
  const whisperModel = process.env.CUTDOCK_WHISPER_MODEL?.trim();
  const apiKey = process.env.CUTDOCK_STT_API_KEY?.trim();

  if (!sttUrl && !whisperBin) {
    throw new Error(
      'Aucun moteur STT local configuré. Définissez CUTDOCK_STT_URL (ex: http://127.0.0.1:8000/v1/audio/transcriptions) ou CUTDOCK_WHISPER_BIN.',
    );
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cutdock-stt-'));
  const wavPath = path.join(tmpDir, 'audio16k.wav');

  try {
    // Normalise en WAV 16 kHz mono pour compatibilité universelle Whisper
    await execFileAsync(
      FFMPEG_BIN,
      ['-y', '-i', filePath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath],
      { timeout: 60000 },
    );

    if (sttUrl) {
      const buf = await fs.readFile(wavPath);
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(buf)], { type: 'audio/wav' }), 'audio16k.wav');
      form.append('model', process.env.CUTDOCK_STT_MODEL || 'Systran/faster-whisper-small');
      if (language) form.append('language', language);
      form.append('response_format', 'verbose_json');

      const headers: Record<string, string> = {};
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

      const res = await fetch(sttUrl, { method: 'POST', headers, body: form });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Serveur STT (${res.status}) : ${errText || res.statusText}`);
      }

      const json = (await res.json()) as {
        text?: string;
        segments?: Array<{ start?: number; end?: number; text?: string }>;
      };

      const segments = normalizeTranscriptSegments(json.segments ?? [], json.text ?? '');
      return {
        segments,
        fullText: (json.text || segments.map((s) => s.text).join(' ')).trim(),
        engine: 'openai-compatible-http',
      };
    }

    // CLI whisper.cpp (`whisper-cli`) ou openai-whisper (`whisper`)
    const outPrefix = path.join(tmpDir, 'transcript');
    const isWhisperCpp = path.basename(whisperBin!).toLowerCase().includes('whisper-cli') || Boolean(whisperModel && whisperModel.endsWith('.bin'));
    const args = isWhisperCpp
      ? [
          ...(whisperModel ? ['-m', whisperModel] : []),
          '-f', wavPath,
          '-l', language,
          '-oj',
          '-of', outPrefix,
        ]
      : [
          wavPath,
          '--language', language,
          '--model', whisperModel || 'small',
          '--output_format', 'json',
          '--output_dir', tmpDir,
        ];

    await execFileAsync(whisperBin!, args, { timeout: 180000 });

    const jsonCandidate = isWhisperCpp ? `${outPrefix}.json` : path.join(tmpDir, 'audio16k.json');
    const raw = await fs.readFile(jsonCandidate, 'utf8');
    const parsed = JSON.parse(raw) as {
      text?: string;
      segments?: Array<{ start?: number; end?: number; text?: string }>;
      transcription?: Array<{ offsets?: { from?: number; to?: number }; text?: string }>;
    };

    if (Array.isArray(parsed.transcription)) {
      const segments: TranscriptSegment[] = parsed.transcription
        .map((item) => ({
          start: round3((item.offsets?.from ?? 0) / 1000),
          end: round3((item.offsets?.to ?? 0) / 1000),
          text: (item.text ?? '').trim(),
        }))
        .filter((s) => s.text.length > 0 && s.end > s.start);

      return {
        segments,
        fullText: segments.map((s) => s.text).join(' ').trim(),
        engine: 'whisper-cli',
      };
    }

    const segments = normalizeTranscriptSegments(parsed.segments ?? [], parsed.text ?? '');
    return {
      segments,
      fullText: (parsed.text || segments.map((s) => s.text).join(' ')).trim(),
      engine: 'whisper-cli',
    };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

function normalizeTranscriptSegments(
  raw: Array<{ start?: number; end?: number; text?: string }>,
  fallbackText: string,
): TranscriptSegment[] {
  const segments = raw
    .map((s) => ({
      start: round3(Math.max(0, Number(s.start ?? 0))),
      end: round3(Math.max(0.2, Number(s.end ?? 0))),
      text: (s.text ?? '').trim(),
    }))
    .filter((s) => s.text.length > 0 && s.end > s.start);

  if (!segments.length && fallbackText.trim()) {
    segments.push({ start: 0, end: 4, text: fallbackText.trim() });
  }
  return segments;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}