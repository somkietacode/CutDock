import fs from 'node:fs/promises';
import path from 'node:path';
import {
  Clip,
  DEFAULT_FILTERS,
  DEFAULT_FX,
  DEFAULT_MOTION,
  DEFAULT_TEXT,
  FILTER_PRESETS,
  Filters,
  MediaAsset,
  MotionConfig,
  MotionConfigSchema,
  Project,
  ProjectSchema,
  RatioKey,
  TRACK_TYPES,
  TextConfig,
  Track,
  TrackType,
  VOICE_PRESETS,
  VoiceFx,
  clamp,
  durOf,
  resolvePlacement,
  uid,
} from '../schema/timeline.js';

export type StoreListener = (project: Project, meta: { source: string; canUndo: boolean; canRedo: boolean }) => void;

function makeTrack(type: TrackType, name: string): Track {
  return {
    id: uid(),
    type,
    name,
    muted: false,
    hidden: false,
    locked: false,
    volume: 1,
    clips: [],
  };
}

function nextTrackName(tracks: readonly Track[], type: TrackType): string {
  const prefix = type === 'video' ? 'V' : type === 'text' ? 'T' : 'A';
  const count = tracks.filter((t) => t.type === type).length;
  return `${prefix}${count + 1}`;
}

export function createDefaultProject(name = 'Projet CutDock'): Project {
  return {
    version: 1,
    name,
    ratio: '16:9',
    library: [],
    tracks: [
      makeTrack('text', 'T1'),
      makeTrack('video', 'V1'),
      makeTrack('audio', 'A1'),
    ],
  };
}

export class ProjectStore {
  private project: Project;
  private past: Project[] = [];
  private future: Project[] = [];
  private lastHistKey: { key: string | null; at: number } = { key: null, at: 0 };
  private listeners = new Set<StoreListener>();

  constructor(initial?: Project) {
    this.project = initial ? ProjectSchema.parse(initial) : createDefaultProject();
  }

  subscribe(listener: StoreListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(source: string): void {
    const snapshot = this.getProject();
    const meta = { source, canUndo: this.canUndo(), canRedo: this.canRedo() };
    for (const listener of this.listeners) {
      listener(snapshot, meta);
    }
  }

  getProject(): Project {
    return structuredClone(this.project);
  }

  canUndo(): boolean {
    return this.past.length > 0;
  }

  canRedo(): boolean {
    return this.future.length > 0;
  }

  getTotalDuration(): number {
    let max = 0;
    for (const track of this.project.tracks) {
      for (const clip of track.clips) {
        max = Math.max(max, clip.start + durOf(clip));
      }
    }
    return Math.round(max * 1000) / 1000;
  }

  private commit(mutator: (draft: Project) => Project | null, source: string, histKey?: string): Project {
    const prev = this.project;
    const draft = structuredClone(prev);
    const next = mutator(draft);
    if (!next) return this.getProject();

    const now = Date.now();
    if (histKey && this.lastHistKey.key === histKey && now - this.lastHistKey.at < 700) {
      this.lastHistKey.at = now;
    } else {
      this.lastHistKey = { key: histKey ?? null, at: now };
      this.past.push(prev);
      if (this.past.length > 50) this.past.shift();
      this.future = [];
    }

    this.project = next;
    this.emit(source);
    return this.getProject();
  }

  undo(source = 'undo'): { ok: boolean; project: Project } {
    const snapshot = this.past.pop();
    if (!snapshot) return { ok: false, project: this.getProject() };
    this.future.push(this.project);
    if (this.future.length > 50) this.future.shift();
    this.lastHistKey = { key: null, at: 0 };
    this.project = snapshot;
    this.emit(source);
    return { ok: true, project: this.getProject() };
  }

  redo(source = 'redo'): { ok: boolean; project: Project } {
    const snapshot = this.future.pop();
    if (!snapshot) return { ok: false, project: this.getProject() };
    this.past.push(this.project);
    if (this.past.length > 50) this.past.shift();
    this.lastHistKey = { key: null, at: 0 };
    this.project = snapshot;
    this.emit(source);
    return { ok: true, project: this.getProject() };
  }

  setRatio(ratio: RatioKey, source = 'mcp'): Project {
    return this.commit((draft) => {
      if (draft.ratio === ratio) return null;
      draft.ratio = ratio;
      return draft;
    }, source);
  }

  setProjectName(name: string, source = 'mcp'): Project {
    return this.commit((draft) => {
      draft.name = name.trim() || 'Projet CutDock';
      return draft;
    }, source);
  }

  resetProject(source = 'mcp'): Project {
    return this.commit(() => createDefaultProject(this.project.name), source);
  }

  replaceFromClient(nextProject: unknown, source = 'ui', histKey?: string): Project {
    const parsed = ProjectSchema.parse(nextProject);
    return this.commit(() => parsed, source, histKey);
  }

  addMediaAsset(asset: MediaAsset, source = 'mcp'): MediaAsset {
    this.commit((draft) => {
      const existingIdx = draft.library.findIndex((m) => m.sourcePath === asset.sourcePath);
      if (existingIdx >= 0) {
        draft.library[existingIdx] = asset;
      } else {
        draft.library.push(asset);
      }
      return draft;
    }, source);
    return asset;
  }

  removeMediaAsset(mediaId: string, source = 'mcp'): { removedClips: number; asset: MediaAsset } {
    const asset = this.project.library.find((m) => m.id === mediaId);
    if (!asset) throw new Error(`Média introuvable dans la bibliothèque : ${mediaId}`);

    let removedClips = 0;
    this.commit((draft) => {
      draft.library = draft.library.filter((m) => m.id !== mediaId);
      for (const track of draft.tracks) {
        const before = track.clips.length;
        track.clips = track.clips.filter((c) => c.mediaId !== mediaId);
        removedClips += before - track.clips.length;
      }
      return draft;
    }, source);

    return { removedClips, asset };
  }

  addTrack(type: TrackType, name?: string, source = 'mcp'): Track {
    let created!: Track;
    this.commit((draft) => {
      created = makeTrack(type, (name?.trim() || nextTrackName(draft.tracks, type)).slice(0, 32));
      if (type === 'text') {
        draft.tracks.unshift(created);
      } else if (type === 'video') {
        const firstAudio = draft.tracks.findIndex((t) => t.type === 'audio');
        const idx = firstAudio < 0 ? draft.tracks.length : firstAudio;
        draft.tracks.splice(idx, 0, created);
      } else {
        draft.tracks.push(created);
      }
      return draft;
    }, source);
    return created;
  }

  patchTrack(
    trackId: string,
    patch: Partial<Pick<Track, 'name' | 'muted' | 'hidden' | 'locked' | 'volume'>>,
    source = 'mcp',
  ): Track {
    let updated!: Track;
    this.commit((draft) => {
      const track = draft.tracks.find((t) => t.id === trackId);
      if (!track) throw new Error(`Piste introuvable : ${trackId}`);
      if (patch.name !== undefined) track.name = patch.name.slice(0, 32);
      if (patch.muted !== undefined) track.muted = patch.muted;
      if (patch.hidden !== undefined) track.hidden = patch.hidden;
      if (patch.locked !== undefined) track.locked = patch.locked;
      if (patch.volume !== undefined) track.volume = clamp(patch.volume, 0, 2);
      updated = track;
      return draft;
    }, source, `track:${trackId}`);
    return updated;
  }

  moveTrack(trackId: string, direction: -1 | 1, source = 'mcp'): Project {
    return this.commit((draft) => {
      const idx = draft.tracks.findIndex((t) => t.id === trackId);
      const target = idx + direction;
      if (idx < 0) throw new Error(`Piste introuvable : ${trackId}`);
      if (target < 0 || target >= draft.tracks.length) return null;
      const tmp = draft.tracks[idx];
      draft.tracks[idx] = draft.tracks[target];
      draft.tracks[target] = tmp;
      return draft;
    }, source);
  }

  deleteTrack(trackId: string, source = 'mcp'): Project {
    return this.commit((draft) => {
      const exists = draft.tracks.some((t) => t.id === trackId);
      if (!exists) throw new Error(`Piste introuvable : ${trackId}`);
      draft.tracks = draft.tracks.filter((t) => t.id !== trackId);
      return draft;
    }, source);
  }

  addMediaClip(
    params: { mediaId: string; start?: number; trackId?: string; in?: number; out?: number },
    source = 'mcp',
  ): { clip: Clip; trackId: string } {
    const asset = this.project.library.find((m) => m.id === params.mediaId);
    if (!asset) {
      throw new Error(`Média introuvable (${params.mediaId}). Appelez import_media ou list_library d'abord.`);
    }

    const expectedType: TrackType = asset.kind === 'audio' ? 'audio' : 'video';
    const maxDuration = asset.kind === 'image' ? Math.max(asset.duration, 600) : asset.duration;
    const clipIn = params.in ?? 0;
    const defaultOut = asset.kind === 'image' ? 5 : asset.duration;
    const clipOut = params.out ?? defaultOut;

    if (clipIn < 0 || clipIn >= maxDuration) {
      throw new Error(`Point d'entrée invalide (in=${clipIn}s). Doit être compris entre 0 et ${maxDuration.toFixed(2)}s.`);
    }
    if (clipOut <= clipIn + 0.1 || clipOut > maxDuration) {
      throw new Error(`Point de sortie invalide (out=${clipOut}s). Doit être > in+0.1s et <= ${maxDuration.toFixed(2)}s.`);
    }

    let created!: Clip;
    let finalTrackId = '';

    this.commit((draft) => {
      let target = params.trackId
        ? draft.tracks.find((t) => t.id === params.trackId)
        : draft.tracks.find((t) => t.type === expectedType && !t.locked);

      if (params.trackId && !target) {
        throw new Error(`Piste cible introuvable : ${params.trackId}`);
      }
      if (target && target.locked) {
        throw new Error(`La piste "${target.name}" (${target.id}) est verrouillée.`);
      }
      if (target && !TRACK_TYPES[target.type].accepts.includes(asset.kind)) {
        throw new Error(`La piste "${target.name}" (${target.type}) n'accepte pas les médias de type "${asset.kind}".`);
      }

      if (!target) {
        target = makeTrack(expectedType, nextTrackName(draft.tracks, expectedType));
        if (expectedType === 'video') {
          const firstAudio = draft.tracks.findIndex((t) => t.type === 'audio');
          draft.tracks.splice(firstAudio < 0 ? draft.tracks.length : firstAudio, 0, target);
        } else {
          draft.tracks.push(target);
        }
      }

      const dur = clipOut - clipIn;
      const wantedStart = Math.max(0, params.start ?? 0);
      const placedStart = resolvePlacement(target.clips, null, wantedStart, dur);
      const start =
        placedStart !== null
          ? placedStart
          : target.clips.reduce((m, c) => Math.max(m, c.start + durOf(c)), 0);

      created = {
        id: uid(),
        kind: asset.kind,
        mediaId: asset.id,
        name: asset.name,
        sourcePath: asset.sourcePath,
        url: asset.url,
        poster: asset.poster,
        srcDuration: maxDuration,
        start,
        in: clipIn,
        out: clipOut,
        volume: 1,
        fadeIn: 0,
        fadeOut: 0,
        opacity: 1,
        scale: 1,
        x: 0,
        y: 0,
        muted: false,
        enable_audio: true,
        filters: { ...DEFAULT_FILTERS },
        fx: { ...DEFAULT_FX },
        text: { ...DEFAULT_TEXT, content: '' },
        motion: { kind: 'none', intensity: 1, ease: 'out' },
      };

      target.clips.push(created);
      finalTrackId = target.id;
      return draft;
    }, source);

    return { clip: created, trackId: finalTrackId };
  }

  addTextClip(
    params: {
      content: string;
      start?: number;
      duration?: number;
      trackId?: string;
      size?: number;
      color?: string;
      pos?: TextConfig['pos'];
      bg?: string;
      fontFamily?: TextConfig['fontFamily'];
      fontWeight?: TextConfig['fontWeight'];
      italic?: TextConfig['italic'];
      textCase?: TextConfig['textCase'];
      letterSpacing?: TextConfig['letterSpacing'];
      lineHeight?: TextConfig['lineHeight'];
      align?: TextConfig['align'];
      strokeWidth?: TextConfig['strokeWidth'];
      strokeColor?: TextConfig['strokeColor'];
      shadow?: TextConfig['shadow'];
      shadowColor?: TextConfig['shadowColor'];
      gradient?: TextConfig['gradient'];
      highlight?: TextConfig['highlight'];
      maxWidth?: TextConfig['maxWidth'];
    },
    source = 'mcp',
  ): { clip: Clip; trackId: string } {
    const duration = clamp(params.duration ?? 4, 0.2, 600);
    let created!: Clip;
    let finalTrackId = '';

    this.commit((draft) => {
      let target = params.trackId
        ? draft.tracks.find((t) => t.id === params.trackId)
        : draft.tracks.find((t) => t.type === 'text' && !t.locked);

      if (params.trackId && !target) {
        throw new Error(`Piste texte introuvable : ${params.trackId}`);
      }
      if (target && target.locked) {
        throw new Error(`La piste "${target.name}" est verrouillée.`);
      }
      if (target && target.type !== 'text') {
        throw new Error(`La piste "${target.name}" n'est pas une piste de type "text".`);
      }

      if (!target) {
        target = makeTrack('text', nextTrackName(draft.tracks, 'text'));
        draft.tracks.unshift(target);
      }

      const wantedStart = Math.max(0, params.start ?? 0);
      const placedStart = resolvePlacement(target.clips, null, wantedStart, duration);
      const start =
        placedStart !== null
          ? placedStart
          : target.clips.reduce((m, c) => Math.max(m, c.start + durOf(c)), 0);

      created = {
        id: uid(),
        kind: 'text',
        mediaId: null,
        name: 'Texte',
        sourcePath: null,
        url: null,
        poster: null,
        srcDuration: 3600,
        start,
        in: 0,
        out: duration,
        volume: 1,
        fadeIn: 0,
        fadeOut: 0,
        opacity: 1,
        scale: 1,
        x: 0,
        y: 0,
        muted: false,
        enable_audio: true,
        filters: { ...DEFAULT_FILTERS },
        fx: { ...DEFAULT_FX },
        motion: { ...DEFAULT_MOTION },
        text: {
          ...DEFAULT_TEXT,
          content: params.content,
          size: clamp(params.size ?? 52, 12, 160),
          color: params.color ?? '#ffffff',
          pos: params.pos ?? 'bottom',
          bg: params.bg ?? 'transparent',
          ...(params.fontFamily !== undefined ? { fontFamily: params.fontFamily } : {}),
          ...(params.fontWeight !== undefined ? { fontWeight: params.fontWeight } : {}),
          ...(params.italic !== undefined ? { italic: params.italic } : {}),
          ...(params.textCase !== undefined ? { textCase: params.textCase } : {}),
          ...(params.letterSpacing !== undefined ? { letterSpacing: params.letterSpacing } : {}),
          ...(params.lineHeight !== undefined ? { lineHeight: params.lineHeight } : {}),
          ...(params.align !== undefined ? { align: params.align } : {}),
          ...(params.strokeWidth !== undefined ? { strokeWidth: params.strokeWidth } : {}),
          ...(params.strokeColor !== undefined ? { strokeColor: params.strokeColor } : {}),
          ...(params.shadow !== undefined ? { shadow: params.shadow } : {}),
          ...(params.shadowColor !== undefined ? { shadowColor: params.shadowColor } : {}),
          ...(params.gradient !== undefined ? { gradient: params.gradient } : {}),
          ...(params.highlight !== undefined ? { highlight: params.highlight } : {}),
          ...(params.maxWidth !== undefined ? { maxWidth: params.maxWidth } : {}),
        },
      };

      target.clips.push(created);
      finalTrackId = target.id;
      return draft;
    }, source);

    return { clip: created, trackId: finalTrackId };
  }

  private locateClip(draft: Project, clipId: string): { track: Track; clip: Clip; index: number } {
    for (const track of draft.tracks) {
      const index = track.clips.findIndex((c) => c.id === clipId);
      if (index >= 0) return { track, clip: track.clips[index], index };
    }
    throw new Error(`Clip introuvable : ${clipId}`);
  }

  /**
   * Déplace un clip à l'instant EXACT demandé (`Math.max(0, newStart)`), sur sa
   * piste ou sur `targetTrackId`. Contrairement aux ajouts (qui cherchent le
   * créneau libre le plus proche), aucun glissement silencieux n'est effectué :
   * si la position exacte chevauche un autre clip de la piste cible, une erreur
   * explicite est levée pour que l'appelant choisisse un autre instant.
   */
  moveClip(clipId: string, newStart: number, targetTrackId?: string, source = 'mcp'): { clip: Clip; trackId: string } {
    let result!: { clip: Clip; trackId: string };
    this.commit((draft) => {
      const { track: srcTrack, clip, index } = this.locateClip(draft, clipId);
      if (srcTrack.locked) throw new Error(`La piste source "${srcTrack.name}" est verrouillée.`);

      const dest = targetTrackId ? draft.tracks.find((t) => t.id === targetTrackId) : srcTrack;
      if (!dest) throw new Error(`Piste cible introuvable : ${targetTrackId}`);
      if (dest.locked) throw new Error(`La piste cible "${dest.name}" est verrouillée.`);
      if (!TRACK_TYPES[dest.type].accepts.includes(clip.kind)) {
        throw new Error(`La piste "${dest.name}" (${dest.type}) n'accepte pas le type "${clip.kind}".`);
      }

      const exactStart = Math.max(0, newStart);
      const placed = resolvePlacement(dest.clips, clipId, exactStart, durOf(clip));
      if (placed === null || Math.abs(placed - exactStart) > 0.02) {
        const blocking = dest.clips.find(
          (c) =>
            c.id !== clipId &&
            exactStart < c.start + durOf(c) - 0.01 &&
            exactStart + durOf(clip) > c.start + 0.01,
        );
        const who = blocking ? `le clip "${blocking.name}" [${blocking.start.toFixed(2)}s → ${(blocking.start + durOf(blocking)).toFixed(2)}s]` : 'un autre clip';
        throw new Error(
          `Impossible de déplacer le clip à ${exactStart.toFixed(2)}s : chevauche ${who} sur la piste "${dest.name}". Choisissez un autre instant.`,
        );
      }

      clip.start = exactStart;
      if (dest.id !== srcTrack.id) {
        srcTrack.clips.splice(index, 1);
        dest.clips.push(clip);
      }

      result = { clip, trackId: dest.id };
      return draft;
    }, source, `move:${clipId}`);
    return result;
  }

  trimClip(
    clipId: string,
    patch: { start?: number; in?: number; out?: number },
    source = 'mcp',
  ): Clip {
    let updated!: Clip;
    this.commit((draft) => {
      const { track, clip } = this.locateClip(draft, clipId);
      if (track.locked) throw new Error(`La piste "${track.name}" est verrouillée.`);

      const nextStart = Math.max(0, patch.start ?? clip.start);
      const nextIn = clamp(patch.in ?? clip.in, 0, clip.srcDuration - 0.1);
      const nextOut = clamp(patch.out ?? clip.out, nextIn + 0.1, clip.srcDuration);
      const nextDur = nextOut - nextIn;

      const resolved = resolvePlacement(track.clips, clipId, nextStart, nextDur);
      if (resolved === null || Math.abs(resolved - nextStart) > 0.02) {
        throw new Error(
          `Impossible de rogner le clip à ${nextStart.toFixed(2)}s : chevauche un clip voisin sur la piste "${track.name}". Choisissez un autre instant.`,
        );
      }

      clip.start = nextStart;
      clip.in = nextIn;
      clip.out = nextOut;
      updated = clip;
      return draft;
    }, source, `trim:${clipId}`);
    return updated;
  }

  splitClip(clipId: string, atTime: number, source = 'mcp'): [Clip, Clip] {
    let pair!: [Clip, Clip];
    this.commit((draft) => {
      const { track, clip, index } = this.locateClip(draft, clipId);
      if (track.locked) throw new Error(`La piste "${track.name}" est verrouillée.`);

      const end = clip.start + durOf(clip);
      if (atTime <= clip.start + 0.05 || atTime >= end - 0.05) {
        throw new Error(
          `Temps de découpe invalide (${atTime.toFixed(2)}s). Doit être strictement dans [${(clip.start + 0.05).toFixed(2)}, ${(end - 0.05).toFixed(2)}].`,
        );
      }

      const cutOffset = clip.in + (atTime - clip.start);
      const first: Clip = { ...clip, out: cutOffset };
      const second: Clip = {
        ...structuredClone(clip),
        id: uid(),
        start: atTime,
        in: cutOffset,
      };
      track.clips.splice(index, 1, first, second);
      pair = [first, second];
      return draft;
    }, source);
    return pair;
  }

  duplicateClip(clipId: string, source = 'mcp'): Clip {
    let copy!: Clip;
    this.commit((draft) => {
      const { track, clip, index } = this.locateClip(draft, clipId);
      if (track.locked) throw new Error(`La piste "${track.name}" est verrouillée.`);

      const dur = durOf(clip);
      const wantedStart = clip.start + dur;
      const freeStart = resolvePlacement(track.clips, null, wantedStart, dur);
      const fallbackStart = track.clips.reduce((m, c) => Math.max(m, c.start + durOf(c)), 0);

      copy = {
        ...structuredClone(clip),
        id: uid(),
        start: freeStart ?? fallbackStart,
      };
      track.clips.splice(index + 1, 0, copy);
      return draft;
    }, source);
    return copy;
  }

  deleteClip(clipId: string, source = 'mcp'): void {
    this.commit((draft) => {
      const { track, index } = this.locateClip(draft, clipId);
      if (track.locked) throw new Error(`La piste "${track.name}" est verrouillée.`);
      track.clips.splice(index, 1);
      return draft;
    }, source);
  }

  patchClip(
    clipId: string,
    patch: Partial<Pick<Clip, 'volume' | 'fadeIn' | 'fadeOut' | 'opacity' | 'scale' | 'x' | 'y' | 'muted' | 'name'>>,
    source = 'mcp',
  ): Clip {
    let updated!: Clip;
    this.commit((draft) => {
      const { track, clip } = this.locateClip(draft, clipId);
      if (track.locked) throw new Error(`La piste "${track.name}" est verrouillée.`);
      if (patch.volume !== undefined) clip.volume = clamp(patch.volume, 0, 2);
      if (patch.fadeIn !== undefined) clip.fadeIn = clamp(patch.fadeIn, 0, 10);
      if (patch.fadeOut !== undefined) clip.fadeOut = clamp(patch.fadeOut, 0, 10);
      if (patch.opacity !== undefined) clip.opacity = clamp(patch.opacity, 0, 1);
      if (patch.scale !== undefined) clip.scale = clamp(patch.scale, 0.1, 4);
      if (patch.x !== undefined) clip.x = clamp(patch.x, -1, 1);
      if (patch.y !== undefined) clip.y = clamp(patch.y, -1, 1);
      if (patch.muted !== undefined) clip.muted = patch.muted;
      if (patch.name !== undefined) clip.name = patch.name;
      updated = clip;
      return draft;
    }, source, `clip:${clipId}`);
    return updated;
  }

  patchClipFilters(clipId: string, patch: Partial<Filters>, source = 'mcp'): Clip {
    let updated!: Clip;
    this.commit((draft) => {
      const { track, clip } = this.locateClip(draft, clipId);
      if (track.locked) throw new Error(`La piste "${track.name}" est verrouillée.`);
      clip.filters = { ...clip.filters, ...patch };
      updated = clip;
      return draft;
    }, source, `flt:${clipId}`);
    return updated;
  }

  applyFilterPreset(clipId: string, presetName: string, source = 'mcp'): Clip {
    const preset = FILTER_PRESETS[presetName];
    if (!preset) {
      throw new Error(`Preset filtre inconnu "${presetName}". Disponibles : ${Object.keys(FILTER_PRESETS).join(', ')}`);
    }
    return this.patchClipFilters(clipId, { ...preset }, source);
  }

  patchClipFx(clipId: string, patch: Partial<VoiceFx>, source = 'mcp'): Clip {
    let updated!: Clip;
    this.commit((draft) => {
      const { track, clip } = this.locateClip(draft, clipId);
      if (track.locked) throw new Error(`La piste "${track.name}" est verrouillée.`);
      clip.fx = { ...clip.fx, ...patch };
      updated = clip;
      return draft;
    }, source, `fx:${clipId}`);
    return updated;
  }

  applyVoicePreset(clipId: string, presetName: string, source = 'mcp'): Clip {
    const preset = VOICE_PRESETS[presetName];
    if (!preset) {
      throw new Error(`Preset voix inconnu "${presetName}". Disponibles : ${Object.keys(VOICE_PRESETS).join(', ')}`);
    }
    const { volume, ...fx } = preset;
    this.patchClip(clipId, { volume }, source);
    return this.patchClipFx(clipId, fx, source);
  }

  patchClipMotion(clipId: string, motion: Partial<MotionConfig>, source = 'mcp'): Clip {
    let updated!: Clip;
    this.commit((draft) => {
      const { track, clip } = this.locateClip(draft, clipId);
      if (track.locked) throw new Error(`La piste "${track.name}" est verrouillée.`);
      const next = { ...clip.motion, ...motion };
      // Validation partagée avec l'import de projet : jamais de valeur hors bornes persistée.
      clip.motion = MotionConfigSchema.parse({
        kind: next.kind ?? 'none',
        intensity: clamp(next.intensity ?? 1, 0.2, 3),
        ease: next.ease ?? 'out',
      });
      updated = clip;
      return draft;
    }, source, `motion:${clipId}`);
    return updated;
  }

  patchClipText(clipId: string, patch: Partial<TextConfig>, source = 'mcp'): Clip {
    let updated!: Clip;
    this.commit((draft) => {
      const { track, clip } = this.locateClip(draft, clipId);
      if (track.locked) throw new Error(`La piste "${track.name}" est verrouillée.`);
      // `undefined` = champ non fourni : il ne doit jamais écraser une valeur
      // existante (patch partiel d'outil MCP). `null` reste une valeur valide
      // (`gradient`, `highlight`).
      const defined = Object.fromEntries(
        Object.entries(patch).filter(([, value]) => value !== undefined),
      ) as Partial<TextConfig>;
      clip.text = { ...clip.text, ...defined };
      updated = clip;
      return draft;
    }, source, `txt:${clipId}`);
    return updated;
  }

  async saveToFile(filePath: string): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, JSON.stringify(this.project, null, 2), 'utf8');
  }

  async loadFromFile(filePath: string, source = 'load'): Promise<Project> {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = ProjectSchema.parse(JSON.parse(raw));
    this.past = [];
    this.future = [];
    this.lastHistKey = { key: null, at: 0 };
    this.project = parsed;
    this.emit(source);
    return this.getProject();
  }
}