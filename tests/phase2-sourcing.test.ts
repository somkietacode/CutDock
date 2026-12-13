import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { checkFfmpeg } from '../src/engine/ffmpeg.js';
import { scanLocalMedia, searchLocalMedia } from '../src/sourcing/local-index.js';
import {
  clearStockCacheForTest,
  downloadStockAsset,
  fetchStockThumbnail,
  getSourcingCapabilities,
  searchStockMedia,
} from '../src/sourcing/stock.js';

const execFileAsync = promisify(execFile);
const FFMPEG_BIN = process.env.FFMPEG_PATH || 'ffmpeg';

describe('Sourcing Capabilities', () => {
  it('détecte les plateformes sans clé et les clés API optionnelles', () => {
    const prevPexels = process.env.PEXELS_API_KEY;
    const prevPixabay = process.env.PIXABAY_API_KEY;

    try {
      delete process.env.PEXELS_API_KEY;
      delete process.env.PIXABAY_API_KEY;
      const free = getSourcingCapabilities();
      assert.equal(free.openverse.available, true);
      assert.equal(free.wikimedia.available, true);
      assert.equal(free.pexels.available, false);
      assert.equal(free.pixabay.available, false);

      process.env.PEXELS_API_KEY = 'demo-pexels';
      process.env.PIXABAY_API_KEY = 'demo-pixabay';
      const full = getSourcingCapabilities();
      assert.equal(full.pexels.available, true);
      assert.equal(full.pixabay.available, true);
    } finally {
      if (prevPexels === undefined) delete process.env.PEXELS_API_KEY;
      else process.env.PEXELS_API_KEY = prevPexels;
      if (prevPixabay === undefined) delete process.env.PIXABAY_API_KEY;
      else process.env.PIXABAY_API_KEY = prevPixabay;
    }
  });
});

describe('Phase 2 Sourcing (Mock Stock + Local Index FFmpeg)', async () => {
  const ff = await checkFfmpeg();

  it('recherche, prévisualise, télécharge des médias stock et génère CREDITS.txt', { skip: !ff.available }, async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cutdock-stock-'));
    const sampleJpg = path.join(tmpDir, 'sample.jpg');
    const sampleMp4 = path.join(tmpDir, 'wave.mp4');

    const prevOv = process.env.CUTDOCK_OPENVERSE_URL;
    const prevWm = process.env.CUTDOCK_WIKIMEDIA_URL;
    let openverseHits = 0;

    await execFileAsync(FFMPEG_BIN, [
      '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=1', '-frames:v', '1', sampleJpg,
    ]);
    await execFileAsync(FFMPEG_BIN, [
      '-y', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=320x240:rate=25',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', sampleMp4,
    ]);

    const jpgBuf = await fs.readFile(sampleJpg);
    const mp4Buf = await fs.readFile(sampleMp4);

    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (reqUrl.pathname === '/openverse/images/') {
        openverseHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            results: [
              {
                id: 'ov1',
                title: 'Sunset Mountains',
                url: `http://127.0.0.1:${port}/assets/sunset.jpg`,
                thumbnail: `http://127.0.0.1:${port}/assets/thumb.jpg`,
                width: 64,
                height: 64,
                license: 'cc0',
                license_version: '1.0',
                creator: 'Alice',
              },
            ],
          }),
        );
        return;
      }

      if (reqUrl.pathname === '/wikimedia') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            query: {
              pages: {
                '42': {
                  pageid: 42,
                  title: 'File:Ocean_Wave.mp4',
                  imageinfo: [
                    {
                      url: `http://127.0.0.1:${port}/assets/wave.mp4`,
                      thumburl: `http://127.0.0.1:${port}/assets/thumb.jpg`,
                      width: 320,
                      height: 240,
                      duration: 1,
                      extmetadata: {
                        LicenseShortName: { value: 'CC BY 4.0' },
                        Artist: { value: '<b>Bob</b>' },
                      },
                    },
                  ],
                },
              },
            },
          }),
        );
        return;
      }

      if (reqUrl.pathname === '/assets/sunset.jpg' || reqUrl.pathname === '/assets/thumb.jpg') {
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': jpgBuf.length });
        res.end(jpgBuf);
        return;
      }

      if (reqUrl.pathname === '/assets/wave.mp4') {
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': mp4Buf.length });
        res.end(mp4Buf);
        return;
      }

      res.writeHead(404);
      res.end();
    });

    let port = 0;
    try {
      clearStockCacheForTest();
      port = await new Promise<number>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          resolve(typeof addr === 'object' && addr ? addr.port : 0);
        });
      });

      process.env.CUTDOCK_OPENVERSE_URL = `http://127.0.0.1:${port}/openverse`;
      process.env.CUTDOCK_WIKIMEDIA_URL = `http://127.0.0.1:${port}/wikimedia`;

      // 1. Recherche Openverse + vérification cache
      const first = await searchStockMedia({ query: 'sunset', kind: 'image', providers: ['openverse'] });
      assert.equal(first.items.length, 1);
      assert.equal(first.cached, false);
      assert.equal(openverseHits, 1);

      const second = await searchStockMedia({ query: 'sunset', kind: 'image', providers: ['openverse'] });
      assert.equal(second.cached, true);
      assert.equal(openverseHits, 1);

      // 2. Prévisualisation miniature
      const thumb = await fetchStockThumbnail(first.items[0].stockId);
      assert.equal(thumb.mimeType, 'image/jpeg');
      assert.ok(thumb.data.length > 20);

      // 3. Import image Openverse -> CREDITS.txt
      const imgImport = await downloadStockAsset({ stockId: first.items[0].stockId, workspaceDir: tmpDir });
      assert.equal(imgImport.asset.kind, 'image');

      // 4. Recherche & Import vidéo Wikimedia -> CREDITS.txt
      const wm = await searchStockMedia({ query: 'ocean', kind: 'video', providers: ['wikimedia'] });
      assert.equal(wm.items.length, 1);
      assert.equal(wm.items[0].creator, 'Bob');

      const vidImport = await downloadStockAsset({ stockId: wm.items[0].stockId, workspaceDir: tmpDir });
      assert.equal(vidImport.asset.kind, 'video');
      assert.equal(vidImport.asset.width, 320);
      assert.equal(vidImport.asset.height, 240);

      const credits = await fs.readFile(path.join(tmpDir, 'CREDITS.txt'), 'utf8');
      assert.ok(credits.includes('Alice'));
      assert.ok(credits.includes('Bob'));
      assert.ok(credits.includes('CC BY 4.0'));
    } finally {
      clearStockCacheForTest();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (prevOv === undefined) delete process.env.CUTDOCK_OPENVERSE_URL;
      else process.env.CUTDOCK_OPENVERSE_URL = prevOv;
      if (prevWm === undefined) delete process.env.CUTDOCK_WIKIMEDIA_URL;
      else process.env.CUTDOCK_WIKIMEDIA_URL = prevWm;
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('indexe les rushs locaux avec cache incrémental, filtres et sandbox', { skip: !ff.available }, async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cutdock-local-'));
    const rushesDir = path.join(tmpDir, 'rushes');
    const exportsDir = path.join(tmpDir, 'exports');
    await fs.mkdir(rushesDir, { recursive: true });
    await fs.mkdir(exportsDir, { recursive: true });

    const landscapePath = path.join(rushesDir, 'interview-bureau.mp4');
    const portraitPath = path.join(rushesDir, 'story-mobile.mp4');
    const ignoredExportPath = path.join(exportsDir, 'already-exported.mp4');

    try {
      await execFileAsync(FFMPEG_BIN, [
        '-y',
        '-f', 'lavfi', '-i', 'testsrc=duration=1:size=320x180:rate=25',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
        landscapePath,
      ]);
      await execFileAsync(FFMPEG_BIN, [
        '-y',
        '-f', 'lavfi', '-i', 'testsrc=duration=2:size=180x320:rate=25',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        portraitPath,
      ]);
      await fs.copyFile(landscapePath, ignoredExportPath);

      // 1er scan : 2 fichiers indexés (exports/ doit être ignoré)
      const scan1 = await scanLocalMedia({ workspaceDir: tmpDir, allowedDirs: [tmpDir] });
      assert.equal(scan1.totalIndexed, 2);
      assert.equal(scan1.newlyScanned, 2);
      assert.equal(scan1.reusedFromCache, 0);

      // 2e scan : 100% depuis le cache
      const scan2 = await scanLocalMedia({ workspaceDir: tmpDir, allowedDirs: [tmpDir] });
      assert.equal(scan2.newlyScanned, 0);
      assert.equal(scan2.reusedFromCache, 2);

      // Recherche par orientation portrait
      const portraitRes = await searchLocalMedia({
        workspaceDir: tmpDir,
        allowedDirs: [tmpDir],
        orientation: 'portrait',
      });
      assert.equal(portraitRes.totalMatches, 1);
      assert.equal(portraitRes.items[0].name, 'story-mobile');

      // Recherche par audio + mot-clé dossier
      const audioRes = await searchLocalMedia({
        workspaceDir: tmpDir,
        allowedDirs: [tmpDir],
        hasAudio: true,
        query: 'rushes interview',
      });
      assert.equal(audioRes.totalMatches, 1);
      assert.equal(audioRes.items[0].name, 'interview-bureau');

      // Vérification sandbox
      await assert.rejects(
        () => scanLocalMedia({ workspaceDir: tmpDir, allowedDirs: [tmpDir], scanDirs: [os.tmpdir()] }),
        /hors sandbox/,
      );

      // Suppression d'un rush -> pruning automatique
      await fs.rm(portraitPath);
      const scan3 = await scanLocalMedia({ workspaceDir: tmpDir, allowedDirs: [tmpDir] });
      assert.equal(scan3.pruned, 1);
      assert.equal(scan3.totalIndexed, 1);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});