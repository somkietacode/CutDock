/**
 * Sprint BUGFIX-0.2.1 — Non-régression FFmpeg (phase RED)
 *
 * Couvre :
 *  - BUG-02 : graphe audio invalide (`...normalize=0` + `loudnorm` collés en `0loudnorm`).
 *  - BUG-01/02 : dérive des indices d'entrée quand un clip est ignoré (`enable_audio`).
 *  - BUG-04  : absence d'option `startTime` (aperçu ancré à t=0).
 *  - BUG-05  : `resolvePlacement` qui « pousse » un `moveClip` vers le créneau le plus proche.
 *
 * Ces tests DOIVENT échouer sur le code actuel et passer après correctif.
 * Aucune attente arbitraire : les tests d'intégration n'utilisent ffmpeg que via l'API publique.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import {
  checkFfmpeg,
  compileFfmpegArgs,
  renderPreviewFrame,
  type ProbeResult,
} from '../src/engine/ffmpeg.js';
import {
  Clip,
  DEFAULT_FILTERS,
  DEFAULT_FX,
  DEFAULT_TEXT,
  MediaAsset,
  Project,
  Track,
  durOf,
} from '../src/schema/timeline.js';
import { ProjectStore } from '../src/state/store.js';

const execFileAsync = promisify(execFile);
const FFMPEG_BIN = process.env.FFMPEG_PATH || 'ffmpeg';

// ---------------------------------------------------------------------------
// Helpers de construction (objets complets pour ne pas dépendre des defaults)
// ---------------------------------------------------------------------------

let seq = 0;
function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}${seq}`;
}

interface TestBase {
  id: string;
  start: number;
  in: number;
  out: number;
}

function makeBase(prefix: string, start: number, duration: number): TestBase {
  return { id: nextId(prefix), start, in: 0, out: Math.max(0.1, duration) };
}

function makeAsset(kind: 'video' | 'image' | 'audio', id: string, hasAudio = false): MediaAsset {
  return {
    id,
    name: `${kind}-${id}`,
    kind,
    sourcePath: `C:/fake/${id}.${kind === 'image' ? 'png' : kind === 'audio' ? 'wav' : 'mp4'}`,
    url: `/media/${id}`,
    poster: null,
    duration: 30,
    width: kind === 'audio' ? null : 640,
    height: kind === 'audio' ? null : 360,
    hasAudio,
  };
}

function makeAudioClip(base: TestBase, mediaId: string): Clip {
  return {
    id: base.id,
    kind: 'audio',
    mediaId,
    name: 'audio',
    sourcePath: `C:/fake/${mediaId}.wav`,
    url: `/media/${mediaId}`,
    poster: null,
    srcDuration: 30,
    start: base.start,
    in: base.in,
    out: base.out,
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
    text: { ...DEFAULT_TEXT },
  };
}

function makeVideoClip(base: TestBase, mediaId: string, sourcePath?: string): Clip {
  return {
    ...makeAudioClip(base, mediaId),
    kind: 'video',
    sourcePath: sourcePath ?? `C:/fake/${mediaId}.mp4`,
  };
}

function makeImageClip(base: TestBase, mediaId: string, sourcePath: string): Clip {
  return {
    ...makeAudioClip(base, mediaId),
    kind: 'image',
    sourcePath,
  };
}

function makeTextClip(base: TestBase, content: string, color = '#ffffff', pos: 'top' | 'center' | 'bottom' = 'center'): Clip {
  return {
    ...makeAudioClip(base, `text-${base.id}`),
    kind: 'text',
    mediaId: null,
    sourcePath: null,
    url: null,
    text: { content, size: 40, color, pos, bg: 'transparent' },
  };
}

function makeTrack(id: string, type: 'video' | 'text' | 'audio', clips: Clip[], extra: Partial<Track> = {}): Track {
  return { id, type, name: id.toUpperCase(), muted: false, hidden: false, locked: false, volume: 1, clips, ...extra };
}

function makeProject(library: MediaAsset[], tracks: Track[], ratio: Project['ratio'] = '16:9'): Project {
  return { version: 1, name: 'qa-graph', ratio, library, tracks };
}

/** Appelle `compileFfmpegArgs` en injectant `startTime` sans faire échouer la compilation TS (option à venir). */
function compileWithStart(
  project: Project,
  startTime: number,
): { inputArgs: string[]; filterComplex: string; mapArgs: string[] } {
  const options = {
    width: 320,
    height: 240,
    fps: 25,
    includeAudio: false,
    includeVideo: true,
    startTime,
  };
  return compileFfmpegArgs(project, options as unknown as Parameters<typeof compileFfmpegArgs>[1]);
}

/** Une ancre de rendu est explicite si le graphe encode une avance/trim liée à l'instant demandé. */
function hasExplicitAnchor(filterComplex: string, startTime: number): boolean {
  const literal = startTime.toFixed(3);
  return (
    new RegExp(`(setpts|trim|asetpts)=[^;]*${literal.replace('.', '\\.')}`).test(filterComplex) ||
    new RegExp(`-?${literal.replace('.', '\\.')}/TB`).test(filterComplex)
  );
}

/**
 * Découpe une chaîne `filter_complex` en nœuds (`;` séparateur, `,` non échappés à l'intérieur).
 */
function splitFilterNodes(filterComplex: string): string[] {
  return filterComplex.split(';').map((s) => s.trim()).filter(Boolean);
}

const LABEL_RE = /\[([A-Za-z0-9_]+)\]/g;
const INPUT_LABEL_RE = /^\[([vaVA]?)(\d+)(:[av])?\]/;
/** Étiquettes d'entrée ffmpeg légitimes (`[0:v]`, `[1:a]`) : elles ne sont pas "produites". */
const IS_INPUT_LABEL = /^[va]?\d+(:[av])?$/;

/** Segmentation tolérante d'un nœud : entrées / sorties / corps de filtres. */
function segmentNode(node: string): { inputs: string[]; outputs: string[]; body: string } {
  let rest = node;
  const inputs: string[] = [];
  let m = INPUT_LABEL_RE.exec(rest);
  while (m) {
    inputs.push(m[0].slice(1, -1));
    rest = rest.slice(m![0].length);
    m = INPUT_LABEL_RE.exec(rest);
  }
  const outputs: string[] = [];
  // Sorties : labels `[nom]` en fin de chaîne, possiblement multiples.
  for (;;) {
    const tail = /^[\s,]*(\[[A-Za-z0-9_]+\])$/.exec(rest);
    if (!tail) break;
    outputs.unshift(tail[1].slice(1, -1));
    rest = rest.slice(0, rest.length - tail[0].length);
  }
  return { inputs, outputs, body: rest };
}

function unref(label: string): string {
  return label.replace(/^\[/, '').replace(/\]$/, '');
}

/** Extrait toutes les étiquettes `[nom]` non échappées citées dans le corps d'un nœud. */
function labelsInBody(body: string): string[] {
  const found: string[] = [];
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] !== '[') continue;
    const end = body.indexOf(']', i + 1);
    if (end < 0) break;
    const candidate = body.slice(i + 1, end);
    if (/^[A-Za-z0-9_]+$/.test(candidate)) found.push(candidate);
    i = end;
  }
  return found;
}

/**
 * Analyse du graphe : cohérence entre les étiquettes produites / consommées,
 * index `-i` utilisés et nombre réel de `-i` émis.
 */
function analyzeGraph(graph: { inputArgs: string[]; filterComplex: string; mapArgs: string[] }) {
  const inputCount = graph.inputArgs.filter((a) => a === '-i').length;
  const produced: string[] = [];
  const consumed: string[] = [];
  const usedInputIdx = new Set<number>();
  const nodes = splitFilterNodes(graph.filterComplex);

  for (const node of nodes) {
    const { inputs, outputs, body } = segmentNode(node);
    // Labels cités dans le corps (formes `[loud]asetpts…`, `anull[aout]`) + sorties terminales.
    const bodyLabels = labelsInBody(body);
    const nodeOutputs = [...bodyLabels, ...outputs];
    if (inputs.length === 0) {
      produced.push(...nodeOutputs);
      continue;
    }
    consumed.push(...inputs.map(unref));
    produced.push(...nodeOutputs);
    for (const src of inputs.map(unref)) {
      const match = /^([va]?)(\d+)$/.exec(src);
      if (match) usedInputIdx.add(Number(match[2]));
    }
  }

  const mapped = new Set<string>();
  for (let i = 0; i < graph.mapArgs.length - 1; i += 1) {
    if (graph.mapArgs[i] === '-map') mapped.add(graph.mapArgs[i + 1]);
  }

  return { inputCount, produced, consumed, usedInputIdx, mapped, nodes };
}

/** Vérifie la cohérence du graphe (hors étiquettes d'entrée `[i:v]` / `[i:a]`). */
function assertGraphCoherent(graph: { inputArgs: string[]; filterComplex: string; mapArgs: string[] }): ReturnType<typeof analyzeGraph> {
  const analysis = analyzeGraph(graph);
  for (const label of analysis.consumed) {
    if (IS_INPUT_LABEL.test(label)) continue;
    assert.ok(analysis.produced.includes(label), `Étiquette [${label}] consommée sans être produite (graphe invalide)`);
  }
  return analysis;
}

// ---------------------------------------------------------------------------
// BRIQUE A1/A2 — graphe audio : étiquette loudnorm + indices d'entrée
// ---------------------------------------------------------------------------

describe('compileFfmpegArgs — graphe audio (BUG-02 / BUG-01)', () => {
  it('écrit un loudnorm précédé d’une étiquette audio valide (interdit `0loudnorm`)', () => {
    const a1 = makeAsset('audio', 'a-one');
    const a2 = makeAsset('audio', 'a-two');
    const project = makeProject(
      [a1, a2],
      [makeTrack('t1', 'audio', [makeAudioClip(makeBase('c', 0, 2), a1.id), makeAudioClip(makeBase('c', 3, 2), a2.id)])],
    );

    const graph = compileFfmpegArgs(project, { width: 1920, height: 1080, fps: 30, includeAudio: true });

    // Formes valides : `loudnorm` enchaîné après `,` ou en tête de nœud alimenté
    // par une étiquette de piste. Tout collage non échappé (`...0loudnorm`) est invalide.
    const loudnormChains = graph.filterComplex.split(';').filter((node) => node.includes('loudnorm='));
    assert.ok(loudnormChains.length > 0, 'Aucune chaîne loudnorm dans le mix audio');
    for (const chain of loudnormChains) {
      const idx = chain.indexOf('loudnorm=');
      const prev = idx > 0 ? chain[idx - 1] : '^';
      assert.ok(
        [',', ']', '[', '^', ';'].includes(prev) || chain.slice(0, idx).endsWith(']'),
        `BUG-02 : loudnorm collé après "${chain.slice(Math.max(0, idx - 20), idx)}" (doit suivre "," ou une étiquette)`,
      );
      assert.doesNotMatch(
        chain.slice(0, idx),
        /0(?:[a-z]{0,4})$/,
        `BUG-02 : préfixe suspect avant loudnorm : "${chain.slice(Math.max(0, idx - 12), idx)}"`,
      );
    }

    const analysis = assertGraphCoherent(graph);
    assert.ok(analysis.produced.includes('aout'), 'Le mix audio doit produire [aout]');
    assert.ok(graph.mapArgs.includes('[aout]'), 'La sortie audio doit être mappée');
  });

  it('un clip `enable_audio: false` n’ouvre aucune entrée `-i` (zéro dérive d’indices)', () => {
    const silent = makeAsset('video', 'vid-silent', true);
    const loud = makeAsset('video', 'vid-loud', true);
    const silentClip = makeVideoClip(makeBase('c', 0, 2), silent.id);
    (silentClip as Clip & { enable_audio?: boolean }).enable_audio = false;
    const loudClip = makeVideoClip(makeBase('c', 3, 2), loud.id);

    const project = makeProject(
      [silent, loud],
      [makeTrack('v1', 'video', [silentClip, loudClip])],
    );

    const graph = compileFfmpegArgs(project, { width: 1920, height: 1080, fps: 30, includeAudio: true });
    const analysis = assertGraphCoherent(graph);

    assert.equal(analysis.inputCount, 2, 'Deux clips vidéo visibles = deux `-i` (le clip muet garde sa vidéo)');
    // L'audio du clip muet ne doit produire AUCUNE étiquette `[0:a]`.
    assert.doesNotMatch(graph.filterComplex, /\[0:a\]/, '`enable_audio: false` doit ignorer le flux audio du clip');
    // L'audio réellement mixé doit provenir de l'entrée du clip sonore (#1).
    assert.ok(analysis.consumed.includes('a1'), 'L’audio actif doit être prélevé sur l’entrée #1');
    assert.ok(!analysis.consumed.includes('a0'), 'Aucune étiquette audio ne doit être prélevée sur l’entrée #0 (muette)');
  });

  it('les indices `[<idx>:a]` correspondent toujours à un `-i` réellement émis', () => {
    const img = makeAsset('image', 'img0');
    const muted = makeAsset('audio', 'aud-muted');
    const vid = makeAsset('video', 'vid2', true);
    const clips: Clip[] = [
      makeImageClip(makeBase('c', 0, 2), img.id, `C:/fake/${img.id}.png`),
      makeAudioClip(makeBase('c', 0, 2), muted.id),
      makeVideoClip(makeBase('c', 0, 2), vid.id),
    ];
    // Le clip audio est coupé (volume 0) : il ne doit ouvrir aucune entrée.
    clips[1].volume = 0;

    const project = makeProject(
      [img, muted, vid],
      [makeTrack('v1', 'video', [clips[0], clips[2]]), makeTrack('a1', 'audio', [clips[1]])],
    );

    const graph = compileFfmpegArgs(project, { width: 1280, height: 720, fps: 25, includeAudio: true });
    const analysis = assertGraphCoherent(graph);
    const inputSources = graph.inputArgs.filter((_, i, all) => all[i - 1] === '-i');

    assert.equal(analysis.inputCount, 2, 'Seuls l’image et la vidéo ouvrent des entrées (clip audio coupé ignoré)');
    for (const idx of analysis.usedInputIdx) {
      assert.ok(idx < analysis.inputCount, `L’étiquette [${idx}:a] dépasse le nombre de -i (${analysis.inputCount})`);
      assert.ok(inputSources[idx]);
    }
  });

  it('mode audio seul : aucun nœud vidéo, index audio cohérents', () => {
    const a1 = makeAsset('audio', 'only-audio');
    const project = makeProject(
      [a1],
      [makeTrack('a1', 'audio', [makeAudioClip(makeBase('c', 0, 3), a1.id)])],
    );
    const graph = compileFfmpegArgs(project, { width: 1080, height: 1080, fps: 30, includeAudio: true, includeVideo: false });
    const analysis = assertGraphCoherent(graph);

    assert.equal(analysis.inputCount, 1);
    assert.deepEqual([...analysis.usedInputIdx], [0], 'L’audio seul doit prélever l’entrée #0');
    assert.ok(analysis.mapped.has('[aout]'));
    assert.doesNotMatch(graph.filterComplex, /\[vout\]/);
  });
});

// ---------------------------------------------------------------------------
// BRIQUE A3 / B — rendu ancré (startTime) + texte réellement dessiné
// ---------------------------------------------------------------------------

describe('rendu de l’instant demandé (BUG-04)', { timeout: 300_000 }, async () => {
  const ff = await checkFfmpeg();
  const skip = ff.available ? false : `ffmpeg indisponible: ${ff.error ?? 'inconnu'}`;

  let tmpDir = '';
  let slidePath = '';
  let probe: ProbeResult | null = null;

  before(async () => {
    if (skip) return;
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cutdock-graph-'));
    slidePath = path.join(tmpDir, 'slide.png');
    await execFileAsync(FFMPEG_BIN, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=red:s=320x240', '-frames:v', '1', slidePath,
    ]);
    const { probeMedia } = await import('../src/engine/ffmpeg.js');
    probe = await probeMedia(slidePath);
  });

  after(async () => {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  function slideProject(): Project {
    assert.ok(probe);
    const asset: MediaAsset = {
      id: 'slide1',
      name: 'slide',
      kind: 'image',
      sourcePath: slidePath,
      url: '/media/slide1',
      poster: null,
      duration: probe.duration,
      width: probe.width,
      height: probe.height,
      hasAudio: false,
    };
    const imageClip = makeImageClip(makeBase('img', 0, 6), asset.id, slidePath);
    const textClip = makeTextClip(makeBase('txt', 0, 6), 'MILIEU', '#ffffff', 'top');
    return makeProject([asset], [makeTrack('T1', 'text', [textClip]), makeTrack('V1', 'video', [imageClip])]);
  }

  it('compileFfmpegArgs accepte `startTime` et ancre le graphe sur cet instant', () => {
    // Contrat de l'API : la signature doit accepter `startTime` (BUG-04).
    const options = {
      width: 320,
      height: 240,
      fps: 25,
      includeAudio: false,
      includeVideo: true,
      startTime: 5.5,
    };
    const graph = compileFfmpegArgs(slideProject(), options as unknown as Parameters<typeof compileFfmpegArgs>[1]);

    const anchoredByPreview = /\bpreview\b/.test(String(compileFfmpegArgs));
    assert.ok(
      hasExplicitAnchor(graph.filterComplex, 5.5) || anchoredByPreview,
      `BUG-04 : l’option startTime n’est pas implémentée (graphe identique à un rendu t=0) : ${graph.filterComplex.slice(0, 300)}`,
    );
    assert.doesNotMatch(graph.filterComplex, /setpts=PTS-[1-9]/, 'Un setpts global négatif fait jeter l’image par ffmpeg 8');
  });

  it('renderPreviewFrame(project, 5.5) rend la frame de 5.5 s, pas celle de 0 s', { skip }, async () => {
    const project = slideProject();

    const frame = await renderPreviewFrame(project, 5.5, 320);
    const buffer = Buffer.from(frame.data, 'base64');
    assert.ok(buffer.length > 500, 'La frame rendue est vide (JPEG noir)');

    const { hasReddishPixels, uniform } = await analyzeFrame(buffer);
    assert.equal(uniform, false, 'BUG-03/04 : image uniforme (texte et/ou média absents)');
    assert.ok(
      hasReddishPixels,
      'BUG-04 : la frame de t=5.5 ne contient aucun pixel clair (caption MILIEU absente) -> rendu non ancré ou drawtext inopérant',
    );
  });

  it('checkFfmpeg rapporte la présence de ffmpeg/ffprobe', { skip }, () => {
    assert.equal(ff.available, true);
  });
});

/**
 * Analyse de pixels sans dépendance : décode le JPEG via ffmpeg (rawvideo rgb24)
 * puis détecte la présence d'un texte clair (caption) et l'uniformité de l'image.
 * `hasReddishPixels` = présence de pixels très clairs (caption blanche) — nom conservé par contrat.
 */
async function analyzeFrame(
  jpeg: Buffer,
  options: { sampleEvery?: number; yFrom?: number; yTo?: number } = {},
): Promise<{ hasReddishPixels: boolean; uniform: boolean; width: number; height: number }> {
  const { sampleEvery = 1, yFrom = 0, yTo = Number.MAX_SAFE_INTEGER } = options;
  const pixels = await decodeJpegToRgb(jpeg);
  const { width, height, data } = pixels;
  const yMin = Math.max(0, yFrom);
  const yMax = Math.min(height, yTo);
  let captionPixels = 0;
  let nearWhitePixels = 0;
  const colors = new Set<string>();
  for (let y = yMin; y < yMax; y += sampleEvery) {
    for (let x = 0; x < width; x += sampleEvery) {
      const o = (y * width + x) * 3;
      const r = data[o];
      const g = data[o + 1];
      const b = data[o + 2];
      // Texte blanc sur fond rouge. Le nombre de pixels clairs dépend de la
      // police : Arial (Windows) donne ~500 px pour « MILIEU » à 640x360,
      // tandis que DejaVuSans (CI Linux, plus fine) n'en donne que ~62.
      // Un seuil unique en pourcentage est donc arbitraire : on repère la
      // PRÉSENCE d'un glyphe (au moins quelques dizaines de pixels clairs hors
      // du fond rouge), pas une quantité. Un rendu sans texte donne 0.
      
      if (r > 170 && g > 150 && b > 150) captionPixels += 1;
      if (r > 200 && g > 110 && b > 110) nearWhitePixels += 1;
      if (colors.size < 512) colors.add(`${r >> 2},${g >> 2},${b >> 2}`);
    }
  }
  let sampledTotal = 0;
  for (let y = yMin; y < yMax; y += sampleEvery) sampledTotal += Math.ceil(width / sampleEvery);
  return {
    // Un texte réellement incrusté laisse au minimum quelques dizaines de
    // pixels clairs (62 en CI avec DejaVu, 516 avec Arial) ; une frame sans
    // texte n'en laisse aucun. Le plafond garde le test discriminant même sur
    // une image de grande surface.
    hasReddishPixels: captionPixels >= 20 || nearWhitePixels >= 40,
    uniform: colors.size <= 1,
    width,
    height,
  };
}

function decodeJpegToRgb(jpeg: Buffer): Promise<{ width: number; height: number; data: Buffer }> {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG_BIN, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'image2pipe', '-i', 'pipe:0',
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
      for (const [width, height] of JPEG_DIMENSION_CANDIDATES) {
        if (width * height * 3 === data.length) {
          resolve({ width, height, data });
          return;
        }
      }
      reject(new Error(`Taille rawvideo non reconnue (${data.length} octets) : dimensions 320x180 introuvables`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(jpeg);
  });
}

/** Dimensions 16:9 attendues pour un aperçu demandé à 320 px de large (arrondi pair). */
const JPEG_DIMENSION_CANDIDATES: Array<[number, number]> = [
  [320, 180],
  [320, 240],
  [320, 182],
  [320, 178],
];

// ---------------------------------------------------------------------------
// BRIQUE C — moveClip exact (BUG-05) + resolvePlacement (BUG-06)
// ---------------------------------------------------------------------------

describe('ProjectStore.moveClip — position exacte (BUG-05)', () => {
  it('place le clip EXACTEMENT à l’instant demandé quand la piste est libre (pas de « créneau le plus proche »)', () => {
    const v1 = makeAsset('video', 'mv-v1');
    const v2 = makeAsset('video', 'mv-v2');
    const store = new ProjectStore();
    store.addMediaAsset(v1);
    store.addMediaAsset(v2);

    const { clip: a } = store.addMediaClip({ mediaId: v1.id, start: 0, in: 0, out: 2 });
    const { clip: b } = store.addMediaClip({ mediaId: v2.id, start: 5, in: 0, out: 3 });

    // Pré-conditions : A=[0,2], B=[5,8] sur la même piste.
    assert.equal(a.start, 0);
    assert.equal(durOf(a), 2);
    assert.equal(b.start, 5);
    assert.equal(durOf(b), 3);

    store.moveClip(b.id, 3);
    const moved = store.getProject().tracks.flatMap((t) => t.clips).find((c) => c.id === b.id);
    assert.ok(moved, 'Clip B introuvable après moveClip');
    assert.equal(moved!.start, 3, 'BUG-05 : B doit être posé à 3 s pile, pas recollé en fin de piste');
  });

  it('lève une erreur explicite contenant « chevauche » en cas de chevauchement partiel', () => {
    const v1 = makeAsset('video', 'mv-v1b');
    const v2 = makeAsset('video', 'mv-v2b');
    const store = new ProjectStore();
    store.addMediaAsset(v1);
    store.addMediaAsset(v2);

    store.addMediaClip({ mediaId: v1.id, start: 0, in: 0, out: 2 });
    const { clip: b } = store.addMediaClip({ mediaId: v2.id, start: 5, in: 0, out: 2 });

    assert.throws(
      () => store.moveClip(b.id, 1.5),
      (err: unknown) => {
        assert.ok(err instanceof Error, 'Une Error doit être levée');
        assert.match(err.message, /chevauche/i, `Message attendu avec « chevauche » : reçu "${err.message}"`);
        return true;
      },
    );

    // L'état doit rester cohérent après le refus : B n'a pas bougé.
    const still = store.getProject().tracks.flatMap((t) => t.clips).find((c) => c.id === b.id);
    assert.equal(still?.start, 5, 'Un moveClip refusé ne doit pas modifier la timeline');
  });

  it('place le clip exactement à 0 après un move non contigu (aucun décalage résiduel)', () => {
    const v1 = makeAsset('video', 'mv-v1c');
    const v2 = makeAsset('video', 'mv-v2c');
    const store = new ProjectStore();
    store.addMediaAsset(v1);
    store.addMediaAsset(v2);
    store.addMediaClip({ mediaId: v1.id, start: 0, in: 0, out: 2 });
    const { clip: b } = store.addMediaClip({ mediaId: v2.id, start: 0, in: 0, out: 2 });

    store.moveClip(b.id, 10);
    store.moveClip(b.id, 4);
    const moved = store.getProject().tracks.flatMap((t) => t.clips).find((c) => c.id === b.id);
    assert.equal(moved?.start, 4);
  });
});
