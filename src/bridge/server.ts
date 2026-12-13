import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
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
}): Promise<BridgeHandle> {
  const { store, workspaceDir } = options;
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
        const body = (await readJsonBody(req)) as { format?: string };
        const ext = body?.format === 'webm' ? 'webm' : 'mp4';
        const fileName = `cutdock-${Date.now()}.${ext}`;
        const outputPath = path.join(exportsDir, fileName);

        broadcast({ type: 'export_progress', progress: 0, status: 'running' });
        const result = await exportProject({
          project: store.getProject(),
          outputPath,
          onProgress: (progress) => broadcast({ type: 'export_progress', progress, status: 'running' }),
        });

        const downloadUrl = `/exports/${encodeURIComponent(fileName)}`;
        broadcast({ type: 'export_progress', progress: 1, status: 'done', downloadUrl });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ...result, downloadUrl, fileName }));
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