import fs from 'node:fs/promises';
import path from 'node:path';
import { capturePosterDataUrl, probeMedia } from '../engine/ffmpeg.js';
import { MediaAsset, uid } from '../schema/timeline.js';

export type StockProvider = 'openverse' | 'wikimedia' | 'pexels' | 'pixabay';
export type StockMediaType = 'image' | 'video' | 'audio';

export interface StockSearchItem {
  stockId: string;
  provider: StockProvider;
  kind: StockMediaType;
  title: string;
  downloadUrl: string;
  thumbnailUrl: string | null;
  pageUrl: string | null;
  width: number | null;
  height: number | null;
  duration: number | null;
  license: string;
  creator: string | null;
  attribution: string;
}

export interface SourcingCapabilities {
  openverse: { available: boolean; requiresKey: boolean; supports: StockMediaType[] };
  wikimedia: { available: boolean; requiresKey: boolean; supports: StockMediaType[] };
  pexels: { available: boolean; requiresKey: boolean; supports: StockMediaType[] };
  pixabay: { available: boolean; requiresKey: boolean; supports: StockMediaType[] };
}

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const USER_AGENT = 'CutDock-MCP/0.1 (open-source video studio)';

const searchCache = new Map<string, { expiresAt: number; items: StockSearchItem[] }>();
const itemRegistry = new Map<string, StockSearchItem>();

export function getSourcingCapabilities(): SourcingCapabilities {
  return {
    openverse: { available: true, requiresKey: false, supports: ['image', 'audio'] },
    wikimedia: { available: true, requiresKey: false, supports: ['image', 'video', 'audio'] },
    pexels: {
      available: Boolean(process.env.PEXELS_API_KEY?.trim()),
      requiresKey: true,
      supports: ['image', 'video'],
    },
    pixabay: {
      available: Boolean(process.env.PIXABAY_API_KEY?.trim()),
      requiresKey: true,
      supports: ['image', 'video'],
    },
  };
}

function assertSafeDownloadUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  const isLocal = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
    throw new Error(`URL de téléchargement non autorisée : ${rawUrl}`);
  }
  return parsed;
}

function extFromMimeOrUrl(contentType: string | null, rawUrl: string, kind: StockMediaType): string {
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('video/mp4')) return '.mp4';
  if (ct.includes('video/webm')) return '.webm';
  if (ct.includes('video/ogg')) return '.ogv';
  if (ct.includes('audio/mpeg')) return '.mp3';
  if (ct.includes('audio/wav')) return '.wav';
  if (ct.includes('audio/ogg')) return '.ogg';
  if (ct.includes('image/png')) return '.png';
  if (ct.includes('image/webp')) return '.webp';
  if (ct.includes('image/jpeg')) return '.jpg';

  try {
    const ext = path.extname(new URL(rawUrl).pathname).toLowerCase();
    if (ext && ext.length <= 5) return ext;
  } catch {
    // ignore
  }
  return kind === 'video' ? '.mp4' : kind === 'audio' ? '.mp3' : '.jpg';
}

function registerItems(items: StockSearchItem[]): StockSearchItem[] {
  for (const item of items) {
    itemRegistry.set(item.stockId, item);
  }
  return items;
}

async function searchOpenverse(
  query: string,
  kind: StockMediaType,
  limit: number,
  commercialOnly: boolean,
): Promise<StockSearchItem[]> {
  if (kind === 'video') return [];
  const baseUrl = process.env.CUTDOCK_OPENVERSE_URL?.trim() || 'https://api.openverse.org/v1';
  const endpoint = kind === 'audio' ? `${baseUrl}/audio/` : `${baseUrl}/images/`;
  const url = new URL(endpoint);
  url.searchParams.set('q', query);
  url.searchParams.set('page_size', String(Math.min(20, limit)));
  if (commercialOnly) url.searchParams.set('license_type', 'commercial');

  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Openverse HTTP ${res.status}`);

  const json = (await res.json()) as {
    results?: Array<{
      id?: string;
      title?: string;
      url?: string;
      thumbnail?: string;
      foreign_landing_url?: string;
      width?: number;
      height?: number;
      duration?: number;
      license?: string;
      license_version?: string;
      creator?: string;
      attribution?: string;
    }>;
  };

  return (json.results ?? [])
    .filter((r) => Boolean(r.url))
    .map((r) => {
      const lic = [r.license?.toUpperCase(), r.license_version].filter(Boolean).join(' ') || 'CC';
      const creator = r.creator || null;
      const fallbackAttr = `"${r.title || 'Sans titre'}"${creator ? ` par ${creator}` : ''} (${lic}) — via Openverse`;
      return {
        stockId: `openverse:${kind}:${r.id || uid()}`,
        provider: 'openverse' as const,
        kind,
        title: r.title || query,
        downloadUrl: r.url!,
        thumbnailUrl: r.thumbnail || (kind === 'image' ? r.url! : null),
        pageUrl: r.foreign_landing_url || null,
        width: r.width ?? null,
        height: r.height ?? null,
        duration: r.duration ? Math.round((r.duration / 1000) * 100) / 100 : null,
        license: lic,
        creator,
        attribution: r.attribution || fallbackAttr,
      };
    });
}

async function searchWikimedia(
  query: string,
  kind: StockMediaType,
  limit: number,
): Promise<StockSearchItem[]> {
  const baseUrl = process.env.CUTDOCK_WIKIMEDIA_URL?.trim() || 'https://commons.wikimedia.org/w/api.php';
  const filetypeFilter = kind === 'video' ? 'filetype:video' : kind === 'audio' ? 'filetype:audio' : 'filetype:bitmap';
  const url = new URL(baseUrl);
  url.searchParams.set('action', 'query');
  url.searchParams.set('generator', 'search');
  url.searchParams.set('gsrnamespace', '6');
  url.searchParams.set('gsrsearch', `${query} ${filetypeFilter}`);
  url.searchParams.set('gsrlimit', String(Math.min(20, limit)));
  url.searchParams.set('prop', 'imageinfo');
  url.searchParams.set('iiprop', 'url|mime|size|extmetadata');
  url.searchParams.set('iiurlwidth', '480');
  url.searchParams.set('format', 'json');

  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Wikimedia HTTP ${res.status}`);

  const json = (await res.json()) as {
    query?: {
      pages?: Record<
        string,
        {
          pageid?: number;
          title?: string;
          imageinfo?: Array<{
            url?: string;
            thumburl?: string;
            descriptionurl?: string;
            mime?: string;
            width?: number;
            height?: number;
            duration?: number;
            extmetadata?: {
              LicenseShortName?: { value?: string };
              Artist?: { value?: string };
            };
          }>;
        }
      >;
    };
  };

  const pages = Object.values(json.query?.pages ?? {});
  const items: StockSearchItem[] = [];

  for (const page of pages) {
    const info = page.imageinfo?.[0];
    if (!info?.url) continue;
    const rawTitle = (page.title || query).replace(/^File:/, '').replace(/\.[^.]+$/, '');
    const license = info.extmetadata?.LicenseShortName?.value || 'CC / Wikimedia Commons';
    const rawArtist = info.extmetadata?.Artist?.value?.replace(/<[^>]+>/g, '').trim() || null;
    items.push({
      stockId: `wikimedia:${kind}:${page.pageid || uid()}`,
      provider: 'wikimedia',
      kind,
      title: rawTitle,
      downloadUrl: info.url,
      thumbnailUrl: info.thumburl || (kind === 'image' ? info.url : null),
      pageUrl: info.descriptionurl || null,
      width: info.width ?? null,
      height: info.height ?? null,
      duration: info.duration ?? null,
      license,
      creator: rawArtist,
      attribution: `"${rawTitle}"${rawArtist ? ` par ${rawArtist}` : ''} (${license}) — Wikimedia Commons`,
    });
  }

  return items;
}

async function searchPexels(
  query: string,
  kind: StockMediaType,
  limit: number,
  orientation?: 'landscape' | 'portrait' | 'square',
): Promise<StockSearchItem[]> {
  const apiKey = process.env.PEXELS_API_KEY?.trim();
  if (!apiKey || kind === 'audio') return [];

  const baseUrl = process.env.CUTDOCK_PEXELS_URL?.trim() || 'https://api.pexels.com';
  const endpoint = kind === 'video' ? `${baseUrl}/v1/videos/search` : `${baseUrl}/v1/search`;
  const url = new URL(endpoint);
  url.searchParams.set('query', query);
  url.searchParams.set('per_page', String(Math.min(15, limit)));
  if (orientation) url.searchParams.set('orientation', orientation);

  const res = await fetch(url, {
    headers: { Authorization: apiKey, Accept: 'application/json' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Pexels HTTP ${res.status}`);

  if (kind === 'video') {
    const json = (await res.json()) as {
      videos?: Array<{
        id: number;
        url?: string;
        image?: string;
        width?: number;
        height?: number;
        duration?: number;
        user?: { name?: string };
        video_files?: Array<{ link?: string; width?: number; height?: number; file_type?: string }>;
      }>;
    };

    return (json.videos ?? [])
      .map((v) => {
        const files = (v.video_files ?? [])
          .filter((f) => Boolean(f.link) && (f.file_type || '').includes('mp4'))
          .sort((a, b) => Math.abs((a.width ?? 1280) - 1280) - Math.abs((b.width ?? 1280) - 1280));
        const best = files[0] || v.video_files?.[0];
        if (!best?.link) return null;
        const creator = v.user?.name || null;
        return {
          stockId: `pexels:video:${v.id}`,
          provider: 'pexels' as const,
          kind: 'video' as const,
          title: `${query} #${v.id}`,
          downloadUrl: best.link,
          thumbnailUrl: v.image || null,
          pageUrl: v.url || null,
          width: best.width ?? v.width ?? null,
          height: best.height ?? v.height ?? null,
          duration: v.duration ?? null,
          license: 'Pexels License (Free commercial, attribution requise)',
          creator,
          attribution: `Vidéo${creator ? ` par ${creator}` : ''} fournie par Pexels (${v.url || 'https://www.pexels.com'})`,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }

  const json = (await res.json()) as {
    photos?: Array<{
      id: number;
      alt?: string;
      url?: string;
      width?: number;
      height?: number;
      photographer?: string;
      src?: { large2x?: string; large?: string; medium?: string; original?: string };
    }>;
  };

  return (json.photos ?? [])
    .map((p) => {
      const link = p.src?.large2x || p.src?.large || p.src?.original;
      if (!link) return null;
      const creator = p.photographer || null;
      return {
        stockId: `pexels:image:${p.id}`,
        provider: 'pexels' as const,
        kind: 'image' as const,
        title: p.alt || `${query} #${p.id}`,
        downloadUrl: link,
        thumbnailUrl: p.src?.medium || link,
        pageUrl: p.url || null,
        width: p.width ?? null,
        height: p.height ?? null,
        duration: null,
        license: 'Pexels License (Free commercial, attribution requise)',
        creator,
        attribution: `Photo${creator ? ` par ${creator}` : ''} fournie par Pexels (${p.url || 'https://www.pexels.com'})`,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
}

async function searchPixabay(
  query: string,
  kind: StockMediaType,
  limit: number,
): Promise<StockSearchItem[]> {
  const apiKey = process.env.PIXABAY_API_KEY?.trim();
  if (!apiKey || kind === 'audio') return [];

  const baseUrl = process.env.CUTDOCK_PIXABAY_URL?.trim() || 'https://pixabay.com';
  const endpoint = kind === 'video' ? `${baseUrl}/api/videos/` : `${baseUrl}/api/`;
  const url = new URL(endpoint);
  url.searchParams.set('key', apiKey);
  url.searchParams.set('q', query);
  url.searchParams.set('per_page', String(Math.max(3, Math.min(20, limit))));
  url.searchParams.set('safesearch', 'true');

  const res = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Pixabay HTTP ${res.status}`);

  if (kind === 'video') {
    const json = (await res.json()) as {
      hits?: Array<{
        id: number;
        tags?: string;
        pageURL?: string;
        duration?: number;
        user?: string;
        videos?: {
          medium?: { url?: string; width?: number; height?: number; thumbnail?: string };
          small?: { url?: string; width?: number; height?: number; thumbnail?: string };
          large?: { url?: string; width?: number; height?: number; thumbnail?: string };
        };
      }>;
    };

    return (json.hits ?? [])
      .map((h) => {
        const variant = h.videos?.medium || h.videos?.small || h.videos?.large;
        if (!variant?.url) return null;
        const creator = h.user || null;
        return {
          stockId: `pixabay:video:${h.id}`,
          provider: 'pixabay' as const,
          kind: 'video' as const,
          title: h.tags || `${query} #${h.id}`,
          downloadUrl: variant.url,
          thumbnailUrl: variant.thumbnail || null,
          pageUrl: h.pageURL || null,
          width: variant.width ?? null,
          height: variant.height ?? null,
          duration: h.duration ?? null,
          license: 'Pixabay Content License (Free commercial)',
          creator,
          attribution: `Vidéo${creator ? ` par ${creator}` : ''} via Pixabay (${h.pageURL || 'https://pixabay.com'})`,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }

  const json = (await res.json()) as {
    hits?: Array<{
      id: number;
      tags?: string;
      pageURL?: string;
      previewURL?: string;
      webformatURL?: string;
      largeImageURL?: string;
      imageWidth?: number;
      imageHeight?: number;
      user?: string;
    }>;
  };

  return (json.hits ?? [])
    .map((h) => {
      const link = h.largeImageURL || h.webformatURL;
      if (!link) return null;
      const creator = h.user || null;
      return {
        stockId: `pixabay:image:${h.id}`,
        provider: 'pixabay' as const,
        kind: 'image' as const,
        title: h.tags || `${query} #${h.id}`,
        downloadUrl: link,
        thumbnailUrl: h.previewURL || h.webformatURL || link,
        pageUrl: h.pageURL || null,
        width: h.imageWidth ?? null,
        height: h.imageHeight ?? null,
        duration: null,
        license: 'Pixabay Content License (Free commercial)',
        creator,
        attribution: `Image${creator ? ` par ${creator}` : ''} via Pixabay (${h.pageURL || 'https://pixabay.com'})`,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
}

export async function searchStockMedia(options: {
  query: string;
  kind: StockMediaType;
  providers?: StockProvider[];
  limit?: number;
  commercialOnly?: boolean;
  orientation?: 'landscape' | 'portrait' | 'square';
}): Promise<{
  items: StockSearchItem[];
  cached: boolean;
  errors: Array<{ provider: string; error: string }>;
}> {
  const {
    query,
    kind,
    limit = 6,
    commercialOnly = true,
    orientation,
  } = options;

  const caps = getSourcingCapabilities();
  const defaultProviders: StockProvider[] = [];
  if (caps.pexels.available && caps.pexels.supports.includes(kind)) defaultProviders.push('pexels');
  if (caps.pixabay.available && caps.pixabay.supports.includes(kind)) defaultProviders.push('pixabay');
  if (caps.openverse.supports.includes(kind)) defaultProviders.push('openverse');
  if (caps.wikimedia.supports.includes(kind)) defaultProviders.push('wikimedia');

  const providers = options.providers?.length ? options.providers : defaultProviders;
  const cacheKey = JSON.stringify({ query: query.trim().toLowerCase(), kind, providers, limit, commercialOnly, orientation });
  const hit = searchCache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) {
    return { items: registerItems(hit.items), cached: true, errors: [] };
  }

  const errors: Array<{ provider: string; error: string }> = [];
  const tasks = providers.map(async (provider) => {
    try {
      if (provider === 'openverse') return await searchOpenverse(query, kind, limit, commercialOnly);
      if (provider === 'wikimedia') return await searchWikimedia(query, kind, limit);
      if (provider === 'pexels') return await searchPexels(query, kind, limit, orientation);
      if (provider === 'pixabay') return await searchPixabay(query, kind, limit);
      return [];
    } catch (err) {
      errors.push({ provider, error: err instanceof Error ? err.message : String(err) });
      return [];
    }
  });

  const settled = await Promise.all(tasks);
  const items = registerItems(settled.flat().slice(0, limit * 2));
  if (items.length > 0) {
    searchCache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, items });
  }
  return { items, cached: false, errors };
}

export async function fetchStockThumbnail(stockId: string): Promise<{
  item: StockSearchItem;
  mimeType: string;
  data: string;
}> {
  const item = itemRegistry.get(stockId);
  if (!item) {
    throw new Error(`Résultat stock introuvable (${stockId}). Exécutez search_stock_media d’abord.`);
  }
  if (!item.thumbnailUrl) {
    throw new Error(`Aucune miniature disponible pour "${item.title}" (${item.kind}).`);
  }

  assertSafeDownloadUrl(item.thumbnailUrl);
  const res = await fetch(item.thumbnailUrl, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Téléchargement miniature HTTP ${res.status}`);

  const ct = res.headers.get('content-type') || 'image/jpeg';
  const mimeType = ct.split(';')[0].trim() || 'image/jpeg';
  const buf = Buffer.from(await res.arrayBuffer());
  return { item, mimeType, data: buf.toString('base64') };
}

async function appendCreditsFile(workspaceDir: string, item: StockSearchItem): Promise<string> {
  const creditsPath = path.join(workspaceDir, 'CREDITS.txt');
  let existing = '';
  try {
    existing = await fs.readFile(creditsPath, 'utf8');
  } catch {
    existing = '# CutDock — Attributions & Licences Médias\n\n';
  }

  const line = `- [${item.provider.toUpperCase()} · ${item.kind}] ${item.attribution}`;
  if (!existing.includes(line)) {
    const next = existing.endsWith('\n') ? `${existing}${line}\n` : `${existing}\n${line}\n`;
    await fs.writeFile(creditsPath, next, 'utf8');
  }
  return creditsPath;
}

export async function downloadStockAsset(options: {
  stockId: string;
  workspaceDir: string;
}): Promise<{ asset: MediaAsset; item: StockSearchItem; creditsPath: string }> {
  const item = itemRegistry.get(options.stockId);
  if (!item) {
    throw new Error(`Résultat stock introuvable (${options.stockId}). Exécutez search_stock_media d’abord.`);
  }

  assertSafeDownloadUrl(item.downloadUrl);
  const mediaDir = path.join(options.workspaceDir, 'media');
  await fs.mkdir(mediaDir, { recursive: true });

  const res = await fetch(item.downloadUrl, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) {
    throw new Error(`Téléchargement média échoué (HTTP ${res.status}) depuis ${item.provider}.`);
  }

  const ext = extFromMimeOrUrl(res.headers.get('content-type'), item.downloadUrl, item.kind);
  const safeTitle = item.title.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40) || 'stock';
  const destPath = path.join(mediaDir, `${item.provider}-${safeTitle}-${uid()}${ext}`);

  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength < 64) {
    throw new Error('Fichier téléchargé vide ou invalide.');
  }
  await fs.writeFile(destPath, buf);

  try {
    const probe = await probeMedia(destPath);
    const poster = await capturePosterDataUrl(destPath, probe.kind);
    const id = uid();
    const asset: MediaAsset = {
      id,
      name: item.title.slice(0, 60) || `Stock ${item.provider}`,
      kind: probe.kind,
      sourcePath: destPath,
      url: `/media/${id}`,
      poster,
      duration: probe.duration,
      width: probe.width,
      height: probe.height,
      hasAudio: probe.hasAudio,
    };
    const creditsPath = await appendCreditsFile(options.workspaceDir, item);
    return { asset, item, creditsPath };
  } catch (err) {
    await fs.rm(destPath, { force: true }).catch(() => {});
    throw err;
  }
}

export function clearStockCacheForTest(): void {
  searchCache.clear();
  itemRegistry.clear();
}