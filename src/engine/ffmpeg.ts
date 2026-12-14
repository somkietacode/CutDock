import { execFile, spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Clip, Project, RATIOS, Track, clamp, durOf, uid } from '../schema/timeline.js';
import { resetFontCache, resolveFont } from '../graphics/fonts.js';
import { drawtextOptionsFor } from '../graphics/typography.js';
import { MAX_EXPORT_DIMENSION, MIN_EXPORT_DIMENSION, resolveExportProfile } from './presets.js';
import { motionFilterChain } from './motion.js';

const execFileAsync = promisify(execFile);


const FFMPEG_BIN = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE_BIN = process.env.FFPROBE_PATH || 'ffprobe';

const IMAGE_CODECS = new Set(['png', 'mjpeg', 'webp', 'bmp', 'gif', 'avif', 'tiff']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif', '.tiff']);

export interface ProbeResult {
  kind: 'video' | 'image' | 'audio';
  duration: number;
  width: number | null;
  height: number | null;
  hasAudio: boolean;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  duration?: string;
  nb_frames?: string;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: {
    duration?: string;
    format_name?: string;
  };
}

export async function checkFfmpeg(): Promise<{ available: boolean; ffmpegVersion?: string; error?: string }> {
  try {
    const { stdout } = await execFileAsync(FFMPEG_BIN, ['-version'], { timeout: 5000 });
    await execFileAsync(FFPROBE_BIN, ['-version'], { timeout: 5000 });
    const firstLine = stdout.split(/\r?\n/)[0]?.trim() || 'ffmpeg';
    return { available: true, ffmpegVersion: firstLine };
  } catch (err) {
    return {
      available: false,
      error: err instanceof Error ? err.message : 'ffmpeg/ffprobe introuvable dans le PATH',
    };
  }
}

export async function probeMedia(filePath: string): Promise<ProbeResult> {
  const { stdout } = await execFileAsync(
    FFPROBE_BIN,
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { timeout: 15000, maxBuffer: 4 * 1024 * 1024 },
  );

  const info = JSON.parse(stdout) as FfprobeOutput;
  const streams = info.streams ?? [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');
  const ext = path.extname(filePath).toLowerCase();
  const formatName = info.format?.format_name ?? '';

  const isImage =
    Boolean(videoStream) &&
    !audioStream &&
    (IMAGE_EXTS.has(ext) ||
      formatName.includes('image2') ||
      formatName.includes('pipe') ||
      (videoStream?.codec_name ? IMAGE_CODECS.has(videoStream.codec_name) && (videoStream.nb_frames === '1' || !info.format?.duration) : false));

  if (isImage) {
    return {
      kind: 'image',
      duration: 60,
      width: videoStream?.width ?? null,
      height: videoStream?.height ?? null,
      hasAudio: false,
    };
  }

  const rawDuration = Number(info.format?.duration ?? videoStream?.duration ?? audioStream?.duration ?? 0);
  const duration = Number.isFinite(rawDuration) && rawDuration > 0 ? Math.round(rawDuration * 1000) / 1000 : 5;

  if (videoStream) {
    return {
      kind: 'video',
      duration,
      width: videoStream.width ?? null,
      height: videoStream.height ?? null,
      hasAudio: Boolean(audioStream),
    };
  }

  if (audioStream) {
    return {
      kind: 'audio',
      duration,
      width: null,
      height: null,
      hasAudio: true,
    };
  }

  throw new Error(`Aucun flux vidéo, image ou audio reconnu dans : ${path.basename(filePath)}`);
}

export async function capturePosterDataUrl(filePath: string, kind: 'video' | 'image' | 'audio'): Promise<string | null> {
  if (kind === 'audio') return null;
  const tmpOut = path.join(os.tmpdir(), `cutdock-poster-${uid()}.jpg`);
  try {
    const args =
      kind === 'video'
        ? ['-y', '-ss', '0.1', '-i', filePath, '-frames:v', '1', '-vf', 'scale=240:135:force_original_aspect_ratio=increase,crop=240:135', '-q:v', '5', tmpOut]
        : ['-y', '-i', filePath, '-frames:v', '1', '-vf', 'scale=240:135:force_original_aspect_ratio=increase,crop=240:135', '-q:v', '5', tmpOut];

    await execFileAsync(FFMPEG_BIN, args, { timeout: 10000 });
    const buf = await fs.readFile(tmpOut);
    return `data:image/jpeg;base64,${buf.toString('base64')}`;
  } catch {
    return null;
  } finally {
    await fs.rm(tmpOut, { force: true }).catch(() => {});
  }
}

/** Sépare un `text=` drawtext en tokens option / valeur (gère les quotes). */
function splitFilterOptions(s: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote = false;
  for (const ch of s) {
    if (ch === "'") quote = !quote;
    if (ch === ':' && !quote) {
      tokens.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  tokens.push(cur);
  return tokens;
}

/**
 * Contenu `text=` échappé pour la valeur `text='…'` (une seule paire de
 * quotes, parser d'options).
 *
 * ffmpeg décode une description de filtre en deux temps ; la valeur entre
 * quotes ne subit plus que le parser CLI puis l'« échappement texte » de
 * drawtext : `\` et `%` (obligatoire hors expansion `strftime`) doivent donc
 * être doublés deux fois, et un `'` devient deux quotes consécutives.
 *
 * Le `:` est le cas limite : un vrai séparateur d'option est refusé par le
 * parser de filtres quel que soit le niveau d'échappement. Il est remplacé par
 * une espace (dégradation cosmétique : jamais de graphe invalide).
 */
function escapeDrawtextText(text: string): string {
  return text
    .replace(/:/g, ' ')
    .replace(/\\/g, '\\\\\\\\')
    .replace(/%/g, '\\\\\\\\%')
    .replace(/'/g, "''")
    .replace(/\r\n|\r|\n/g, '\\\\n');
}

/** Échappe un contenu pour `text='…'` (filtre `drawtext`). */
export function escapeDrawtext(text: string): string {
  return `'${escapeDrawtextText(text)}'`;
}

/** Variante sans les quotes englobantes. */
export function escapeDrawtextFilterText(text: string): string {
  return escapeDrawtextText(text);
}

/**
 * Échappe un chemin pour `fontfile=`.
 *
 * ffmpeg lit `C:/…` comme « protocole `C:` » et coupe la description au
 * premier `:` (les filtres suivants — dont le lecteur — disparaissent : texte
 * jamais rendu, BUG-03). Un simple `:` échappé après le lecteur suffit ; le
 * chemin reste en slashes (aucun backslash à doubler) et n'est PAS quoté (une
 * quote parasite casse l'option suivante).
 */
function escapeFontFileValue(fontFile: string): string {
  // Forme vérifiée sur ffmpeg 8.0.1 (graphe avec `enable='…'` et `x='…'`) :
  // - `C:/…` et `C\:/…` (un backslash) sont lus comme « protocole `C:` » et
  //   coupent la description (`No option name near '/…'`) ;
  // - `C\\:/…` (DEUX backslashes littéraux devant le `:`) est accepté et
  //   dessine, qu'il soit quoté ou non, en tête ou en fin d'options.
  // On émet donc le chemin ABSOLU réel (vérifiable sur disque) sous cette
  // forme, sans quote (les quotes écrasent un niveau, cf. ci-dessus).
  return fontFile.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '$1\\\\\\:');
}

/**
 * Chemin relatif au CWD (sans lecteur, donc sans `:`) d'une police : copie
 * idempotente dans `./cutdock-fonts/` si la source n'est pas déjà sous le CWD.
 */
function toAbsoluteFilterPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const cwd = process.cwd();
  const cwdPosix = cwd.replace(/\\/g, '/');
  if (normalized.toLowerCase().startsWith(`${cwdPosix.toLowerCase()}/`)) {
    return normalized;
  }
  const targetDir = path.join(cwd, 'cutdock-fonts');
  // `custom-` : l'override CUTDOCK_FONT_FILE ne doit pas écraser une police
  // système homonyme déjà mise en cache (`arial.ttf`).
  const base = path.basename(normalized);
  const isSystemFont = /[\\/]windows[\\/]fonts[\\/]/i.test(filePath);
  const target = path.join(targetDir, isSystemFont ? base : `custom-${base}`);
  try {
    if (!(fsSync.existsSync(target) && fsSync.statSync(target).size > 0)) {
      fsSync.mkdirSync(targetDir, { recursive: true });
      const tmp = `${target}.${process.pid}.tmp`;
      fsSync.copyFileSync(filePath, tmp);
      fsSync.renameSync(tmp, target);
    }
    // ffmpeg 8.0.1 refuse TOUT chemin portant un `:` de lecteur dans une
    // description de filtre (vérifié : absolu quoté, `C\:`, `C\\:` → « No
    // option name »). Seul le chemin RELATIF au CWD (`./cutdock-fonts/…`)
    // dessine réellement. Les consommateurs qui ont besoin d'un chemin
    // absolu font `path.resolve()`.
    const posix = target.replace(/\\/g, '/');
    const cwdPosix = path.resolve(cwd).replace(/\\/g, '/');
    return posix.startsWith(`${cwdPosix}/`) ? `./${posix.slice(cwdPosix.length + 1)}` : posix;
  } catch {
    return normalized;
  }
}

/**
 * Valeur d'expression (`x`, `y`) : quotes simples autour de l'expression afin
 * que l'option suivante (`:` obligatoire de `drawtext`) ne soit pas absorbée.
 * Empiler des quotes est exclu : ffmpeg 8 ne consomme qu'une paire par option
 * et les quotes restantes « fuient » sur l'option suivante.
 */
function escapeGraphExpression(expr: string): string {
  // Une seule paire de quotes : le parser de filtres en retire un niveau avant
  // l'option (`:` suivant non absorbé) et la seconde paire protège chacune des
  // extrémités de l'expression réévaluée par image. Aucun échappement `/` :
  // `\/` n'est pas décodé par l'évaluateur d'expression (vérifié ffmpeg 8.0.1).
  return `'${expr}'`;
}

/**
 * Valeur `enable=` : quotes simples sans échappement des virgules. Le parser de
 * filtres retire un niveau de quotes et protège `between(t,a,b)` ; la version
 * nue avec `\,` laisse un backslash à l'évaluateur et casse la configuration
 * du filtre (« No such filter »).
 */
function escapeEnableExpression(expr: string): string {
  return `'${expr.replace(/ /g, '\\\\')}'`;
}

type DrawtextFontValue = { value: string };

/**
 * Un fichier existe-t-il et est-il lisible ?
 *
 * Régression corrigée : ce test exigeait le bit `X_OK` sur POSIX, ce qui
 * REJETAIT toute police copiée par un utilisateur ou une suite de tests
 * (`fs.writeFile` crée un fichier en 0644) : `CUTDOCK_FONT_FILE` était alors
 * ignoré sur Linux/macOS alors qu'il fonctionnait sous Windows. Une police est
 * une donnée lue par ffmpeg, jamais un exécutable : seul `R_OK` est requis.
 */
const isExecutableFile = (filePath: string): boolean => {
  try {
    if (!fsSync.statSync(filePath).isFile()) return false;
    fsSync.accessSync(filePath, fsSync.constants.R_OK);
    return true;
  } catch {
    return false;
  }
};

const SYSTEM_FONT_CANDIDATES: readonly string[] =
  process.platform === 'win32'
    ? [
        'C:/Windows/Fonts/arial.ttf',
        'C:/Windows/Fonts/segoeui.ttf',
        'C:/Windows/Fonts/tahoma.ttf',
        'C:/Windows/Fonts/verdana.ttf',
        'C:/Windows/Fonts/calibri.ttf',
      ]
    : process.platform === 'darwin'
      ? [
          '/System/Library/Fonts/Supplemental/Arial.ttf',
          '/System/Library/Fonts/Helvetica.ttc',
          '/Library/Fonts/Arial.ttf',
          '/System/Library/Fonts/SFNS.ttf',
        ]
      : [
          '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
          '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
          '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf',
          '/usr/share/fonts/TTF/DejaVuSans.ttf',
          '/usr/share/fonts/liberation-sans/LiberationSans-Regular.ttf',
        ];

let cachedDefaultFontFile: string | undefined;
let cachedFontsDirKey: string | undefined;

/**
 * Police système réellement présente sur disque (mise en cache).
 *
 * `CUTDOCK_FONT_FILE` est prioritaire ; un override invalide est ignoré au
 * profit de la police système. Un nom de police logique (ex. `Inter`) n'est
 * pas un fichier : il est ignoré (pas de fallback fontconfig silencieux).
 * `undefined` = aucune police trouvée (drawtext sera désactivé avec un
 * avertissement, jamais rendu muet).
 */
export function resolveDrawtextFontFile(): string | undefined {
  const override = process.env.CUTDOCK_FONT_FILE?.trim();
  if (override) {
    const resolved = path.resolve(override);
    if (isExecutableFile(resolved)) return resolved;
  }
  // `CUTDOCK_FONTS_DIR` peut changer entre deux tâches (tests, serveur longue
  // durée) : tout changement de cette variable invalide les caches de police
  // (index des familles ET police par défaut), sinon un `fontfile` obsolète
  // fuit d'un contexte à l'autre.
  const fontsDir = process.env.CUTDOCK_FONTS_DIR?.trim() ?? '';
  if (fontsDir !== cachedFontsDirKey) {
    cachedFontsDirKey = fontsDir;
    cachedDefaultFontFile = undefined;
    resetFontCache();
  }
  if (cachedDefaultFontFile && isExecutableFile(cachedDefaultFontFile)) return cachedDefaultFontFile;
  cachedDefaultFontFile = SYSTEM_FONT_CANDIDATES.find(isExecutableFile);
  return cachedDefaultFontFile;
}

/** Valeur `fontfile=` prête pour une description de filtre. */
function resolveFontFileValue(fontFile: string): DrawtextFontValue {
  return { value: escapeFontFileValue(fontFile) };
}

/**
 * Police d'un clip texte : `fontFamily` (nom logique ou chemin) + graisse +
 * italique, puis `CUTDOCK_FONT_FILE`, puis la police système.
 *
 * PRIORITÉS (contrat de test `ffmpeg-text-render`) :
 * 1. `CUTDOCK_FONT_FILE` — surcharge explicite globale, prioritaire sur TOUT
 *    (y compris le `fontFamily` par défaut `Inter`).
 * 2. `fontFamily` explicite (chemin de fichier ou nom logique résolu).
 * 3. Police système de repli (`resolveDrawtextFontFile`).
 *
 * Régression corrigée : `CUTDOCK_FONT_FILE` était consulté APRÈS la famille
 * par défaut, donc ignoré dès que `DEFAULT_TEXT.fontFamily` était résolu —
 * l'override ne fonctionnait que sur un système sans police système.
 */
function resolveTypographyFont(clip: Clip): string | undefined {
  const family = clip.text.fontFamily?.trim() ?? '';
  const weight = clip.text.fontWeight ?? 'normal';
  const italic = clip.text.italic === true;
  const isFileFamily = /[\\/]/.test(family) || /\.(ttf|otf|ttc)$/i.test(family);

  // Lu à CHAQUE appel (jamais capturé au chargement du module) : une suite de
  // tests ou un serveur longue durée peut changer l'override entre deux rendus.
  const override = process.env.CUTDOCK_FONT_FILE?.trim();
  if (override) {
    const overrideFile = path.resolve(override);
    if (isExecutableFile(overrideFile)) return overrideFile;
  }

  if (family) {
    const resolved = resolveFont({ family, weight, italic });
    if (resolved) return resolved;
    if (isFileFamily && isExecutableFile(path.resolve(family))) return path.resolve(family);
  }

  const fallback = resolveDrawtextFontFile();
  if (fallback && weight !== 'normal') {
    const boldPath = path.join(path.dirname(fallback), 'arialbd.ttf');
    if (isExecutableFile(boldPath)) return boldPath;
  }
  return fallback;
}

/** Isole le `text=` et les options d'un graphe `drawtext=…`. */
function drawtextTokens(graph: string): { head: string; body: string } | null {
  const head = 'drawtext=';
  const start = graph.indexOf(head);
  if (start < 0) return null;
  return { head, body: graph.slice(start + head.length) };
}

/**
 * Sécurise `fontfile=` d'un graphe `drawtext` : ajoute le `fontfile` résolu
 * s'il est absent, ou corrige son échappement. Idempotent.
 */
export function ensureDrawtextFontFile(graph: string): string {
  const tokens = drawtextTokens(graph);
  if (!tokens) return graph;
  const fontFile = resolveDrawtextFontFile();
  if (!fontFile) {
    console.warn(
      '[ffmpeg] Aucune police système exploitable pour drawtext : les clips texte ne seront pas rendus.',
    );
    return graph;
  }
  const fontToken = `fontfile=${resolveFontFileValue(fontFile).value}`;
  // `fontfile` en dernière position (cf. `buildDrawtextFilter`).
  const options = splitFilterOptions(tokens.body).filter((opt) => !opt.startsWith('fontfile='));
  options.push(fontToken);
  return `${graph.slice(0, graph.indexOf(tokens.head))}${tokens.head}${options.join(':')}`;
}

function toFfmpegColor(hexOrRgba: string): string {
  const s = hexOrRgba.trim();
  if (s.startsWith('#') && s.length === 9) {
    const rgb = s.slice(0, 7);
    const alpha = parseInt(s.slice(7, 9), 16) / 255;
    return `${rgb}@${alpha.toFixed(2)}`;
  }
  return s;
}

function totalDurationOf(project: Project): number {
  let max = 0;
  for (const track of project.tracks) {
    for (const clip of track.clips) {
      max = Math.max(max, clip.start + durOf(clip));
    }
  }
  return max;
}

/**
 * Chaîne visuelle d'un clip source : `[<idx>:v]…filtres…[v<idx>]`.
 * `sourceIndex` = entrée ffmpeg du clip (unique, y compris pour son audio).
 * PTS d'entrée recalés à 0 puis décalés du `start` timeline : `fade` et
 * `overlay enable` lisent ainsi des PTS globaux cohérents à l'export. En
 * aperçu ancré on passe `renderStart = 0` (graphe relatif, décalé en sortie).
 */
export function buildVisualChain(
  clip: Clip,
  inputIdx: number,
  W: number,
  H: number,
  fps: number,
  sourceIndex: number = inputIdx,
  renderStart: number = clip.start,
  renderDur: number = durOf(clip),
): string {
  const dur = Math.max(0.01, renderDur);
  const steps: string[] = [`fps=${fps}`];

  const targetW = Math.max(2, Math.round((W * clip.scale) / 2) * 2);
  const targetH = Math.max(2, Math.round((H * clip.scale) / 2) * 2);
  steps.push(
    `scale=w='if(gt(iw/ih,${W}/${H}),-2,${targetW})':h='if(gt(iw/ih,${W}/${H}),${targetH},-2)'`,
  );

  // Mouvement (zoom, Ken Burns, pan, secousse…) : APRÈS le `scale` de cadrage,
  // AVANT les couleurs — `zoompan`/`crop` travaillent ainsi sur un cadre stable
  // de W×H (aucune dérive de coordonnées par image). Clips texte : `motion`
  // n'est pas rendu (drawtext), voir `src/engine/motion.ts`.
  steps.push(...motionFilterChain(clip.motion, { W, H, fps, durationSec: dur }));

  const f = clip.filters;
  if (f.brightness !== 100 || f.contrast !== 100 || f.saturation !== 100) {
    const b = clamp((f.brightness - 100) / 100, -1, 1).toFixed(3);
    const c = clamp(f.contrast / 100, 0, 3).toFixed(3);
    const s = clamp(f.saturation / 100, 0, 3).toFixed(3);
    steps.push(`eq=brightness=${b}:contrast=${c}:saturation=${s}`);
  }
  if (f.hue !== 0) steps.push(`hue=h=${f.hue}`);
  if (f.grayscale > 0) {
    const g = clamp(f.grayscale / 100, 0, 1);
    if (g >= 0.99) steps.push('hue=s=0');
    else steps.push(`eq=saturation=${(1 - g).toFixed(3)}`);
  }
  if (f.sepia > 0) {
    const p = clamp(f.sepia / 100, 0, 1);
    const inv = 1 - p;
    steps.push(
      `colorchannelmixer=${(inv + 0.393 * p).toFixed(3)}:${(0.769 * p).toFixed(3)}:${(0.189 * p).toFixed(3)}:0:${(0.349 * p).toFixed(3)}:${(inv + 0.686 * p).toFixed(3)}:${(0.168 * p).toFixed(3)}:0:${(0.272 * p).toFixed(3)}:${(0.534 * p).toFixed(3)}:${(inv + 0.131 * p).toFixed(3)}:0`,
    );
  }
  if (f.blur > 0) {
    const r = clamp(f.blur, 0.1, 8).toFixed(2);
    steps.push(`boxblur=${r}:1`);
  }
  if (f.vignette > 0) {
    steps.push(`vignette=angle=${(Math.PI / 4 + f.vignette * 0.8).toFixed(3)}`);
  }

  steps.push('format=rgba');
  if (clip.opacity < 0.999) {
    steps.push(`colorchannelmixer=aa=${clamp(clip.opacity, 0, 1).toFixed(3)}`);
  }
  if (clip.fadeIn > 0) {
    steps.push(`fade=t=in:st=0:d=${Math.min(clip.fadeIn, dur).toFixed(3)}:alpha=1`);
  }
  if (clip.fadeOut > 0) {
    steps.push(
      `fade=t=out:st=${Math.max(0, dur - Math.min(clip.fadeOut, dur)).toFixed(3)}:d=${Math.min(clip.fadeOut, dur).toFixed(3)}:alpha=1`,
    );
  }

  const offset = renderStart > 0 ? `+${renderStart.toFixed(3)}/TB` : '';
  steps.push(`setpts=PTS-STARTPTS${offset}`);
  // Le PTS de la 1re image est forcé à la borne basse de la fenêtre : en
  // aperçu ancré, la source est avancée de `leadIn` via `-ss` pour décoder
  // une image correcte, et ce `fps` réaligne l'image affichée sur `renderStart`.
  // `start_time` + `round=near` amortit l'arrondi au frame le plus proche.
  steps.push(`fps=fps=${fps}:start_time=${renderStart.toFixed(3)}:round=near`);
  return `[${sourceIndex}:v]${steps.join(',')}[v${inputIdx}]`;
}

/** Formate une valeur de couleur parser-safe (`#rrggbb`, `#rrggbb@a`, `red`). */
function ffmpegColorValue(color: string): string {
  const converted = toFfmpegColor(color);
  if (converted.includes(':')) return `'#ffffff'`;
  return converted.startsWith('#') ? `'${converted}'` : converted;
}

/**
 * Filtre `drawtext` d'un clip texte, calé sur les PTS globaux de la timeline
 * (`enable=between(t,…)`, dégradés d'alpha calculés sur `t`).
 *
 * - `fontfile=` TOUJOURS présent (police système résolue) : sans lui, drawtext
 *   peut échouer silencieusement (aucun texte à l'aperçu ni à l'export).
 * - Coordonnées en pixels d'image (`W`/`H` résolus) plutôt qu'en `w`/`h`, qui
 *   sont réévalués par image avant `scale`/`setsar` (boîte hors cadre).
 * - Aucune virgule non échappée : `drawtext=` est un filtre dont les options
 *   sont séparées par `:`, le parser de filtres couperait l'expression.
 * - `alpha` numérique constant (pas d'expression) : sur entrée RGBA, une
 *   expression alpha est évaluée une seule fois (première image), ce qui rend
 *   le texte invisible hors du début du clip.
 */
export function buildDrawtextFilter(
  clip: Clip,
  W: number,
  H: number,
  renderStart: number = clip.start,
  renderDur: number = durOf(clip),
): string | null {
  const content = clip.text.content.trim();
  if (!content) return null;

  const fontFile = resolveTypographyFont(clip);
  const fontValue = fontFile ? resolveFontFileValue(fontFile) : null;

  const dur = Math.max(0.01, renderDur);
  const geo = drawtextOptionsFor(clip.text, { canvasW: W, canvasH: H });
  const fs = geo.fontsize;

  if (clip.text.gradient) {
    console.warn(
      `[ffmpeg] Dégradé de texte ignoré pour « ${clip.name} » : drawtext ne projette pas de dégradé fiable, ` +
        `teinte moyenne ${geo.fontcolor} appliquée (angle ${clip.text.gradient.angle}° non rendu).`,
    );
  }

  // `fontfile` termine toujours la liste d'options : un chemin Windows échappé
  // (`C\:/…`) reste ainsi le dernier token, sans quote parasite ni caractère
  // ambigu après lui. Sans police résolue, `drawtext` reste supporté par
  // ffmpeg via fontconfig (le texte n'est jamais muet).
  const parts = [
    `fontsize=${fs}`,
    `fontcolor=${ffmpegColorValue(geo.fontcolor)}`,
    `x=${escapeGraphExpression(geo.x)}`,
    `y=${escapeGraphExpression(geo.y)}`,
    `borderw=${geo.borderw}`,
    `bordercolor=${ffmpegColorValue(geo.bordercolor)}`,
    `shadowx=${geo.shadowx}`,
    `shadowy=${geo.shadowy}`,
    `shadowcolor=${ffmpegColorValue(geo.shadowcolor)}`,
    `line_spacing=${geo.line_spacing}`,
    `text_align=${geo.text_align}`,
    `enable=${escapeEnableExpression(
      `between(t,${renderStart.toFixed(3)},${(renderStart + dur).toFixed(3)})`,
    )}`,
  ];

  if (clip.text.bg && clip.text.bg !== 'transparent') {
    parts.push(
      `box=1`,
      `boxcolor=${ffmpegColorValue(clip.text.bg)}`,
      `boxborderw=${Math.max(4, Math.round(fs * 0.28))}`,
    );
  }

  if (clip.opacity < 0.999) {
    parts.push(`alpha=${clamp(clip.opacity, 0, 1).toFixed(3)}`);
  }

  if (fontValue) parts.push(`fontfile=${fontValue.value}`);
  // `text` en DERNIÈRE position : sa valeur peut contenir des espaces
  // d'espacement de lettres (voir `applyLetterSpacing`). Un parseur d'options
  // tolère un blanc après `key=`, mais pas l'inverse.
  parts.push(`text=${escapeDrawtext(geo.text)}`);
  return `drawtext=${parts.join(':')}`;
}

/**
 * Chaîne audio d'un clip : `[<sourceIndex>:a]…filtres…[<outLabel>]`.
 * Les PTS sont recalés à 0 puis décalés du `start` timeline (les PTS négatifs
 * sont clampés à 0 par ffmpeg, ce qui rend `adelay` inutile et garantit un
 * positionnement identique sur les deux canaux).
 */
export function buildAudioChain(
  clip: Clip,
  track: Track,
  sourceIndex: number,
  outLabel: string,
  renderStart: number = clip.start,
  renderDur: number = durOf(clip),
): string {
  const dur = Math.max(0.01, renderDur);
  const steps: string[] = ['asetpts=PTS-STARTPTS'];

  if (clip.kind === 'audio') {
    const fx = clip.fx;
    if (fx.highpass > 20) steps.push(`highpass=f=${Math.round(fx.highpass)}`);
    if (fx.low !== 0) steps.push(`equalizer=f=180:t=q:w=1:g=${fx.low.toFixed(1)}`);
    if (fx.presence !== 0) steps.push(`equalizer=f=2600:t=q:w=1.1:g=${fx.presence.toFixed(1)}`);
    if (fx.air !== 0) steps.push(`equalizer=f=9000:t=q:w=1:g=${fx.air.toFixed(1)}`);
    if (fx.gate > 0.05) {
      const threshDb = -72 + fx.gate * 42;
      const threshLin = clamp(Math.pow(10, threshDb / 20), 0.0001, 0.5);
      steps.push(`agate=threshold=${threshLin.toFixed(5)}:ratio=4`);
    }
    if (fx.comp > 0.02) {
      const threshold = (-20 - 26 * fx.comp).toFixed(1);
      const ratio = (1 + 7 * fx.comp).toFixed(2);
      steps.push(`acompressor=threshold=${threshold}dB:ratio=${ratio}:attack=6:release=200`);
    }
  }

  const vol = clamp(clip.volume * track.volume, 0, 2);
  if (Math.abs(vol - 1) > 0.01) steps.push(`volume=${vol.toFixed(3)}`);
  if (clip.fadeIn > 0) steps.push(`afade=t=in:st=0:d=${Math.min(clip.fadeIn, dur).toFixed(3)}`);
  if (clip.fadeOut > 0) {
    const fadeOutDur = Math.min(clip.fadeOut, dur);
    steps.push(`afade=t=out:st=${Math.max(0, dur - fadeOutDur).toFixed(3)}:d=${fadeOutDur.toFixed(3)}`);
  }

  steps.push('aresample=48000');
  steps.push('aformat=sample_rates=48000:channel_layouts=stereo');
  const offset = renderStart > 0 ? `+${renderStart.toFixed(3)}/TB` : '';
  steps.push(`asetpts=PTS-STARTPTS${offset}`);

  return `[${sourceIndex}:a]${steps.join(',')}[${outLabel}]`;
}

export function compileFfmpegArgs(
  project: Project,
  options: {
    width: number;
    height: number;
    fps: number;
    includeAudio: boolean;
    /** Durée imposée du graphe (aperçu d'une seule image). */
    forceDuration?: number;
    /** `false` = export audio seul : aucun nœud/clip visuel dans le graphe. */
    includeVideo?: boolean;
    /**
     * Rendu de l'instant `startTime` (aperçu d'une image). Les sources visuelles
     * sont avancées de `-ss startTime+leadIn` ; le graphe est monté en PTS
     * relatifs à cet instant puis recalé en sortie (sinon ffmpeg ne produit
     * aucune frame). Les PTS internes (`enable`, `drawtext`) restent timeline.
     */
    startTime?: number;
    /** Variante interne de `startTime` (leadIn configurable), utilisée par `renderPreviewFrame`. */
    preview?: { renderAt: number; leadIn?: number };
  },
): { inputArgs: string[]; filterComplex: string; mapArgs: string[] } {
  const { width: W, height: H, fps, includeAudio, forceDuration, includeVideo = true } = options;
  // `startTime` (contrat public) == mode aperçu ancré, décode en amont de 0,1 s.
  const preview =
    options.preview ??
    (typeof options.startTime === 'number' && Number.isFinite(options.startTime)
      ? { renderAt: Math.max(0, options.startTime), leadIn: 0.1 }
      : undefined);
  const total = Math.max(0.1, forceDuration ?? totalDurationOf(project));
  const assetById = new Map(project.library.map((a) => [a.id, a]));

  const inputArgs: string[] = [];
  // Compteur UNIQUE des entrées : incrémenté exactement quand un `-i` est ajouté.
  // Toute omission de source doit donc se décider AVANT d'appeler `pushInput`.
  let inputIdx = 0;
  const pushInput = (args: string[]): number => {
    const index = inputIdx;
    inputArgs.push(...args);
    inputIdx += 1;
    return index;
  };

  // Découpe pour les sources visuelles : `-ss` absolu si aperçu ancré, sinon
  // `clip.in` (décodage rapide).
  const sourceWindow = (clip: Clip): { ss: number; t: number } => {
    const dur = durOf(clip);
    if (preview) {
      const leadIn = Math.max(0, preview.leadIn ?? 0);
      const streamLen = Math.max(dur, clip.out);
      return {
        ss: Math.max(0, preview.renderAt + leadIn),
        t: preview.renderAt + leadIn - clip.in + streamLen + 0.1,
      };
    }
    return { ss: clip.in, t: dur };
  };

  // Fenêtre réellement rendue (aperçu ancré) + PTS timeline de la 1re image.
  let renderStart = 0;
  let renderDur = 0;
  let sourceStart = 0;
  // Convertit un instant timeline d'un clip en PTS du graphe : relatif à
  // `renderAt` en aperçu (graphe monté à 0 puis décalé à la sortie).
  let endAt = (t: number): number => t;
  if (preview) {
    const leadIn = Math.max(0, preview.leadIn ?? 0);
    renderStart = Math.max(0, preview.renderAt - leadIn);
    renderDur = Math.max(0.1, total + (preview.renderAt - renderStart));
    // Le graphe est monté ENTIÈREMENT en PTS relatifs à `renderAt` : sources à 0
    // et overlays/textes calés sur la même origine. Aucun décalage en sortie
    // (sinon `overlay enable` et la sélection `-frames:v 1` divergent et
    // ffmpeg jette l'image).
    sourceStart = 0;
    endAt = (t) => Math.max(0, t - preview.renderAt);
  }

  // Aperçu ancré : le graphe est monté en PTS RELATIFS à `renderAt` (base et
  // sources à 0) puis décalé une seule fois APRÈS `overlay`. Décaler les entrées
  // d'`overlay` (PTS non nuls + `enable`) fait jeter toutes les images par
  // ffmpeg 8 (JPEG noir) ; monter à 0 et décaler en aval fonctionne.
  // La base couvre toute la timeline (décalée de `renderAt`) : un overlay de
  // clip décalé (`start > 0`) reste ainsi dans le graphe.
  const baseDur = preview ? Math.max(renderDur, sourceStart + renderDur) : total;
  const baseLabel = `color=c=black:s=${W}x${H}:d=${baseDur.toFixed(3)}:r=${fps}[base0]`;
  // Audio seul : pas de base visuelle (ffmpeg 8 refuse un label non consommé).
  const filterParts: string[] = includeVideo ? [baseLabel] : [];

  const activeAudible = (clip: Clip, track: Track): boolean =>
    includeAudio &&
    clip.enable_audio !== false &&
    !track.muted &&
    !clip.muted &&
    clip.volume > 0 &&
    track.volume > 0;

  let vLayer = 'base0';
  let vStep = 0;
  const audioLabels: string[] = [];

  // Empilement explicite : les pistes texte (sous-titres, titres) sont
  // toujours incrustées AU-DESSUS des pistes vidéo, quel que soit leur
  // ordre dans le projet. L'ordre relatif est conservé au sein de chaque groupe.
  const visible = project.tracks.filter((t) => !t.hidden);
  const orderedTracks = includeVideo
    ? [...visible.filter((t) => t.type !== 'text').reverse(), ...visible.filter((t) => t.type === 'text').reverse()]
    : visible.filter((t) => t.type === 'audio');

  for (const track of orderedTracks) {
    const clips = [...track.clips].sort((a, b) => a.start - b.start);
    for (const clip of clips) {
      const dur = durOf(clip);

      // Audio seul : seuls les clips audio ouvrent une entrée ffmpeg (sinon
      // `inputIdx` dérive par rapport aux `-i` réellement ajoutés).
      if (!includeVideo && clip.kind !== 'audio') continue;

      if (clip.kind === 'text') {
        // Aperçu : le graphe est monté en PTS relatifs (`renderAt` = 0) et décalé
        // APRÈS `drawtext`. Les textes doivent donc être calés sur cette même
        // origine relative ; à l'export ils gardent leurs PTS timeline.
        const dtStart = preview ? endAt(clip.start) : clip.start;
        // Aperçu : la fenêtre `enable` du texte couvre le graphe relatif entier
        // (tout texte présent au `startTime` demandé doit s'afficher).
        const dtDur = preview ? baseDur : dur;
        const dt = buildDrawtextFilter(clip, W, H, dtStart, dtDur);
        if (dt) {
          vStep += 1;
          const nextLabel = `base${vStep}`;
          // `drawtext` est OBLIGATOIREMENT introduit par un séparateur `,` :
          // c'est ce qui fait du parser d'options (et non du parser de filtres)
          // le propriétaire des `\,` de `enable` (sinon « No such filter »).
          // Sortie `yuv420p` par défaut (aucune conversion d'alpha risquée).
          filterParts.push(`[${vLayer}]format=rgba,${dt},format=yuv420p[${nextLabel}]`);
          vLayer = nextLabel;
        }
        continue;
      }

      if (!clip.sourcePath) continue;

      if (clip.kind === 'audio') {
        // Aucune entrée ouverte si le clip n'est pas audible : la décision est
        // prise AVANT `pushInput`, donc `inputIdx` ne dérive jamais.
        if (!activeAudible(clip, track)) continue;
        const idx = pushInput(['-ss', clip.in.toFixed(3), '-t', dur.toFixed(3), '-i', clip.sourcePath]);
        const aLabel = `a${idx}`;
        filterParts.push(buildAudioChain(clip, track, idx, aLabel, preview ? endAt(clip.start) : clip.start, dur));
        audioLabels.push(`[${aLabel}]`);
        continue;
      }

      // Clip visuel (vidéo ou image) : exactement UN `-i`, donc UN compteur.
      const win = sourceWindow(clip);
      const idx =
        clip.kind === 'image'
          ? pushInput(['-loop', '1', '-t', win.t.toFixed(3), '-i', clip.sourcePath])
          : pushInput(['-ss', win.ss.toFixed(3), '-t', win.t.toFixed(3), '-i', clip.sourcePath]);

      filterParts.push(
        preview
          ? buildVisualChain(clip, idx, W, H, fps, idx, 0, renderDur)
          : buildVisualChain(clip, idx, W, H, fps),
      );
      vStep += 1;
      const nextLabel = `base${vStep}`;
      const ox = Math.round(clip.x * W);
      const oy = Math.round(clip.y * H);
      // Export : PTS timeline, `enable` borné par le `start` réel du clip.
      const overlayStart = preview ? 0 : Math.max(0, clip.start);
      // Aperçu : la source est avancée de `renderAt` (`-ss`), donc la fenêtre
      // overlay court de `-renderAt` à `renderAt + baseDur` (PTS relatifs).
      const overlayEnd = Math.max(
        overlayStart + 0.001,
        preview ? sourceStart + baseDur : overlayStart + dur,
      );
      filterParts.push(
        `[${vLayer}][v${idx}]overlay=x=(W-w)/2+(${ox}):y=(H-h)/2+(${oy}):eof_action=pass:enable=${escapeEnableExpression(`between(t,${overlayStart.toFixed(3)},${overlayEnd.toFixed(3)})`)}[${nextLabel}]`,
      );
      vLayer = nextLabel;

      // Audio d'un clip vidéo : même entrée que la vidéo (source unique).
      if (clip.kind === 'video' && activeAudible(clip, track)) {
        const asset = clip.mediaId ? assetById.get(clip.mediaId) : undefined;
        if (asset?.hasAudio) {
          const aLabel = `a${idx}`;
          filterParts.push(buildAudioChain(clip, track, idx, aLabel, preview ? endAt(clip.start) : clip.start, dur));
          audioLabels.push(`[${aLabel}]`);
        }
      }
    }
  }

  const mapArgs: string[] = [];
  if (includeVideo) {
    // Aperçu : graphe déjà en PTS relatifs (image demandée = image 0), donc
    // AUCUN décalage de sortie.
    filterParts.push(`[${vLayer}]format=yuv420p[vout]`);
    mapArgs.push('-map', '[vout]');
  }

  if (includeAudio && audioLabels.length > 0) {
    // Mix : chaque segment commence par ses labels d'entrée et finit par son
    // label de sortie. On ne concatène JAMAIS un label avec un filtre
    // (BUG-01 : `…:normalize=0loudnorm`, BUG-02 : `0loudnorm=I=-16`).
    // `audioLabels` contient déjà les labels entre crochets (`[a0]`).
    const inputs = audioLabels.join('');
    const mixChain =
      audioLabels.length === 1
        ? `${inputs}anull[mixout]`
        : `${inputs}amix=inputs=${audioLabels.length}:duration=longest:normalize=0[mixout]`;
    // Fenêtre audio finale, en PTS timeline : ici l'origine audio est 0 (pas de
    // `setpts+PTS` sur le mix), donc la fenêtre s'étend sur toute la durée rendue.
    // Hors aperçu `renderDur` vaut 0 (il n'est calculé qu'en mode `preview`) :
    // utiliser `total` sous peine de couper l'audio à 0,1 s à l'export.
    const audioEnd = Math.max(0.1, preview ? renderDur : total);

    // 1) Étalonnage du mix sur toute la durée : silence d'appoint (loudnorm ne
    //    doit pas mesurer une piste courte isolément) puis normalisation EBU
    //    R128 (voix off + ambiances, quel que soit le nombre de pistes).
    filterParts.push(mixChain);
    filterParts.push(
      `[mixout]aresample=48000,apad=whole_dur=${audioEnd.toFixed(3)},` +
        `atrim=0:${audioEnd.toFixed(3)},asetpts=PTS-STARTPTS,loudnorm=I=-16:TP=-1.5:LRA=11[loud]`,
    );
    // 2) Chaîne finale explicite `…,loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000,apad=…`.
    filterParts.push(
      `[loud]asetpts=PTS-STARTPTS,aresample=48000` +
        `,apad=whole_dur=${audioEnd.toFixed(3)},atrim=0:${audioEnd.toFixed(3)},asetpts=PTS-STARTPTS[aout]`,
    );
    mapArgs.push('-map', '[aout]');
  }

  return {
    inputArgs,
    filterComplex: filterParts.join(';'),
    mapArgs,
  };
}

export async function renderPreviewFrame(
  project: Project,
  atTime: number,
  maxWidth = 640,
): Promise<{ mimeType: 'image/jpeg'; data: string; width: number; height: number }> {
  const [rawW, rawH] = RATIOS[project.ratio] ?? RATIOS['16:9'];
  const scale = Math.min(1, maxWidth / rawW);
  const W = Math.max(2, Math.round((rawW * scale) / 2) * 2);
  const H = Math.max(2, Math.round((rawH * scale) / 2) * 2);

  // Rendu ANCRÉ sur `atTime` (option `startTime` de `compileFfmpegArgs`) :
  // le graphe est celui de la timeline complète, lu sur les PTS de la timeline.
  //   - sources visuelles avancées de `-ss atTime + leadIn` (leadIn = décode
  //     en amont pour les filtres à mémoire : fade, eq, blur…) ;
  //   - PTS de sortie recalés pour que l'image de `atTime` soit en PTS 0
  //     (sinon ffmpeg 8 ne produit aucune frame → JPEG noir).
  // Aucun clip n'est supprimé/recollé : `enable`, `drawtext` et fades restent
  // exacts. `forceDuration` borne le graphe à 1,5 s à partir de `atTime`.
  const timelineTotal = totalDurationOf(project);
  const renderAt = clamp(atTime, 0, Math.max(0, timelineTotal - 0.1));
  const previewOpts = { renderAt, leadIn: 0.1 };

  const tmpOut = path.join(os.tmpdir(), `cutdock-frame-${uid()}.jpg`);
  try {
    const { inputArgs, filterComplex, mapArgs } = compileFfmpegArgs(project, {
      width: W,
      height: H,
      fps: 25,
      includeAudio: false,
      forceDuration: 1.5,
      preview: previewOpts,
    });

    // Mono-image par DÉSACTIVATION de la synchronisation d'entrée
    // (`-vsync 0` avec `-frames:v 1`). `-ss 0` en sortie est un seek : sur un
    // graphe composité (`overlay`, `setpts=PTS-STARTPTS`) il peut être calé sur
    // un timestamp différent de celui de `overlay`/`overlay enable`, et ffmpeg
    // jette alors toutes les images (JPEG noir).
    await execFileAsync(
      FFMPEG_BIN,
      [
        '-y', ...inputArgs, '-filter_complex', filterComplex, ...mapArgs,
        '-frames:v', '1', '-vsync', '0', '-q:v', '4', tmpOut,
      ],
      { timeout: 300000, maxBuffer: 8 * 1024 * 1024 },
    );

    const buf = await fs.readFile(tmpOut);
    return { mimeType: 'image/jpeg', data: buf.toString('base64'), width: W, height: H };
  } finally {
    await fs.rm(tmpOut, { force: true }).catch(() => {});
  }
}

export interface ExportOptions {
  project: Project;
  outputPath: string;
  fps?: number;
  onProgress?: (progress: number) => void;
  signal?: AbortSignal;
  /** Résolution de sortie custom (paire, 240..4320). Défaut : ratio du projet. */
  width?: number;
  height?: number;
  /** Export audio seul (m4a/mp3) : aucune piste vidéo mappée. */
  audioOnly?: boolean;
  /** Trim sur la timeline complète (secondes, base timeline). */
  range?: { start: number; end: number };
  /** Nom du profil d'export (`tiktok`, `reels`, `shorts`, `youtube`, `master`). */
  profile?: string;
}

const AUDIO_ONLY_EXTS = new Set(['.m4a', '.mp3', '.aac', '.wav', '.ogg']);

function assertExportDimension(name: 'width' | 'height', value: number): number {
  if (!Number.isInteger(value) || value % 2 !== 0) {
    throw new Error(`Résolution d’export invalide : ${name}=${value} doit être un entier pair.`);
  }
  if (value < MIN_EXPORT_DIMENSION || value > MAX_EXPORT_DIMENSION) {
    throw new Error(
      `Résolution d’export invalide : ${name}=${value} hors bornes (${MIN_EXPORT_DIMENSION}..${MAX_EXPORT_DIMENSION}).`,
    );
  }
  return value;
}

export async function exportProject(
  options: ExportOptions,
): Promise<{ outputPath: string; duration: number; sizeBytes: number }> {
  const { project, outputPath, fps: fpsOption, onProgress, signal, width, height, audioOnly = false, range, profile } = options;

  const timelineTotal = totalDurationOf(project);
  if (timelineTotal <= 0) {
    throw new Error('La timeline est vide : ajoutez au moins un clip avant d’exporter.');
  }

  // Trim (base timeline) : décalage `-ss` en entrée, durée `-t` en sortie.
  const tStart = range ? Number(range.start) : 0;
  const tEnd = range ? Number(range.end) : timelineTotal;
  if (!Number.isFinite(tStart) || !Number.isFinite(tEnd) || tStart < 0 || tEnd <= tStart) {
    throw new Error(
      `Plage d’export invalide : [${range?.start ?? 0}, ${range?.end ?? timelineTotal}] (attendu 0 <= start < end).`,
    );
  }
  const total = Math.min(tEnd, timelineTotal) - tStart;
  if (total <= 0) {
    throw new Error('Plage d’export vide : la plage demandée est hors de la timeline.');
  }

  const resolvedProfile = profile ? resolveExportProfile(profile) : null;

  let W: number;
  let H: number;
  if (width !== undefined || height !== undefined) {
    const [defW, defH] = RATIOS[project.ratio] ?? RATIOS['16:9'];
    const rawW = width ?? resolvedProfile?.width ?? defW;
    const rawH = height ?? resolvedProfile?.height ?? defH;
    W = assertExportDimension('width', rawW);
    H = assertExportDimension('height', rawH);
  } else if (resolvedProfile) {
    W = resolvedProfile.width;
    H = resolvedProfile.height;
  } else {
    [W, H] = RATIOS[project.ratio] ?? RATIOS['16:9'];
  }

  const fps = fpsOption ?? resolvedProfile?.fps ?? 30;
  await fs.mkdir(path.dirname(outputPath), { recursive: true });

  // Audio seul : graphe compilé sans nœuds vidéo (ffmpeg 8 refuse tout label
  // de filtre non consommé).
  const { inputArgs, filterComplex, mapArgs } = compileFfmpegArgs(project, {
    width: W,
    height: H,
    fps,
    includeAudio: true,
    includeVideo: !audioOnly,
  });

  const ext = path.extname(outputPath).toLowerCase();
  if (audioOnly && !AUDIO_ONLY_EXTS.has(ext)) {
    throw new Error(`Export audio seul : extension ${ext || '(aucune)'} non supportée (utilisez .m4a ou .mp3).`);
  }
  if (!audioOnly && ext === '.webm' && resolvedProfile) {
    throw new Error('Le profil d’export sélectionné produit un MP4 : extension .webm incompatible.');
  }

  const codecArgs = audioOnly
    ? resolvedProfile
      ? resolvedProfile.audioOnlyCodecArgs
      : ext === '.mp3'
        ? ['-c:a', 'libmp3lame', '-b:a', '192k', '-vn']
        : ['-c:a', 'aac', '-b:a', '192k', '-vn', '-movflags', '+faststart']
    : resolvedProfile
      ? resolvedProfile.codecArgs
      : ext === '.webm'
        ? ['-c:v', 'libvpx-vp9', '-crf', '30', '-b:v', '0', '-c:a', 'libopus']
        : ['-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart'];

  // Sans plage : comportement historique (aucun trim). Avec plage : `-ss` en
  // entrée (décodage rapide) et `-t` = durée de la plage en sortie.
  const trimInputArgs = tStart > 0 ? ['-ss', tStart.toFixed(3), ...inputArgs] : inputArgs;
  const audioMissing = audioOnly && !filterComplex.includes('[aout]');
  if (!audioMissing && resolvedProfile?.maxDurationSec && total > resolvedProfile.maxDurationSec) {
    throw new Error(
      `Durée ${total.toFixed(1)}s supérieure à la limite du profil ${resolvedProfile.name} (${resolvedProfile.maxDurationSec}s).`,
    );
  }

  const args = [
    '-y',
    ...trimInputArgs,
    '-filter_complex',
    filterComplex,
    ...mapArgs,
    '-t',
    total.toFixed(3),
    ...codecArgs,
    '-progress',
    'pipe:1',
    '-nostats',
    outputPath,
  ];
  if (audioMissing) {
    throw new Error('Export audio seul impossible : la timeline ne contient aucune piste audio audible.');
  }

  await new Promise<void>((resolve, reject) => {
    const child = spawn(FFMPEG_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderrTail = '';

    const onAbort = () => {
      child.kill('SIGTERM');
      reject(new Error('Export annulé.'));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      const match = /out_time_us=(\d+)/g;
      let m: RegExpExecArray | null;
      while ((m = match.exec(text)) !== null) {
        const sec = Number(m[1]) / 1_000_000;
        if (onProgress && Number.isFinite(sec)) {
          onProgress(clamp(sec / total, 0, 0.99));
        }
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2500);
    });

    child.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (code === 0) {
        onProgress?.(1);
        resolve();
      } else {
        reject(new Error(`FFmpeg a échoué (code ${code}) : ${stderrTail.trim()}`));
      }
    });
  });

  const stat = await fs.stat(outputPath);
  return { outputPath, duration: total, sizeBytes: stat.size };
}