import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import {
  capturePosterDataUrl,
  checkFfmpeg,
  exportProject,
  probeMedia,
  renderPreviewFrame,
} from '../src/engine/ffmpeg.js';
import { MediaAsset, resolvePlacement } from '../src/schema/timeline.js';
import { ProjectStore } from '../src/state/store.js';

const execFileAsync = promisify(execFile);

describe('ProjectStore & Schema', () => {
  it('initialise un projet avec T1, V1 et A1 sans référence Orange', () => {
    const store = new ProjectStore();
    const project = store.getProject();
    assert.equal(project.name, 'Projet CutDock');
    assert.equal(project.ratio, '16:9');
    assert.deepEqual(
      project.tracks.map((t) => `${t.type}:${t.name}`),
      ['text:T1', 'video:V1', 'audio:A1'],
    );
  });

  it('empêche les chevauchements et gère split / duplicate / undo / redo', () => {
    const store = new ProjectStore();
    const { clip: t1 } = store.addTextClip({ content: 'Intro', start: 0, duration: 4 });
    const { clip: t2 } = store.addTextClip({ content: 'Suite', start: 1, duration: 3 });

    // t2 demandé à 1s alors que t1 occupe [0, 4] -> doit être poussé à 4s
    assert.equal(t2.start, 4);
    assert.equal(store.getTotalDuration(), 7);

    // Split t1 à t=2s
    const [left, right] = store.splitClip(t1.id, 2);
    assert.equal(left.out, 2);
    assert.equal(right.start, 2);
    assert.equal(right.out, 4);

    // Undo restaure l'état avant split
    const undone = store.undo();
    assert.equal(undone.ok, true);
    assert.equal(store.getProject().tracks[0].clips.length, 2);

    // Redo réapplique le split
    const redone = store.redo();
    assert.equal(redone.ok, true);
    assert.equal(store.getProject().tracks[0].clips.length, 3);
  });

  it('renvoie des erreurs explicites pour le LLM sur piste verrouillée ou bornes invalides', () => {
    const store = new ProjectStore();
    const { clip, trackId } = store.addTextClip({ content: 'Titre', start: 0, duration: 4 });

    assert.throws(() => store.splitClip(clip.id, 10), /Temps de découpe invalide/);

    store.patchTrack(trackId, { locked: true });
    assert.throws(() => store.deleteClip(clip.id), /verrouillée/);
  });

  it('applique les presets filtres & voix et sauvegarde/recharge le projet', async () => {
    const store = new ProjectStore();
    const asset: MediaAsset = {
      id: 'm1',
      name: 'voix-test',
      kind: 'audio',
      sourcePath: '/tmp/fake.wav',
      url: '/media/m1',
      poster: null,
      duration: 6,
      width: null,
      height: null,
      hasAudio: true,
    };
    store.addMediaAsset(asset);
    const { clip } = store.addMediaClip({ mediaId: 'm1', start: 0 });
    const updated = store.applyVoicePreset(clip.id, 'Podcast');
    assert.equal(updated.volume, 1.1);
    assert.equal(updated.fx.highpass, 80);

    const tmpFile = path.join(os.tmpdir(), `cutdock-test-${Date.now()}.cutdock.json`);
    try {
      await store.saveToFile(tmpFile);
      const reloaded = new ProjectStore();
      await reloaded.loadFromFile(tmpFile);
      assert.equal(reloaded.getProject().library.length, 1);
      assert.equal(reloaded.getTotalDuration(), 6);
    } finally {
      await fs.rm(tmpFile, { force: true }).catch(() => {});
    }
  });

  it('resolvePlacement trouve le créneau libre le plus proche', () => {
    const store = new ProjectStore();
    store.addTextClip({ content: 'A', start: 0, duration: 2 });
    store.addTextClip({ content: 'B', start: 5, duration: 2 });
    const clips = store.getProject().tracks[0].clips;

    // Un clip de 2s demandé à 1.8s devrait se coller juste après A à 2s
    assert.equal(resolvePlacement(clips, null, 1.8, 2), 2);
  });
});

describe('FFmpeg Engine (intégration)', async () => {
  const ff = await checkFfmpeg();

  it('inspecte, extrait une frame vision et exporte un MP4 valide', { skip: !ff.available }, async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cutdock-it-'));
    const srcVideo = path.join(tmpDir, 'sample.mp4');
    const outMp4 = path.join(tmpDir, 'final.mp4');

    try {
      // Génère une vidéo synthétique de 1s (320x240 + son 440Hz)
      await execFileAsync(process.env.FFMPEG_PATH || 'ffmpeg', [
        '-y',
        '-f', 'lavfi', '-i', 'testsrc=duration=1:size=320x240:rate=25',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        srcVideo,
      ]);

      const probe = await probeMedia(srcVideo);
      assert.equal(probe.kind, 'video');
      assert.equal(probe.width, 320);
      assert.equal(probe.height, 240);
      assert.equal(probe.hasAudio, true);
      assert.ok(probe.duration >= 0.9 && probe.duration <= 1.2);

      const poster = await capturePosterDataUrl(srcVideo, 'video');
      assert.ok(poster && poster.startsWith('data:image/jpeg;base64,'));

      const store = new ProjectStore();
      const asset: MediaAsset = {
        id: 'vid1',
        name: 'sample',
        kind: 'video',
        sourcePath: srcVideo,
        url: '/media/vid1',
        poster,
        duration: probe.duration,
        width: probe.width,
        height: probe.height,
        hasAudio: probe.hasAudio,
      };
      store.addMediaAsset(asset);
      const { clip } = store.addMediaClip({ mediaId: 'vid1', start: 0 });
      store.applyFilterPreset(clip.id, 'Cinéma');
      store.addTextClip({ content: 'CutDock CI', start: 0, duration: 1, bg: '#000000cc' });

      const frame = await renderPreviewFrame(store.getProject(), 0.5, 320);
      assert.equal(frame.mimeType, 'image/jpeg');
      assert.ok(frame.data.length > 500);

      const exported = await exportProject({
        project: store.getProject(),
        outputPath: outMp4,
        fps: 25,
      });
      assert.ok(exported.sizeBytes > 1000);

      const outProbe = await probeMedia(outMp4);
      assert.equal(outProbe.kind, 'video');
      assert.equal(outProbe.width, 1920);
      assert.equal(outProbe.height, 1080);
      assert.equal(outProbe.hasAudio, true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });


});