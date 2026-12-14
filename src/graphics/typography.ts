/**
 * Typographie pure (aucune dépendance ffmpeg) : casse, retour à la ligne et
 * traduction d'un `TextConfig` en options `drawtext`.
 *
 * Le rendu final reste dans `src/engine/ffmpeg.ts` (`buildDrawtextFilter`), qui
 * se contente d'échapper/assembler les valeurs produites ici. Aucun caractère
 * réservé au parser de filtres (`:`, `'`, `\`, `%`) n'est introduit ici.
 */
import { DEFAULT_TEXT, type TextConfig, type TextGradient } from '../schema/timeline.js';

function finiteOr(value: number | undefined | null, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

const MINOR_WORDS = new Set([
  'a', 'an', 'and', 'as', 'at', 'but', 'by', 'de', 'des', 'du', 'en', 'et', 'for', 'in',
  'la', 'le', 'les', 'l', 'of', 'on', 'or', 'the', 'to', 'un', 'une', 'with', 'y', 'à', 'au', 'aux',
]);

/** Découpe en mots en conservant les séparateurs (espaces, tirets, apostrophes). */
function splitWords(text: string): string[] {
  return text.split(/(\s+)/);
}

/** Tokens substantiels : un mot ou un groupe de blancs (retours à la ligne inclus). */
function tokenizeForTitleCase(text: string): string[] {
  return text.match(/\s+|[^\s]+/g) ?? [];
}

/**
 * Découpe un token en préfixe d'élision (`l’`, `qu'`) + reste (`été`).
 * Retourne `null` si le token ne porte pas d'élision interne.
 */
function splitElision(token: string): { elision: string; rest: string } | null {
  const match = /^([^\p{L}\p{N}]?[\p{L}][’'])(.+)$/u.exec(token);
  if (!match) return null;
  return { elision: match[1], rest: match[2] };
}

/** Première lettre (accentuée comprise) en majuscule, reste inchangé. */
function capitalizeFirstLetter(token: string): string {
  return token.replace(/^([^\p{L}\p{N}]*)(\p{L})/u, (_m, lead: string, ch: string) =>
    `${lead}${ch.toLocaleUpperCase('fr')}`,
  );
}

/** Casse d'un mot (après élision) selon sa position et sa nature. */
function titleCaseWord(word: string, atLineStart: boolean): string {
  const lower = word.toLocaleLowerCase('fr');
  const [firstWord = ''] = lower.match(/\p{L}+/gu) ?? [];
  if (!atLineStart && MINOR_WORDS.has(firstWord)) return lower;
  return capitalizeFirstLetter(lower);
}

/**
 * Title Case : première lettre de chaque mot en majuscule, le reste en
 * minuscules. Insensible aux accents (`école` → `École`) ; les petits mots
 * grammaticaux restent en minuscules sauf en tête de ligne. Une élision
 * (`l’été`, `d’un`) passe en minuscule et le mot qui suit porte la capitale.
 */
export function applyTextCase(text: string, textCase: TextConfig['textCase']): string {
  switch (textCase) {
    case 'upper':
      return text.toLocaleUpperCase('fr');
    case 'lower':
      return text.toLocaleLowerCase('fr');
    case 'title': {
      let atLineStart = true;
      return tokenizeForTitleCase(text)
        .map((token) => {
          if (/^\s+$/.test(token)) {
            if (token.includes('\n')) atLineStart = true;
            return token;
          }
          const elision = splitElision(token);
          const head = elision ? elision.elision.toLocaleLowerCase('fr') : '';
          const word = elision ? elision.rest : token;
          const cased = titleCaseWord(word, elision ? false : atLineStart);
          atLineStart = false;
          return `${head}${cased}`;
        })
        .join('');
    }
    default:
      return text;
  }
}

/** Largeur moyenne d'un caractère, en em (approximation volontairement généreuse). */
const CHAR_WIDTH_EM = 0.55;

/**
 * Retour à la ligne : découpe `text` en lignes qui tiennent dans `maxWidthPx`.
 * Un mot n'est coupé que s'il dépasse à lui seul la largeur disponible.
 */
export function wrapTextLines(
  text: string,
  options: { fontSizePx: number; maxWidthPx: number; letterSpacing?: number },
): string[] {
  const fontSizePx = Math.max(1, options.fontSizePx);
  const maxWidthPx = Math.max(fontSizePx * 0.5, options.maxWidthPx);
  const letterSpacing = Math.max(0, options.letterSpacing ?? 0);
  const charWidth = (ch: string): number => {
    // Les espaces ne reçoivent pas de letterSpacing avant elles.
    return (/[\s]/.test(ch) ? CHAR_WIDTH_EM : CHAR_WIDTH_EM + letterSpacing / fontSizePx) * fontSizePx;
  };
  const lineWidth = (line: string): number =>
    [...line].reduce((sum, ch) => sum + charWidth(ch), 0);

  const lines: string[] = [];
  for (const paragraph of text.split(/\r?\n/)) {
    const trimmed = paragraph.trim();
    if (!trimmed) {
      lines.push('');
      continue;
    }
    const words = trimmed.split(/\s+/);
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (lineWidth(candidate) <= maxWidthPx) {
        current = candidate;
        continue;
      }
      if (current) {
        lines.push(current);
        current = '';
      }
      // Mot seul trop long : coupe caractère par caractère (jamais infinie).
      if (lineWidth(word) <= maxWidthPx) {
        current = word;
        continue;
      }
      let chunk = '';
      for (const ch of word) {
        if (chunk && lineWidth(chunk + ch) > maxWidthPx) {
          lines.push(chunk);
          chunk = '';
        }
        chunk += ch;
      }
      current = chunk;
    }
    if (current) lines.push(current);
  }
  // Une entrée vide en fin de texte ne produit pas de ligne fantôme.
  while (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines.length > 0 ? lines : [''];
}

/**
 * Espacement des lettres : ffmpeg ne le gère pas. On insère `letterSpacing`
 * pixels de blanc après chaque caractère visible. Un `letterSpacing` négatif
 * retire une petite fraction de la largeur moyenne du caractère.
 */
export function applyLetterSpacing(text: string, fontSizePx: number, letterSpacing: number): string {
  if (!letterSpacing) return text;
  const glyphWidth = CHAR_WIDTH_EM * fontSizePx;
  if (letterSpacing > 0) {
    // Espace surnuméraire après chaque caractère ≈ `letterSpacing` pixels.
    const pad = ' '.repeat(Math.max(1, Math.round(letterSpacing / glyphWidth)));
    return [...text]
      .map((ch) => (/[\s\n]/.test(ch) ? ch : `${ch}${pad}`))
      .join('')
      .trimEnd();
  }
  // Espacement négatif : suppression d'un caractère par tranche de 35 % de la
  // largeur moyenne (approx., les glyphes ne peuvent pas se chevaucher).
  const ratio = Math.min(0.9, Math.abs(letterSpacing) / glyphWidth / 0.35);
  let out = '';
  let carry = 0;
  for (const ch of text) {
    if (/[\s\n]/.test(ch)) {
      out += ch;
      continue;
    }
    carry += ratio;
    if (carry >= 1) {
      carry -= 1;
      continue;
    }
    out += ch;
  }
  return out;
}

type Rgb = { r: number; g: number; b: number; a?: number };

const NAMED_COLORS: Record<string, string> = {
  black: '#000000',
  white: '#ffffff',
  red: '#ff0000',
  green: '#008000',
  blue: '#0000ff',
  yellow: '#ffff00',
  orange: '#ffa500',
  gray: '#808080',
  grey: '#808080',
  transparent: '#00000000',
};

/** Convertit `#rgb`, `#rrggbb`, `#rrggbbaa` ou un nom CSS courant en RGB. */
function parseColor(color: string): Rgb {
  let value = color.trim().toLowerCase();
  value = NAMED_COLORS[value] ?? value;
  if (!value.startsWith('#')) return { r: 255, g: 255, b: 255 };
  let hex = value.slice(1);
  if (hex.length === 3 || hex.length === 4) {
    hex = [...hex].map((ch) => `${ch}${ch}`).join('');
  }
  const r = parseInt(hex.slice(0, 2), 16) || 0;
  const g = parseInt(hex.slice(2, 4), 16) || 0;
  const b = parseInt(hex.slice(4, 6), 16) || 0;
  const a = hex.length >= 8 ? parseInt(hex.slice(6, 8), 16) : undefined;
  return a === undefined ? { r, g, b } : { r, g, b, a };
}

function formatColor({ r, g, b, a }: Rgb): string {
  const hex = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${hex(r)}${hex(g)}${hex(b)}${a === undefined ? '' : hex(a)}`;
}

/**
 * Teinte « moyenne » de deux bornes de dégradé.
 *
 * Limite assumée : `drawtext` ne sait pas projeter un dégradé par glyphe et
 * empiler deux passages n'aboutit pas à un dégradé fiable. On se rabat sur la
 * couleur médiane (l'angle est ignoré) ; `buildDrawtextFilter` émet un
 * avertissement stderr.
 */
export function gradientAverageColor(gradient: TextGradient): string {
  const from = parseColor(gradient.from);
  const to = parseColor(gradient.to);
  const alpha =
    from.a === undefined && to.a === undefined
      ? undefined
      : Math.round(((from.a ?? 255) + (to.a ?? 255)) / 2);
  return formatColor({ r: (from.r + to.r) / 2, g: (from.g + to.g) / 2, b: (from.b + to.b) / 2, a: alpha });
}

/** Centre vertical visé (`pos`) exprimé en pixels, comme `buildDrawtextFilter`. */
function anchorY(config: TextConfig, canvasH: number): number {
  if (config.pos === 'top') return Math.round(canvasH * 0.12);
  if (config.pos === 'center') return Math.round(canvasH * 0.5);
  return Math.round(canvasH * 0.88);
}

export type DrawtextOptions = {
  /** Texte prêt à échapper (multi-lignes séparées par `\n`). */
  text: string;
  fontfile?: string;
  fontsize: number;
  fontcolor: string;
  /** Expression `x` (pixels d'image, sans quotes). */
  x: string;
  /** Expression `y` (pixels d'image, sans quotes). */
  y: string;
  borderw: number;
  bordercolor: string;
  shadowx: number;
  shadowy: number;
  shadowcolor: string;
  line_spacing: number;
  /** Alignement multi-lignes (`text_align` de ffmpeg). */
  text_align: TextConfig['align'];
};

/**
 * Options `drawtext` (sans `fontfile` forcé : l'appelant décide du chemin)
 * dérivées d'un `TextConfig` : casse, alignement, lettrage, interligne,
 * contour, ombre, couleur.
 */
export function drawtextOptionsFor(
  config: TextConfig,
  geometry: { canvasW: number; canvasH: number },
  font?: { fontfile?: string },
): DrawtextOptions {
  const { canvasW, canvasH } = geometry;
  const fontSize = Math.max(12, Math.round(config.size * (canvasH / 720)));
  // Clips construits à la main (fixtures, projets legacy) : les nouveaux champs
  // peuvent manquer, on retombe sur `DEFAULT_TEXT` plutôt que sur `NaN`.
  const lineHeight = finiteOr(config.lineHeight, DEFAULT_TEXT.lineHeight);
  const letterSpacing = finiteOr(config.letterSpacing, DEFAULT_TEXT.letterSpacing);
  const maxWidth = finiteOr(config.maxWidth, DEFAULT_TEXT.maxWidth);
  const lineSpacing = Math.round(Math.max(0, (lineHeight - 1) * fontSize));

  const cased = applyTextCase(config.content.trim(), config.textCase ?? 'none');
  const maxWidthPx = Math.max(fontSize * 4, canvasW * maxWidth);
  const lines = wrapTextLines(cased, { fontSizePx: fontSize, maxWidthPx, letterSpacing });
  const spaced = lines.map((line) => applyLetterSpacing(line, fontSize, letterSpacing));
  const text = spaced.join('\n');

  const fontcolor = config.gradient ? gradientAverageColor(config.gradient) : config.color || '#ffffff';
  const borderw = Math.max(0, Math.round(finiteOr(config.strokeWidth, 0) * (canvasH / 720)));
  const shadowOffset = Math.max(0, Math.round(finiteOr(config.shadow, 0) * (canvasH / 720)));
  const align = config.align ?? 'center';

  // `text_align` gère l'alignement des lignes ; `x` cadre le bloc :
  // notre retour à la ligne garantit que chaque ligne tient dans `maxWidthPx`.
  // `left` ancré à gauche de la zone, `right` collé à son bord droit (x =
  // `W - maxWidth` - largeur réelle) ; les deux retombent exactement sur
  // `(W-text_w)/2` quand le texte occupe déjà `maxWidth`.
  const x =
    align === 'left'
      ? `${Math.round((canvasW - maxWidthPx) / 2)}`
      : align === 'right'
        ? `${Math.round((canvasW + maxWidthPx) / 2)}-text_w`
        : `(${canvasW}-text_w)/2`;

  // `pos` fixe une position de base : bas du bloc, bord supérieur, ou centre.
  const anchor = anchorY(config, canvasH);
  const y =
    config.pos === 'top'
      ? `${anchor}-text_h/2`
      : config.pos === 'center'
        ? `${anchor}-text_h/2`
        : `${anchor}-text_h`;

  const options: DrawtextOptions = {
    text,
    fontsize: fontSize,
    fontcolor,
    x,
    y,
    borderw,
    bordercolor: config.strokeColor || '#000000',
    shadowx: 0,
    shadowy: shadowOffset,
    shadowcolor: config.shadowColor || '#00000099',
    line_spacing: lineSpacing,
    text_align: align,
  };
  if (font?.fontfile) options.fontfile = font.fontfile;
  return options;
}

/** Libellé lisible d'une famille de police (`Times New Roman Bold` → idem). */
export function describeFontFamily(family: string): string {
  const trimmed = family.trim();
  if (!trimmed) return 'Inter';
  // Chemin de fichier : on n'expose que le nom du fichier sans extension.
  if (/[\\/]/.test(trimmed)) {
    const base = trimmed.split(/[\\/]/).pop() ?? trimmed;
    return base.replace(/\.(ttf|otf|ttc)$/i, '');
  }
  return trimmed
    .split(/(\s+)/)
    .map((token) =>
      /^\s+$/.test(token) || token === token.toLocaleUpperCase('fr')
        ? token
        : token.charAt(0).toLocaleUpperCase('fr') + token.slice(1),
    )
    .join('');
}
