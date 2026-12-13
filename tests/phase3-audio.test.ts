import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import {
  detectSilences,
  generateVoiceoverAsset,
  getAudioAiCapabilities,
  transcribeMedia,
} from '../src/audio/intelligence.js';
import { checkFfmpeg } from '../src/engine/ffmpeg.js';

const execFileAsync = promisify(execFile);

function makeTestWavBuffer(durationSec = 1, sampleRate = 16000): Buffer {
  const numSamples = Math.floor(durationSec * sampleRate);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 10000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

describe('Audio AI Capabilities', () => {
  it('signale correctement les moteurs configurés et non configurés', async () => {
    const prevTts = process.env.CUTDOCK_TTS_URL;
    const prevStt = process.env.CUTDOCK_STT_URL;
    const prevPiper = process.env.CUTDOCK_PIPER_BIN;
    const prevWhisper = process.env.CUTDOCK_WHISPER_BIN;

    try {
      delete process.env.CUTDOCK_TTS_URL;
      delete process.env.CUTDOCK_STT_URL;
      delete process.env.CUTDOCK_PIPER_BIN;
      delete process.env.CUTDOCK_WHISPER_BIN;

      const off = await getAudioAiCapabilities();
      assert.equal(off.silenceDetection.available, true);
      assert.equal(off.tts.available, false);
      assert.equal(off.stt.available, false);

      process.env.CUTDOCK_TTS_URL = 'http://127.0.0.1:8880/v1/audio/speech';
      process.env.CUTDOCK_STT_URL = 'http://127.0.0.1:8000/v1/audio/transcriptions';

      const on = await getAudioAiCapabilities();
      assert.equal(on.tts.available, true);
      assert.equal(on.tts.engine, 'openai-compatible-http');
      assert.equal(on.stt.available, true);
      assert.equal(on.stt.engine, 'openai-compatible-http');
    } finally {
      if (prevTts === undefined) delete process.env.CUTDOCK_TTS_URL;
      else process.env.CUTDOCK_TTS_URL = prevTts;
      if (prevStt === undefined) delete process.env.CUTDOCK_STT_URL;
      else process.env.CUTDOCK_STT_URL = prevStt;
      if (prevPiper === undefined) delete process.env.CUTDOCK_PIPER_BIN;
      else process.env.CUTDOCK_PIPER_BIN = prevPiper;
      if (prevWhisper === undefined) delete process.env.CUTDOCK_WHISPER_BIN;
      else process.env.CUTDOCK_WHISPER_BIN = prevWhisper;
    }
  });
});

describe('Phase 3 Audio Engine (intégration FFmpeg + Mock TTS/STT)', async () => {
  const ff = await checkFfmpeg();

  it('détecte un silence central et découpe en 2 segments parlés', { skip: !ff.available }, async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cutdock-sil-'));
    const wavPath = path.join(tmpDir, 'speech-silence.wav');

    try {
      await execFileAsync(process.env.FFMPEG_PATH || 'ffmpeg', [
        '-y',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=1',
        '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono:d=1',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=1',
        '-filter_complex', '[0:a][1:a][2:a]concat=n=3:v=0:a=1[out]',
        '-map', '[out]',
        wavPath,
      ]);

      const res = await detectSilences({
        filePath: wavPath,
        noiseDb: -35,
        minSilenceSec: 0.4,
        minSpeechSec: 0.3,
        paddingSec: 0.05,
      });

      assert.ok(res.duration >= 2.8 && res.duration <= 3.2);
      assert.equal(res.silences.length, 1);
      assert.ok(res.silences[0].start >= 0.9 && res.silences[0].end <= 2.1);
      assert.equal(res.speechSegments.length, 2);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('génère une voix off TTS et transcrit ses segments STT', { skip: !ff.available }, async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cutdock-tts-'));
    const prevTts = process.env.CUTDOCK_TTS_URL;
    const prevStt = process.env.CUTDOCK_STT_URL;

    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/audio/speech') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { input?: string };
          assert.equal(payload.input, 'Bonjour CutDock');
          const wav = makeTestWavBuffer(1.0);
          res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': wav.length });
          res.end(wav);
        });
        return;
      }

      if (req.method === 'POST' && req.url === '/v1/audio/transcriptions') {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              text: 'Bonjour CutDock',
              segments: [{ start: 0, end: 0.95, text: 'Bonjour CutDock' }],
            }),
          );
        });
        return;
      }

      res.writeHead(404);
      res.end();
    });

    try {
      const port = await new Promise<number>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          resolve(typeof addr === 'object' && addr ? addr.port : 0);
        });
      });

      process.env.CUTDOCK_TTS_URL = `http://127.0.0.1:${port}/v1/audio/speech`;
      process.env.CUTDOCK_STT_URL = `http://127.0.0.1:${port}/v1/audio/transcriptions`;

      const { asset, engine } = await generateVoiceoverAsset({
        text: 'Bonjour CutDock',
        workspaceDir: tmpDir,
        voice: 'ff_siwis',
      });

      assert.equal(engine, 'openai-compatible-http');
      assert.equal(asset.kind, 'audio');
      assert.ok(asset.duration >= 0.9 && asset.duration <= 1.1);

      const stt = await transcribeMedia({ filePath: asset.sourcePath, language: 'fr' });
      assert.equal(stt.engine, 'openai-compatible-http');
      assert.equal(stt.fullText, 'Bonjour CutDock');
      assert.equal(stt.segments.length, 1);
      assert.equal(stt.segments[0].text, 'Bonjour CutDock');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (prevTts === undefined) delete process.env.CUTDOCK_TTS_URL;
      else process.env.CUTDOCK_TTS_URL = prevTts;
      if (prevStt === undefined) delete process.env.CUTDOCK_STT_URL;
      else process.env.CUTDOCK_STT_URL = prevStt;
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});