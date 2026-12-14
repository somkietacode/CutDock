#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';
import {
  detectSilences,
  generateVoiceoverAsset,
  getAudioAiCapabilities,
  transcribeMedia,
} from '../audio/intelligence.js';
import {
  buildKaraokeScript,
  summary as karaokeSummary,
  type KaraokeScript,
  type KaraokeSource,
} from '../audio/karaoke.js';
import { measureLevels } from '../audio/levels.js';
import { detectTtsEngine, generateNarration } from '../audio/narration.js';
import { BridgeHandle, startBridgeServer } from '../bridge/server.js';
import { capturePosterDataUrl, checkFfmpeg, exportProject, probeMedia, renderPreviewFrame } from '../engine/ffmpeg.js';
import { describeMotion } from '../engine/motion.js';
import {
  EXPORT_PROFILE_NAMES,
  MAX_EXPORT_DIMENSION,
  MIN_EXPORT_DIMENSION,
  assertProfileContainer,
  resolveExportProfile,
} from '../engine/presets.js';
import { SubtitleCue, cuesFromTextClips, parseSrt, parseVtt, toSrt, toVtt } from '../engine/subtitles.js';
import { listAvailableFonts } from '../graphics/fonts.js';
import {
  Clip,
  DEFAULT_FILTERS,
  DEFAULT_FX,
  DEFAULT_TEXT,
  FILTER_PRESETS,
  FontWeightSchema,
  MOTION_PRESETS,
  MediaAsset,
  MotionConfig,
  MotionKindSchema,
  Project,
  RatioSchema,
  TextAlignSchema,
  TextCaseSchema,
  TextGradientSchema,
  TextPosSchema,
  TrackTypeSchema,
  VOICE_PRESETS,
  clamp,
  durOf,
  resolvePlacement,
  uid,
} from '../schema/timeline.js';
import { scanLocalMedia, searchLocalMedia } from '../sourcing/local-index.js';
import {
  downloadStockAsset,
  fetchStockThumbnail,
  getSourcingCapabilities,
  searchStockMedia,
} from '../sourcing/stock.js';
import { ProjectStore } from '../state/store.js';
import { coerceNumberInput, coerceObjectInput } from './schema-args.js';
import { assertUniqueToolNames, installTools, logStderr, type InstallToolsResult, type ToolDefinition } from './tool-registry.js';

const workspaceDir = path.resolve(process.env.CUTDOCK_WORKSPACE || path.join(process.cwd(), 'workspace'));
const allowedDirs = [
  workspaceDir,
  ...(process.env.CUTDOCK_ALLOWED_DIRS
    ? process.env.CUTDOCK_ALLOWED_DIRS.split(path.delimiter).filter(Boolean).map((d) => path.resolve(d))
    : []),
];

const store = new ProjectStore();
let bridge: BridgeHandle | null = null;

/**
 * Cache mémoire des scripts karaoké préparés (`karaoke_prepare`).
 * Partagé avec le bridge via l'accesseur ci-dessous (enregistrement des prises).
 */
const KARAOKE_SCRIPTS = new Map<string, KaraokeScript>();
export const karaokeScriptRegistry: ReadonlyMap<string, KaraokeScript> = KARAOKE_SCRIPTS;
/** Nom des clips texte "guide" créés par karaoke_prepare (purge au re-prepare). */
const KARAOKE_GUIDE_CLIP_NAME = 'Karaoké (guide)';

/** Résout le chemin local explorable d'un clip de la timeline (anti-traversée). */
function resolveKaraokeClipPath(project: Project, clipId: string): string {
  for (const track of project.tracks) {
    if (track.type !== 'audio' && track.type !== 'video') continue;
    const clip = track.clips.find((c) => c.id === clipId);
    if (!clip) continue;
    if (!clip.sourcePath) {
      throw new Error(`Le clip ${clipId} n’a pas de fichier source exploitable (clip texte ?).`);
    }
    return resolveAllowedInputPath(clip.sourcePath);
  }
  throw new Error(`Clip introuvable : ${clipId} (utilisez get_project_state pour lister les clips).`);
}

/** Récupère le texte associé à un clip (piste texte synchronisée), si présent. */
function textOverlapping(project: Project, start: number, end: number): string {
  const parts: string[] = [];
  for (const track of project.tracks) {
    if (track.type !== 'text' || track.hidden) continue;
    for (const clip of track.clips) {
      if (clip.kind !== 'text') continue;
      const clipEnd = clip.start + durOf(clip);
      if (clipEnd <= start || clip.start >= end) continue;
      const content = clip.text?.content?.trim();
      if (content) parts.push(content);
    }
  }
  return parts.join(' ');
}

function isInsideDir(targetPath: string, rootDir: string): boolean {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveAllowedInputPath(rawPath: string): string {
  const resolved = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(workspaceDir, rawPath);
  const allowed = allowedDirs.some((dir) => isInsideDir(resolved, dir));
  if (!allowed) {
    throw new Error(
      `Accès refusé hors sandbox : "${resolved}". Dossiers autorisés : ${allowedDirs.join(', ')} (configurez CUTDOCK_ALLOWED_DIRS pour en ajouter).`,
    );
  }
  return resolved;
}

function resolveSandboxFile(subDir: string, fileName: string, fallbackExt: string): string {
  const baseDir = path.join(workspaceDir, subDir);
  const clean = path.basename(fileName || `output${fallbackExt}`).replace(/[^a-zA-Z0-9._-]/g, '_');
  const finalName = clean.includes('.') ? clean : `${clean}${fallbackExt}`;
  const target = path.resolve(baseDir, finalName);
  if (!isInsideDir(target, baseDir)) {
    throw new Error('Nom de fichier invalide.');
  }
  return target;
}

function okJson(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: 'text' as const, text: `Erreur CutDock : ${message}` }],
  };
}

/** Résout (ou crée) la piste texte cible d'un import de sous-titres. */
function resolveTextTrackTarget(draft: Project, trackId?: string): { id: string; name: string } {
  if (trackId) {
    const target = draft.tracks.find((t) => t.id === trackId);
    if (!target) throw new Error(`Piste texte introuvable : ${trackId}`);
    if (target.type !== 'text') throw new Error(`La piste "${target.name}" n’est pas de type texte.`);
    if (target.locked) throw new Error(`La piste "${target.name}" est verrouillée.`);
    return { id: target.id, name: target.name };
  }
  const existing = draft.tracks.find((t) => t.type === 'text' && !t.locked);
  if (existing) return { id: existing.id, name: existing.name };
  const created = {
    id: uid(),
    type: 'text' as const,
    name: `T${draft.tracks.filter((t) => t.type === 'text').length + 1}`,
    muted: false,
    hidden: false,
    locked: false,
    volume: 1,
    clips: [],
  };
  draft.tracks.unshift(created);
  return { id: created.id, name: created.name };
}

/** Parse du contenu SRT/VTT avec détection automatique si `format` est omis. */
function parseSubtitleContent(content: string, format?: 'srt' | 'vtt' | 'auto'): SubtitleCue[] {
  if (format === 'srt') return parseSrt(content);
  if (format === 'vtt') return parseVtt(content);
  const looksVtt = /^\uFEFF?\s*WEBVTT/i.test(content);
  return looksVtt ? parseVtt(content) : parseSrt(content);
}

/** Retrouve un clip et sa piste dans le projet courant. */
function findClipById(project: Project, clipId: string): { clip: Clip; trackId: string; trackType: 'video' | 'text' | 'audio' } {
  for (const track of project.tracks) {
    const clip = track.clips.find((c) => c.id === clipId);
    if (clip) return { clip, trackId: track.id, trackType: track.type };
  }
  throw new Error(`Clip introuvable : ${clipId}`);
}

const MCP_NAME = 'cutdock';
const MCP_VERSION = '0.2.2';

const EXPECTED_TOOL_NAMES = [
  'get_project_state',
  'set_project_settings',
  'undo_redo',
  'get_sourcing_capabilities',
  'search_stock_media',
  'preview_stock_thumbnail',
  'import_stock_media',
  'scan_local_media',
  'search_local_media',
  'import_media',
  'remove_media',
  'add_track',
  'patch_track',
  'add_clip',
  'add_text_clip',
  'move_clip',
  'trim_clip',
  'split_clip',
  'duplicate_clip',
  'delete_clip',
  'set_clip_transform',
  'set_clip_filters',
  'set_voice_fx',
  'set_clip_text',
  'set_clip_motion',
  'list_motion_presets',
  'get_audio_ai_capabilities',
  'detect_silences',
  'auto_cut_silences',
  'generate_voiceover',
  'auto_subtitle',
  'import_subtitles',
  'export_subtitles',
  'generate_narration',
  'audio_levels',
  'render_preview_frame',
  'export_video',
  'save_load_project',
  'karaoke_prepare',
  'karaoke_status',
] as const;

/** Dernier rapport d'installation des outils (exposé par `server_diagnostics`). */
let lastInstallReport: InstallToolsResult = { registered: [], failed: [] };

/** Réponse de diagnostic : état du registre, outils manquants, présence FFmpeg. */
async function buildDiagnosticsPayload() {
  const names = lastInstallReport.registered;
  const registered = new Set(names);
  const missingExpected = EXPECTED_TOOL_NAMES.filter((n) => !registered.has(n));
  return okJson({
    server: { name: MCP_NAME, version: MCP_VERSION },
    tools: { count: names.length, names, missingExpected, failed: lastInstallReport.failed },
    ffmpeg: await checkFfmpeg(),
    stdoutPolicy: 'stderr-only',
    timestamp: new Date().toISOString(),
  });
}

/** Outil d'auto-diagnostic du registre (BUG-05). */
const DIAGNOSTICS_TOOL: ToolDefinition = {
  name: 'server_diagnostics',
  config: {
    title: 'Diagnostic du serveur MCP',
    description: 'Version, nombre et noms des outils enregistrés, outils attendus manquants, présence FFmpeg et horodatage. Lecture seule.',
    inputSchema: coerceObjectInput(z.object({})),
    annotations: { readOnlyHint: true },
  },
  handler: () => buildDiagnosticsPayload(),
};

export function createMcpServer(): McpServer {
  const server = new McpServer({
    name: MCP_NAME,
    version: MCP_VERSION,
  });

  // ===================================================================
  // Ressources
  // ===================================================================

  server.registerResource(
    'timeline',
    'cutdock://timeline',
    {
      title: 'Timeline CutDock',
      description: 'État complet du projet vidéo (pistes, clips, réglages, durée totale)',
      mimeType: 'application/json',
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(
            {
              uiUrl: bridge?.url ?? null,
              totalDuration: store.getTotalDuration(),
              project: store.getProject(),
            },
            null,
            2,
          ),
        },
      ],
    }),
  );

  server.registerResource(
    'library',
    'cutdock://library',
    {
      title: 'Bibliothèque média',
      description: 'Liste des fichiers importés et leurs métadonnées techniques',
      mimeType: 'application/json',
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(store.getProject().library, null, 2),
        },
      ],
    }),
  );

  server.registerResource(
    'presets',
    'cutdock://presets',
    {
      title: 'Presets filtres & voix',
      description: 'Noms et paramètres des presets visuels et vocaux intégrés',
      mimeType: 'application/json',
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(
            {
              filterPresets: Object.keys(FILTER_PRESETS),
              voicePresets: Object.keys(VOICE_PRESETS),
            },
            null,
            2,
          ),
        },
      ],
    }),
  );

  // ===================================================================
  // Outils : Projet & Diagnostic
  // ===================================================================

  const toolDefinitions: ToolDefinition[] = [
  {
    name: 'get_project_state',
    config: {
      title: 'Lire l’état du projet',
      description: 'Retourne l’URL de l’interface web CutDock, la durée totale, la bibliothèque média et toutes les pistes/clips.',
      inputSchema: coerceObjectInput(z.object({})),
      annotations: { readOnlyHint: true },
    },
    handler: async () => {
      const ff = await checkFfmpeg();
      return okJson({
        uiUrl: bridge?.url ?? null,
        workspaceDir,
        ffmpeg: ff,
        totalDuration: store.getTotalDuration(),
        canUndo: store.canUndo(),
        canRedo: store.canRedo(),
        project: store.getProject(),
      });
    },
  },
  {
    name: 'set_project_settings',
    config: {
      title: 'Configurer le projet',
      description: 'Modifie le nom du projet et/ou le ratio vidéo (16:9, 9:16, 1:1, 4:5).',
      inputSchema: coerceObjectInput(z.object({
        name: z.string().min(1).max(80).optional().describe('Nom du projet'),
        ratio: RatioSchema.optional().describe('Format cible : 16:9, 9:16, 1:1 ou 4:5'),
      })),
    },
    handler: async ({ name, ratio }) => {
      try {
        if (name !== undefined) store.setProjectName(name, 'mcp');
        if (ratio !== undefined) store.setRatio(ratio, 'mcp');
        return okJson({ project: store.getProject() });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'undo_redo',
    config: {
      title: 'Annuler ou rétablir',
      description: 'Annule (undo) ou rétablit (redo) la dernière opération sur la timeline.',
      inputSchema: coerceObjectInput(z.object({
        action: z.enum(['undo', 'redo']),
      })),
    },
    handler: async ({ action }) => {
      const res = action === 'undo' ? store.undo('mcp') : store.redo('mcp');
      return okJson({ ok: res.ok, totalDuration: store.getTotalDuration(), canUndo: store.canUndo(), canRedo: store.canRedo() });
    },
  },
  {
    name: 'get_sourcing_capabilities',
    config: {
      title: 'Vérifier les sources médias disponibles',
      description: 'Indique les plateformes stock activées (Openverse, Wikimedia, Pexels, Pixabay) et les dossiers locaux autorisés.',
      inputSchema: coerceObjectInput(z.object({})),
      annotations: { readOnlyHint: true },
    },
    handler: () =>
      okJson({
        stock: getSourcingCapabilities(),
        allowedLocalDirs: allowedDirs,
      }),
  },
  {
    name: 'search_stock_media',
    config: {
      title: 'Rechercher des médias libres / stock',
      description: 'Recherche des images, vidéos B-roll ou fichiers audio sur Openverse, Wikimedia Commons, Pexels et Pixabay.',
      inputSchema: coerceObjectInput(z.object({
        query: z.string().min(1).describe('Mots-clés de recherche (l’anglais donne souvent plus de résultats stock)'),
        kind: z.enum(['image', 'video', 'audio']),
        providers: z.array(z.enum(['openverse', 'wikimedia', 'pexels', 'pixabay'])).optional(),
        limit: coerceNumberInput().int().min(1).max(20).default(6),
        commercialOnly: z.boolean().default(true).describe('Filtrer les licences compatibles usage commercial sur Openverse'),
        orientation: z.enum(['landscape', 'portrait', 'square']).optional(),
      })),
      annotations: { readOnlyHint: true },
    },
    handler: async (args) => {
      try {
        const res = await searchStockMedia(args);
        return okJson(res);
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'preview_stock_thumbnail',
    config: {
      title: 'Prévisualiser un résultat stock (Vision)',
      description: 'Télécharge uniquement la miniature d’un résultat stock pour vérifier visuellement le cadrage/sujet avant d’importer le fichier complet.',
      inputSchema: coerceObjectInput(z.object({
        stockId: z.string().min(1),
      })),
      annotations: { readOnlyHint: true },
    },
    handler: async ({ stockId }) => {
      try {
        const preview = await fetchStockThumbnail(stockId);
        return {
          content: [
            {
              type: 'text' as const,
              text: `${preview.item.title} · ${preview.item.provider} · Licence : ${preview.item.license}`,
            },
            { type: 'image' as const, data: preview.data, mimeType: preview.mimeType },
          ],
        };
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'import_stock_media',
    config: {
      title: 'Télécharger et importer un média stock',
      description: 'Télécharge un résultat stock dans workspace/media, met à jour CREDITS.txt et l’ajoute à la bibliothèque (et optionnellement sur la timeline).',
      inputSchema: coerceObjectInput(z.object({
        stockId: z.string().min(1),
        addToTimeline: z.boolean().default(true),
        start: coerceNumberInput().min(0).optional(),
        trackId: z.string().optional(),
      })),
    },
    handler: async ({ stockId, addToTimeline, start, trackId }) => {
      try {
        const { asset, item, creditsPath } = await downloadStockAsset({ stockId, workspaceDir });
        store.addMediaAsset(asset, 'mcp');

        let placement: { clipId: string; trackId: string; start: number } | null = null;
        if (addToTimeline) {
          const placed = store.addMediaClip({ mediaId: asset.id, start, trackId }, 'mcp');
          placement = { clipId: placed.clip.id, trackId: placed.trackId, start: placed.clip.start };
        }

        return okJson({
          asset,
          placement,
          attribution: item.attribution,
          creditsPath,
          totalDuration: store.getTotalDuration(),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'scan_local_media',
    config: {
      title: 'Scanner les médias locaux',
      description: 'Indexe les vidéos, images et audios présents dans les dossiers autorisés (avec cache ffprobe incrémental).',
      inputSchema: coerceObjectInput(z.object({
        scanDirs: z.array(z.string().min(1)).optional().describe('Sous-dossiers optionnels à scanner'),
      })),
    },
    handler: async ({ scanDirs }) => {
      try {
        const stats = await scanLocalMedia({ workspaceDir, allowedDirs, scanDirs });
        return okJson(stats);
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'search_local_media',
    config: {
      title: 'Rechercher dans les médias locaux',
      description: 'Recherche parmi les rushs locaux indexés par nom, dossier, type, orientation (landscape/portrait/square), durée et audio.',
      inputSchema: coerceObjectInput(z.object({
        query: z.string().optional(),
        kind: z.enum(['video', 'image', 'audio']).optional(),
        orientation: z.enum(['landscape', 'portrait', 'square']).optional(),
        minDuration: coerceNumberInput().min(0).optional(),
        maxDuration: coerceNumberInput().min(0).optional(),
        hasAudio: z.boolean().optional(),
        limit: coerceNumberInput().int().min(1).max(50).default(20),
      })),
      annotations: { readOnlyHint: true },
    },
    handler: async (args) => {
      try {
        const results = await searchLocalMedia({ workspaceDir, allowedDirs, ...args });
        return okJson(results);
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'import_media',
    config: {
      title: 'Importer un média local',
      description: 'Analyse un fichier vidéo, image ou audio avec ffprobe, génère une miniature et l’ajoute à la bibliothèque (et optionnellement sur la timeline).',
      inputSchema: coerceObjectInput(z.object({
        filePath: z.string().min(1).describe('Chemin local du fichier (relatif au workspace ou absolu autorisé)'),
        addToTimeline: z.boolean().default(true).describe('Ajouter automatiquement un clip sur la timeline'),
        start: coerceNumberInput().min(0).optional().describe('Position de départ en secondes si ajouté à la timeline'),
        trackId: z.string().optional().describe('ID de piste cible optionnel'),
      })),
    },
    handler: async ({ filePath, addToTimeline, start, trackId }) => {
      try {
        const resolved = resolveAllowedInputPath(filePath);
        await fs.access(resolved);
        const probe = await probeMedia(resolved);
        const poster = await capturePosterDataUrl(resolved, probe.kind);
        const id = uid();
        const asset: MediaAsset = {
          id,
          name: path.basename(resolved, path.extname(resolved)) || 'Média',
          kind: probe.kind,
          sourcePath: resolved,
          url: `/media/${id}`,
          poster,
          duration: probe.duration,
          width: probe.width,
          height: probe.height,
          hasAudio: probe.hasAudio,
        };
        store.addMediaAsset(asset, 'mcp');

        let placement: { clipId: string; trackId: string; start: number } | null = null;
        if (addToTimeline) {
          const placed = store.addMediaClip({ mediaId: asset.id, start, trackId }, 'mcp');
          placement = { clipId: placed.clip.id, trackId: placed.trackId, start: placed.clip.start };
        }

        return okJson({ asset, placement, totalDuration: store.getTotalDuration() });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'remove_media',
    config: {
      title: 'Supprimer un média',
      description: 'Retire un média de la bibliothèque ainsi que tous les clips qui l’utilisent.',
      inputSchema: coerceObjectInput(z.object({
        mediaId: z.string().min(1),
      })),
    },
    handler: async ({ mediaId }) => {
      try {
        const result = store.removeMediaAsset(mediaId, 'mcp');
        return okJson({ removedAsset: result.asset.name, removedClips: result.removedClips });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'add_track',
    config: {
      title: 'Ajouter une piste',
      description: 'Crée une nouvelle piste vidéo, texte ou voix (audio) sur la timeline.',
      inputSchema: coerceObjectInput(z.object({
        type: TrackTypeSchema,
        name: z.string().min(1).max(32).optional(),
      })),
    },
    handler: async ({ type, name }) => {
      try {
        const track = store.addTrack(type, name, 'mcp');
        return okJson({ track });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'patch_track',
    config: {
      title: 'Modifier une piste',
      description: 'Modifie le nom, le volume, le mute, la visibilité ou le verrouillage d’une piste.',
      inputSchema: coerceObjectInput(z.object({
        trackId: z.string().min(1),
        name: z.string().min(1).max(32).optional(),
        muted: z.boolean().optional(),
        hidden: z.boolean().optional(),
        locked: z.boolean().optional(),
        volume: coerceNumberInput().min(0).max(2).optional(),
      })),
    },
    handler: async ({ trackId, ...patch }) => {
      try {
        const track = store.patchTrack(trackId, patch, 'mcp');
        return okJson({ track });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'add_clip',
    config: {
      title: 'Ajouter un clip média',
      description: 'Place un clip vidéo, image ou audio de la bibliothèque sur une piste compatible sans chevauchement.',
      inputSchema: coerceObjectInput(z.object({
        mediaId: z.string().min(1),
        start: coerceNumberInput().min(0).optional().describe('Instant d’entrée sur la timeline (s)'),
        in: coerceNumberInput().min(0).optional().describe('Point d’entrée dans le média source (s)'),
        out: coerceNumberInput().positive().optional().describe('Point de sortie dans le média source (s)'),
        trackId: z.string().optional(),
      })),
    },
    handler: async (args) => {
      try {
        const res = store.addMediaClip(args, 'mcp');
        return okJson({ clip: res.clip, trackId: res.trackId, totalDuration: store.getTotalDuration() });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'add_text_clip',
    config: {
      title: 'Ajouter un clip texte',
      description: 'Ajoute un titre, sous-titre ou habillage sur une piste texte.',
      inputSchema: coerceObjectInput(z.object({
        content: z.string().min(1).describe('Texte à afficher'),
        start: coerceNumberInput().min(0).default(0),
        duration: coerceNumberInput().min(0.2).max(600).default(4),
        size: coerceNumberInput().min(12).max(160).optional(),
        color: z.string().optional().describe('Couleur hex (#ffffff)'),
        pos: TextPosSchema.optional(),
        bg: z.string().optional().describe('Fond ("transparent", "#000000cc", "#c4ff33", etc.)'),
        trackId: z.string().optional(),
        fontFamily: z.string().optional().describe('Famille logique (Arial, Impact, Georgia…) ou chemin .ttf/.otf/.ttc'),
        fontWeight: FontWeightSchema.optional(),
        italic: z.boolean().optional(),
        textCase: TextCaseSchema.optional(),
        letterSpacing: coerceNumberInput().min(-5).max(20).optional(),
        lineHeight: coerceNumberInput().min(0.8).max(2.5).optional(),
        align: TextAlignSchema.optional(),
        strokeWidth: coerceNumberInput().min(0).max(12).optional().describe('Contour (px à 720p)'),
        strokeColor: z.string().optional(),
        shadow: coerceNumberInput().min(0).max(20).optional().describe('Décalage d’ombre (px à 720p)'),
        shadowColor: z.string().optional(),
        gradient: TextGradientSchema.nullable().optional().describe('{ from, to, angle } — rendu en teinte moyenne'),
        highlight: z.string().nullable().optional().describe('Couleur du mot surligné (karaoké)'),
        maxWidth: coerceNumberInput().min(0.1).max(1).optional().describe('Fraction de largeur avant retour à la ligne'),
      })),
    },
    handler: async (args) => {
      try {
        const res = store.addTextClip(args, 'mcp');
        return okJson({ clip: res.clip, trackId: res.trackId, totalDuration: store.getTotalDuration() });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'move_clip',
    config: {
      title: 'Déplacer un clip',
      description: 'Déplace un clip dans le temps et éventuellement vers une autre piste compatible.',
      inputSchema: coerceObjectInput(z.object({
        clipId: z.string().min(1),
        start: coerceNumberInput().min(0).describe('Instant d’entrée exact sur la timeline (s). Échoue si un clip chevauche cette position.'),
        trackId: z.string().optional().describe('Piste cible optionnelle (déplacement inter-pistes)'),
      })),
    },
    handler: async ({ clipId, start, trackId }) => {
      try {
        const res = store.moveClip(clipId, start, trackId, 'mcp');
        return okJson({ clip: res.clip, trackId: res.trackId, totalDuration: store.getTotalDuration() });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'trim_clip',
    config: {
      title: 'Rogner un clip',
      description: 'Modifie les bornes start, in ou out d’un clip.',
      inputSchema: coerceObjectInput(z.object({
        clipId: z.string().min(1),
        start: coerceNumberInput().min(0).optional(),
        in: coerceNumberInput().min(0).optional(),
        out: coerceNumberInput().positive().optional(),
      })),
    },
    handler: async ({ clipId, ...patch }) => {
      try {
        const clip = store.trimClip(clipId, patch, 'mcp');
        return okJson({ clip, totalDuration: store.getTotalDuration() });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'split_clip',
    config: {
      title: 'Diviser un clip',
      description: 'Coupe un clip en deux à l’instant donné (en secondes sur la timeline).',
      inputSchema: coerceObjectInput(z.object({
        clipId: z.string().min(1),
        atTime: coerceNumberInput().positive().describe('Instant exact sur la timeline où effectuer la coupe'),
      })),
    },
    handler: async ({ clipId, atTime }) => {
      try {
        const [first, second] = store.splitClip(clipId, atTime, 'mcp');
        return okJson({ first, second });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'duplicate_clip',
    config: {
      title: 'Dupliquer un clip',
      description: 'Crée une copie d’un clip juste après l’original sur la même piste.',
      inputSchema: coerceObjectInput(z.object({ clipId: z.string().min(1) })),
    },
    handler: async ({ clipId }) => {
      try {
        const copy = store.duplicateClip(clipId, 'mcp');
        return okJson({ copy, totalDuration: store.getTotalDuration() });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'delete_clip',
    config: {
      title: 'Supprimer un clip',
      description: 'Supprime un clip de la timeline.',
      inputSchema: coerceObjectInput(z.object({ clipId: z.string().min(1) })),
    },
    handler: async ({ clipId }) => {
      try {
        store.deleteClip(clipId, 'mcp');
        return okJson({ deleted: clipId, totalDuration: store.getTotalDuration() });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'set_clip_transform',
    config: {
      title: 'Régler placement et fondus',
      description: 'Ajuste échelle, opacité, position X/Y, volume et fondus d’un clip.',
      inputSchema: coerceObjectInput(z.object({
        clipId: z.string().min(1),
        scale: coerceNumberInput().min(0.1).max(4).optional(),
        opacity: coerceNumberInput().min(0).max(1).optional(),
        x: coerceNumberInput().min(-1).max(1).optional(),
        y: coerceNumberInput().min(-1).max(1).optional(),
        fadeIn: coerceNumberInput().min(0).max(10).optional(),
        fadeOut: coerceNumberInput().min(0).max(10).optional(),
        volume: coerceNumberInput().min(0).max(2).optional(),
        muted: z.boolean().optional(),
      })),
    },
    handler: async ({ clipId, ...patch }) => {
      try {
        const clip = store.patchClip(clipId, patch, 'mcp');
        return okJson({ clip });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'set_clip_filters',
    config: {
      title: 'Appliquer des filtres vidéo/image',
      description: `Applique un preset (${Object.keys(FILTER_PRESETS).join(', ')}) et/ou des réglages colorimétriques fins.`,
      inputSchema: coerceObjectInput(z.object({
        clipId: z.string().min(1),
        preset: z.string().optional(),
        brightness: coerceNumberInput().min(40).max(160).optional(),
        contrast: coerceNumberInput().min(40).max(160).optional(),
        saturation: coerceNumberInput().min(0).max(220).optional(),
        hue: coerceNumberInput().min(-180).max(180).optional(),
        blur: coerceNumberInput().min(0).max(8).optional(),
        sepia: coerceNumberInput().min(0).max(100).optional(),
        grayscale: coerceNumberInput().min(0).max(100).optional(),
        vignette: coerceNumberInput().min(0).max(0.9).optional(),
      })),
    },
    handler: async ({ clipId, preset, ...sliders }) => {
      try {
        if (preset) store.applyFilterPreset(clipId, preset, 'mcp');
        const hasSliders = Object.values(sliders).some((v) => v !== undefined);
        const clip = hasSliders
          ? store.patchClipFilters(clipId, sliders, 'mcp')
          : store.getProject().tracks.flatMap((t) => t.clips).find((c) => c.id === clipId);
        return okJson({ clip });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'set_voice_fx',
    config: {
      title: 'Configurer le traitement de voix',
      description: `Applique un preset vocal (${Object.keys(VOICE_PRESETS).join(', ')}) et/ou règle noise gate, coupe-bas, égaliseur et compression.`,
      inputSchema: coerceObjectInput(z.object({
        clipId: z.string().min(1),
        preset: z.string().optional(),
        gate: coerceNumberInput().min(0).max(1).optional(),
        highpass: coerceNumberInput().min(20).max(400).optional(),
        low: coerceNumberInput().min(-12).max(12).optional(),
        presence: coerceNumberInput().min(-12).max(12).optional(),
        air: coerceNumberInput().min(-12).max(12).optional(),
        comp: coerceNumberInput().min(0).max(1).optional(),
      })),
    },
    handler: async ({ clipId, preset, ...fx }) => {
      try {
        if (preset) store.applyVoicePreset(clipId, preset, 'mcp');
        const hasFx = Object.values(fx).some((v) => v !== undefined);
        const clip = hasFx
          ? store.patchClipFx(clipId, fx, 'mcp')
          : store.getProject().tracks.flatMap((t) => t.clips).find((c) => c.id === clipId);
        return okJson({ clip });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'set_clip_text',
    config: {
      title: 'Modifier un clip texte',
      description: 'Modifie le texte, la taille, la couleur, la position ou le fond d’un clip texte.',
      inputSchema: coerceObjectInput(z.object({
        clipId: z.string().min(1),
        content: z.string().optional(),
        size: coerceNumberInput().min(12).max(160).optional(),
        color: z.string().optional(),
        pos: TextPosSchema.optional(),
        bg: z.string().optional(),
        fontFamily: z.string().optional().describe('Famille logique (Arial, Impact, Georgia…) ou chemin .ttf/.otf/.ttc'),
        fontWeight: FontWeightSchema.optional(),
        italic: z.boolean().optional(),
        textCase: TextCaseSchema.optional(),
        letterSpacing: coerceNumberInput().min(-5).max(20).optional(),
        lineHeight: coerceNumberInput().min(0.8).max(2.5).optional(),
        align: TextAlignSchema.optional(),
        strokeWidth: coerceNumberInput().min(0).max(12).optional().describe('Contour (px à 720p)'),
        strokeColor: z.string().optional(),
        shadow: coerceNumberInput().min(0).max(20).optional().describe('Décalage d’ombre (px à 720p)'),
        shadowColor: z.string().optional(),
        gradient: TextGradientSchema.nullable().optional().describe('{ from, to, angle } — rendu en teinte moyenne'),
        highlight: z.string().nullable().optional().describe('Couleur du mot surligné (karaoké)'),
        maxWidth: coerceNumberInput().min(0.1).max(1).optional().describe('Fraction de largeur avant retour à la ligne'),
      })),
    },
    handler: async ({ clipId, ...patch }) => {
      try {
        const clip = store.patchClipText(clipId, patch, 'mcp');
        return okJson({ clip });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'list_fonts',
    config: {
      title: 'Lister les polices disponibles',
      description: 'Retourne les familles de polices réellement présentes sur disque (CUTDOCK_FONTS_DIR puis polices système), utilisables dans fontFamily.',
      inputSchema: coerceObjectInput(z.object({})),
      annotations: { readOnlyHint: true },
    },
    handler: async () => {
      const fonts = listAvailableFonts();
      return okJson({ fonts, count: fonts.length });
    },
  },
  {
    name: 'set_clip_motion',
    config: {
      title: 'Appliquer un effet de mouvement',
      description: `Applique un mouvement (${MotionKindSchema.options.join(', ')}) à un clip vidéo/image (clips texte : mouvement non rendu). Intensité 0.2–3, ease linear/in/out/inout ; ex. list_motion_presets pour les presets.`,
      inputSchema: coerceObjectInput(z.object({
        clipId: z.string().min(1),
        kind: MotionKindSchema.optional(),
        intensity: coerceNumberInput().min(0.2).max(3).optional(),
        ease: z.enum(['linear', 'in', 'out', 'inout']).optional(),
        preset: z.string().optional().describe('Nom de preset (MOTION_PRESETS) ; les champs explicites priment'),
      })),
    },
    handler: async ({ clipId, preset, kind, intensity, ease }) => {
      try {
        const base: Partial<MotionConfig> = preset ? { ...MOTION_PRESETS[preset] } : {};
        if (preset && !MOTION_PRESETS[preset]) {
          throw new Error(`Preset mouvement inconnu "${preset}". Disponibles : ${Object.keys(MOTION_PRESETS).join(', ')}`);
        }
        if (kind !== undefined) base.kind = kind;
        if (intensity !== undefined) base.intensity = intensity;
        if (ease !== undefined) base.ease = ease;
        const clip = store.patchClipMotion(clipId, base, 'mcp');
        return okJson({ clip, description: describeMotion(clip.motion) });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'list_motion_presets',
    config: {
      title: 'Lister les presets de mouvement',
      description: 'Renvoie les presets de mouvement (Aucun, Zoom, Ken Burns, Panoramique, Secousse, Pulsation) et les types disponibles. Lecture seule.',
      inputSchema: coerceObjectInput(z.object({})),
      annotations: { readOnlyHint: true },
    },
    handler: async () =>
      okJson({
        presets: MOTION_PRESETS,
        kinds: MotionKindSchema.options,
        eases: ['linear', 'in', 'out', 'inout'],
        descriptions: Object.fromEntries(
          Object.entries(MOTION_PRESETS).map(([name, cfg]) => [name, describeMotion(cfg)]),
        ),
      }),
  },
  {
    name: 'get_audio_ai_capabilities',
    config: {
      title: 'Vérifier les moteurs voix & transcription',
      description: 'Indique si la détection de silences FFmpeg, la génération de voix off (TTS) et la transcription Whisper (STT) sont disponibles.',
      inputSchema: coerceObjectInput(z.object({})),
      annotations: { readOnlyHint: true },
    },
    handler: async () => {
      const ffmpeg = await checkFfmpeg();
      return okJson({ ...getAudioAiCapabilities(), ffmpeg });
    },
  },
  {
    name: 'detect_silences',
    config: {
      title: 'Détecter les silences d’un clip ou média',
      description: 'Analyse la piste audio via FFmpeg silencedetect et retourne les intervalles de silence et les segments parlés.',
      inputSchema: coerceObjectInput(z.object({
        clipId: z.string().optional().describe('ID d’un clip sur la timeline (recommandé)'),
        mediaId: z.string().optional().describe('ID d’un média de la bibliothèque (si clipId absent)'),
        noiseDb: coerceNumberInput().min(-70).max(-10).default(-35).describe('Seuil de silence en dB (ex: -35)'),
        minSilenceSec: coerceNumberInput().min(0.1).max(10).default(0.45).describe('Durée minimale d’un silence (s)'),
        minSpeechSec: coerceNumberInput().min(0.1).max(10).default(0.25).describe('Durée minimale d’un segment parlé conservé (s)'),
        paddingSec: coerceNumberInput().min(0).max(0.5).default(0.08).describe('Marge ajoutée avant/après chaque prise de parole (s)'),
      })),
      annotations: { readOnlyHint: true },
    },
    handler: async ({ clipId, mediaId, noiseDb, minSilenceSec, minSpeechSec, paddingSec }) => {
      try {
        const project = store.getProject();
        let filePath: string | null = null;
        let rangeIn = 0;
        let rangeOut: number | null = null;

        if (clipId) {
          const clip = project.tracks.flatMap((t) => t.clips).find((c) => c.id === clipId);
          if (!clip) throw new Error(`Clip introuvable : ${clipId}`);
          if (!clip.sourcePath) throw new Error('Ce clip n’a pas de fichier média associé.');
          filePath = clip.sourcePath;
          rangeIn = clip.in;
          rangeOut = clip.out;
        } else if (mediaId) {
          const asset = project.library.find((m) => m.id === mediaId);
          if (!asset) throw new Error(`Média introuvable : ${mediaId}`);
          filePath = asset.sourcePath;
          rangeOut = asset.duration;
        } else {
          throw new Error('Précisez clipId ou mediaId.');
        }

        const analysis = await detectSilences({ filePath, noiseDb, minSilenceSec, minSpeechSec, paddingSec });
        const maxOut = rangeOut ?? analysis.duration;

        const speechSegments = analysis.speechSegments
          .map((s) => ({
            start: Math.max(rangeIn, s.start),
            end: Math.min(maxOut, s.end),
          }))
          .filter((s) => s.end - s.start >= 0.15)
          .map((s) => ({
            start: Math.round(s.start * 1000) / 1000,
            end: Math.round(s.end * 1000) / 1000,
            duration: Math.round((s.end - s.start) * 1000) / 1000,
          }));

        return okJson({
          sourceDuration: analysis.duration,
          analyzedRange: { in: rangeIn, out: maxOut },
          silences: analysis.silences,
          speechSegments,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'auto_cut_silences',
    config: {
      title: 'Couper automatiquement les silences (Jump-cut)',
      description: 'Supprime les blancs d’un clip vidéo ou audio et recolle automatiquement les segments parlés en une seule opération annulable.',
      inputSchema: coerceObjectInput(z.object({
        clipId: z.string().min(1),
        noiseDb: coerceNumberInput().min(-70).max(-10).default(-35),
        minSilenceSec: coerceNumberInput().min(0.15).max(10).default(0.45),
        minSpeechSec: coerceNumberInput().min(0.1).max(10).default(0.25),
        paddingSec: coerceNumberInput().min(0).max(0.4).default(0.08),
      })),
    },
    handler: async ({ clipId, noiseDb, minSilenceSec, minSpeechSec, paddingSec }) => {
      try {
        const draft = store.getProject();
        let targetTrack = null as (typeof draft.tracks)[number] | null;
        let clipIndex = -1;
        let srcClip = null as Clip | null;

        for (const tr of draft.tracks) {
          const idx = tr.clips.findIndex((c) => c.id === clipId);
          if (idx >= 0) {
            targetTrack = tr;
            clipIndex = idx;
            srcClip = tr.clips[idx];
            break;
          }
        }

        if (!targetTrack || !srcClip) throw new Error(`Clip introuvable : ${clipId}`);
        if (targetTrack.locked) throw new Error(`La piste "${targetTrack.name}" est verrouillée.`);
        if (!srcClip.sourcePath) throw new Error('Ce clip ne possède pas de média source.');

        const analysis = await detectSilences({
          filePath: srcClip.sourcePath,
          noiseDb,
          minSilenceSec,
          minSpeechSec,
          paddingSec,
        });

        const segments = analysis.speechSegments
          .map((s) => ({
            in: clamp(s.start, srcClip!.in, srcClip!.out),
            out: clamp(s.end, srcClip!.in, srcClip!.out),
          }))
          .filter((s) => s.out - s.in >= 0.15);

        if (!segments.length) {
          throw new Error('Aucun segment parlé détecté au-dessus du seuil. Essayez de baisser noiseDb (ex: -45).');
        }

        if (segments.length === 1 && segments[0].out - segments[0].in >= durOf(srcClip) - 0.1) {
          return okJson({ cutApplied: false, reason: 'Aucun silence significatif détecté dans ce clip.', keptSegments: 1 });
        }

        let cursor = srcClip.start;
        const replacement: Clip[] = segments.map((seg, idx) => {
          const segDur = seg.out - seg.in;
          const nextClip: Clip = {
            ...structuredClone(srcClip!),
            id: idx === 0 ? srcClip!.id : uid(),
            start: Math.round(cursor * 1000) / 1000,
            in: seg.in,
            out: seg.out,
            fadeIn: idx === 0 ? srcClip!.fadeIn : 0,
            fadeOut: idx === segments.length - 1 ? srcClip!.fadeOut : 0,
          };
          cursor += segDur;
          return nextClip;
        });

        targetTrack.clips.splice(clipIndex, 1, ...replacement);
        store.replaceFromClient(draft, 'mcp');

        return okJson({
          cutApplied: true,
          originalDuration: Math.round(durOf(srcClip) * 1000) / 1000,
          newDuration: Math.round((cursor - srcClip.start) * 1000) / 1000,
          removedSilences: analysis.silences.length,
          createdClips: replacement.map((c) => ({ id: c.id, start: c.start, in: c.in, out: c.out })),
          totalDuration: store.getTotalDuration(),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'generate_voiceover',
    config: {
      title: 'Générer une voix off locale (TTS)',
      description: 'Synthétise une voix off (Kokoro-FastAPI/Speaches ou Piper CLI), mesure sa durée exacte, la place sur une piste audio et ajoute optionnellement un sous-titre synchrone.',
      inputSchema: coerceObjectInput(z.object({
        text: z.string().min(1).describe('Texte à prononcer'),
        voice: z.string().default('ff_siwis').describe('Identifiant de voix (ex: ff_siwis pour français Kokoro)'),
        speed: coerceNumberInput().min(0.5).max(2).default(1),
        start: coerceNumberInput().min(0).optional().describe('Instant de départ sur la timeline (s)'),
        trackId: z.string().optional(),
        voicePreset: z.string().optional().describe(`Preset vocal optionnel (${Object.keys(VOICE_PRESETS).join(', ')})`),
        addSubtitle: z.boolean().default(false).describe('Créer automatiquement un clip texte calé sur la durée de la voix'),
      })),
    },
    handler: async ({ text, voice, speed, start, trackId, voicePreset, addSubtitle }) => {
      try {
        const { asset, engine } = await generateVoiceoverAsset({
          text,
          workspaceDir,
          voice,
          speed,
        });
        store.addMediaAsset(asset, 'mcp');
        const placed = store.addMediaClip({ mediaId: asset.id, start, trackId }, 'mcp');

        let finalClip = placed.clip;
        if (voicePreset) {
          finalClip = store.applyVoicePreset(placed.clip.id, voicePreset, 'mcp');
        }

        let subtitle: { clipId: string; trackId: string } | null = null;
        if (addSubtitle) {
          const sub = store.addTextClip(
            { content: text, start: finalClip.start, duration: asset.duration, pos: 'bottom', bg: '#000000cc' },
            'mcp',
          );
          subtitle = { clipId: sub.clip.id, trackId: sub.trackId };
        }

        return okJson({
          engine,
          asset,
          clip: finalClip,
          trackId: placed.trackId,
          subtitle,
          totalDuration: store.getTotalDuration(),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'auto_subtitle',
    config: {
      title: 'Générer les sous-titres (Whisper STT)',
      description: 'Transcrit un clip audio ou vidéo avec Whisper local et pose automatiquement les sous-titres synchronisés sur une piste texte.',
      inputSchema: coerceObjectInput(z.object({
        clipId: z.string().min(1).describe('ID du clip source sur la timeline'),
        language: z.string().default('fr').describe('Code langue ISO (fr, en, es...)'),
        trackId: z.string().optional().describe('ID de la piste texte cible'),
        size: coerceNumberInput().min(12).max(160).default(46),
        color: z.string().default('#ffffff'),
        pos: TextPosSchema.default('bottom'),
        bg: z.string().default('#000000cc'),
      })),
    },
    handler: async ({ clipId, language, trackId, size, color, pos, bg }) => {
      try {
        const draft = store.getProject();
        const srcClip = draft.tracks.flatMap((t) => t.clips).find((c) => c.id === clipId);
        if (!srcClip) throw new Error(`Clip introuvable : ${clipId}`);
        if (!srcClip.sourcePath) throw new Error('Ce clip ne possède pas de média source.');

        const transcript = await transcribeMedia({ filePath: srcClip.sourcePath, language });

        let textTrack = trackId
          ? draft.tracks.find((t) => t.id === trackId)
          : draft.tracks.find((t) => t.type === 'text' && !t.locked);

        if (trackId && !textTrack) throw new Error(`Piste texte introuvable : ${trackId}`);
        if (textTrack && textTrack.locked) throw new Error(`La piste "${textTrack.name}" est verrouillée.`);
        if (textTrack && textTrack.type !== 'text') throw new Error(`La piste "${textTrack.name}" n’est pas de type texte.`);

        if (!textTrack) {
          textTrack = {
            id: uid(),
            type: 'text',
            name: `T${draft.tracks.filter((t) => t.type === 'text').length + 1}`,
            muted: false,
            hidden: false,
            locked: false,
            volume: 1,
            clips: [],
          };
          draft.tracks.unshift(textTrack);
        }

        const created: Clip[] = [];
        for (const seg of transcript.segments) {
          const clippedStart = Math.max(srcClip.in, seg.start);
          const clippedEnd = Math.min(srcClip.out, seg.end);
          if (clippedEnd - clippedStart < 0.15) continue;

          const tlStart = srcClip.start + (clippedStart - srcClip.in);
          const dur = Math.max(0.2, clippedEnd - clippedStart);
          const placedStart = resolvePlacement(textTrack.clips, null, tlStart, dur);
          if (placedStart === null) continue;

          const subClip: Clip = {
            id: uid(),
            kind: 'text',
            mediaId: null,
            name: 'Sous-titre',
            sourcePath: null,
            url: null,
            poster: null,
            srcDuration: 3600,
            start: Math.round(placedStart * 1000) / 1000,
            in: 0,
            out: Math.round(dur * 1000) / 1000,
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
            text: {
              ...DEFAULT_TEXT,
              content: seg.text,
              size,
              color,
              pos,
              bg,
            },
            motion: { kind: 'none', intensity: 1, ease: 'out' },
          };
          textTrack.clips.push(subClip);
          created.push(subClip);
        }

        if (created.length > 0) {
          store.replaceFromClient(draft, 'mcp');
        }

        return okJson({
          engine: transcript.engine,
          fullText: transcript.fullText,
          createdCount: created.length,
          trackId: textTrack.id,
          subtitles: created.map((c) => ({ id: c.id, start: c.start, duration: durOf(c), text: c.text.content })),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'import_subtitles',
    config: {
      title: 'Importer des sous-titres (SRT / VTT)',
      description:
        'Parse un contenu SRT ou WebVTT (format auto-détecté si omis) et crée les clips texte synchronisés sur une piste texte.',
      inputSchema: coerceObjectInput(z.object({
        content: z.string().min(1).describe('Contenu brut du fichier SRT ou VTT'),
        format: z.enum(['srt', 'vtt', 'auto']).default('auto').describe('Format source (auto = détection par en-tête WEBVTT)'),
        trackId: z.string().optional().describe('Piste texte cible (défaut : première piste texte déverrouillée)'),
        size: coerceNumberInput().min(12).max(160).default(46),
        color: z.string().default('#ffffff'),
        pos: TextPosSchema.default('bottom'),
        bg: z.string().default('#000000cc'),
      })),
    },
    handler: async ({ content, format, trackId, size, color, pos, bg }) => {
      try {
        const cues = parseSubtitleContent(content, format);
        if (cues.length === 0) {
          throw new Error('Aucun sous-titre exploitable trouvé dans le contenu fourni.');
        }

        const draft = store.getProject();
        const track = resolveTextTrackTarget(draft, trackId);
        const targetTrack = draft.tracks.find((t) => t.id === track.id);
        if (!targetTrack) throw new Error(`Piste texte introuvable : ${track.id}`);

        const created: Clip[] = [];
        for (const cue of cues) {
          const dur = Math.max(0.2, cue.end - cue.start);
          const placedStart = resolvePlacement(targetTrack.clips, null, cue.start, dur);
          if (placedStart === null) continue;

          const subClip: Clip = {
            id: uid(),
            kind: 'text',
            mediaId: null,
            name: 'Sous-titre',
            sourcePath: null,
            url: null,
            poster: null,
            srcDuration: Math.max(3600, cue.end + 60),
            start: Math.round(placedStart * 1000) / 1000,
            in: 0,
            out: Math.round(dur * 1000) / 1000,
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
            text: {
              ...DEFAULT_TEXT,
              content: cue.text,
              size,
              color,
              pos,
              bg,
            },
            motion: { kind: 'none', intensity: 1, ease: 'out' },
          };
          targetTrack.clips.push(subClip);
          created.push(subClip);
        }

        if (created.length > 0) {
          store.replaceFromClient(draft, 'mcp');
        }

        return okJson({
          format: format === 'auto' ? (/^\uFEFF?\s*WEBVTT/i.test(content) ? 'vtt' : 'srt') : format,
          parsedCount: cues.length,
          createdCount: created.length,
          trackId: track.id,
          trackName: track.name,
          subtitles: created.map((c) => ({ id: c.id, start: c.start, duration: durOf(c), text: c.text.content })),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'export_subtitles',
    config: {
      title: 'Exporter les sous-titres (SRT / VTT)',
      description:
        'Extrait les clips texte visibles de la timeline et les écrit dans workspace/subtitles au format SRT ou WebVTT.',
      inputSchema: coerceObjectInput(z.object({
        format: z.enum(['srt', 'vtt']).default('srt'),
        fileName: z.string().optional().describe('Nom du fichier dans workspace/subtitles (extension auto)'),
      })),
      annotations: { readOnlyHint: true },
    },
    handler: async ({ format, fileName }) => {
      try {
        const cues = cuesFromTextClips(store.getProject().tracks);
        if (cues.length === 0) {
          throw new Error('Aucun clip texte visible à exporter dans la timeline.');
        }

        const ext = format === 'vtt' ? '.vtt' : '.srt';
        const baseName = fileName ? path.basename(fileName, path.extname(fileName)) || 'subtitles' : 'subtitles';
        const outPath = resolveSandboxFile('subtitles', `${baseName}${ext}`, ext);
        await fs.mkdir(path.dirname(outPath), { recursive: true });
        await fs.writeFile(outPath, format === 'vtt' ? toVtt(cues) : toSrt(cues), 'utf8');

        return okJson({ path: outPath, format, count: cues.length, firstCue: cues[0] ?? null });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'generate_narration',
    config: {
      title: 'Générer une narration multi-segments (TTS)',
      description:
        'Synthétise plusieurs segments vocaux (moteur TTS local), les normalise LUFS et peut les placer bout à bout sur la timeline audio.',
      inputSchema: coerceObjectInput(z.object({
        segments: z
          .array(
            z.object({
              id: z.string().min(1),
              text: z.string().min(1),
              subtitle: z.string().optional(),
            }),
          )
          .min(1)
          .describe('Segments à synthétiser, dans l’ordre de lecture'),
        voice: z.string().default('ff_siwis'),
        rate: coerceNumberInput().min(0.5).max(2).default(1),
        targetLufs: coerceNumberInput().max(-1).default(-16),
        addToTimeline: z.boolean().default(false).describe('Ajouter chaque segment comme clip audio, bout à bout depuis 0'),
      })),
    },
    handler: async ({ segments, voice, rate, targetLufs, addToTimeline }) => {
      try {
        const detection = detectTtsEngine();
        if (!detection.available) throw new Error(detection.hint);

        const outDir = path.join(workspaceDir, 'narration');
        const results = await generateNarration({ segments, outDir, voice, rate, targetLufs });
        if (results.length === 0) {
          throw new Error('Aucun segment de narration n’a été généré.');
        }

        const placedClips: { id: string; mediaId: string; trackId: string; start: number; duration: number }[] = [];
        let totalDuration = 0;

        if (addToTimeline) {
          let cursor = 0;
          for (const item of results) {
            const probe = await probeMedia(item.filePath);
            const asset: MediaAsset = {
              id: uid(),
              name: segments.find((s: { id: string; subtitle: string | null }) => s.id === item.id)?.subtitle || `Narration ${item.id}`,
              kind: probe.kind,
              sourcePath: item.filePath,
              url: '',
              poster: null,
              duration: probe.duration,
              width: probe.width,
              height: probe.height,
              hasAudio: probe.hasAudio || probe.kind === 'audio',
            };
            store.addMediaAsset(asset, 'mcp');
            const placed = store.addMediaClip(
              { mediaId: asset.id, start: cursor, in: 0, out: item.duration },
              'mcp',
            );
            placedClips.push({
              id: placed.clip.id,
              mediaId: asset.id,
              trackId: placed.trackId,
              start: placed.clip.start,
              duration: durOf(placed.clip),
            });
            cursor += item.duration;
          }
          totalDuration = Math.round(cursor * 1000) / 1000;
        } else {
          totalDuration = Math.round(results.reduce((acc, r) => acc + r.duration, 0) * 1000) / 1000;
        }

        return okJson({
          engine: detection.engine,
          results,
          clips: placedClips,
          totalDuration,
          timelineDuration: store.getTotalDuration(),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'audio_levels',
    config: {
      title: 'Mesurer les niveaux audio (LUFS)',
      description:
        'Mesure RMS, pic et loudness d’un clip audio/bibliothèque ou du mix complet (export audio temporaire). Lecture seule : aucun fichier modifié.',
      inputSchema: coerceObjectInput(z.object({
        clipId: z
          .string()
          .min(1)
          .optional()
          .describe('ID du clip à mesurer (défaut : mix complet de la timeline)'),
        targetLufs: coerceNumberInput().max(-1).optional().describe('Cible LUFS : renvoie l’écart à appliquer, sans modifier le fichier'),
      })),
      annotations: { readOnlyHint: true },
    },
    handler: async ({ clipId, targetLufs }) => {
      let tmpMixPath: string | null = null;
      try {
        let measuredPath: string;
        let source: string;

        if (clipId) {
          const found = findClipById(store.getProject(), clipId);
          const sourcePath = found.clip.sourcePath;
          if (!sourcePath) throw new Error(`Le clip ${clipId} ne possède pas de média source (clip texte ?).`);
          measuredPath = sourcePath;
          source = `clip:${clipId}`;
        } else {
          const libPath = path.join(workspaceDir, 'cache');
          tmpMixPath = path.join(libPath, `levels-mix-${uid()}.m4a`);
          await fs.mkdir(libPath, { recursive: true });
          await exportProject({
            project: store.getProject(),
            outputPath: tmpMixPath,
            audioOnly: true,
          });
          measuredPath = tmpMixPath;
          source = 'mix';
        }

        const levels = await measureLevels(measuredPath);
        let gainToTargetDb: number | null = null;
        if (targetLufs !== undefined) {
          gainToTargetDb = Math.round((targetLufs - levels.lufsApprox) * 100) / 100;
        }

        return okJson({
          source,
          filePath: clipId ? measuredPath : null,
          levels,
          targetLufs: targetLufs ?? null,
          gainToTargetDb,
        });
      } catch (err) {
        return errResult(err);
      } finally {
        if (tmpMixPath) await fs.rm(tmpMixPath, { force: true }).catch(() => {});
      }
    },
  },
  {
    name: 'render_preview_frame',
    config: {
      title: 'Prévisualiser une frame (Vision)',
      description: 'Rend une image JPEG de la composition à un instant t (en secondes) pour vérifier visuellement le cadrage, les textes et les filtres.',
      inputSchema: coerceObjectInput(z.object({
        time: coerceNumberInput().min(0).default(0).describe('Instant en secondes sur la timeline'),
        maxWidth: coerceNumberInput().int().min(160).max(1280).default(640),
      })),
      annotations: { readOnlyHint: true },
    },
    handler: async ({ time, maxWidth }) => {
      try {
        const frame = await renderPreviewFrame(store.getProject(), time, maxWidth);
        return {
          content: [
            { type: 'text' as const, text: `Frame rendue à t=${time.toFixed(2)}s (${frame.width}x${frame.height})` },
            { type: 'image' as const, data: frame.data, mimeType: frame.mimeType },
          ],
        };
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'export_video',
    config: {
      title: 'Exporter la vidéo (FFmpeg)',
      description:
        'Compile et exporte la timeline complète en MP4 (H.264/AAC) ou WebM dans le dossier exports du workspace. ' +
        'Supporte les profils plateforme (tiktok, reels, shorts, youtube, master), une résolution custom, un export audio seul et un trim de plage.',
      inputSchema: coerceObjectInput(z.object({
        fileName: z.string().optional().describe('Nom du fichier de sortie dans workspace/exports (extension auto selon profile/audioOnly)'),
        format: z.enum(['mp4', 'webm']).default('mp4'),
        fps: coerceNumberInput().int().min(15).max(60).optional().describe('Images par seconde (défaut : 30 ou celui du profil)'),
        profile: z.enum(EXPORT_PROFILE_NAMES).optional().describe('Profil d’export plateforme (résolution, débits, codecs)'),
        width: coerceNumberInput().int().min(MIN_EXPORT_DIMENSION).max(MAX_EXPORT_DIMENSION).optional().describe('Largeur de sortie (pixels, paire)'),
        height: coerceNumberInput().int().min(MIN_EXPORT_DIMENSION).max(MAX_EXPORT_DIMENSION).optional().describe('Hauteur de sortie (pixels, paire)'),
        audioOnly: z.boolean().default(false).describe('Rend un fichier audio seul (m4a/mp3), aucune piste vidéo'),
        rangeStart: coerceNumberInput().min(0).optional().describe('Début du trim (s, base timeline)'),
        rangeEnd: coerceNumberInput().min(0).optional().describe('Fin du trim (s, base timeline)'),
      })),
    },
    handler: async ({ fileName, format, fps, profile, width, height, audioOnly, rangeStart, rangeEnd }, ctx) => {
      try {
        if ((rangeStart === undefined) !== (rangeEnd === undefined)) {
          throw new Error('rangeStart et rangeEnd doivent être fournis ensemble.');
        }
        if (rangeStart !== undefined && rangeEnd !== undefined && rangeEnd <= rangeStart) {
          throw new Error(`Plage d’export invalide : rangeEnd (${rangeEnd}) doit être > rangeStart (${rangeStart}).`);
        }

        const resolvedProfile = profile ? resolveExportProfile(profile, { width, height }) : null;
        const ext = audioOnly
          ? resolvedProfile?.container === 'mp3'
            ? '.mp3'
            : '.m4a'
          : format === 'webm' && !resolvedProfile
            ? '.webm'
            : '.mp4';

        const rawName = fileName ?? `export${ext}`;
        const baseName = path.basename(rawName, path.extname(rawName)) || 'export';
        const outputPath = resolveSandboxFile('exports', `${baseName}${ext}`, ext);

        if (resolvedProfile) {
          const container = assertProfileContainer(resolvedProfile, outputPath);
          if (!container) {
            throw new Error(
              `Extension incompatible avec le profil ${resolvedProfile.name} (conteneur attendu : ${resolvedProfile.container}).`,
            );
          }
        }

        const progressToken = (ctx.mcpReq as { _meta?: { progressToken?: string | number } })._meta?.progressToken;

        bridge?.broadcast({ type: 'export_progress', progress: 0, status: 'running' });

        let lastNotified = -1;
        const result = await exportProject({
          project: store.getProject(),
          outputPath,
          fps,
          width,
          height,
          audioOnly,
          range: rangeStart !== undefined && rangeEnd !== undefined ? { start: rangeStart, end: rangeEnd } : undefined,
          profile,
          signal: ctx.mcpReq.signal,
          onProgress: (progress) => {
            bridge?.broadcast({ type: 'export_progress', progress, status: 'running' });
            const pct = Math.round(progress * 100);
            if (progressToken !== undefined && pct - lastNotified >= 5) {
              lastNotified = pct;
              void ctx.mcpReq
                .notify({
                  method: 'notifications/progress',
                  params: {
                    progressToken,
                    progress: pct,
                    total: 100,
                    message: `Rendu FFmpeg : ${pct}%`,
                  },
                })
                .catch(() => {});
            }
          },
        });

        const downloadUrl = bridge ? `${bridge.url}/exports/${encodeURIComponent(path.basename(outputPath))}` : null;
        bridge?.broadcast({ type: 'export_progress', progress: 1, status: 'done', downloadUrl });

        return okJson({
          ...result,
          downloadUrl,
          profile: resolvedProfile
            ? {
                name: resolvedProfile.name,
                width: resolvedProfile.appliedOverrides.width,
                height: resolvedProfile.appliedOverrides.height,
                fps: resolvedProfile.appliedOverrides.fps,
                customized: resolvedProfile.customized,
              }
            : null,
          audioOnly,
        });
      } catch (err) {
        bridge?.broadcast({ type: 'export_progress', progress: 0, status: 'error' });
        return errResult(err);
      }
    },
  },
  {
    name: 'save_load_project',
    config: {
      title: 'Sauvegarder ou charger un projet',
      description: 'Sauvegarde ou recharge un fichier .cutdock.json dans workspace/projects.',
      inputSchema: coerceObjectInput(z.object({
        action: z.enum(['save', 'load']),
        fileName: z.string().min(1).default('projet.cutdock.json'),
      })),
    },
    handler: async ({ action, fileName }) => {
      try {
        const target = resolveSandboxFile('projects', fileName, '.cutdock.json');
        if (action === 'save') {
          await store.saveToFile(target);
          return okJson({ saved: target });
        }
        const project = await store.loadFromFile(target, 'mcp');
        return okJson({ loaded: target, totalDuration: store.getTotalDuration(), project });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'karaoke_prepare',
    config: {
      title: 'Préparer un script karaoké',
      description:
        'Construit un script de segments {start,end,text} à enregistrer (source "reference" = voix off découpée par silence, ou "text" = texte réparti proportionnellement sur une durée). Ajoute des clips texte placeholder comme guide visuel et met le script en cache.',
      inputSchema: coerceObjectInput(z.object({
        source: z.discriminatedUnion('kind', [
          z.object({
            kind: z.literal('reference'),
            clipId: z.string().min(1),
            text: z.string().min(1).optional(),
          }),
          z.object({
            kind: z.literal('text'),
            text: z.string().min(1),
            targetDurationSec: coerceNumberInput().positive(),
          }),
        ]),
        subtitleTrackId: z.string().min(1).optional(),
      })),
    },
    handler: async ({ source, subtitleTrackId }) => {
      try {
        let text = 'text' in source && source.kind === 'reference' ? source.text : undefined;

        // Source de référence : résolution du fichier et récupération du texte
        // synchronisé (sous-titres) si l'appelant n'en fournit pas.
        let clipPath: string | null = null;
        if (source.kind === 'reference') {
          const project = store.getProject();
          clipPath = resolveKaraokeClipPath(project, source.clipId);
          if (!text) {
            const referenceClip = project.tracks
              .flatMap((t) => t.clips)
              .find((c) => c.id === source.clipId);
            const start = referenceClip?.start ?? 0;
            const end = referenceClip ? start + durOf(referenceClip) : 0;
            text = textOverlapping(project, start, end) || undefined;
          }
        }

        // Piste texte cible du guide visuel (créée si absente).
        let trackId = subtitleTrackId;
        if (trackId) {
          const target = store.getProject().tracks.find((t) => t.id === trackId);
          if (!target) throw new Error(`Piste texte introuvable : ${trackId}`);
          if (target.type !== 'text') {
            throw new Error(`La piste "${target.name}" n’est pas de type texte.`);
          }
          if (target.locked) throw new Error(`La piste "${target.name}" est verrouillée.`);
          // Re-préparation sur la même piste : on purge les placeholders précédents
          // (uniquement les clips marqués karaoké, jamais les sous-titres utilisateur).
          for (const clip of [...target.clips]) {
            if (clip.kind === 'text' && clip.name === KARAOKE_GUIDE_CLIP_NAME) {
              store.deleteClip(clip.id, 'mcp');
            }
          }
        } else {
          trackId = store.addTrack('text', 'Karaoké').id;
        }

        const karaokeSource: KaraokeSource =
          source.kind === 'reference'
            ? { kind: 'reference', clipId: clipPath ?? source.clipId, text }
            : { kind: 'text', text: source.text, targetDurationSec: source.targetDurationSec };

        const script = await buildKaraokeScript({
          source: karaokeSource,
          text,
        });
        script.subtitleTrackId = trackId;

        // Placeholders purs (non persistés) : ids stables côté script.
        const guideClips = script.segments.map((seg) => ({
          segmentId: seg.id,
          start: seg.start,
          duration: seg.duration,
          text: seg.text,
          trackId,
        }));

        // Un placeholder texte persistant par segment (guide visuel timeline).
        const createdClipIds: string[] = [];
        for (const seg of script.segments) {
          try {
            const { clip } = store.addTextClip(
              {
                content: seg.text,
                start: seg.start,
                duration: seg.duration,
                trackId,
                size: 44,
              },
              'mcp',
            );
            store.patchClip(clip.id, { name: KARAOKE_GUIDE_CLIP_NAME }, 'mcp');
            createdClipIds.push(clip.id);
          } catch {
            // Conflit d'emplacement : le guide pourra être posé manuellement.
          }
        }

        KARAOKE_SCRIPTS.set(script.id, script);
        if (bridge) {
          bridge.broadcast({ type: 'karaoke_ready', scriptId: script.id, summary: karaokeSummary(script) });
        }

        return okJson({
          scriptId: script.id,
          totalDurationSec: script.totalDurationSec,
          segmentCount: script.segments.length,
          subtitleTrackId: trackId,
          script,
          guideClips,
          createdClipIds,
          summary: karaokeSummary(script),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  {
    name: 'karaoke_status',
    config: {
      title: 'État d’avancement karaoké',
      description:
        'Renvoie la synthèse d’un script karaoké préparé : segments total/enregistrés/restants, dérive cumulée (ms) et progression (%).',
      inputSchema: coerceObjectInput(z.object({
        scriptId: z.string().min(1),
      })),
      annotations: { readOnlyHint: true },
    },
    handler: async ({ scriptId }) => {
      try {
        const script = KARAOKE_SCRIPTS.get(scriptId);
        if (!script) throw new Error(`Script karaoké introuvable : ${scriptId} (appelez karaoke_prepare d'abord).`);
        return okJson({
          scriptId,
          ...karaokeSummary(script),
          segments: script.segments.map((s) => ({
            id: s.id,
            order: s.order,
            start: s.start,
            end: s.end,
            status: s.status,
            driftSec: s.driftSec ?? 0,
            driftFlagged: s.driftFlagged ?? false,
            clipId: s.clipId ?? null,
          })),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  },
  ];

  try {
    assertUniqueToolNames(toolDefinitions.map((d) => d.name));
  } catch (err) {
    logStderr(`Anomalie du registre d’outils : ${(err as Error).message}`);
  }

  const definitions = [...toolDefinitions, DIAGNOSTICS_TOOL];
  lastInstallReport = installTools(server, definitions);
  logStderr(`Serveur stdio démarré : ${lastInstallReport.registered.length} outils enregistrés.`);

  return server;
}

async function main() {
  // Le serveur doit survivre aux erreurs isolées d'un outil (BUG-05) : seul
  // stderr reçoit les logs, jamais stdout (canal JSON-RPC du transport stdio).
  process.on('uncaughtException', (err) => {
    console.error('[CutDock MCP] Exception non gérée (serveur maintenu) :', err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[CutDock MCP] Rejet non géré (serveur maintenu) :', reason);
  });

  bridge = await startBridgeServer({ store, workspaceDir, karaokeScripts: KARAOKE_SCRIPTS });
  serveStdio(() => createMcpServer(), {
    onerror: (err) => console.error('[CutDock MCP]', err),
  });
  console.error('[CutDock MCP] Serveur stdio démarré.');

  const shutdown = async () => {
    await bridge?.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// Exécution directe uniquement : importer ce module depuis un test ne doit ni
// démarrer le transport stdio ni ouvrir le bridge (BUG-05 : un second démarrage
// sur le même port faisait perdre le registre d'outils côté client).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('[CutDock MCP] Erreur fatale:', err);
    process.exit(1);
  });
}