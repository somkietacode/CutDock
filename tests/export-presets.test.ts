import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { checkFfmpeg, exportProject } from '../src/engine/ffmpeg.js';
import {
  EXPORT_PRESETS,
  EXPORT_PROFILE_NAMES,
  MAX_EXPORT_DIMENSION,
  MIN_EXPORT_DIMENSION,
  isExportProfileName,
  resolveExportProfile,
} from '../src/engine/presets.js';
import { cancelJob, drainExportQueue, enqueueExport, getJobs } from '../src/engine/queue.js';
import { Project } from '../src/schema/timeline.js';
import { ProjectStore } from '../src/state/store.js';

const execFileAsync = promisify(execFile);

/** Timeline minimale : 1 image 3s+2s (ratio 9:16) pour tester les exports. */
function makeTimeline(timeoutSec = 3, imagePath = path.join(os.tmpdir(), 'cutdock-test-slide.png')): Project {
  const store = new ProjectStore();
  store.getProject().ratio = '9:16';
  store.addMediaAsset({
    id: 'img1',
    name: 'slide.png',
    kind: 'image',
    sourcePath: imagePath,
    url: 'file://slide.png',
    poster: null,
    duration: Math.max(60, timeoutSec),
    width: 1080,
    height: 1920,
    hasAudio: false,
  });
  store.addMediaClip({ mediaId: 'img1', start: 0, in: 0, out: timeoutSec });
  return store.getProject();
}

describe('resolveExportProfile', () => {
  it('expose les 5 profils attendus avec une géométrie cohérente', () => {
    assert.deepEqual([...EXPORT_PROFILE_NAMES], ['tiktok', 'reels', 'shorts', 'youtube', 'master']);
    for (const name of EXPORT_PROFILE_NAMES) {
      const profile = EXPORT_PRESETS[name];
      assert.equal(profile.width % 2, 0);
      assert.equal(profile.height % 2, 0);
      assert.ok(profile.codecArgs.length > 0);
      assert.ok(profile.codecArgs.includes('libx264'));
    }
    assert.deepEqual([EXPORT_PRESETS.tiktok.width, EXPORT_PRESETS.tiktok.height], [1080, 1920]);
    assert.deepEqual([EXPORT_PRESETS.reels.width, EXPORT_PRESETS.reels.height], [1080, 1920]);
    assert.deepEqual([EXPORT_PRESETS.shorts.width, EXPORT_PRESETS.shorts.height], [1080, 1920]);
    assert.deepEqual([EXPORT_PRESETS.youtube.width, EXPORT_PRESETS.youtube.height], [1920, 1080]);
    assert.deepEqual([EXPORT_PRESETS.master.width, EXPORT_PRESETS.master.height], [2160, 3840]);
  });

  it('retourne une copie non customisée par défaut', () => {
    const resolved = resolveExportProfile('tiktok');
    assert.equal(resolved.customized, false);
    assert.equal(resolved.width, 1080);
    assert.equal(resolved.height, 1920);
    assert.deepEqual(resolved.codecArgs, EXPORT_PRESETS.tiktok.codecArgs);
  });

  it('accepte les résolutions custom 1080x1920 et 2160x3840', () => {
    const fhd = resolveExportProfile('youtube', { width: 1080, height: 1920 });
    assert.equal(fhd.customized, true);
    assert.equal(fhd.width, 1080);
    assert.equal(fhd.height, 1920);

    const uhd = resolveExportProfile('youtube', { width: 2160, height: 3840 });
    assert.equal(uhd.customized, true);
    assert.deepEqual([uhd.width, uhd.height], [2160, 3840]);
  });

  it('recompile les codecArgs quand le débit est overridé', () => {
    const resolved = resolveExportProfile('youtube', { videoBitrateKbps: 4000, audioBitrateKbps: 128 });
    assert.ok(resolved.codecArgs.includes('-b:v'));
    assert.ok(resolved.codecArgs.includes('4000k'));
    assert.ok(resolved.codecArgs.includes('128k'));
    assert.ok(resolved.audioOnlyCodecArgs.includes('128k'));
  });

  it('rejette impairs, non-entiers et hors bornes 240..4320', () => {
    assert.equal(MIN_EXPORT_DIMENSION, 240);
    assert.equal(MAX_EXPORT_DIMENSION, 4320);
    assert.throws(() => resolveExportProfile('tiktok', { width: 1081 }), /pair/);
    assert.throws(() => resolveExportProfile('tiktok', { height: 1919.5 }), /entier/);
    assert.throws(() => resolveExportProfile('tiktok', { width: 200 }), /bornes/);
    assert.throws(() => resolveExportProfile('tiktok', { height: 5000 }), /bornes/);
    assert.throws(() => resolveExportProfile('tiktok', { fps: 0 }), /fps/);
    assert.throws(() => resolveExportProfile('tiktok', { videoBitrateKbps: -1 }), /videoBitrateKbps/);
  });

  it('rejette un profil inconnu et expose le prédicat de typage', () => {
    assert.throws(() => resolveExportProfile('myspace'), /inconnu/);
    assert.equal(isExportProfileName('shorts'), true);
    assert.equal(isExportProfileName('myspace'), false);
  });
});

describe('exportProject — validations optionnelles', () => {
  it('valide la plage et la résolution avant de lancer ffmpeg', async () => {
    const project = makeTimeline(6);
    await assert.rejects(
      exportProject({ project, outputPath: path.join(os.tmpdir(), 'x.mp4'), range: { start: 4, end: 2 } }),
      /Plage d’export invalide/,
    );
    await assert.rejects(
      exportProject({ project, outputPath: path.join(os.tmpdir(), 'x.mp4'), width: 1081, height: 1920 }),
      /entier pair/,
    );
    await assert.rejects(
      exportProject({ project, outputPath: path.join(os.tmpdir(), 'x.mp4'), audioOnly: true }),
      /non supportée/,
    );
    await assert.rejects(
      exportProject({ project, outputPath: path.join(os.tmpdir(), 'x.mp4'), profile: 'myspace' }),
      /inconnu/,
    );
  });
});

describe('queue d’exports', () => {
  async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > timeoutMs) throw new Error('Timeout attente file');
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  it('exécute séquentiellement et propage la progression', async () => {
    const order: string[] = [];
    let active = 0;
    let maxActive = 0;

    const run = async (opts: { outputPath: string; onProgress?: (p: number) => void }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(path.basename(opts.outputPath));
      opts.onProgress?.(0.5);
      await new Promise((r) => setTimeout(r, 20));
      active -= 1;
      return { outputPath: opts.outputPath, duration: 1, sizeBytes: 42 };
    };

    const updates: number[] = [];
    const a = enqueueExport({
      outputPath: path.join(os.tmpdir(), 'q-a.mp4'),
      run,
      options: { project: makeTimeline(2) },
      onProgress: (p) => updates.push(p),
    });
    const b = enqueueExport({
      outputPath: path.join(os.tmpdir(), 'q-b.mp4'),
      run,
      options: { project: makeTimeline(2) },
    });

    assert.ok(a.status === 'queued' || a.status === 'running');
    await drainExportQueue();

    const byId = new Map(getJobs().map((j) => [j.id, j]));
    assert.equal(byId.get(a.id)?.status, 'succeeded');
    assert.equal(byId.get(b.id)?.status, 'succeeded');
    assert.equal(byId.get(a.id)?.progress, 1);
    assert.equal(byId.get(a.id)?.sizeBytes, 42);
    assert.equal(maxActive, 1, 'un seul export actif à la fois');
    assert.deepEqual(order, ['q-a.mp4', 'q-b.mp4']);
    assert.ok(updates.length > 0 && updates.every((p) => p <= 0.95));
  });

  it('retry une fois puis marque le job en échec', async () => {
    let calls = 0;
    const run = async (opts: { outputPath: string }) => {
      calls += 1;
      throw new Error(`boom ${calls}`);
    };
    const job = enqueueExport({ outputPath: path.join(os.tmpdir(), 'q-fail.mp4'), run, options: { project: makeTimeline(2) } });
    await drainExportQueue();
    const final = getJobs().find((j) => j.id === job.id)!;
    assert.equal(calls, 2);
    assert.equal(final.attempts, 2);
    assert.equal(final.status, 'failed');
    assert.match(final.error ?? '', /boom 2/);
  });

  it('récupère après un échec unique (retry réussi)', async () => {
    let calls = 0;
    const run = async (opts: { outputPath: string }) => {
      calls += 1;
      if (calls === 1) throw new Error('transitoire');
      return { outputPath: opts.outputPath, duration: 2, sizeBytes: 7 };
    };
    const job = enqueueExport({ outputPath: path.join(os.tmpdir(), 'q-retry.mp4'), run, options: { project: makeTimeline(2) } });
    await drainExportQueue();
    const final = getJobs().find((j) => j.id === job.id)!;
    assert.equal(final.status, 'succeeded');
    assert.equal(final.attempts, 2);
    assert.equal(final.error, null);
  });

  it('annule un job en attente et un job en cours', async () => {
    const pendingJob = enqueueExport({
      outputPath: path.join(os.tmpdir(), 'q-cancel-queued.mp4'),
      run: async (opts) => ({ outputPath: opts.outputPath, duration: 1, sizeBytes: 1 }),
      options: { project: makeTimeline(2) },
    });

    let runningStarted = false;
    const runningJob = enqueueExport({
      outputPath: path.join(os.tmpdir(), 'q-cancel-running.mp4'),
      run: (opts) =>
        new Promise((resolve, reject) => {
          runningStarted = true;
          const id = setInterval(() => {
            if (opts.signal?.aborted) {
              clearInterval(id);
              reject(new Error('annulé'));
            }
          }, 5);
          setTimeout(() => {
            clearInterval(id);
            resolve({ outputPath: opts.outputPath, duration: 1, sizeBytes: 1 });
          }, 5000);
        }),
      options: { project: makeTimeline(2) },
    });

    const third = enqueueExport({
      outputPath: path.join(os.tmpdir(), 'q-cancel-waiting.mp4'),
      run: async (opts) => ({ outputPath: opts.outputPath, duration: 1, sizeBytes: 1 }),
      options: { project: makeTimeline(2) },
    });

    // runningJob démarre aussitôt ; pendingJob et third attendent leur tour.
    assert.equal(cancelJob(pendingJob.id), true);
    await waitFor(() => runningStarted);
    assert.equal(cancelJob(runningJob.id), true);
    await drainExportQueue();

    const jobs = new Map(getJobs().map((j) => [j.id, j]));
    assert.equal(jobs.get(runningJob.id)?.status, 'canceled');
    assert.equal(jobs.get(pendingJob.id)?.status, 'canceled');
    assert.equal(jobs.get(third.id)?.status, 'succeeded');
    assert.equal(cancelJob('inexistant'), false);
  });
});

describe('export pro — intégration ffmpeg', () => {
  let ffmpegOk = false;
  let tmpDir = '';
  let imagePath = '';

  before(async () => {
    ffmpegOk = (await checkFfmpeg()).available;
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cutdock-export-'));
    imagePath = path.join(tmpDir, 'slide.png');
    if (ffmpegOk) {
      // Source réelle (1080x1920) : ffmpeg a besoin d'un fichier lisible.
      await execFileAsync('ffmpeg', [
        '-y', '-f', 'lavfi', '-i', 'color=c=0x223344:s=1080x1920', '-frames:v', '1', imagePath,
      ]);
    }
  });

  after(async () => {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('exporte avec profil tiktok + plage (trim) + résolution explicite', async (t) => {
    if (!ffmpegOk) return t.skip('ffmpeg indisponible');
    const output = path.join(tmpDir, 'tiktok-trim.mp4');
    const result = await exportProject({
      project: makeTimeline(4, imagePath),
      outputPath: output,
      profile: 'tiktok',
      range: { start: 1, end: 3 },
    });
    assert.equal(result.outputPath, output);
    assert.ok(result.sizeBytes > 0);
    assert.ok(Math.abs(result.duration - 2) < 0.01);

    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'quiet', '-print_format', 'json', '-show_streams', '-show_format', output,
    ]);
    const info = JSON.parse(stdout) as { streams: Array<{ codec_type: string; width?: number; height?: number }>; format: { duration: string } };
    const video = info.streams.find((s) => s.codec_type === 'video');
    assert.equal(video?.width, 1080);
    assert.equal(video?.height, 1920);
    assert.ok(Math.abs(Number(info.format.duration) - 2) < 0.2);
  });

  it('exporte un master 2160x3840 et rejette la limite Reels', async (t) => {
    if (!ffmpegOk) return t.skip('ffmpeg indisponible');
    const output = path.join(tmpDir, 'master.mp4');
    const result = await exportProject({ project: makeTimeline(2, imagePath), outputPath: output, profile: 'master' });
    assert.ok(result.sizeBytes > 0);

    await assert.rejects(
      exportProject({ project: makeTimeline(120), outputPath: path.join(tmpDir, 'reels.mp4'), profile: 'reels' }),
      /limite du profil reels/,
    );
  });

  it('exporte en audio seul (m4a) et refuse une timeline sans audio', async (t) => {
    if (!ffmpegOk) return t.skip('ffmpeg indisponible');
    await assert.rejects(
      exportProject({ project: makeTimeline(2, imagePath), outputPath: path.join(tmpDir, 'no-audio.m4a'), audioOnly: true }),
      /aucune piste audio/,
    );

    const wavPath = path.join(tmpDir, 'tone.wav');
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3', wavPath,
    ]);
    const store = new ProjectStore();
    store.addMediaAsset({
      id: 'aud1', name: 'tone.wav', kind: 'audio', sourcePath: wavPath, url: 'file://tone.wav',
      poster: null, duration: 3, width: null, height: null, hasAudio: true,
    });
    store.addMediaClip({ mediaId: 'aud1', start: 0, in: 0, out: 2 });

    const m4a = path.join(tmpDir, 'voice.m4a');
    const result = await exportProject({ project: store.getProject(), outputPath: m4a, audioOnly: true, range: { start: 0, end: 1.5 } });
    assert.ok(result.sizeBytes > 0);

    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'quiet', '-print_format', 'json', '-show_streams', m4a,
    ]);
    const info = JSON.parse(stdout) as { streams: Array<{ codec_type: string }> };
    assert.equal(info.streams.length, 1);
    assert.equal(info.streams[0]?.codec_type, 'audio');
  });
});
