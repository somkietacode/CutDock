import fs from 'node:fs/promises';
import path from 'node:path';
import { probeMedia } from '../engine/ffmpeg.js';

export type LocalOrientation = 'landscape' | 'portrait' | 'square';

export interface LocalMediaEntry {
  filePath: string;
  name: string;
  folder: string;
  kind: 'video' | 'image' | 'audio';
  duration: number;
  width: number | null;
  height: number | null;
  orientation: LocalOrientation | null;
  hasAudio: boolean;
  sizeBytes: number;
  mtimeMs: number;
}

interface IndexFile {
  version: 1;
  updatedAt: string;
  entries: Record<string, LocalMediaEntry>;
}

const MEDIA_EXTS = new Set([
  '.mp4', '.m4v', '.webm', '.mov', '.mkv', '.ogv', '.avi',
  '.mp3', '.wav', '.ogg', '.opus', '.m4a', '.aac', '.flac',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif',
]);

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'exports', 'projects', '.cutdock']);

function isInsideDir(targetPath: string, rootDir: string): boolean {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function orientationOf(width: number | null, height: number | null): LocalOrientation | null {
  if (!width || !height) return null;
  if (Math.abs(width - height) <= 16) return 'square';
  return width > height ? 'landscape' : 'portrait';
}

function indexPathFor(workspaceDir: string): string {
  return path.join(workspaceDir, '.cutdock-index.json');
}

async function loadIndex(workspaceDir: string): Promise<IndexFile> {
  try {
    const raw = await fs.readFile(indexPathFor(workspaceDir), 'utf8');
    const parsed = JSON.parse(raw) as IndexFile;
    if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
      return parsed;
    }
  } catch {
    // ignore missing/corrupt index
  }
  return { version: 1, updatedAt: new Date().toISOString(), entries: {} };
}

async function saveIndex(workspaceDir: string, index: IndexFile): Promise<void> {
  await fs.mkdir(workspaceDir, { recursive: true });
  index.updatedAt = new Date().toISOString();
  await fs.writeFile(indexPathFor(workspaceDir), JSON.stringify(index, null, 2), 'utf8');
}

async function collectMediaFiles(rootDir: string, maxDepth = 6): Promise<string[]> {
  const results: string[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (MEDIA_EXTS.has(ext)) results.push(full);
      }
    }
  }

  await walk(path.resolve(rootDir), 0);
  return results;
}

export async function scanLocalMedia(options: {
  workspaceDir: string;
  allowedDirs: string[];
  scanDirs?: string[];
}): Promise<{
  scannedDirs: string[];
  totalIndexed: number;
  newlyScanned: number;
  reusedFromCache: number;
  pruned: number;
  errors: Array<{ filePath: string; error: string }>;
}> {
  const { workspaceDir, allowedDirs } = options;
  const targets = (options.scanDirs?.length ? options.scanDirs : allowedDirs).map((d) =>
    path.isAbsolute(d) ? path.resolve(d) : path.resolve(workspaceDir, d),
  );

  for (const dir of targets) {
    const ok = allowedDirs.some((root) => isInsideDir(dir, root));
    if (!ok) {
      throw new Error(
        `Dossier hors sandbox : "${dir}". Dossiers autorisés : ${allowedDirs.join(', ')} (ajoutez-en via CUTDOCK_ALLOWED_DIRS).`,
      );
    }
  }

  const index = await loadIndex(workspaceDir);
  const discoveredFiles = new Set<string>();
  for (const dir of targets) {
    const files = await collectMediaFiles(dir);
    for (const f of files) discoveredFiles.add(f);
  }

  let newlyScanned = 0;
  let reusedFromCache = 0;
  const errors: Array<{ filePath: string; error: string }> = [];

  for (const filePath of discoveredFiles) {
    try {
      const stat = await fs.stat(filePath);
      const cached = index.entries[filePath];
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.sizeBytes === stat.size) {
        reusedFromCache += 1;
        continue;
      }

      const probe = await probeMedia(filePath);
      index.entries[filePath] = {
        filePath,
        name: path.basename(filePath, path.extname(filePath)),
        folder: path.basename(path.dirname(filePath)),
        kind: probe.kind,
        duration: probe.duration,
        width: probe.width,
        height: probe.height,
        orientation: orientationOf(probe.width, probe.height),
        hasAudio: probe.hasAudio,
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
      };
      newlyScanned += 1;
    } catch (err) {
      errors.push({ filePath, error: err instanceof Error ? err.message : String(err) });
    }
  }

  // Supprime de l'index les fichiers qui n'existent plus dans les dossiers scannés
  let pruned = 0;
  for (const existingPath of Object.keys(index.entries)) {
    const inScannedScope = targets.some((dir) => isInsideDir(existingPath, dir));
    if (inScannedScope && !discoveredFiles.has(existingPath)) {
      delete index.entries[existingPath];
      pruned += 1;
    }
  }

  await saveIndex(workspaceDir, index);

  return {
    scannedDirs: targets,
    totalIndexed: Object.keys(index.entries).length,
    newlyScanned,
    reusedFromCache,
    pruned,
    errors,
  };
}

export async function searchLocalMedia(options: {
  workspaceDir: string;
  allowedDirs: string[];
  query?: string;
  kind?: 'video' | 'image' | 'audio';
  orientation?: LocalOrientation;
  minDuration?: number;
  maxDuration?: number;
  hasAudio?: boolean;
  limit?: number;
  autoScanIfEmpty?: boolean;
}): Promise<{
  totalIndexed: number;
  totalMatches: number;
  items: LocalMediaEntry[];
}> {
  const {
    workspaceDir,
    allowedDirs,
    query,
    kind,
    orientation,
    minDuration,
    maxDuration,
    hasAudio,
    limit = 20,
    autoScanIfEmpty = true,
  } = options;

  let index = await loadIndex(workspaceDir);
  if (autoScanIfEmpty && Object.keys(index.entries).length === 0) {
    await scanLocalMedia({ workspaceDir, allowedDirs });
    index = await loadIndex(workspaceDir);
  }

  const tokens = (query || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  const allEntries = Object.values(index.entries);
  const filtered = allEntries
    .filter((entry) => {
      if (kind && entry.kind !== kind) return false;
      if (orientation && entry.orientation !== orientation) return false;
      if (minDuration !== undefined && entry.duration < minDuration) return false;
      if (maxDuration !== undefined && entry.duration > maxDuration) return false;
      if (hasAudio !== undefined && entry.hasAudio !== hasAudio) return false;
      if (tokens.length > 0) {
        const haystack = `${entry.name} ${entry.folder} ${entry.filePath}`.toLowerCase();
        if (!tokens.every((tok) => haystack.includes(tok))) return false;
      }
      return true;
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  return {
    totalIndexed: allEntries.length,
    totalMatches: filtered.length,
    items: filtered.slice(0, Math.max(1, Math.min(50, limit))),
  };
}