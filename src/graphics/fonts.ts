/**
 * Résolution des familles de polices pour `drawtext`.
 *
 * Aucune police n'est copiée ni créée : on référence les fichiers `.ttf`/`.otf`
 * réellement présents sur le disque (répertoire `CUTDOCK_FONTS_DIR` puis
 * répertoires système). ffmpeg reçoit le chemin absolu échappé par
 * `escapeFontFileValue` (cf. `src/engine/ffmpeg.ts`).
 */
import fsSync from 'node:fs';
import path from 'node:path';

export type FontWeightName = 'normal' | 'bold' | 'black';

export type AvailableFont = {
  /** Identifiant logique stable accepté par `resolveFont({ family })`. */
  id: string;
  /** Libellé lisible (famille + graisse + italique). */
  label: string;
  /** Chemin absolu du fichier de police. */
  path: string;
  /** Graisse de la variante : `normal`, `bold` ou `black`. */
  weight: string;
};

type FontFace = {
  fileName: string;
  weight: FontWeightName;
  italic: boolean;
  /** Famille logique supplémentaire (ex. `Impact` sert aussi de fallback `black`). */
  aliasFamily?: string;
};

type FontFamily = { family: string; label: string; faces: readonly FontFace[] };

const REGULAR = { weight: 'normal', italic: false } as const;
const BOLD = { weight: 'bold', italic: false } as const;
const ITALIC = { weight: 'normal', italic: true } as const;
const BOLD_ITALIC = { weight: 'bold', italic: true } as const;

/**
 * Familles attendues : chaque face liste les fichiers candidats (premier
 * existant retenu). Nomenclature Windows d'abord, variantes libres
 * (Linux/macOS) en repli.
 */
const KNOWN_FAMILIES: readonly FontFamily[] = [
  {
    family: 'Arial',
    label: 'Arial',
    faces: [
      { fileName: 'arial.ttf', ...REGULAR },
      { fileName: 'arialbd.ttf', ...BOLD },
      { fileName: 'ariali.ttf', ...ITALIC },
      { fileName: 'arialbi.ttf', ...BOLD_ITALIC },
      { fileName: 'Arial.ttf', ...REGULAR },
      { fileName: 'LiberationSans-Regular.ttf', ...REGULAR },
      { fileName: 'LiberationSans-Bold.ttf', ...BOLD },
      { fileName: 'LiberationSans-Italic.ttf', ...ITALIC },
      { fileName: 'LiberationSans-BoldItalic.ttf', ...BOLD_ITALIC },
    ],
  },
  {
    family: 'Impact',
    label: 'Impact',
    // Impact n'existe qu'en une graisse : elle sert aussi de `black`.
    // Les doublons de nom de fichier sont dédupliqués par `listAvailableFonts`.
    faces: [
      { fileName: 'impact.ttf', ...REGULAR, aliasFamily: 'Impact Black' },
      { fileName: 'impact.ttf', ...BOLD },
      { fileName: 'Impact.ttf', ...REGULAR },
      { fileName: 'Anton-Regular.ttf', ...REGULAR },
    ],
  },
  {
    family: 'Segoe UI',
    label: 'Segoe UI',
    faces: [
      { fileName: 'segoeui.ttf', ...REGULAR },
      { fileName: 'segoeuib.ttf', ...BOLD },
      { fileName: 'segoeuii.ttf', ...ITALIC },
      { fileName: 'segoeuiz.ttf', ...BOLD_ITALIC },
    ],
  },
  {
    family: 'Georgia',
    label: 'Georgia',
    faces: [
      { fileName: 'georgia.ttf', ...REGULAR },
      { fileName: 'georgiab.ttf', ...BOLD },
      { fileName: 'georgiai.ttf', ...ITALIC },
      { fileName: 'georgiaz.ttf', ...BOLD_ITALIC },
      { fileName: 'Georgia.ttf', ...REGULAR },
    ],
  },
  {
    family: 'Verdana',
    label: 'Verdana',
    faces: [
      { fileName: 'verdana.ttf', ...REGULAR },
      { fileName: 'verdanab.ttf', ...BOLD },
      { fileName: 'verdanai.ttf', ...ITALIC },
      { fileName: 'verdanaz.ttf', ...BOLD_ITALIC },
      { fileName: 'Verdana.ttf', ...REGULAR },
    ],
  },
  {
    family: 'Tahoma',
    label: 'Tahoma',
    faces: [
      { fileName: 'tahoma.ttf', ...REGULAR },
      { fileName: 'tahomabd.ttf', ...BOLD },
      { fileName: 'Tahoma.ttf', ...REGULAR },
    ],
  },
  {
    family: 'Times New Roman',
    label: 'Times New Roman',
    faces: [
      { fileName: 'times.ttf', ...REGULAR },
      { fileName: 'timesbd.ttf', ...BOLD },
      { fileName: 'timesi.ttf', ...ITALIC },
      { fileName: 'timesbi.ttf', ...BOLD_ITALIC },
      { fileName: 'Times New Roman.ttf', ...REGULAR },
      { fileName: 'LiberationSerif-Regular.ttf', ...REGULAR },
      { fileName: 'LiberationSerif-Bold.ttf', ...BOLD },
    ],
  },
  {
    family: 'Courier New',
    label: 'Courier New',
    faces: [
      { fileName: 'cour.ttf', ...REGULAR },
      { fileName: 'courbd.ttf', ...BOLD },
      { fileName: 'couri.ttf', ...ITALIC },
      { fileName: 'courbi.ttf', ...BOLD_ITALIC },
      { fileName: 'LiberationMono-Regular.ttf', ...REGULAR },
      { fileName: 'LiberationMono-Bold.ttf', ...BOLD },
    ],
  },
  {
    family: 'Calibri',
    label: 'Calibri',
    faces: [
      { fileName: 'calibri.ttf', ...REGULAR },
      { fileName: 'calibrib.ttf', ...BOLD },
      { fileName: 'calibrii.ttf', ...ITALIC },
      { fileName: 'calibriz.ttf', ...BOLD_ITALIC },
    ],
  },
  {
    family: 'Helvetica',
    label: 'Helvetica',
    faces: [
      { fileName: 'Helvetica.ttc', ...REGULAR },
      { fileName: 'HelveticaNeue.ttc', ...REGULAR },
      { fileName: 'Arial.ttf', ...REGULAR },
    ],
  },
  {
    family: 'DejaVu Sans',
    label: 'DejaVu Sans',
    faces: [
      { fileName: 'DejaVuSans.ttf', ...REGULAR },
      { fileName: 'DejaVuSans-Bold.ttf', ...BOLD },
      { fileName: 'DejaVuSans-Oblique.ttf', ...ITALIC },
      { fileName: 'DejaVuSans-BoldOblique.ttf', ...BOLD_ITALIC },
    ],
  },
  {
    family: 'Noto Sans',
    label: 'Noto Sans',
    faces: [
      { fileName: 'NotoSans-Regular.ttf', ...REGULAR },
      { fileName: 'NotoSans-Bold.ttf', ...BOLD },
      { fileName: 'NotoSans-Italic.ttf', ...ITALIC },
      { fileName: 'NotoSans-BoldItalic.ttf', ...BOLD_ITALIC },
    ],
  },
];

const FONT_EXTENSIONS = new Set(['.ttf', '.otf', '.ttc']);

function isFontFile(filePath: string): boolean {
  if (!FONT_EXTENSIONS.has(path.extname(filePath).toLowerCase())) return false;
  try {
    const stat = fsSync.statSync(filePath);
    return stat.isFile() && stat.size > 1024;
  } catch {
    return false;
  }
}

/** Répertoires système courants (hors `CUTDOCK_FONTS_DIR`). */
function systemFontDirs(): string[] {
  if (process.platform === 'win32') {
    const dirs = ['C:/Windows/Fonts'];
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) dirs.push(path.join(localAppData, 'Microsoft', 'Windows', 'Fonts'));
    return dirs;
  }
  if (process.platform === 'darwin') {
    const home = process.env.HOME ?? '';
    return [
      '/System/Library/Fonts',
      '/System/Library/Fonts/Supplemental',
      '/Library/Fonts',
      home ? path.join(home, 'Library/Fonts') : '',
    ].filter((dir) => dir.length > 0);
  }
  const home = process.env.HOME ?? '';
  return [
    '/usr/share/fonts',
    '/usr/local/share/fonts',
    home ? path.join(home, '.fonts') : '',
    home ? path.join(home, '.local/share/fonts') : '',
  ].filter((dir) => dir.length > 0);
}

function fontDirs(): string[] {
  const override = process.env.CUTDOCK_FONTS_DIR?.trim();
  return override ? [override, ...systemFontDirs()] : systemFontDirs();
}

/** Index `basename(lowercase)` → chemin réel, construit une fois par processus. */
let cachedIndex: Map<string, string> | null = null;

function buildFontIndex(): Map<string, string> {
  const index = new Map<string, string>();
  const seenDirs = new Set<string>();
  for (const dir of fontDirs()) {
    let key: string;
    try {
      key = path.resolve(dir).toLowerCase();
    } catch {
      continue;
    }
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    let entries: fsSync.Dirent[];
    try {
      entries = fsSync.readdirSync(dir, { withFileTypes: true, recursive: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!FONT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
      const full = path.join(entry.parentPath, entry.name);
      const base = entry.name.toLowerCase();
      // Le premier répertoire prioritaire gagne (override utilisateur inclus).
      if (!index.has(base)) index.set(base, full);
    }
  }
  return index;
}

function getFontIndex(): Map<string, string> {
  cachedIndex ??= buildFontIndex();
  return cachedIndex;
}

/** Vide le cache mémoire (tests, ajout de polices à chaud). */
export function resetFontCache(): void {
  cachedIndex = null;
}

/** Variantes réellement présentes sur le disque, triées par libellé. */
export function listAvailableFonts(): AvailableFont[] {
  const index = getFontIndex();
  const fonts: AvailableFont[] = [];
  const seen = new Set<string>();
  for (const family of KNOWN_FAMILIES) {
    for (const face of family.faces) {
      const found = index.get(face.fileName.toLowerCase());
      if (!found || seen.has(found.toLowerCase())) continue;
      seen.add(found.toLowerCase());
      const suffixes: string[] = [];
      if (face.weight === 'bold') suffixes.push('Bold');
      if (face.weight === 'black') suffixes.push('Black');
      if (face.italic) suffixes.push('Italic');
      const suffix = suffixes.length > 0 ? ` ${suffixes.join(' ')}` : '';
      fonts.push({
        id: `${family.family}${suffix}`,
        label: `${family.label}${suffix}`,
        path: found,
        weight: face.weight,
      });
    }
  }
  return fonts.sort((a, b) => a.label.localeCompare(b.label, 'fr'));
}

function normalizeFamily(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

/** Famille connue correspondant au nom fourni (accents/casse/espaces ignorés). */
function findKnownFamily(family: string): FontFamily | null {
  const wanted = normalizeFamily(family);
  for (const entry of KNOWN_FAMILIES) {
    const names = [entry.family, entry.label, ...entry.faces.map((f) => f.aliasFamily ?? '')];
    if (names.map(normalizeFamily).includes(wanted)) return entry;
  }
  return null;
}

/** Fichier réel d'une variante (graisse/italique) d'une famille connue. */
function pickFace(entry: FontFamily, weight: FontWeightName, italic: boolean): string | undefined {
  const index = getFontIndex();
  // `black` : graisse dédiée si la famille en a une, sinon `bold`, sinon la
  // variante régulière (Impact n'a qu'un seul dessin).
  const weights: FontWeightName[] =
    weight === 'black' ? ['black', 'bold', 'normal'] : weight === 'bold' ? ['bold', 'normal'] : ['normal'];
  // Repli italique -> droit : `fonts-dejavu-core` (CI Ubuntu) ne fournit PAS
  // les obliques (`DejaVuSans-Oblique.ttf` est dans `fonts-dejavu-extra`).
  // Sans ce repli, `resolveFont({ family: 'DejaVu Sans', italic: true })`
  // renvoyait `undefined` sur Linux alors qu'une variante droite existe.
  const italics = italic ? [true, false] : [false];
  for (const wantItalic of italics) {
    for (const wanted of weights) {
      for (const face of entry.faces) {
        if (face.weight !== wanted || face.italic !== wantItalic) continue;
        const found = index.get(face.fileName.toLowerCase());
        if (found) return found;
      }
    }
  }
  return undefined;
}

function firstFacePath(entry: FontFamily): string | undefined {
  const index = getFontIndex();
  for (const face of entry.faces) {
    const found = index.get(face.fileName.toLowerCase());
    if (found) return found;
  }
  return undefined;
}

/**
 * Copie une police dans un dossier privé CutDock (ex. `workspace/.cutdock-fonts`)
 * pour qu'elle soit exploitable quel que soit le contexte du processus ffmpeg
 * (les chemins `.ttc`/polices utilisateur peuvent échouer ailleurs).
 *
 * Idempotent : ne recopie pas un fichier déjà présent. Retourne le chemin
 * déployé, ou `undefined` si la copie échoue (`family` invalide, accès refusé).
 */
export function deployFontToPrivateFolder(fontPath: string, targetDir: string): string | undefined {
  const source = path.resolve(fontPath);
  if (!isFontFile(source)) return undefined;
  try {
    fsSync.mkdirSync(targetDir, { recursive: true });
    const target = path.join(targetDir, path.basename(source));
    if (!(fsSync.existsSync(target) && fsSync.statSync(target).size > 0)) {
      const tmp = `${target}.${process.pid}.tmp`;
      fsSync.copyFileSync(source, tmp);
      fsSync.renameSync(tmp, target);
    }
    return target;
  } catch {
    return undefined;
  }
}

/**
 * Chemin absolu réel de la police demandée, ou `undefined` si introuvable.
 *
 * - `family` accepte un chemin `.ttf/.otf/.ttc` (absolu ou relatif) ;
 * - `family` accepte un nom logique (`Arial`, `Arial Bold`, `Impact`…) ;
 * - `black` se replie sur `bold` quand la famille n'a pas cette graisse ;
 * - `italic`/`bold italic` se replient sur la variante la plus proche.
 */
export function resolveFont(options: {
  family?: string;
  weight?: FontWeightName;
  italic?: boolean;
}): string | undefined {
  const rawFamily = (options.family ?? '').trim();
  if (!rawFamily) return undefined;

  // Chemin de fichier direct.
  if (/[\\/]/.test(rawFamily) || FONT_EXTENSIONS.has(path.extname(rawFamily).toLowerCase())) {
    const resolved = path.resolve(rawFamily);
    if (isFontFile(resolved)) return resolved;
    return getFontIndex().get(path.basename(rawFamily).toLowerCase());
  }

  const weight: FontWeightName = options.weight ?? 'normal';
  const italic = options.italic === true;

  // Nom composé « Arial Bold » / « Arial Italic » (id renvoyé par `listAvailableFonts`).
  const composite = /^(.*?)\s+(bold italic|bold black|black|bold|italic)$/i.exec(rawFamily);
  if (composite) {
    const entry = findKnownFamily(composite[1]);
    if (!entry) return undefined;
    const suffix = composite[2].toLowerCase();
    const parsedWeight: FontWeightName = suffix.includes('black')
      ? 'black'
      : suffix.includes('bold')
        ? 'bold'
        : weight;
    const wantItalic = suffix.includes('italic') ? true : italic;
    return pickFace(entry, parsedWeight, wantItalic) ?? firstFacePath(entry);
  }

  const entry = findKnownFamily(rawFamily);
  if (!entry) return undefined;

  const primary = pickFace(entry, weight, italic);
  if (primary) return primary;
  if (italic) {
    const upright = pickFace(entry, weight, false);
    if (upright) return upright;
  }
  if (weight !== 'normal') {
    const regular = pickFace(entry, 'normal', italic) ?? pickFace(entry, 'normal', false);
    if (regular) return regular;
  }
  return firstFacePath(entry);
}
