import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import {
  applyRecordedSegment,
  buildKaraokeScript,
  type KaraokeScript,
  type KaraokeSource,
  summary as karaokeSummary,
} from '../audio/karaoke.js';
import { capturePosterDataUrl, exportProject, probeMedia } from '../engine/ffmpeg.js';
import { MediaAsset, RatioSchema, uid } from '../schema/timeline.js';
import { ProjectStore } from '../state/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_HTML = path.resolve(__dirname, '../../public/index.html');

const MIME_MAP: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
};

function mimeFor(filePath: string): string {
  return MIME_MAP[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

function sanitizeFileName(name: string): string {
  const base = path.basename(name || 'media.bin').replace(/[^a-zA-Z0-9._-]/g, '_');
  return base || 'media.bin';
}

async function serveFileWithRange(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  filePath: string,
  downloadName?: string,
): Promise<void> {
  const stat = await fs.stat(filePath);
  const total = stat.size;
  const contentType = mimeFor(filePath);
  const headers: Record<string, string | number> = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-cache',
  };
  if (downloadName) {
    headers['Content-Disposition'] = `attachment; filename="${sanitizeFileName(downloadName)}"`;
  }

  const rangeHeader = req.headers.range;
  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': end - start + 1,
    });
    fsSync.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, { ...headers, 'Content-Length': total });
  fsSync.createReadStream(filePath).pipe(res);
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 10 * 1024 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy(new Error('Corps de requête trop volumineux'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

export interface BridgeHandle {
  url: string;
  port: number;
  broadcast: (payload: unknown) => void;
  close: () => Promise<void>;
}

export async function startBridgeServer(options: {
  store: ProjectStore;
  workspaceDir: string;
  host?: string;
  port?: number;
  /** Registre des scripts karaoké préparés par le serveur MCP (partagé). */
  karaokeScripts?: Map<string, KaraokeScript>;}): Promise<BridgeHandle> {
  const { store, workspaceDir } = options;
  const karaokeScripts = options.karaokeScripts ?? new Map<string, KaraokeScript>();
  const host = options.host ?? process.env.CUTDOCK_HOST ?? '127.0.0.1';
  const requestedPort = options.port ?? Number(process.env.CUTDOCK_PORT || 4173);

  const mediaDir = path.join(workspaceDir, 'media');
  const exportsDir = path.join(workspaceDir, 'exports');
  await fs.mkdir(mediaDir, { recursive: true });
  await fs.mkdir(exportsDir, { recursive: true });

  const clients = new Set<WebSocket>();

  const broadcast = (payload: unknown) => {
    const serialized = JSON.stringify(payload);
    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(serialized);
      }
    }
  };

  const unsubscribe = store.subscribe((project, meta) => {
    broadcast({
      type: 'state',
      source: meta.source,
      project,
      canUndo: meta.canUndo,
      canRedo: meta.canRedo,
      totalDuration: store.getTotalDuration(),
    });
  });

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://${host}`);
      const pathname = reqUrl.pathname;

      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = await fs.readFile(PUBLIC_HTML, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, workspaceDir, duration: store.getTotalDuration() }));
        return;
      }

      if (req.method === 'GET' && pathname.startsWith('/media/')) {
        const mediaId = decodeURIComponent(pathname.slice('/media/'.length));
        const asset = store.getProject().library.find((m) => m.id === mediaId);
        if (!asset) {
          res.writeHead(404);
          res.end('Média introuvable');
          return;
        }
        await serveFileWithRange(req, res, asset.sourcePath);
        return;
      }

      if (req.method === 'GET' && pathname.startsWith('/exports/')) {
        const fileName = sanitizeFileName(decodeURIComponent(pathname.slice('/exports/'.length)));
        const filePath = path.resolve(exportsDir, fileName);
        if (!filePath.startsWith(path.resolve(exportsDir) + path.sep)) {
          res.writeHead(403);
          res.end('Accès refusé');
          return;
        }
        await serveFileWithRange(req, res, filePath, fileName);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/upload') {
        const rawName = reqUrl.searchParams.get('name') || 'media.bin';
        const safeName = `${uid()}-${sanitizeFileName(rawName)}`;
        const destPath = path.join(mediaDir, safeName);

        await new Promise<void>((resolve, reject) => {
          const out = fsSync.createWriteStream(destPath);
          req.pipe(out);
          out.on('finish', resolve);
          out.on('error', reject);
          req.on('error', reject);
        });

        try {
          const probe = await probeMedia(destPath);
          const poster = await capturePosterDataUrl(destPath, probe.kind);
          const id = uid();
          const asset: MediaAsset = {
            id,
            name: path.basename(rawName, path.extname(rawName)) || 'Média',
            kind: probe.kind,
            sourcePath: destPath,
            url: `/media/${id}`,
            poster,
            duration: probe.duration,
            width: probe.width,
            height: probe.height,
            hasAudio: probe.hasAudio,
          };
          store.addMediaAsset(asset, 'ui');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ asset }));
        } catch (err) {
          await fs.rm(destPath, { force: true }).catch(() => {});
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Média invalide' }));
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/export') {
        const body = (await readJsonBody(req)) as {
          format?: string;
          profile?: string;
          width?: number;
          height?: number;
          audioOnly?: boolean;
          range?: { start?: number; end?: number; startIn?: number; startOut?: number };
        };

        const profile = typeof body?.profile === 'string' ? body.profile : undefined;
        const audioOnly = body?.audioOnly === true;
        const width = typeof body?.width === 'number' ? body.width : undefined;
        const height = typeof body?.height === 'number' ? body.height : undefined;

        let range: { start: number; end: number } | undefined;
        if (body?.range && typeof body.range === 'object') {
          // L'UI envoie `startIn`/`startOut` ; l'API MCP `start`/`end`. On accepte
          // les deux (sinon 400 systématique à l'export manuel depuis l'interface).
          const r = body.range as { start?: unknown; end?: unknown; startIn?: unknown; startOut?: unknown };
          const start = Number(r.start ?? r.startIn);
          const end = Number(r.end ?? r.startOut);
          if (!Number.isFinite(start) || !Number.isFinite(end)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Plage d’export invalide : range.start et range.end doivent être numériques.' }));
            return;
          }
          if (start < 0 || end <= start) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `Plage d’export invalide : [${start}, ${end}] (attendu 0 <= start < end).` }));
            return;
          }
          range = { start, end };
        }

        const ext = audioOnly ? 'm4a' : body?.format === 'webm' && !profile ? 'webm' : 'mp4';
        const fileName = `cutdock-${Date.now()}.${ext}`;
        const outputPath = path.join(exportsDir, fileName);

        broadcast({ type: 'export_progress', progress: 0, status: 'running' });
        const result = await exportProject({
          project: store.getProject(),
          outputPath,
          profile,
          width,
          height,
          audioOnly,
          range,
          onProgress: (progress) => broadcast({ type: 'export_progress', progress, status: 'running' }),
        });

        const downloadUrl = `/exports/${encodeURIComponent(fileName)}`;
        broadcast({ type: 'export_progress', progress: 1, status: 'done', downloadUrl });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ...result, downloadUrl, fileName }));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/karaoke/segment') {
        const scriptId = reqUrl.searchParams.get('scriptId') || '';
        const segmentId = reqUrl.searchParams.get('segmentId') || '';
        if (!scriptId || !segmentId) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Paramètres requis : scriptId et segmentId.' }));
          return;
        }
        const script = karaokeScripts.get(scriptId);
        if (!script) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Script karaoké introuvable : ${scriptId}` }));
          return;
        }
        const segment = script.segments.find((s) => s.id === segmentId);
        if (!segment) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Segment introuvable : ${segmentId}` }));
          return;
        }

        const contentType = String(req.headers['content-type'] || 'audio/webm').split(';')[0].trim();
        const extByMime: Record<string, string> = {
          'audio/webm': '.webm',
          'audio/ogg': '.ogg',
          'audio/mp4': '.m4a',
          'audio/mpeg': '.mp3',
          'audio/wav': '.wav',
          'audio/x-wav': '.wav',
        };
        const ext = extByMime[contentType] ?? '.webm';
        const safeSegment = segment.id.replace(/[^a-zA-Z0-9._-]/g, '_');
        const destPath = path.join(mediaDir, `karaoke-${safeSegment}-${Date.now()}${ext}`);

        const maxBytes = 64 * 1024 * 1024;
        let size = 0;
        try {
          await new Promise<void>((resolve, reject) => {
            const out = fsSync.createWriteStream(destPath);
            req.on('data', (chunk: Buffer) => {
              size += chunk.length;
              if (size > maxBytes) {
                req.destroy(new Error('Prise audio trop volumineuse (max 64 Mo).'));
              }
            });
            req.pipe(out);
            out.on('finish', resolve);
            out.on('error', reject);
            req.on('error', reject);
          });
        } catch (err) {
          await fs.rm(destPath, { force: true }).catch(() => {});
          if (!res.headersSent) {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Upload invalide' }));
          }
          return;
        }

        if (size === 0) {
          await fs.rm(destPath, { force: true }).catch(() => {});
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Corps audio vide.' }));
          return;
        }

        try {
          const probe = await probeMedia(destPath);
          if (probe.kind !== 'audio' || !(probe.duration > 0)) {
            throw new Error('La prise fournie n’est pas un audio exploitable.');
          }

          const mediaId = uid();
          const asset = {
            id: mediaId,
            name: `Karaoké ${segment.id}`,
            kind: 'audio' as const,
            sourcePath: destPath,
            url: `/media/${mediaId}`,
            poster: null,
            duration: probe.duration,
            width: null,
            height: null,
            hasAudio: true,
          };
          store.addMediaAsset(asset, 'ui');
          const { clip } = store.addMediaClip(
            { mediaId, start: segment.start, in: 0, out: probe.duration },
            'ui',
          );

          const nextScript = applyRecordedSegment(
            karaokeScripts.get(scriptId) ?? script,
            segment.id,
            probe.duration,
          );
          const updatedSegment = nextScript.segments.find((s) => s.id === segment.id);
          if (updatedSegment) updatedSegment.clipId = clip.id;
          karaokeScripts.set(scriptId, nextScript);

          const driftMs = Math.round((updatedSegment?.driftSec ?? 0) * 1000);
          broadcast({
            type: 'karaoke_progress',
            scriptId,
            segmentId: segment.id,
            clipId: clip.id,
            driftMs,
            summary: karaokeSummary(nextScript),
          });

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              clipId: clip.id,
              mediaId,
              segmentId: segment.id,
              start: clip.start,
              recordedDurationSec: Math.round(probe.duration * 1000) / 1000,
              plannedDurationSec: segment.duration,
              driftMs,
              driftFlagged: updatedSegment?.driftFlagged ?? false,
              summary: karaokeSummary(nextScript),
            }),
          );
        } catch (err) {
          await fs.rm(destPath, { force: true }).catch(() => {});
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Prise karaoké invalide' }));
        }
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    } catch (err) {
      console.error('[CutDock Bridge]', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Erreur serveur' }));
      }
    }
  });

  const wss = new WebSocketServer({ server });

  wss.on('connection', (ws) => {
    clients.add(ws);
    ws.send(
      JSON.stringify({
        type: 'state',
        source: 'init',
        project: store.getProject(),
        canUndo: store.canUndo(),
        canRedo: store.canRedo(),
        totalDuration: store.getTotalDuration(),
        workspaceDir,
      }),
    );

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.type === 'replace_project') {
          store.replaceFromClient(msg.project, 'ui', typeof msg.histKey === 'string' ? msg.histKey : undefined);
        } else if (msg.type === 'undo') {
          store.undo('ui');
        } else if (msg.type === 'redo') {
          store.redo('ui');
        } else if (msg.type === 'set_ratio') {
          const parsed = RatioSchema.safeParse(msg.ratio);
          if (parsed.success) store.setRatio(parsed.data, 'ui');
        } else if (msg.type === 'reset') {
          store.resetProject('ui');
        } else if (msg.type === 'karaoke_prepare') {
          const text = typeof msg.text === 'string' ? msg.text.trim() : '';
          if (!text) {
            ws.send(
              JSON.stringify({
                type: 'karaoke_error',
                message: 'Texte vide : impossible de préparer le karaoké.',
              }),
            );
          } else {
            const rawDuration = Number(msg.targetDurationSec);
            const targetDurationSec =
              Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 30;
            void buildKaraokeScript({ source: { kind: 'text', text, targetDurationSec } })
              .then((script) => {
                karaokeScripts.set(script.id, script);
                broadcast({
                  type: 'karaoke_ready',
                  scriptId: script.id,
                  segments: script.segments,
                  summary: karaokeSummary(script),
                  totalDurationSec: script.totalDurationSec,
                });
              })
              .catch((err: unknown) => {
                broadcast({
                  type: 'karaoke_error',
                  message:
                    err instanceof Error ? err.message : 'Impossible de préparer le karaoké.',
                });
              });
          }
        } else if (msg.type === 'karaoke_status' && typeof msg.scriptId === 'string') {
          const script = karaokeScripts.get(msg.scriptId);
          if (script) {
            broadcast({
              type: 'karaoke_status',
              scriptId: script.id,
              segments: script.segments,
              summary: karaokeSummary(script),
            });
          }
        } else if (msg.type === 'remove_media' && typeof msg.mediaId === 'string') {
          store.removeMediaAsset(msg.mediaId, 'ui');
        }
      } catch (err) {
        ws.send(JSON.stringify({ type: 'error', message: err instanceof Error ? err.message : 'Message invalide' }));
      }
    });

    ws.on('close', () => {
      clients.delete(ws);
    });
  });

  const actualPort = await new Promise<number>((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE' && requestedPort !== 0) {
        server.listen(0, host);
        return;
      }
      reject(err);
    };
    server.on('error', onError);
    server.listen(requestedPort, host, () => {
      server.off('error', onError);
      const addr = server.address();
      if (addr && typeof addr === 'object') resolve(addr.port);
      else reject(new Error('Impossible de déterminer le port HTTP'));
    });
  });

  const url = `http://${host}:${actualPort}`;
  console.error(`[CutDock] Interface web prête sur ${url} (workspace: ${workspaceDir})`);

  return {
    url,
    port: actualPort,
    broadcast,
    close: async () => {
      unsubscribe();
      for (const ws of clients) ws.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// Exécution directe possible via `npm run dev:ui`
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const workspaceDir = path.resolve(process.env.CUTDOCK_WORKSPACE || path.join(process.cwd(), 'workspace'));
  const store = new ProjectStore();
  startBridgeServer({ store, workspaceDir }).catch((err) => {
    console.error('[CutDock Bridge] Erreur fatale:', err);
    process.exit(1);
  });
}