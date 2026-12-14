import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkFfmpeg, compileFfmpegArgs, renderPreviewFrame } from '../src/engine/ffmpeg.js';
import { DEFAULT_FILTERS, DEFAULT_FX, DEFAULT_MOTION, DEFAULT_TEXT, Project } from '../src/schema/timeline.js';

const log = (...parts: unknown[]) => console.log('[PROBE]', ...parts);

async function main(): Promise<void> {
  const ff = await checkFfmpeg();
  log('ffmpeg', JSON.stringify(ff));
  log('node', process.version, 'platform', process.platform, 'cwd', process.cwd());

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-'));
  const slide = path.join(tmp, 'slide.png');
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=320x240', '-frames:v', '1', slide]);

  const base = {
    mediaId: null, name: 'T', sourcePath: null, url: null, poster: null, srcDuration: 3600,
    start: 0, in: 0, out: 6, volume: 1, fadeIn: 0, fadeOut: 0, opacity: 1, scale: 1, x: 0, y: 0,
    muted: false, enable_audio: true,
    filters: { ...DEFAULT_FILTERS }, fx: { ...DEFAULT_FX }, motion: { ...DEFAULT_MOTION },
  };
  const asset = { id: 'm', name: 'slide', kind: 'image' as const, sourcePath: slide, url: '/m', poster: null, duration: 60, width: 320, height: 240, hasAudio: false };
  const textClip = { ...base, id: 't', kind: 'text' as const, text: { ...DEFAULT_TEXT, content: 'MILIEU', color: '#ffffff', pos: 'top' as const } };
  const imageClip = { ...base, id: 'i', kind: 'image' as const, mediaId: 'm', sourcePath: slide, text: { ...DEFAULT_TEXT, content: '' } };
  const project: Project = {
    version: 1, name: 'probe', ratio: '4:3', library: [asset],
    tracks: [
      { id: 'T1', type: 'text', name: 'T1', muted: false, hidden: false, locked: false, volume: 1, clips: [textClip] },
      { id: 'V1', type: 'video', name: 'V1', muted: false, hidden: false, locked: false, volume: 1, clips: [imageClip] },
    ],
  };

  const graph = compileFfmpegArgs(project, { width: 320, height: 240, fps: 25, includeAudio: false });
  log('GRAPH_LEN', graph.filterComplex.length);
  log('GRAPH', graph.filterComplex);
  log('INPUTS', JSON.stringify(graph.inputArgs));

  try {
    const frame = await renderPreviewFrame(project, 5.5, 320);
    const buf = Buffer.from(frame.data, 'base64');
    fs.writeFileSync(path.join(tmp, 'frame.jpg'), buf);
    log('PREVIEW_BYTES', buf.length);
    const raw = path.join(tmp, 'frame.rgb');
    execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', path.join(tmp, 'frame.jpg'), '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw]);
    const px = fs.readFileSync(raw);
    let light = 0; let white = 0; let red = 0; const colors = new Set<string>();
    for (let i = 0; i + 2 < px.length; i += 3) {
      const r = px[i], g = px[i + 1], b = px[i + 2];
      if (r > 170 && g > 150 && b > 150) white++;
      if (r > 200 && g > 110 && b > 110) light++;
      if (r > 100 && g < 80 && b < 80) red++;
      if (colors.size < 512) colors.add(`${r >> 2},${g >> 2},${b >> 2}`);
    }
    const total = Math.floor(px.length / 3);
    log('PIXELS total', total, 'white', white, 'nearWhite', light, 'red', red, 'distinctColors', colors.size);
  } catch (err) {
    log('PREVIEW_ERROR', err instanceof Error ? err.message : String(err));
  }

  const customPath = path.join(tmp, 'custom-font.ttf');
  fs.writeFileSync(customPath, Buffer.alloc(4096, 1));
  const st = fs.statSync(customPath);
  log('DIAG file isFile', st.isFile(), 'size', st.size, 'ext', path.extname(customPath), 'extLower', path.extname(customPath).toLowerCase(), 'inSet', ['.ttf', '.otf', '.ttc'].includes(path.extname(customPath).toLowerCase()));
  log('DIAG FONT_EXTENSIONS visible immédiatement ?', (await import('../src/graphics/fonts.js')).resolveFont({ family: customPath }) ?? 'undefined');
  process.env.CUTDOCK_FONT_FILE = customPath;
  log('DIAG env after set', process.env.CUTDOCK_FONT_FILE);

  const custom = path.join(tmp, 'custom-font.ttf');
  fs.writeFileSync(custom, Buffer.alloc(4096, 1));
  process.env.CUTDOCK_FONT_FILE = custom;
  try {
    const withOverride = compileFfmpegArgs(project, { width: 320, height: 240, fps: 25, includeAudio: false });
    const idx = withOverride.filterComplex.indexOf('fontfile=');
    log('OVERRIDE_NODE', idx >= 0 ? withOverride.filterComplex.slice(idx, idx + 90) : 'AUCUN fontfile');
    log('OVERRIDE_EXPECTED', custom);
    log('DBG isExec', JSON.stringify({ exists: fs.existsSync(custom), isFile: fs.statSync(custom).isFile(), resolved: path.resolve(custom) }));
    const sp2 = await import('../src/schema/timeline.js');
    log('DBG fontFamily', JSON.stringify(textClip.text.fontFamily), 'weight', textClip.text.fontWeight, 'italic', textClip.text.italic);
    log('DBG env', process.env.CUTDOCK_FONT_FILE);
    log('DBG ffmpeg module id', (await import('../src/engine/ffmpeg.js')).compileFfmpegArgs.toString().includes('CUTDOCK_FONT_FILE') ? 'corrige' : 'ANCIENNE VERSION');

    assert.ok(withOverride.filterComplex.includes('custom-font'), 'override absent du graphe');
  } catch (err) {
    log('OVERRIDE_ERROR', err instanceof Error ? err.message : String(err));
  }
  delete process.env.CUTDOCK_FONT_FILE;
  fs.rmSync(tmp, { recursive: true, force: true });
  log('DONE');
}

main().catch((err) => { log('FATAL', err instanceof Error ? err.stack : String(err)); process.exit(1); });
