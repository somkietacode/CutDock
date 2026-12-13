#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';
import { BridgeHandle, startBridgeServer } from '../bridge/server.js';
import { capturePosterDataUrl, checkFfmpeg, exportProject, probeMedia, renderPreviewFrame } from '../engine/ffmpeg.js';
import {
  FILTER_PRESETS,
  MediaAsset,
  RatioSchema,
  TextPosSchema,
  TrackTypeSchema,
  VOICE_PRESETS,
  uid,
} from '../schema/timeline.js';
import { ProjectStore } from '../state/store.js';

const workspaceDir = path.resolve(process.env.CUTDOCK_WORKSPACE || path.join(process.cwd(), 'workspace'));
const allowedDirs = [
  workspaceDir,
  ...(process.env.CUTDOCK_ALLOWED_DIRS
    ? process.env.CUTDOCK_ALLOWED_DIRS.split(path.delimiter).filter(Boolean).map((d) => path.resolve(d))
    : []),
];

const store = new ProjectStore();
let bridge: BridgeHandle | null = null;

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

function createMcpServer(): McpServer {
  const server = new McpServer({
    name: 'cutdock',
    version: '0.1.0',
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

  server.registerTool(
    'get_project_state',
    {
      title: 'Lire l’état du projet',
      description: 'Retourne l’URL de l’interface web CutDock, la durée totale, la bibliothèque média et toutes les pistes/clips.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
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
  );

  server.registerTool(
    'set_project_settings',
    {
      title: 'Configurer le projet',
      description: 'Modifie le nom du projet et/ou le ratio vidéo (16:9, 9:16, 1:1, 4:5).',
      inputSchema: z.object({
        name: z.string().min(1).max(80).optional().describe('Nom du projet'),
        ratio: RatioSchema.optional().describe('Format cible : 16:9, 9:16, 1:1 ou 4:5'),
      }),
    },
    async ({ name, ratio }) => {
      try {
        if (name !== undefined) store.setProjectName(name, 'mcp');
        if (ratio !== undefined) store.setRatio(ratio, 'mcp');
        return okJson({ project: store.getProject() });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'undo_redo',
    {
      title: 'Annuler ou rétablir',
      description: 'Annule (undo) ou rétablit (redo) la dernière opération sur la timeline.',
      inputSchema: z.object({
        action: z.enum(['undo', 'redo']),
      }),
    },
    async ({ action }) => {
      const res = action === 'undo' ? store.undo('mcp') : store.redo('mcp');
      return okJson({ ok: res.ok, totalDuration: store.getTotalDuration(), canUndo: store.canUndo(), canRedo: store.canRedo() });
    },
  );

  // ===================================================================
  // Outils : Médias & Pistes
  // ===================================================================

  server.registerTool(
    'import_media',
    {
      title: 'Importer un média local',
      description: 'Analyse un fichier vidéo, image ou audio avec ffprobe, génère une miniature et l’ajoute à la bibliothèque (et optionnellement sur la timeline).',
      inputSchema: z.object({
        filePath: z.string().min(1).describe('Chemin local du fichier (relatif au workspace ou absolu autorisé)'),
        addToTimeline: z.boolean().default(true).describe('Ajouter automatiquement un clip sur la timeline'),
        start: z.number().min(0).optional().describe('Position de départ en secondes si ajouté à la timeline'),
        trackId: z.string().optional().describe('ID de piste cible optionnel'),
      }),
    },
    async ({ filePath, addToTimeline, start, trackId }) => {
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
  );

  server.registerTool(
    'remove_media',
    {
      title: 'Supprimer un média',
      description: 'Retire un média de la bibliothèque ainsi que tous les clips qui l’utilisent.',
      inputSchema: z.object({
        mediaId: z.string().min(1),
      }),
    },
    async ({ mediaId }) => {
      try {
        const result = store.removeMediaAsset(mediaId, 'mcp');
        return okJson({ removedAsset: result.asset.name, removedClips: result.removedClips });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'add_track',
    {
      title: 'Ajouter une piste',
      description: 'Crée une nouvelle piste vidéo, texte ou voix (audio) sur la timeline.',
      inputSchema: z.object({
        type: TrackTypeSchema,
        name: z.string().min(1).max(32).optional(),
      }),
    },
    async ({ type, name }) => {
      try {
        const track = store.addTrack(type, name, 'mcp');
        return okJson({ track });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'patch_track',
    {
      title: 'Modifier une piste',
      description: 'Modifie le nom, le volume, le mute, la visibilité ou le verrouillage d’une piste.',
      inputSchema: z.object({
        trackId: z.string().min(1),
        name: z.string().min(1).max(32).optional(),
        muted: z.boolean().optional(),
        hidden: z.boolean().optional(),
        locked: z.boolean().optional(),
        volume: z.number().min(0).max(2).optional(),
      }),
    },
    async ({ trackId, ...patch }) => {
      try {
        const track = store.patchTrack(trackId, patch, 'mcp');
        return okJson({ track });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // ===================================================================
  // Outils : Montage Clips
  // ===================================================================

  server.registerTool(
    'add_clip',
    {
      title: 'Ajouter un clip média',
      description: 'Place un clip vidéo, image ou audio de la bibliothèque sur une piste compatible sans chevauchement.',
      inputSchema: z.object({
        mediaId: z.string().min(1),
        start: z.number().min(0).optional().describe('Instant d’entrée sur la timeline (s)'),
        in: z.number().min(0).optional().describe('Point d’entrée dans le média source (s)'),
        out: z.number().positive().optional().describe('Point de sortie dans le média source (s)'),
        trackId: z.string().optional(),
      }),
    },
    async (args) => {
      try {
        const res = store.addMediaClip(args, 'mcp');
        return okJson({ clip: res.clip, trackId: res.trackId, totalDuration: store.getTotalDuration() });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'add_text_clip',
    {
      title: 'Ajouter un clip texte',
      description: 'Ajoute un titre, sous-titre ou habillage sur une piste texte.',
      inputSchema: z.object({
        content: z.string().min(1).describe('Texte à afficher'),
        start: z.number().min(0).default(0),
        duration: z.number().min(0.2).max(600).default(4),
        size: z.number().min(12).max(160).optional(),
        color: z.string().optional().describe('Couleur hex (#ffffff)'),
        pos: TextPosSchema.optional(),
        bg: z.string().optional().describe('Fond ("transparent", "#000000cc", "#c4ff33", etc.)'),
        trackId: z.string().optional(),
      }),
    },
    async (args) => {
      try {
        const res = store.addTextClip(args, 'mcp');
        return okJson({ clip: res.clip, trackId: res.trackId, totalDuration: store.getTotalDuration() });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'move_clip',
    {
      title: 'Déplacer un clip',
      description: 'Déplace un clip dans le temps et éventuellement vers une autre piste compatible.',
      inputSchema: z.object({
        clipId: z.string().min(1),
        start: z.number().min(0),
        trackId: z.string().optional(),
      }),
    },
    async ({ clipId, start, trackId }) => {
      try {
        const res = store.moveClip(clipId, start, trackId, 'mcp');
        return okJson({ clip: res.clip, trackId: res.trackId, totalDuration: store.getTotalDuration() });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'trim_clip',
    {
      title: 'Rogner un clip',
      description: 'Modifie les bornes start, in ou out d’un clip.',
      inputSchema: z.object({
        clipId: z.string().min(1),
        start: z.number().min(0).optional(),
        in: z.number().min(0).optional(),
        out: z.number().positive().optional(),
      }),
    },
    async ({ clipId, ...patch }) => {
      try {
        const clip = store.trimClip(clipId, patch, 'mcp');
        return okJson({ clip, totalDuration: store.getTotalDuration() });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'split_clip',
    {
      title: 'Diviser un clip',
      description: 'Coupe un clip en deux à l’instant donné (en secondes sur la timeline).',
      inputSchema: z.object({
        clipId: z.string().min(1),
        atTime: z.number().positive().describe('Instant exact sur la timeline où effectuer la coupe'),
      }),
    },
    async ({ clipId, atTime }) => {
      try {
        const [first, second] = store.splitClip(clipId, atTime, 'mcp');
        return okJson({ first, second });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'duplicate_clip',
    {
      title: 'Dupliquer un clip',
      description: 'Crée une copie d’un clip juste après l’original sur la même piste.',
      inputSchema: z.object({ clipId: z.string().min(1) }),
    },
    async ({ clipId }) => {
      try {
        const copy = store.duplicateClip(clipId, 'mcp');
        return okJson({ copy, totalDuration: store.getTotalDuration() });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'delete_clip',
    {
      title: 'Supprimer un clip',
      description: 'Supprime un clip de la timeline.',
      inputSchema: z.object({ clipId: z.string().min(1) }),
    },
    async ({ clipId }) => {
      try {
        store.deleteClip(clipId, 'mcp');
        return okJson({ deleted: clipId, totalDuration: store.getTotalDuration() });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // ===================================================================
  // Outils : Effets, Texte & Voix
  // ===================================================================

  server.registerTool(
    'set_clip_transform',
    {
      title: 'Régler placement et fondus',
      description: 'Ajuste échelle, opacité, position X/Y, volume et fondus d’un clip.',
      inputSchema: z.object({
        clipId: z.string().min(1),
        scale: z.number().min(0.1).max(4).optional(),
        opacity: z.number().min(0).max(1).optional(),
        x: z.number().min(-1).max(1).optional(),
        y: z.number().min(-1).max(1).optional(),
        fadeIn: z.number().min(0).max(10).optional(),
        fadeOut: z.number().min(0).max(10).optional(),
        volume: z.number().min(0).max(2).optional(),
        muted: z.boolean().optional(),
      }),
    },
    async ({ clipId, ...patch }) => {
      try {
        const clip = store.patchClip(clipId, patch, 'mcp');
        return okJson({ clip });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'set_clip_filters',
    {
      title: 'Appliquer des filtres vidéo/image',
      description: `Applique un preset (${Object.keys(FILTER_PRESETS).join(', ')}) et/ou des réglages colorimétriques fins.`,
      inputSchema: z.object({
        clipId: z.string().min(1),
        preset: z.string().optional(),
        brightness: z.number().min(40).max(160).optional(),
        contrast: z.number().min(40).max(160).optional(),
        saturation: z.number().min(0).max(220).optional(),
        hue: z.number().min(-180).max(180).optional(),
        blur: z.number().min(0).max(8).optional(),
        sepia: z.number().min(0).max(100).optional(),
        grayscale: z.number().min(0).max(100).optional(),
        vignette: z.number().min(0).max(0.9).optional(),
      }),
    },
    async ({ clipId, preset, ...sliders }) => {
      try {
        if (preset) store.applyFilterPreset(clipId, preset, 'mcp');
        const hasSliders = Object.values(sliders).some((v) => v !== undefined);
        const clip = hasSliders ? store.patchClipFilters(clipId, sliders, 'mcp') : store.getProject().tracks.flatMap((t) => t.clips).find((c) => c.id === clipId);
        return okJson({ clip });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'set_voice_fx',
    {
      title: 'Configurer le traitement de voix',
      description: `Applique un preset vocal (${Object.keys(VOICE_PRESETS).join(', ')}) et/ou règle noise gate, coupe-bas, égaliseur et compression.`,
      inputSchema: z.object({
        clipId: z.string().min(1),
        preset: z.string().optional(),
        gate: z.number().min(0).max(1).optional(),
        highpass: z.number().min(20).max(400).optional(),
        low: z.number().min(-12).max(12).optional(),
        presence: z.number().min(-12).max(12).optional(),
        air: z.number().min(-12).max(12).optional(),
        comp: z.number().min(0).max(1).optional(),
      }),
    },
    async ({ clipId, preset, ...fx }) => {
      try {
        if (preset) store.applyVoicePreset(clipId, preset, 'mcp');
        const hasFx = Object.values(fx).some((v) => v !== undefined);
        const clip = hasFx ? store.patchClipFx(clipId, fx, 'mcp') : store.getProject().tracks.flatMap((t) => t.clips).find((c) => c.id === clipId);
        return okJson({ clip });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'set_clip_text',
    {
      title: 'Modifier un clip texte',
      description: 'Modifie le texte, la taille, la couleur, la position ou le fond d’un clip texte.',
      inputSchema: z.object({
        clipId: z.string().min(1),
        content: z.string().optional(),
        size: z.number().min(12).max(160).optional(),
        color: z.string().optional(),
        pos: TextPosSchema.optional(),
        bg: z.string().optional(),
      }),
    },
    async ({ clipId, ...patch }) => {
      try {
        const clip = store.patchClipText(clipId, patch, 'mcp');
        return okJson({ clip });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // ===================================================================
  // Outils : Vision IA, Export FFmpeg & Persistance
  // ===================================================================

  server.registerTool(
    'render_preview_frame',
    {
      title: 'Prévisualiser une frame (Vision)',
      description: 'Rend une image JPEG de la composition à un instant t (en secondes) pour vérifier visuellement le cadrage, les textes et les filtres.',
      inputSchema: z.object({
        time: z.number().min(0).default(0).describe('Instant en secondes sur la timeline'),
        maxWidth: z.number().int().min(160).max(1280).default(640),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ time, maxWidth }) => {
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
  );

  server.registerTool(
    'export_video',
    {
      title: 'Exporter la vidéo (FFmpeg)',
      description: 'Compile et exporte la timeline complète en MP4 (H.264/AAC) ou WebM dans le dossier exports du workspace.',
      inputSchema: z.object({
        fileName: z.string().default('export.mp4').describe('Nom du fichier de sortie dans workspace/exports'),
        format: z.enum(['mp4', 'webm']).default('mp4'),
        fps: z.number().int().min(15).max(60).default(30),
      }),
    },
    async ({ fileName, format, fps }, ctx) => {
      try {
        const ext = format === 'webm' ? '.webm' : '.mp4';
        const outputPath = resolveSandboxFile('exports', fileName, ext);
        const progressToken = (ctx.mcpReq as { _meta?: { progressToken?: string | number } })._meta?.progressToken;

        bridge?.broadcast({ type: 'export_progress', progress: 0, status: 'running' });

        let lastNotified = -1;
        const result = await exportProject({
          project: store.getProject(),
          outputPath,
          fps,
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
        });
      } catch (err) {
        bridge?.broadcast({ type: 'export_progress', progress: 0, status: 'error' });
        return errResult(err);
      }
    },
  );

  server.registerTool(
    'save_load_project',
    {
      title: 'Sauvegarder ou charger un projet',
      description: 'Sauvegarde ou recharge un fichier .cutdock.json dans workspace/projects.',
      inputSchema: z.object({
        action: z.enum(['save', 'load']),
        fileName: z.string().min(1).default('projet.cutdock.json'),
      }),
    },
    async ({ action, fileName }) => {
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
  );

  return server;
}

async function main() {
  bridge = await startBridgeServer({ store, workspaceDir });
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

main().catch((err) => {
  console.error('[CutDock MCP] Erreur fatale:', err);
  process.exit(1);
});