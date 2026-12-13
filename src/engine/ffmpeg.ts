import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Clip, Project, RATIOS, Track, clamp, durOf, uid } from '../schema/timeline.js';
import { MAX_EXPORT_DIMENSION, MIN_EXPORT_DIMENSION, resolveExportProfile } from './presets.js';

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

function escapeDrawtext(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%');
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

function buildVisualChain(clip: Clip, inputIdx: number, W: number, H: number, fps: number): string {
  const dur = durOf(clip);
  const steps: string[] = [`fps=${fps}`];

  const targetW = Math.max(2, Math.round((W * clip.scale) / 2) * 2);
  const targetH = Math.max(2, Math.round((H * clip.scale) / 2) * 2);
  steps.push(
    `scale=w='if(gt(iw/ih,${W}/${H}),-2,${targetW})':h='if(gt(iw/ih,${W}/${H}),${targetH},-2)'`,
  );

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
    steps.push(`fade=t=out:st=${Math.max(0, dur - clip.fadeOut).toFixed(3)}:d=${Math.min(clip.fadeOut, dur).toFixed(3)}:alpha=1`);
  }

  const offset = clip.start > 0 ? `+${clip.start.toFixed(3)}/TB` : '';
  steps.push(`setpts=PTS-STARTPTS${offset}`);
  return `[${inputIdx}:v]${steps.join(',')}[v${inputIdx}]`;
}

function buildDrawtextFilter(clip: Clip, W: number, H: number): string | null {
  const content = clip.text.content.trim();
  if (!content) return null;

  const dur = durOf(clip);
  const fs = Math.max(12, Math.round(clip.text.size * (H / 720)));
  const yExpr =
    clip.text.pos === 'top'
      ? `h*0.12-text_h/2`
      : clip.text.pos === 'center'
        ? `(h-text_h)/2`
        : `h*0.88-text_h`;

  const parts = [
    `text='${escapeDrawtext(content)}'`,
    `fontsize=${fs}`,
    `fontcolor=${toFfmpegColor(clip.text.color || '#ffffff')}`,
    `x=(w-text_w)/2`,
    `y=${yExpr}`,
    `shadowcolor=black@0.7`,
    `shadowx=0`,
    `shadowy=${Math.max(1, Math.round(fs * 0.035))}`,
    `enable='between(t,${clip.start.toFixed(3)},${(clip.start + dur).toFixed(3)})'`,
  ];

  if (clip.text.bg && clip.text.bg !== 'transparent') {
    parts.push(`box=1`, `boxcolor=${toFfmpegColor(clip.text.bg)}`, `boxborderw=${Math.max(4, Math.round(fs * 0.28))}`);
  }

  if (clip.opacity < 0.999 || clip.fadeIn > 0 || clip.fadeOut > 0) {
    const baseOp = clamp(clip.opacity, 0, 1).toFixed(3);
    const t0 = clip.start.toFixed(3);
    const tEnd = (clip.start + dur).toFixed(3);
    let expr = baseOp;
    if (clip.fadeIn > 0) {
      expr = `min(${expr},if(lt(t-${t0},${clip.fadeIn.toFixed(3)}),(t-${t0})/${clip.fadeIn.toFixed(3)},1))`;
    }
    if (clip.fadeOut > 0) {
      expr = `min(${expr},if(gt(t,${(clip.start + dur - clip.fadeOut).toFixed(3)}),(${tEnd}-t)/${clip.fadeOut.toFixed(3)},1))`;
    }
    parts.push(`alpha='${expr}'`);
  }

  return `drawtext=${parts.join(':')}`;
}

function buildAudioChain(clip: Clip, track: Track, inputIdx: number, outLabel: string): string {
  const dur = durOf(clip);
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
    steps.push(`afade=t=out:st=${Math.max(0, dur - clip.fadeOut).toFixed(3)}:d=${Math.min(clip.fadeOut, dur).toFixed(3)}`);
  }

  const delayMs = Math.max(0, Math.round(clip.start * 1000));
  steps.push(`adelay=${delayMs}|${delayMs}`);
  steps.push('aformat=sample_rates=48000:channel_layouts=stereo');

  return `[${inputIdx}:a]${steps.join(',')}[${outLabel}]`;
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
  },
): { inputArgs: string[]; filterComplex: string; mapArgs: string[] } {
  const { width: W, height: H, fps, includeAudio, forceDuration, includeVideo = true } = options;
  const total = Math.max(0.1, forceDuration ?? totalDurationOf(project));
  const assetById = new Map(project.library.map((a) => [a.id, a]));

  const inputArgs: string[] = [];
  // Audio seul : pas de base visuelle (ffmpeg 8 refuse un label non consommé).
  const filterParts: string[] = includeVideo ? [`color=c=black:s=${W}x${H}:d=${total.toFixed(3)}:r=${fps}[base0]`] : [];

  let vLayer = 'base0';
  let vStep = 0;
  let inputIdx = 0;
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
        const dt = buildDrawtextFilter(clip, W, H);
        if (dt) {
          vStep += 1;
          const nextLabel = `base${vStep}`;
          filterParts.push(`[${vLayer}]${dt}[${nextLabel}]`);
          vLayer = nextLabel;
        }
        continue;
      }

      if (!clip.sourcePath) continue;

      if (clip.kind === 'image') {
        inputArgs.push('-loop', '1', '-t', dur.toFixed(3), '-i', clip.sourcePath);
      } else if (clip.kind === 'video') {
        inputArgs.push('-ss', clip.in.toFixed(3), '-t', dur.toFixed(3), '-i', clip.sourcePath);
      } else if (clip.kind === 'audio') {
        if (!includeAudio || track.muted || clip.muted || clip.volume <= 0 || track.volume <= 0) {
          continue;
        }
        inputArgs.push('-ss', clip.in.toFixed(3), '-t', dur.toFixed(3), '-i', clip.sourcePath);
        const aLabel = `a${inputIdx}`;
        filterParts.push(buildAudioChain(clip, track, inputIdx, aLabel));
        audioLabels.push(`[${aLabel}]`);
        inputIdx += 1;
        continue;
      }

      // Clip visuel (video ou image)
      filterParts.push(buildVisualChain(clip, inputIdx, W, H, fps));
      vStep += 1;
      const nextLabel = `base${vStep}`;
      const ox = Math.round(clip.x * W);
      const oy = Math.round(clip.y * H);
      const overlayStart = Math.max(0, clip.start);
      const overlayEnd = Math.max(overlayStart + 0.001, clip.start + dur);
      filterParts.push(
        `[${vLayer}][v${inputIdx}]overlay=x=(W-w)/2+(${ox}):y=(H-h)/2+(${oy}):eof_action=pass:enable='between(t,${overlayStart.toFixed(3)},${overlayEnd.toFixed(3)})'[${nextLabel}]`,
      );
      vLayer = nextLabel;

      // Flux audio éventuel d'un clip vidéo
      if (clip.kind === 'video' && includeAudio && !track.muted && !clip.muted && clip.volume > 0 && track.volume > 0) {
        const asset = clip.mediaId ? assetById.get(clip.mediaId) : undefined;
        if (asset?.hasAudio) {
          const aLabel = `a${inputIdx}`;
          filterParts.push(buildAudioChain(clip, track, inputIdx, aLabel));
          audioLabels.push(`[${aLabel}]`);
        }
      }

      inputIdx += 1;
    }
  }

  // Aperçu : extraction ANCRÉE. `trim` sélectionne la fenêtre à l'instant
  // demandé (PTS globaux conservés jusqu'ici pour `enable`/drawtext), puis
  // `setpts=PTS-STARTPTS` recale cette image en PTS 0. Un setpts négatif en
  // sortie ferait jeter l'image par ffmpeg 8 (JPEG noir).
  const mapArgs: string[] = [];
  if (includeVideo) {
    filterParts.push(`[${vLayer}]format=yuv420p[vout]`);
    mapArgs.push('-map', '[vout]');
  }

  if (includeAudio && audioLabels.length > 0) {
    const mix = audioLabels.length === 1
      ? audioLabels[0]
      : `${audioLabels.join('')}amix=inputs=${audioLabels.length}:duration=longest:normalize=0`;
    // Normalisation EBU R128 du mix (voix off + ambiances) : garantit le niveau
    // perçu à l'export quel que soit le nombre de pistes et leurs gains.
    filterParts.push(`${mix}loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000,apad=whole_dur=${total.toFixed(3)}[aout]`);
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

  // Sous-projet instantané : seuls les clips présents à atTime sont conservés,
  // réduits à une fenêtre de ~0,1 s sur [0, 0.1]. Les clips visuels sont
  // recalés à `start=0` (le graphe est lu à son PTS 0) ; les textes gardent
  // leur `start` global (drawtext lit `t` en temps global).
  // NE PAS ré-ancrer le graphe (setpts négatif / trim après overlay) : ffmpeg
  // 8 jetait alors l'image et écrivait un JPEG noir.
  const sliceProject: Project = structuredClone(project);
  for (const track of sliceProject.tracks) {
    const kept: Clip[] = [];
    for (const c of track.clips) {
      const dur = durOf(c);
      if (!(atTime >= c.start && atTime < c.start + dur)) continue;
      const local = atTime - c.start;
      if (c.kind === 'text') {
        // `start` reste l'instant global : drawtext s'appuie dessus.
        kept.push({ ...c, in: c.in + local, out: c.in + local + 0.1 });
      } else {
        let fadeAlpha = 1;
        if (c.fadeIn > 0 && local < c.fadeIn) fadeAlpha = Math.min(fadeAlpha, local / c.fadeIn);
        if (c.fadeOut > 0 && local > dur - c.fadeOut) fadeAlpha = Math.min(fadeAlpha, (dur - local) / c.fadeOut);
        kept.push({
          ...c,
          start: 0,
          in: c.in + local,
          out: c.in + local + 0.1,
          opacity: clamp(c.opacity * fadeAlpha, 0, 1),
          fadeIn: 0,
          fadeOut: 0,
        });
      }
    }
    track.clips = kept;
  }

  const tmpOut = path.join(os.tmpdir(), `cutdock-frame-${uid()}.jpg`);
  try {
    const { inputArgs, filterComplex, mapArgs } = compileFfmpegArgs(sliceProject, {
      width: W,
      height: H,
      fps: 25,
      includeAudio: false,
      // Le slice a déjà réduit chaque piste à [0, 0.1] s : la première image
      // du graphe EST l'image demandée (aucun setpts négatif).
      forceDuration: 3,
    });

    await execFileAsync(
      FFMPEG_BIN,
      [
        '-y', ...inputArgs, '-filter_complex', filterComplex, ...mapArgs,
        // `-ss 0` avant la sortie : avec `-frames:v 1`, ffmpeg 8 peut sinon
        // jeter toutes les images (sortie vide) et produire un JPEG noir.
        '-frames:v', '1', '-ss', '0', '-q:v', '4', tmpOut,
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