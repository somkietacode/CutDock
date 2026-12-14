import * as z from 'zod/v4';

export const RATIOS = {
  '16:9': [1920, 1080],
  '9:16': [1080, 1920],
  '1:1': [1080, 1080],
  '4:5': [1080, 1350],
} as const;

export const RatioSchema = z.enum(['16:9', '9:16', '1:1', '4:5']);
export type RatioKey = z.infer<typeof RatioSchema>;

export const TrackTypeSchema = z.enum(['video', 'text', 'audio']);
export type TrackType = z.infer<typeof TrackTypeSchema>;

export const ClipKindSchema = z.enum(['video', 'image', 'text', 'audio']);
export type ClipKind = z.infer<typeof ClipKindSchema>;

export const TRACK_TYPES: Record<TrackType, { label: string; short: string; accepts: readonly ClipKind[] }> = {
  video: { label: 'Vidéo', short: 'V', accepts: ['video', 'image'] },
  text: { label: 'Texte', short: 'T', accepts: ['text'] },
  audio: { label: 'Voix', short: 'A', accepts: ['audio'] },
};

export const FiltersSchema = z.object({
  brightness: z.number().min(40).max(160).default(100),
  contrast: z.number().min(40).max(160).default(100),
  saturation: z.number().min(0).max(220).default(100),
  hue: z.number().min(-180).max(180).default(0),
  blur: z.number().min(0).max(8).default(0),
  sepia: z.number().min(0).max(100).default(0),
  grayscale: z.number().min(0).max(100).default(0),
  vignette: z.number().min(0).max(0.9).default(0),
});
export type Filters = z.infer<typeof FiltersSchema>;

export const DEFAULT_FILTERS: Filters = {
  brightness: 100,
  contrast: 100,
  saturation: 100,
  hue: 0,
  blur: 0,
  sepia: 0,
  grayscale: 0,
  vignette: 0,
};

export const FILTER_PRESETS: Record<string, Filters> = {
  Original: { ...DEFAULT_FILTERS },
  'Cinéma': { brightness: 104, contrast: 118, saturation: 94, hue: -6, blur: 0, sepia: 6, grayscale: 0, vignette: 0.35 },
  'Noir & Blanc': { brightness: 104, contrast: 124, saturation: 0, hue: 0, blur: 0, sepia: 0, grayscale: 100, vignette: 0.22 },
  Vintage: { brightness: 106, contrast: 94, saturation: 84, hue: 6, blur: 0, sepia: 34, grayscale: 0, vignette: 0.3 },
  Chaud: { brightness: 103, contrast: 106, saturation: 116, hue: -10, blur: 0, sepia: 16, grayscale: 0, vignette: 0.12 },
  Froid: { brightness: 100, contrast: 108, saturation: 96, hue: 14, blur: 0, sepia: 0, grayscale: 0, vignette: 0.18 },
  'Rêve': { brightness: 108, contrast: 90, saturation: 122, hue: 0, blur: 0.6, sepia: 4, grayscale: 0, vignette: 0.24 },
};

export const VoiceFxSchema = z.object({
  gate: z.number().min(0).max(1).default(0.35),
  highpass: z.number().min(20).max(400).default(90),
  low: z.number().min(-12).max(12).default(0),
  presence: z.number().min(-12).max(12).default(0),
  air: z.number().min(-12).max(12).default(0),
  comp: z.number().min(0).max(1).default(0.3),
});
export type VoiceFx = z.infer<typeof VoiceFxSchema>;

export const DEFAULT_FX: VoiceFx = {
  gate: 0.35,
  highpass: 90,
  low: 0,
  presence: 0,
  air: 0,
  comp: 0.3,
};

export const VOICE_PRESETS: Record<string, VoiceFx & { volume: number }> = {
  Neutre: { volume: 1, gate: 0, highpass: 20, low: 0, presence: 0, air: 0, comp: 0 },
  'Voix off': { volume: 1.15, gate: 0.5, highpass: 120, low: -2, presence: 4, air: 2, comp: 0.55 },
  Podcast: { volume: 1.1, gate: 0.42, highpass: 80, low: 1.5, presence: 2.5, air: 1, comp: 0.4 },
  Studio: { volume: 1.05, gate: 0.3, highpass: 60, low: 0.5, presence: 1.5, air: 3.5, comp: 0.25 },
  'Téléphone': { volume: 1.2, gate: 0.55, highpass: 320, low: -9, presence: 5, air: -6, comp: 0.7 },
  'Anti-bruit': { volume: 1, gate: 0.78, highpass: 110, low: 0, presence: 2, air: 0, comp: 0.35 },
};

export const TextPosSchema = z.enum(['top', 'center', 'bottom']);
export type TextPos = z.infer<typeof TextPosSchema>;

export const FontWeightSchema = z.enum(['normal', 'bold', 'black']);
export type FontWeight = z.infer<typeof FontWeightSchema>;

export const TextCaseSchema = z.enum(['none', 'upper', 'lower', 'title']);
export type TextCase = z.infer<typeof TextCaseSchema>;

export const TextAlignSchema = z.enum(['left', 'center', 'right']);
export type TextAlign = z.infer<typeof TextAlignSchema>;

export const TextGradientSchema = z.object({
  from: z.string(),
  to: z.string(),
  angle: z.number().default(90),
});
export type TextGradient = z.infer<typeof TextGradientSchema>;

/**
 * Toutes les propriétés typographiques sont optionnelles AVEC défaut : un
 * `text` historique (`content/size/color/pos/bg`) reste valide tel quel et se
 * complète rétro-compatibilité (aucun champ requis ajouté).
 */
export const TextConfigSchema = z.object({
  content: z.string().default('Votre texte'),
  size: z.number().min(12).max(160).default(52),
  color: z.string().default('#ffffff'),
  pos: TextPosSchema.default('bottom'),
  bg: z.string().default('transparent'),
  fontFamily: z.string().default('Inter'),
  fontWeight: FontWeightSchema.default('normal'),
  italic: z.boolean().default(false),
  textCase: TextCaseSchema.default('none'),
  letterSpacing: z.number().min(-5).max(20).default(0),
  lineHeight: z.number().min(0.8).max(2.5).default(1.2),
  align: TextAlignSchema.default('center'),
  strokeWidth: z.number().min(0).max(12).default(0),
  strokeColor: z.string().default('#000000'),
  shadow: z.number().min(0).max(20).default(0),
  shadowColor: z.string().default('#00000099'),
  gradient: TextGradientSchema.nullable().default(null),
  /** Couleur du mot mis en avant (base karaoké) ; ignorée par drawtext. */
  highlight: z.string().nullable().default(null),
  /** Fraction de la largeur du cadre occupée par le texte (retour à la ligne). */
  maxWidth: z.number().min(0.1).max(1).default(0.9),
});
export type TextConfig = z.infer<typeof TextConfigSchema>;

export const DEFAULT_TEXT: TextConfig = {
  content: 'Votre texte',
  size: 52,
  color: '#ffffff',
  pos: 'bottom',
  bg: 'transparent',
  fontFamily: 'Inter',
  fontWeight: 'normal',
  italic: false,
  textCase: 'none',
  letterSpacing: 0,
  lineHeight: 1.2,
  align: 'center',
  strokeWidth: 0,
  strokeColor: '#000000',
  shadow: 0,
  shadowColor: '#00000099',
  gradient: null,
  highlight: null,
  maxWidth: 0.9,
};

export const MotionKindSchema = z.enum(['none', 'zoom-in', 'zoom-out', 'ken-burns', 'ken-burns-reverse', 'pan-left', 'pan-right', 'shake', 'pulse', 'rotate', 'slide-up']);
export type MotionKind = z.infer<typeof MotionKindSchema>;

export const MotionConfigSchema = z.object({
  kind: MotionKindSchema.default('none'),
  intensity: z.number().min(0.2).max(3).default(1),
  ease: z.enum(['linear', 'in', 'out', 'inout']).default('out'),
});
export type MotionConfig = z.infer<typeof MotionConfigSchema>;

export const DEFAULT_MOTION: MotionConfig = { kind: 'none', intensity: 1, ease: 'out' };

/** Presets de mouvement exposés à l'UI/MCP (clé = libellé affiché). */
export const MOTION_PRESETS: Record<string, MotionConfig> = {
  Aucun: { kind: 'none', intensity: 1, ease: 'out' },
  'Zoom lent': { kind: 'zoom-in', intensity: 1.1, ease: 'out' },
  'Zoom rapide': { kind: 'zoom-in', intensity: 1.35, ease: 'out' },
  'Dézoom': { kind: 'zoom-out', intensity: 1.25, ease: 'inout' },
  'Ken Burns': { kind: 'ken-burns', intensity: 1.2, ease: 'linear' },
  'Ken Burns inversé': { kind: 'ken-burns-reverse', intensity: 1.2, ease: 'linear' },
  'Panoramique droite': { kind: 'pan-right', intensity: 1.0, ease: 'linear' },
  'Secousse': { kind: 'shake', intensity: 1.0, ease: 'linear' },
  'Pulsation': { kind: 'pulse', intensity: 1.1, ease: 'inout' },
};

export const ClipSchema = z.object({
  id: z.string().min(1),
  kind: ClipKindSchema,
  mediaId: z.string().nullable().default(null),
  name: z.string().default('Clip'),
  sourcePath: z.string().nullable().default(null),
  url: z.string().nullable().default(null),
  poster: z.string().nullable().default(null),
  srcDuration: z.number().positive(),
  start: z.number().min(0),
  in: z.number().min(0),
  out: z.number().positive(),
  volume: z.number().min(0).max(2).default(1),
  fadeIn: z.number().min(0).max(10).default(0),
  fadeOut: z.number().min(0).max(10).default(0),
  opacity: z.number().min(0).max(1).default(1),
  scale: z.number().min(0.1).max(4).default(1),
  x: z.number().min(-1).max(1).default(0),
  y: z.number().min(-1).max(1).default(0),
  muted: z.boolean().default(false),
  /** `false` = aucun flux audio ouvert au rendu (clip/source muet, hors mix). */
  enable_audio: z.boolean().default(true),
  filters: FiltersSchema.default({ ...DEFAULT_FILTERS }),
  fx: VoiceFxSchema.default({ ...DEFAULT_FX }),
  text: TextConfigSchema.default({ ...DEFAULT_TEXT }),
  motion: MotionConfigSchema.default({ kind: 'none', intensity: 1, ease: 'out' }),
});
export type Clip = z.infer<typeof ClipSchema>;

export const TrackSchema = z.object({
  id: z.string().min(1),
  type: TrackTypeSchema,
  name: z.string().min(1).max(32),
  muted: z.boolean().default(false),
  hidden: z.boolean().default(false),
  locked: z.boolean().default(false),
  volume: z.number().min(0).max(2).default(1),
  clips: z.array(ClipSchema).default([]),
});
export type Track = z.infer<typeof TrackSchema>;

export const MediaAssetSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(['video', 'image', 'audio']),
  sourcePath: z.string().min(1),
  url: z.string().min(1),
  poster: z.string().nullable().default(null),
  duration: z.number().positive(),
  width: z.number().int().positive().nullable().default(null),
  height: z.number().int().positive().nullable().default(null),
  hasAudio: z.boolean().default(false),
});
export type MediaAsset = z.infer<typeof MediaAssetSchema>;

export const ProjectSchema = z.object({
  version: z.literal(1).default(1),
  name: z.string().default('Projet CutDock'),
  ratio: RatioSchema.default('16:9'),
  library: z.array(MediaAssetSchema).default([]),
  tracks: z.array(TrackSchema),
});
export type Project = z.infer<typeof ProjectSchema>;

export function uid(): string {
  return Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-3);
}

export function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

export function durOf(clip: Pick<Clip, 'in' | 'out'>): number {
  return Math.max(0.1, clip.out - clip.in);
}

/**
 * Anti-chevauchement : renvoie le créneau libre le plus proche,
 * ou null si aucun emplacement valide n'existe sur la piste.
 */
export function resolvePlacement(
  clips: readonly Clip[],
  clipId: string | null,
  start: number,
  dur: number,
): number | null {
  const others = clipId ? clips.filter((c) => c.id !== clipId) : clips;
  const eps = 0.01;
  const free = (t: number) =>
    t >= 0 && !others.some((o) => t < o.start + durOf(o) - eps && t + dur > o.start + eps);
  if (free(start)) return start;

  let best: number | null = null;
  for (const o of others) {
    for (const cand of [o.start - dur, o.start + durOf(o)]) {
      if (!free(cand)) continue;
      if (best === null || Math.abs(cand - start) < Math.abs(best - start)) {
        best = cand;
      }
    }
  }
  return best;
}