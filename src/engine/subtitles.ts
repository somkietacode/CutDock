import type { Track } from '../schema/timeline.js';
import { durOf } from '../schema/timeline.js';

/** Une réplique de sous-titre, horodatage en secondes. */
export interface SubtitleCue {
  /** Index source (SRT/VTT), absent pour les cues dérivées d'un projet. */
  index?: number;
  /** Début en secondes depuis l'origine. */
  start: number;
  /** Fin en secondes depuis l'origine. */
  end: number;
  /** Texte brut, sans balises ni entités. */
  text: string;
}

const TIMING_RE =
  /^[ \t]*(?:(\d{1,2}):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})[ \t]*-->[ \t]*(?:(\d{1,2}):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})(.*)$/;

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    const key = body.toLowerCase();
    if (key.startsWith('#x')) {
      const code = Number.parseInt(key.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    if (key.startsWith('#')) {
      const code = Number.parseInt(key.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[key] ?? whole;
  });
}

/** Normalise une réplique : retire les balises de style, décode les entités, joint les lignes. */
export function normalizeCueText(raw: string): string {
  return decodeEntities(
    raw
      .replace(/<[^>]*>/g, '')
      .replace(/\{\\[^}]*\}/g, ''),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function parseTimestamp(
  hour: string | undefined,
  minute: string,
  second: string,
  msValue: string,
): number {
  const h = hour ? Number.parseInt(hour, 10) : 0;
  const m = Number.parseInt(minute, 10);
  const s = Number.parseInt(second, 10);
  const ms = Number.parseInt(msValue.padEnd(3, '0').slice(0, 3), 10);
  return h * 3600 + m * 60 + s + ms / 1000;
}

function splitBlocks(text: string): string[][] {
  return text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map((block) =>
      block
        .split('\n')
        .map((line) => line.replace(/^[ \t]+|[ \t]+$/g, ''))
        .filter((line) => line.length > 0),
    )
    .filter((lines) => lines.length > 0 && !/^(WEBVTT|NOTE|STYLE|REGION)\b/i.test(lines[0]));
}

function parseCues(text: string): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  for (const lines of splitBlocks(text)) {
    const timingIdx = lines.findIndex((line) => TIMING_RE.test(line));
    if (timingIdx < 0) continue; // Bloc header WEBVTT/NOTE/STYLE ou corrompu.

    const match = TIMING_RE.exec(lines[timingIdx]);
    if (!match) continue;

    // Groupes : 1-4 = début (h?, mm, ss, ms), 5-8 = fin (h?, mm, ss, ms), 9 = réglages VTT.
    const start = parseTimestamp(match[1], match[2], match[3], match[4]);
    const end = parseTimestamp(match[5], match[6], match[7], match[8]);
    const body = lines.slice(timingIdx + 1).join('\n');
    const textValue = normalizeCueText(body);
    if (!textValue || end <= start) continue;

    const indexLine = timingIdx > 0 ? lines[0].trim() : '';
    const index = /^\d+$/.test(indexLine) ? Number.parseInt(indexLine, 10) : undefined;

    cues.push(index === undefined ? { start, end, text: textValue } : { index, start, end, text: textValue });
  }
  return cues.sort((a, b) => a.start - b.start);
}

/** Parse un fichier SRT (index optionnel, horodatages `,` ou `.`). */
export function parseSrt(text: string): SubtitleCue[] {
  return parseCues(text);
}

/** Parse un fichier WebVTT (header WEBVTT/NOTE ignoré, horodatage `mm:ss.mmm` accepté). */
export function parseVtt(text: string): SubtitleCue[] {
  return parseCues(text);
}

function padNum(n: number, width: number): string {
  return String(Math.floor(n)).padStart(width, '0');
}

/** Formate des secondes en `HH:MM:SS,mmm` / `HH:MM:SS.mmm` (3 chiffres de millisecondes). */
export function formatTimestamp(seconds: number, separator: ',' | '.'): string {
  const totalMs = Math.max(0, Math.round((Number.isFinite(seconds) ? seconds : 0) * 1000));
  const h = Math.floor(totalMs / 3_600_000);
  const m = Math.floor((totalMs % 3_600_000) / 60_000);
  const s = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${padNum(h, 2)}:${padNum(m, 2)}:${padNum(s, 2)}${separator}${padNum(ms, 3)}`;
}

function sanitizeCues(cues: readonly SubtitleCue[]): SubtitleCue[] {
  return cues
    .map((cue) => ({ ...cue, text: normalizeCueText(cue.text) }))
    .filter((cue) => cue.text.length > 0 && Number.isFinite(cue.start) && Number.isFinite(cue.end))
    .sort((a, b) => a.start - b.start || a.end - b.end);
}

/** Sérialise des cues en SRT (CRLF, index ré-attribués à partir de 1). */
export function toSrt(cues: readonly SubtitleCue[]): string {
  return `${sanitizeCues(cues)
    .map(
      (cue, i) =>
        `${i + 1}\n${formatTimestamp(cue.start, ',')} --> ${formatTimestamp(cue.end, ',')}\n${cue.text}`,
    )
    .join('\n\n')}\n`;
}

/** Sérialise des cues en WebVTT (`HH:MM:SS.mmm`, sans index). */
export function toVtt(cues: readonly SubtitleCue[]): string {
  const body = sanitizeCues(cues)
    .map((cue) => `${formatTimestamp(cue.start, '.')} --> ${formatTimestamp(cue.end, '.')}\n${cue.text}`)
    .join('\n\n');
  return body ? `WEBVTT\n\n${body}\n` : 'WEBVTT\n';
}

/**
 * Extrait les cues des pistes `type: 'text'`.
 * Pistes masquées (`hidden`) ou clips muets de contenu ignorés.
 */
export function cuesFromTextClips(tracks: readonly Pick<Track, 'type' | 'hidden' | 'clips'>[]): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  for (const track of tracks) {
    if (track.type !== 'text' || track.hidden) continue;
    for (const clip of track.clips) {
      if (clip.kind !== 'text') continue;
      const text = normalizeCueText(clip.text?.content ?? '');
      if (!text) continue;
      cues.push({ start: clip.start, end: clip.start + durOf(clip), text });
    }
  }
  return cues.sort((a, b) => a.start - b.start);
}

const PUNCT_BREAK = /[,;:.!?…—–-]/;
const SPACE_BREAK = /\s/;

function findBreak(text: string, limit: number, from: number): number {
  const window = text.slice(from, from + limit + 1);
  if (window.length <= limit) return text.length;

  let cut = -1;
  for (let i = Math.min(limit, window.length - 1); i > 0; i -= 1) {
    if (PUNCT_BREAK.test(window[i])) {
      cut = i + 1;
      break;
    }
  }
  if (cut < 0) {
    for (let i = Math.min(limit, window.length - 1); i > 0; i -= 1) {
      if (SPACE_BREAK.test(window[i])) {
        cut = i;
        break;
      }
    }
  }
  // Aucune ponctuation/espace exploitable : coupure dure (mot trop long).
  return cut > 0 ? from + cut : from + limit;
}

/** Découpe un texte en lignes de `maxCharsPerLine` max, priorité ponctuation → espace → dur. */
export function wrapText(text: string, maxCharsPerLine: number): string[] {
  const limit = Math.max(1, Math.floor(maxCharsPerLine));
  const lines: string[] = [];
  const clean = normalizeCueText(text);
  let cursor = 0;
  while (cursor < clean.length) {
    let end = findBreak(clean, limit, cursor);
    // Ne jamais commencer une ligne par un espace.
    while (end < clean.length && clean[end] === ' ') end += 1;
    const line = clean.slice(cursor, end).trim();
    if (line) lines.push(line);
    cursor = end;
    while (cursor < clean.length && clean[cursor] === ' ') cursor += 1;
  }
  return lines;
}

/**
 * Découpe une cue trop longue en plusieurs cues séquentielles (max `maxLines` lignes
 * de `maxCharsPerLine`), la durée étant répartie proportionnellement au nombre de caractères.
 */
export function splitCue(cue: SubtitleCue, maxCharsPerLine: number, maxLines: number): SubtitleCue[] {
  const lines = wrapText(cue.text, maxCharsPerLine);
  const perCue = Math.max(1, Math.floor(maxLines));
  if (lines.length <= perCue) return lines.length > 0 ? [{ ...cue, text: lines.join('\n') }] : [];

  const chunks: string[] = [];
  for (let i = 0; i < lines.length; i += perCue) {
    chunks.push(lines.slice(i, i + perCue).join('\n'));
  }

  const weights = chunks.map((chunk) => chunk.replace(/\n/g, ' ').length);
  const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;
  const duration = Math.max(0, cue.end - cue.start);

  const out: SubtitleCue[] = [];
  let t = cue.start;
  chunks.forEach((text, i) => {
    const isLast = i === chunks.length - 1;
    const d = isLast ? cue.end - t : (duration * weights[i]) / totalWeight;
    const end = isLast ? cue.end : t + d;
    out.push(cue.index === undefined ? { start: t, end, text } : { index: cue.index + i, start: t, end, text });
    t = end;
  });
  return out;
}
