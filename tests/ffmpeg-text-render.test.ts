/**
 * Sprint BUGFIX-0.2.1 — Non-régression rendu des textes drawtext (phase RED)
 *
 * BUG-03 : `drawtext` sans `fontfile` -> filtre silencieusement inopérant.
 *
 * Contrat attendu :
 *  - `compileFfmpegArgs` / `buildDrawtextFilter` produisent `fontfile=<chemin absolu existant>`
 *    (résolu via police système, surchargeable par `CUTDOCK_FONT_FILE`).
 *  - Rendu réel ffmpeg : texte rouge 40 px centré sur fond noir => pixels rougeâtres présents.
 *
 * Le contenu du graphe est récupéré via l'API publique `compileFfmpegArgs` et le rendu
 * réel via `renderPreviewFrame` (aucune fonction privée n'est importée).
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { checkFfmpeg, compileFfmpegArgs, renderPreviewFrame } from '../src/engine/ffmpeg.js';
import { resetFontCache } from '../src/graphics/fonts.js';
import { Clip, DEFAULT_FILTERS, DEFAULT_FX, Project, Track } from '../src/schema/timeline.js';

const execFileAsync = promisify(execFile);
const FFMPEG_BIN = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE_BIN = process.env.FFPROBE_PATH || 'ffprobe';

// ---------------------------------------------------------------------------
// Fixtures (objets `Clip` complets : aucune dépendance aux defaults cachés)
// ---------------------------------------------------------------------------

function textClip(id: string, content: string, opts: { size?: number; color?: string; start?: number; duration?: number } = {}): Clip {
  const start = opts.start ?? 0;
  return {
    id,
    kind: 'text',
    mediaId: null,
    name: 'caption',
    sourcePath: null,
    url: null,
    poster: null,
    srcDuration: 60,
    start,
    in: 0,
    out: (opts.duration ?? 3),
    volume: 1,
    fadeIn: 0,
    fadeOut: 0,
    opacity: 1,
    scale: 1,
    x: 0,
    y: 0,
    muted: false,
    // Champ optionnel ajouté par le correctif BUG-02 (`false` = flux audio ignoré).
    enable_audio: true,
    filters: { ...DEFAULT_FILTERS },
    fx: { ...DEFAULT_FX },
    text: {
      content,
      size: opts.size ?? 40,
      color: opts.color ?? '#ff0000',
      pos: 'center',
      bg: 'transparent',
    },
  };
}

function textProject(clips: Clip[]): Project {
  const track: Track = {
    id: 'title-track',
    type: 'text',
    name: 'T1',
    muted: false,
    hidden: false,
    locked: false,
    volume: 1,
    clips,
  };
  return { version: 1, name: 'qa-text', ratio: '16:9', library: [], tracks: [track] };
}

/** Extrait les nœuds `drawtext=...` du graphe et le `fontfile` qui y figure. */
function drawtextNodes(filterComplex: string): string[] {
  return filterComplex.split(';').filter((node) => node.includes('drawtext='));
}

/**
 * Valeur brute du paramètre `fontfile` (échappements ffmpeg conservés).
 * Le chemin court jusqu'au prochain séparateur d'option `:` non échappé ou à
 * la prochaine virgule (fin du nœud de filtre).
 */
function fontfileRaw(drawtextNode: string): string | null {
  const found = /(?:^|:)fontfile=('[^']*'|(?:\\[\\:']|[^:'])+)/i.exec(drawtextNode);
  if (!found) return null;
  let value = found[1];
  if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
  // Le chemin s'arrete a la fin du noeud (virgule + filtre suivant).
  return value.replace(/,\s*[a-z0-9_]+.*$/i, '');
}

/** Normalise un chemin ffmpeg : retire les échappements `\`, convertit `C\:/…` en `C:/…`. */
function normalizeFontPath(raw: string): string {
  let value = raw;
  // Un chemin Windows traverse DEUX niveaux de parsing ffmpeg : on déplie les
  // échappements jusqu'à stabilité (`C\\\\:` -> `C:`).
  for (let pass = 0; pass < 4 && /\\/.test(value); pass += 1) {
    const next = value.replace(/\\(.)/g, '$1');
    if (next === value) break;
    value = next;
  }
  return value;
}

// ---------------------------------------------------------------------------
// B1 — Contrat de compilation : `fontfile` absolu et existant
// ---------------------------------------------------------------------------

describe('compileFfmpegArgs — drawtext expose un fontfile absolu (BUG-03)', () => {
  it('injecte `fontfile=<chemin absolu existant>` dans le filtre drawtext', async () => {
    const graph = compileFfmpegArgs(textProject([textClip('t1', 'CutDock QA')]), {
      width: 640,
      height: 360,
      fps: 25,
      includeAudio: false,
    });

    const nodes = drawtextNodes(graph.filterComplex);
    assert.ok(nodes.length > 0, 'Aucun filtre drawtext généré pour un clip texte visible');

    const rawFont = fontfileRaw(nodes[0]);
    assert.ok(rawFont, `BUG-03 : aucun paramètre fontfile dans "${nodes[0]}"`);
    const fontFile = normalizeFontPath(rawFont!);
    assert.ok(path.isAbsolute(fontFile), `fontfile doit être un chemin absolu, reçu "${fontFile}" (brut : "${rawFont}")`);

    const stat = await fs.stat(fontFile).catch(() => null);
    assert.ok(stat?.isFile(), `BUG-03 : fontfile inexistant sur disque : "${fontFile}"`);
    assert.ok((await fs.readFile(fontFile)).length > 1024, `Fichier de police vide/tronqué : "${fontFile}"`);
  });

  it('respecte la surcharge `CUTDOCK_FONT_FILE` quand le fichier existe', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cutdock-font-'));
    const customFont = path.join(tmpDir, 'custom-font.ttf');
    await fs.writeFile(customFont, Buffer.alloc(4096, 1));
    const prev = process.env.CUTDOCK_FONT_FILE;
    try {
      process.env.CUTDOCK_FONT_FILE = customFont;
      // La CI exécute toutes les suites dans le MÊME processus : on repart d'un
      // cache de polices neuf, puis on vérifie que l'override est bien lu.
      resetFontCache();
      const graph = compileFfmpegArgs(textProject([textClip('t2', 'Custom Font')]), {
        width: 640,
        height: 360,
        fps: 25,
        includeAudio: false,
      });
      const nodes = drawtextNodes(graph.filterComplex);
      assert.ok(nodes.length > 0);
      const fontFile = fontfileRaw(nodes[0]);
      const normalized = fontFile ? normalizeFontPath(fontFile) : null;
      console.error('[DIAG-OVERRIDE]', JSON.stringify({ env: process.env.CUTDOCK_FONT_FILE, raw: fontFile, normalized, node: nodes[0].slice(0, 200) }));
      assert.ok(normalized, `BUG-03 : aucun fontfile dans "${nodes[0]}"`);
      // Comparaison via `path.resolve` : séparateurs Windows (`\` vs `/`) normalisés.
      assert.equal(
        path.resolve(normalized!),
        path.resolve(customFont),
        `CUTDOCK_FONT_FILE ignoré (reçu "${normalized}")`,
      );

      // Contrat de robustesse : un override invalide est IGNORÉ au profit de la police système.
      // Depuis la correction de priorité, `CUTDOCK_FONT_FILE` prime même sur un
      // `fontFamily` résolvable : on vérifie donc ici le repli système, pas le
      // repli « famille explicite » qui n'intervient plus qu'en l'absence d'override.
      process.env.CUTDOCK_FONT_FILE = path.join(tmpDir, 'absent-font.ttf');
      resetFontCache();
      const fallbackGraph = compileFfmpegArgs(textProject([textClip('t2b', 'Fallback')]), {
        width: 640,
        height: 360,
        fps: 25,
        includeAudio: false,
      });
      const fallbackNode = drawtextNodes(fallbackGraph.filterComplex)[0];
      assert.ok(fallbackNode, 'Un override invalide ne doit pas désactiver le rendu du texte');
      const fallbackPath = normalizeFontPath(fontfileRaw(fallbackNode) ?? '');
      const fallbackStat = await fs.stat(fallbackPath).catch(() => null);
      assert.ok(fallbackStat?.isFile(), `Override invalide non rattrapé : fontfile "${fallbackPath}" inexistant`);
    } finally {
      if (prev === undefined) delete process.env.CUTDOCK_FONT_FILE;
      else process.env.CUTDOCK_FONT_FILE = prev;
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('un contenu vide ne produit aucun nœud drawtext', () => {
    const graph = compileFfmpegArgs(textProject([textClip('t3', '   ')]), {
      width: 640,
      height: 360,
      fps: 25,
      includeAudio: false,
    });
    assert.equal(drawtextNodes(graph.filterComplex).length, 0);
  });
});

// ---------------------------------------------------------------------------
// B2 — Intégration ffmpeg réel : pixels rouges réellement dessinés
// ---------------------------------------------------------------------------

describe('renderPreviewFrame — texte rouge réellement incrusté (BUG-03)', { timeout: 300_000 }, async () => {
  const ff = await checkFfmpeg();
  const skip = ff.available ? false : `ffmpeg indisponible: ${ff.error ?? 'inconnu'}`;

  let tmpDir = '';
  let blackVideo = '';

  before(async () => {
    if (skip) return;
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cutdock-text-'));
    blackVideo = path.join(tmpDir, 'black.mp4');
    // Fond noir réel (clip vidéo d'une bibliothèque sinon le projet est vide de média).
    await execFileAsync(FFMPEG_BIN, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=25',
      '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', blackVideo,
    ]);
  });

  after(async () => {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  it('une piste rouge 40 px centrée produit des pixels rougeâtres (r>120, g<80, b<80)', { skip }, async () => {
    const redClip = textClip('red', 'TEST', { size: 40, color: '#ff0000', start: 0, duration: 2 });
    const background: Clip = {
      ...textClip('bg', ''),
      id: 'bg-video',
      kind: 'video',
      mediaId: 'media-black',
      sourcePath: blackVideo,
      srcDuration: 2,
    };
    const project: Project = {
      version: 1,
      name: 'qa-red',
      ratio: '16:9',
      library: [
        {
          id: 'media-black',
          name: 'black',
          kind: 'video',
          sourcePath: blackVideo,
          url: '/media/black',
          poster: null,
          duration: 2,
          width: 640,
          height: 360,
          hasAudio: false,
        },
      ],
      tracks: [
        { id: 'title-track', type: 'text', name: 'T1', muted: false, hidden: false, locked: false, volume: 1, clips: [redClip] },
        { id: 'video-track', type: 'video', name: 'V1', muted: false, hidden: false, locked: false, volume: 1, clips: [background] },
      ],
    };

    const frame = await renderPreviewFrame(project, 0.5, 320);
    const jpeg = Buffer.from(frame.data, 'base64');
    assert.ok(jpeg.length > 500, 'Frame rendue vide (JPEG noir)');

    const { width, height, data } = await decodeJpeg(jpeg);
    let reddish = 0;
    for (let i = 0; i + 2 < data.length; i += 3) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      if (r > 120 && g < 80 && b < 80) reddish += 1;
    }
    const total = width * height;
    assert.ok(
      // Seuil calibré sur un rendu réel : le texte fait ~0,08–0,6 % des pixels
      // selon l'anti-aliasing et la police ; `0.0002` (soit ~12 px sur 640x360)
      // distingue un vrai glyphe d'une frame uniforme.
      reddish > total * 0.0002,
      `BUG-03 : ${reddish} pixel(s) rougeâtres sur ${total} (${((reddish / total) * 100).toFixed(3)}%) : drawtext inopérant (fontfile absent)`,
    );
  });
});

// ---------------------------------------------------------------------------
// Helpers de décodage (sans dépendance externe)
// ---------------------------------------------------------------------------

function decodeJpeg(jpeg: Buffer): Promise<{ width: number; height: number; data: Buffer }> {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG_BIN, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0',
      '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
    ]);
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => chunks.push(d));
    child.stderr.on('data', (d: Buffer) => errors.push(d));
    child.on('error', reject);
    child.on('close', (code) => {
      const data = Buffer.concat(chunks);
      if (code !== 0 || data.length === 0) {
        reject(new Error(`Décodage JPEG impossible (exit ${code}) : ${Buffer.concat(errors).toString()}`));
        return;
      }
      probeJpeg(jpeg)
        .then(({ width, height }) => {
          if (data.length !== width * height * 3) {
            reject(new Error(`Taille rawvideo inattendue : ${data.length} != ${width}x${height}x3`));
            return;
          }
          resolve({ width, height, data });
        })
        .catch(reject);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(jpeg);
  });
}

function probeJpeg(jpeg: Buffer): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(FFPROBE_BIN, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'image2pipe', '-i', 'pipe:0',
      '-show_entries', 'stream=width,height', '-of', 'json',
    ]);
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => chunks.push(d));
    child.stderr.on('data', (d: Buffer) => errors.push(d));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`ffprobe échoué (exit ${code}) : ${Buffer.concat(errors).toString()}`));
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString()) as { streams?: Array<{ width?: number; height?: number }> };
        const stream = parsed.streams?.[0];
        if (!stream?.width || !stream?.height) throw new Error('Dimensions JPEG absentes');
        resolve({ width: stream.width, height: stream.height });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(jpeg);
  });
}
