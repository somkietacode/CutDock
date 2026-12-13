import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { checkFfmpeg } from '../src/engine/ffmpeg.js';
import { calibrateToTarget, energySegments, measureLevels } from '../src/audio/levels.js';
import {
  DEFAULT_CONCURRENCY,
  detectTtsEngine,
  generateNarration,
} from '../src/audio/narration.js';

const execFileAsync = promisify(execFile);
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';

function makeWavBuffer(durationSec: number, sampleRate = 16000, freq = 440, amplitude = 10000): Buffer {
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
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * amplitude), 44 + i * 2);
  }
  return buf;
}

async function withEnv<T>(patch: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const k of Object.keys(patch)) prev[k] = process.env[k];
  try {
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('detectTtsEngine()', () => {
  it('retourne "none" quand rien n’est configuré', async () => {
    await withEnv(
      { CUTDOCK_TTS_URL: undefined, CUTDOCK_PIPER_BIN: undefined, CUTDOCK_PIPER_MODEL: undefined },
      async () => {
        const det = detectTtsEngine();
        assert.equal(det.engine, 'none');
        assert.equal(det.available, false);
        assert.ok(det.hint.length > 0);
        assert.equal(det.endpointOrBin, null);
      },
    );
  });

  it('retourne "kokoro" quand CUTDOCK_TTS_URL est défini', async () => {
    await withEnv({ CUTDOCK_TTS_URL: 'http://127.0.0.1:8880/v1/audio/speech' }, async () => {
      const det = detectTtsEngine();
      assert.equal(det.engine, 'kokoro');
      assert.equal(det.available, true);
      assert.equal(det.endpointOrBin, 'http://127.0.0.1:8880/v1/audio/speech');
    });
  });

  it('retourne "piper" quand le bin + model sont définis', async () => {
    await withEnv(
      {
        CUTDOCK_TTS_URL: undefined,
        CUTDOCK_PIPER_BIN: 'piper',
        CUTDOCK_PIPER_MODEL: 'fr_FR-upmc-medium.onnx',
      },
      async () => {
        const det = detectTtsEngine();
        assert.equal(det.engine, 'piper');
        assert.equal(det.available, true);
        assert.equal(det.endpointOrBin, 'piper');
      },
    );
  });
});

describe('generateNarration() — préconditions', () => {
  it('lève une erreur explicite quand aucun moteur TTS n’est configuré', async () => {
    await withEnv(
      { CUTDOCK_TTS_URL: undefined, CUTDOCK_PIPER_BIN: undefined, CUTDOCK_PIPER_MODEL: undefined },
      async () => {
        await assert.rejects(
          () => generateNarration({ segments: [{ id: 'a', text: 'hello' }], outDir: os.tmpdir() }),
          /Aucun moteur TTS/i,
        );
      },
    );
  });

  it('rejette les ids dupliqués et les textes vides', async () => {
    await withEnv({ CUTDOCK_TTS_URL: 'http://127.0.0.1:1/v1/audio/speech' }, async () => {
      await assert.rejects(
        () =>
          generateNarration({
            segments: [
              { id: 'a', text: 'x' },
              { id: 'a', text: 'y' },
            ],
            outDir: os.tmpdir(),
          }),
        /dupliqué/i,
      );
      await assert.rejects(
        () => generateNarration({ segments: [{ id: 'b', text: '  ' }], outDir: os.tmpdir() }),
        /texte du segment/i,
      );
    });
  });
});

describe('Levels (FFmpeg)', async () => {
  const ff = await checkFfmpeg();

  it('measureLevels() détecte RMS / pic / LUFS d’une sinusoïde', { skip: !ff.available }, async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cutdock-lvl-'));
    const file = path.join(dir, 'sine.wav');
    try {
      await fs.writeFile(file, makeWavBuffer(1.5, 16000, 440, 10000));
      const levels = await measureLevels(file);
      assert.ok(levels.rmsDb < -4 && levels.rmsDb > -16, `rmsDb inattendu : ${levels.rmsDb}`);
      assert.ok(levels.peakDb < -3 && levels.peakDb > -15, `peakDb inattendu : ${levels.peakDb}`);
      assert.ok(levels.lufsApprox < 0, `lufsApprox inattendu : ${levels.lufsApprox}`);
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('measureLevels() échoue proprement sur fichier introuvable', { skip: !ff.available }, async () => {
    await assert.rejects(() => measureLevels(path.join(os.tmpdir(), 'nope-xyz.wav')), /introuvable/i);
  });

  it('calibrateToTarget() rapproche la loudness de la cible sans clipper', { skip: !ff.available }, async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cutdock-cal-'));
    const src = path.join(dir, 'src.wav');
    const out = path.join(dir, 'out.wav');
    try {
      await fs.writeFile(src, makeWavBuffer(2, 16000, 440, 2000)); // très faible
      const res = await calibrateToTarget(src, -16, out);
      assert.equal(res.filePath, out);
      assert.ok(res.gainDb > 0);
      assert.ok(res.after.lufsApprox > res.before.lufsApprox);
      assert.ok(res.after.peakDb <= -1, `peak trop haut : ${res.after.peakDb}`);
      assert.ok(Math.abs(res.after.lufsApprox - res.before.lufsApprox - res.gainDb) < 6);
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('energySegments() retrouve 2 zones actives séparées par du silence', { skip: !ff.available }, async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cutdock-seg-'));
    const file = path.join(dir, 'energy.wav');
    try {
      await execFileAsync(FFMPEG, [
        '-y', '-hide_banner', '-nostats',
        '-f', 'lavfi', '-i', 'sine=frequency=600:sample_rate=16000:duration=0.4',
        '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono:d=0.5',
        '-f', 'lavfi', '-i', 'sine=frequency=600:sample_rate=16000:duration=0.4',
        '-filter_complex', '[0:a][1:a][2:a]concat=n=3:v=0:a=1[out]',
        '-map', '[out]',
        file,
      ]);

      const segs = await energySegments(file, { windowMs: 10, thresholdDb: -45 });
      assert.ok(segs.length >= 2, `segments trouvés : ${JSON.stringify(segs)}`);
      const first = segs[0];
      const last = segs[segs.length - 1];
      assert.ok(first.start < 0.15, `début segment 1 : ${first.start}`);
      assert.ok(first.end > 0.3 && first.end < 0.55, `fin segment 1 : ${first.end}`);
      assert.ok(last.start > 0.5, `début dernier segment : ${last.start}`);
      assert.ok(last.end > 1.1, `fin dernier segment : ${last.end}`);
      for (const s of segs) {
        assert.ok(s.end > s.start);
        assert.ok(s.rmsDb > -45);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('energySegments() valide ses paramètres', { skip: !ff.available }, async () => {
    await assert.rejects(() => energySegments('x.wav', { windowMs: 0 }), /windowMs/i);
    await assert.rejects(() => energySegments('x.wav', { thresholdDb: 5 }), /thresholdDb/i);
  });
});

describe('generateNarration() — intégration mock Kokoro + FFmpeg', async () => {
  const ff = await checkFfmpeg();

  it(
    'synthétise N segments en parallèle borné, préserve l’ordre et progresse',
    { skip: !ff.available },
    async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cutdock-narr-'));
      let inFlight = 0;
      let maxInFlight = 0;
      const receivedBodies: string[] = [];

      const server = http.createServer((req, res) => {
        if (req.method !== 'POST' || req.url !== '/v1/audio/speech') {
          res.writeHead(404);
          res.end();
          return;
        }
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          receivedBodies.push(Buffer.concat(chunks).toString('utf8'));
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          setTimeout(() => {
            inFlight -= 1;
            const wav = makeWavBuffer(0.6);
            res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': wav.length });
            res.end(wav);
          }, 60);
        });
      });

      try {
        const port = await new Promise<number>((resolve) => {
          server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve(typeof addr === 'object' && addr ? addr.port : 0);
          });
        });

        await withEnv(
          { CUTDOCK_TTS_URL: `http://127.0.0.1:${port}/v1/audio/speech`, CUTDOCK_TTS_MODEL: 'kokoro' },
          async () => {
            const progress: { id: string; completed: number; ok: boolean }[] = [];
            const results = await generateNarration({
              segments: [
                { id: 'intro', text: 'Bonjour CutDock', subtitle: 'Bonjour CutDock' },
                { id: 'middle', text: 'Deuxième partie', subtitle: 'Deuxième partie' },
                { id: 'outro', text: 'À bientôt' },
                { id: 'bonus', text: 'Segment bonus' },
                { id: 'final', text: 'Fin de narration' },
              ],
              outDir: dir,
              voice: 'ff_siwis',
              targetLufs: -16,
              retries: 1,
              onProgress: (p) => progress.push({ id: p.id, completed: p.completed, ok: p.ok }),
            });

            assert.equal(results.length, 5);
            assert.deepEqual(
              results.map((r) => r.id),
              ['intro', 'middle', 'outro', 'bonus', 'final'],
            );
            for (const r of results) {
              assert.ok(r.duration > 0.3, `durée ${r.id} : ${r.duration}`);
              const st = await fs.stat(r.filePath);
              assert.ok(st.size > 100);
            }
            assert.equal(results[0].subtitle, 'Bonjour CutDock');
            assert.equal(results[2].subtitle, null);
            assert.ok(progress.length === 5 && progress.every((p) => p.ok));
            assert.equal(progress[4].completed, 5);
            assert.ok(maxInFlight <= DEFAULT_CONCURRENCY, `concurrence dépassée : ${maxInFlight}`);
            assert.ok(maxInFlight > 1, `exécution non parallèle : ${maxInFlight}`);
            assert.equal(receivedBodies.length, 5);
            assert.ok(receivedBodies.every((b) => JSON.parse(b).response_format === 'wav'));
          },
        );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );

  it('retente après un échec transitoire puis réussit', { skip: !ff.available }, async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cutdock-retry-'));
    let calls = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        calls += 1;
        if (calls === 1) {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('boom');
          return;
        }
        const wav = makeWavBuffer(0.5);
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': wav.length });
        res.end(wav);
      });
    });

    try {
      const port = await new Promise<number>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          resolve(typeof addr === 'object' && addr ? addr.port : 0);
        });
      });

      await withEnv({ CUTDOCK_TTS_URL: `http://127.0.0.1:${port}/v1/audio/speech` }, async () => {
        const results = await generateNarration({
          segments: [{ id: 's1', text: 'Test retry' }],
          outDir: dir,
          retries: 2,
        });
        assert.equal(results.length, 1);
        assert.equal(calls, 2);
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('échoue après épuisement des retries et n’appelle pas onProgress(ok)', { skip: !ff.available }, async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cutdock-fail-'));
    let calls = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        calls += 1;
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('down');
      });
    });

    try {
      const port = await new Promise<number>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          resolve(typeof addr === 'object' && addr ? addr.port : 0);
        });
      });

      await withEnv({ CUTDOCK_TTS_URL: `http://127.0.0.1:${port}/v1/audio/speech` }, async () => {
        const progress: { ok: boolean }[] = [];
        await assert.rejects(
          () =>
            generateNarration({
              segments: [{ id: 'x', text: 'Fail' }],
              outDir: dir,
              retries: 1,
              onProgress: (p) => progress.push({ ok: p.ok }),
            }),
          /1\/1 segment/i,
        );
        assert.equal(calls, 2); // 1 tentative + 1 retry
        assert.equal(progress.length, 1);
        assert.equal(progress[0].ok, false);
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
