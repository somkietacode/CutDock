/**
 * Profils d'export « pro » par plateforme.
 *
 * Module autonome (aucune dépendance réseau / MCP) : la résolution d'un profil
 * produit uniquement des paramètres ffmpeg + une géométrie de sortie. Les
 * overrides custom (ex. 2160x3840) sont validés strictement pour éviter des
 * exports impairs ou aberrants (codec x264 exige des dimensions paires).
 */

export const EXPORT_PROFILE_NAMES = ['tiktok', 'reels', 'shorts', 'youtube', 'master'] as const;
export type ExportProfileName = (typeof EXPORT_PROFILE_NAMES)[number];

export type ExportContainer = 'mp4' | 'webm' | 'm4a' | 'mp3';

export interface ExportProfile {
  name: ExportProfileName;
  /** Libellé lisible (UI / messages). */
  label: string;
  width: number;
  height: number;
  fps: number;
  videoBitrateKbps: number;
  audioBitrateKbps: number;
  /** Durée maximale recommandée par la plateforme (secondes). */
  maxDurationSec?: number;
  /** Extensions de sortie acceptées pour ce profil (la 1re est conseillée). */
  container: ExportContainer;
  /** Arguments codec ffmpeg appliqués en sortie (vidéo + audio). */
  codecArgs: string[];
  /** Arguments codec audio seul (export `audioOnly`). */
  audioOnlyCodecArgs: string[];
}

export interface ExportOverrides {
  width?: number;
  height?: number;
  fps?: number;
  videoBitrateKbps?: number;
  audioBitrateKbps?: number;
}

export interface ResolvedExportProfile extends ExportProfile {
  /** `true` si au moins une valeur diffère du profil de référence. */
  customized: boolean;
  /** Overrides effectivement appliqués (valeurs normalisées). */
  appliedOverrides: Required<ExportOverrides>;
}

export const MIN_EXPORT_DIMENSION = 240;
export const MAX_EXPORT_DIMENSION = 4320;

const PIXEL_FORMAT = 'yuv420p';
const AUDIO_CODEC_ARGS = ['-c:a', 'aac'];
const AUDIO_ONLY_ARGS = ['-c:a', 'aac', '-vn', '-movflags', '+faststart'];

const DEFAULTS: Record<ExportProfileName, ExportProfile> = {
  tiktok: {
    name: 'tiktok',
    label: 'TikTok 1080x1920',
    width: 1080,
    height: 1920,
    fps: 30,
    videoBitrateKbps: 6000,
    audioBitrateKbps: 192,
    maxDurationSec: 600,
    container: 'mp4',
    codecArgs: [
      '-c:v', 'libx264', '-preset', 'medium', '-b:v', '6000k', '-maxrate', '8000k', '-bufsize', '12000k',
      '-pix_fmt', PIXEL_FORMAT, ...AUDIO_CODEC_ARGS, '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart',
    ],
    audioOnlyCodecArgs: [...AUDIO_ONLY_ARGS, '-b:a', '192k', '-ar', '48000'],
  },
  reels: {
    name: 'reels',
    label: 'Instagram Reels 1080x1920',
    width: 1080,
    height: 1920,
    fps: 30,
    videoBitrateKbps: 6000,
    audioBitrateKbps: 192,
    maxDurationSec: 90,
    container: 'mp4',
    codecArgs: [
      '-c:v', 'libx264', '-preset', 'medium', '-b:v', '6000k', '-maxrate', '8000k', '-bufsize', '12000k',
      '-pix_fmt', PIXEL_FORMAT, ...AUDIO_CODEC_ARGS, '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart',
    ],
    audioOnlyCodecArgs: [...AUDIO_ONLY_ARGS, '-b:a', '192k', '-ar', '48000'],
  },
  shorts: {
    name: 'shorts',
    label: 'YouTube Shorts 1080x1920',
    width: 1080,
    height: 1920,
    fps: 30,
    videoBitrateKbps: 8000,
    audioBitrateKbps: 192,
    maxDurationSec: 180,
    container: 'mp4',
    codecArgs: [
      '-c:v', 'libx264', '-preset', 'medium', '-b:v', '8000k', '-maxrate', '10000k', '-bufsize', '16000k',
      '-pix_fmt', PIXEL_FORMAT, ...AUDIO_CODEC_ARGS, '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart',
    ],
    audioOnlyCodecArgs: [...AUDIO_ONLY_ARGS, '-b:a', '192k', '-ar', '48000'],
  },
  youtube: {
    name: 'youtube',
    label: 'YouTube 1920x1080',
    width: 1920,
    height: 1080,
    fps: 30,
    videoBitrateKbps: 10000,
    audioBitrateKbps: 192,
    container: 'mp4',
    codecArgs: [
      '-c:v', 'libx264', '-preset', 'medium', '-b:v', '10000k', '-maxrate', '12000k', '-bufsize', '20000k',
      '-pix_fmt', PIXEL_FORMAT, ...AUDIO_CODEC_ARGS, '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart',
    ],
    audioOnlyCodecArgs: [...AUDIO_ONLY_ARGS, '-b:a', '192k', '-ar', '48000'],
  },
  master: {
    name: 'master',
    label: 'Master 2160x3840 (archivage qualité)',
    width: 2160,
    height: 3840,
    fps: 60,
    videoBitrateKbps: 45000,
    audioBitrateKbps: 256,
    container: 'mp4',
    codecArgs: [
      '-c:v', 'libx264', '-preset', 'slow', '-b:v', '45000k', '-maxrate', '50000k', '-bufsize', '90000k',
      '-pix_fmt', PIXEL_FORMAT, ...AUDIO_CODEC_ARGS, '-b:a', '256k', '-ar', '48000', '-movflags', '+faststart',
    ],
    audioOnlyCodecArgs: [...AUDIO_ONLY_ARGS, '-b:a', '256k', '-ar', '48000'],
  },
};

export const EXPORT_PRESETS: Readonly<Record<ExportProfileName, Readonly<ExportProfile>>> = DEFAULTS;

/** Dimensions paires obligatoires : un côté impair casse libx264 (yuv420p). */
function assertDimension(name: 'width' | 'height', value: number): number {
  if (!Number.isInteger(value)) {
    throw new Error(`Résolution invalide : ${name}=${value} doit être un entier.`);
  }
  if (value % 2 !== 0) {
    throw new Error(`Résolution invalide : ${name}=${value} doit être pair.`);
  }
  if (value < MIN_EXPORT_DIMENSION || value > MAX_EXPORT_DIMENSION) {
    throw new Error(
      `Résolution invalide : ${name}=${value} hors bornes (${MIN_EXPORT_DIMENSION}..${MAX_EXPORT_DIMENSION}).`,
    );
  }
  return value;
}

function assertPositive(name: string, value: number, max: number): number {
  if (!Number.isFinite(value) || value <= 0 || value > max) {
    throw new Error(`Option d’export invalide : ${name}=${value} (attendu 0 < ${name} <= ${max}).`);
  }
  return value;
}

function asProfileName(name: string): ExportProfileName {
  if ((EXPORT_PROFILE_NAMES as readonly string[]).includes(name)) return name as ExportProfileName;
  throw new Error(
    `Profil d’export inconnu : « ${name} ». Profils disponibles : ${EXPORT_PROFILE_NAMES.join(', ')}.`,
  );
}

export function isExportProfileName(name: string): name is ExportProfileName {
  return (EXPORT_PROFILE_NAMES as readonly string[]).includes(name);
}

/**
 * Résout un profil d'export en appliquant d'éventuels overrides.
 * Les codecArgs sont recompilés à partir des débits effectifs pour que
 * `videoBitrateKbps` / `audioBitrateKbps` overridés soient réellement utilisés.
 */
export function resolveExportProfile(
  name: string = 'youtube',
  overrides: ExportOverrides = {},
): ResolvedExportProfile {
  const base = DEFAULTS[asProfileName(name)];

  const width = overrides.width === undefined
    ? base.width
    : assertDimension('width', overrides.width);
  const height = overrides.height === undefined
    ? base.height
    : assertDimension('height', overrides.height);
  const fps = overrides.fps === undefined
    ? base.fps
    : Math.round(assertPositive('fps', overrides.fps, 240));
  const videoBitrateKbps = overrides.videoBitrateKbps === undefined
    ? base.videoBitrateKbps
    : Math.round(assertPositive('videoBitrateKbps', overrides.videoBitrateKbps, 200_000));
  const audioBitrateKbps = overrides.audioBitrateKbps === undefined
    ? base.audioBitrateKbps
    : Math.round(assertPositive('audioBitrateKbps', overrides.audioBitrateKbps, 512));

  const appliedOverrides: Required<ExportOverrides> = {
    width, height, fps, videoBitrateKbps, audioBitrateKbps,
  };

  const customized =
    width !== base.width ||
    height !== base.height ||
    fps !== base.fps ||
    videoBitrateKbps !== base.videoBitrateKbps ||
    audioBitrateKbps !== base.audioBitrateKbps;

  if (!customized) {
    return {
      ...base,
      codecArgs: [...base.codecArgs],
      audioOnlyCodecArgs: [...base.audioOnlyCodecArgs],
      customized: false,
      appliedOverrides,
    };
  }

  const maxrate = Math.round(videoBitrateKbps * 1.25);
  const bufsize = Math.round(videoBitrateKbps * 2);

  return {
    ...base,
    width,
    height,
    fps,
    videoBitrateKbps,
    audioBitrateKbps,
    codecArgs: [
      '-c:v', 'libx264', '-preset', 'medium',
      '-b:v', `${videoBitrateKbps}k`, '-maxrate', `${maxrate}k`, '-bufsize', `${bufsize}k`,
      '-pix_fmt', PIXEL_FORMAT,
      ...AUDIO_CODEC_ARGS, '-b:a', `${audioBitrateKbps}k`, '-ar', '48000', '-movflags', '+faststart',
    ],
    audioOnlyCodecArgs: [...AUDIO_ONLY_ARGS, '-b:a', `${audioBitrateKbps}k`, '-ar', '48000'],
    customized: true,
    appliedOverrides,
  };
}

/** Vérifie qu'un chemin de sortie est compatible avec le conteneur du profil. */
export function assertProfileContainer(profile: ExportProfile, outputPath: string): ExportContainer | null {
  const ext = outputPath.toLowerCase().slice(outputPath.lastIndexOf('.') + 1);
  const accepted: readonly string[] = profile.container === 'mp4' ? ['mp4', 'm4v', 'mov'] : [profile.container];
  return accepted.includes(ext) ? (ext as ExportContainer) : null;
}
