import type { TextPos } from '../schema/timeline.js';

/** Style de sous-titre inspiré du WebVTT (cue settings), unités px du canevas 720p. */
export interface SubtitleStyle {
  fontFamily: string;
  fontSizePx: number;
  color: string;
  outlinePx: number;
  outlineColor: string;
  /** Couleur de fond de la boîte, `'transparent'` pour désactiver. */
  bg: string;
  radiusPx: number;
  pos: TextPos;
}

/** Options drawtext, alignées sur les champs lus par `buildDrawtextFilter`. */
export interface SubtitleFfmpegOptions {
  /** Présent uniquement si une police explicite (chemin fichier ou extension) est fournie. */
  fontfile?: string;
  fontcolor: string;
  borderw: number;
  bordercolor: string;
  box: 0 | 1;
  boxcolor: string;
  boxborderw: number;
  shadowx: number;
  shadowy: number;
}

export const DEFAULT_SUBTITLE_STYLE: SubtitleStyle = {
  fontFamily: 'Inter',
  fontSizePx: 52,
  color: '#ffffff',
  outlinePx: 2,
  outlineColor: '#000000',
  bg: 'transparent',
  radiusPx: 6,
  pos: 'bottom',
};

function hexToRgba(color: string, alpha: number): string {
  const hex = color.trim().replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(hex)) return color;
  const r = Number.parseInt(hex.slice(0, 2), 16);
  const g = Number.parseInt(hex.slice(2, 4), 16);
  const b = Number.parseInt(hex.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${Number(Math.min(1, Math.max(0, alpha)).toFixed(2))})`;
}

/** Chemin de police explicite, ou `fontFamily` qui ressemble à un fichier de police. */
function detectFontFile(fontFamily: string, fontfile?: string): string | undefined {
  const candidate = fontfile ?? fontFamily;
  return candidate && /\.(ttf|otf|ttc)$/i.test(candidate) ? candidate : undefined;
}

/**
 * Traduit un style W3C-ish en options drawtext (donnée pure, aucun appel ffmpeg).
 * `outlinePx` → `borderw`/`bordercolor` ; `bg` opaque → `box=1` + `boxborderw` dérivé de `radiusPx`/`fontSizePx`,
 * dans la même logique que `buildDrawtextFilter` (`Math.max(4, fs * 0.28)`).
 */
export function renderSubtitleToFfmpegOptions(
  style: Partial<SubtitleStyle> = {},
  fontfile?: string,
): SubtitleFfmpegOptions {
  const s: SubtitleStyle = { ...DEFAULT_SUBTITLE_STYLE, ...style };
  const fs = Math.max(12, Math.round(s.fontSizePx));
  const hasBg = Boolean(s.bg) && s.bg.trim().toLowerCase() !== 'transparent';
  const resolvedFont = detectFontFile(s.fontFamily, fontfile);

  return {
    ...(resolvedFont ? { fontfile: resolvedFont } : {}),
    fontcolor: s.color || '#ffffff',
    borderw: Math.max(0, Math.round(s.outlinePx)),
    bordercolor: s.outlineColor || '#000000',
    box: hasBg ? 1 : 0,
    // Le style fournit une couleur pleine : on l'alpha-légèrement comme la boîte drawtext.
    boxcolor: hasBg ? hexToRgba(s.bg, 0.55) : 'transparent',
    boxborderw: hasBg ? Math.max(4, Math.round(fs * 0.28), s.radiusPx * 2) : 0,
    shadowx: 0,
    shadowy: Math.max(1, Math.round(fs * 0.035)),
  };
}
