import {
  buildMagnet,
  classifyTorrentQuality,
  rankTorrentHits
} from '../shared/torrent';
import type { TorrentSearchHit, TorrentSearchResult } from '../shared/torrent';

export type { TorrentSearchResult };
export interface TorrentSearchClientOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  cacheTtlMs?: number;
}

const USER_AGENT = 'Muify/1.0 (Linux; music client)';
const MAX_RESPONSE_BYTES = 6 * 1024 * 1024;
const QUALITY_KEYWORD_RE = /\b(flac|alac|wav|lossless|hi-?res|24bit|24-bit|24\/96|24-96|24\/192|dsd|mp3|320|aac|ogg|opus)\b/i;

function validHash(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const hash = raw.trim().toLowerCase();
  return /^[0-9a-f]{40}$/.test(hash) ? hash : null;
}

function nullableInt(raw: unknown): number | null {
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN;
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

function numberValue(raw: unknown): number {
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function decodeEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&#(x?)([0-9a-f]+);/gi, (_m, hex: string, code: string) =>
      String.fromCodePoint(Number.parseInt(code, hex ? 16 : 10))
    );
}

function stripTags(value: string): string {
  return decodeEntities(value.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function encodeQuery(value: string): string {
  return encodeURIComponent(value).replace(/%20/g, '%20');
}

export function parseApibay(body: string): TorrentSearchHit[] {
  let entries: unknown;
  try {
    entries = JSON.parse(body);
  } catch {
    return [];
  }
  if (!Array.isArray(entries)) return [];
  const hits: TorrentSearchHit[] = [];
  for (const raw of entries) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const id = String(entry.id ?? '').trim();
    const hash = validHash(entry.info_hash);
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!id || id === '0' || !hash || !name) continue;
    const category = String(entry.category ?? '').trim();
    if (category && !category.startsWith('1')) continue;
    const added = nullableInt(entry.added);
    hits.push({
      id: `thepiratebay:${hash}`,
      providerId: 'thepiratebay',
      providerName: 'The Pirate Bay',
      title: name,
      infoHash: hash,
      magnetUri: buildMagnet(hash, name),
      sizeBytes: numberValue(entry.size),
      seeders: nullableInt(entry.seeders),
      leechers: nullableInt(entry.leechers),
      quality: classifyTorrentQuality(name),
      sourceUrl: `https://thepiratebay.org/description.php?id=${encodeURIComponent(id)}`,
      publishedAt: added && added > 0 ? added * 1000 : null,
      category: 'Audio'
    });
  }
  return hits;
}

export function parseTorrentsCsv(body: string, nowMs: number): TorrentSearchHit[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  const list =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray((parsed as Record<string, unknown>).torrents)
      ? ((parsed as Record<string, unknown>).torrents as unknown[])
      : [];
  const hits: TorrentSearchHit[] = [];
  const nowSeconds = Math.floor(nowMs / 1000);
  for (const raw of list) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const hash = validHash(entry.infohash);
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!hash || !name) continue;
    const created = numberValue(entry.created_unix);
    hits.push({
      id: `torrents_csv:${hash}`,
      providerId: 'torrents_csv',
      providerName: 'Torrents-CSV',
      title: name,
      infoHash: hash,
      magnetUri: buildMagnet(hash, name),
      sizeBytes: numberValue(entry.size_bytes),
      seeders: nullableInt(entry.seeders),
      leechers: nullableInt(entry.leechers),
      quality: classifyTorrentQuality(name),
      sourceUrl: null,
      publishedAt: created > 0 && created <= nowSeconds ? created * 1000 : null,
      category: ''
    });
  }
  return hits;
}

function parseHumanSize(text: string): number | null {
  const match = /(\d+(?:[.,]\d+)?)\s*(TB|GB|MB|KB|TiB|GiB|MiB|KiB)\b/i.exec(text);
  if (!match) return null;
  const number = Number(match[1].replace(',', '.'));
  if (!Number.isFinite(number)) return null;
  const unit = match[2].toUpperCase();
  const factor = unit === 'TB' || unit === 'TIB'
    ? 1024 ** 4
    : unit === 'GB' || unit === 'GIB'
      ? 1024 ** 3
      : unit === 'MB' || unit === 'MIB'
        ? 1024 ** 2
        : 1024;
  return Math.trunc(number * factor);
}

export function parseBt4gRss(body: string): TorrentSearchHit[] {
  const itemRe = /<item>(.*?)<\/item>/gis;
  const titleRe = /<title>(.*?)<\/title>/is;
  const linkRe = /<link>(.*?)<\/link>/is;
  const guidRe = /<guid[^>]*>(.*?)<\/guid>/is;
  const descRe = /<description>(.*?)<\/description>/is;
  const hashRe = /\b([a-f0-9]{40})\b/i;
  const pubDateRe = /<pubDate>(.*?)<\/pubDate>/is;
  const hits: TorrentSearchHit[] = [];
  for (const match of body.matchAll(itemRe)) {
    const item = match[1] ?? '';
    const cdata = (value: string): string => /<!\[CDATA\[(.*?)]]>/is.exec(value)?.[1] ?? value;
    const title = decodeEntities(cdata(titleRe.exec(item)?.[1] ?? '')).trim();
    const magnet = decodeEntities(cdata(linkRe.exec(item)?.[1] ?? '')).trim();
    if (!/^magnet:/i.test(magnet)) continue;
    const hash = (hashRe.exec(magnet)?.[1] ?? hashRe.exec(item)?.[1] ?? '').toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(hash) || !title) continue;
    const description = cdata(descRe.exec(item)?.[1] ?? '');
    const segments = description
      .split(/<br\s*\/?>/i)
      .map((segment) => stripTags(segment))
      .filter(Boolean);
    const category = segments.find((segment) =>
      ['audio', 'video', 'music', 'applications', 'games', 'books', 'other'].includes(segment.toLowerCase())
    ) ?? '';
    if (category && !['audio', 'music', 'other'].includes(category.toLowerCase())) continue;
    const sizeBytes = parseHumanSize(description) ?? 0;
    const guid = decodeEntities(cdata(guidRe.exec(item)?.[1] ?? '')).trim();
    let publishedAt: number | null = null;
    const pubDate = pubDateRe.exec(item)?.[1];
    if (pubDate) {
      const parsed = Date.parse(pubDate);
      if (Number.isFinite(parsed)) publishedAt = parsed;
    }
    hits.push({
      id: `bt4g:${hash}`,
      providerId: 'bt4g',
      providerName: 'BT4G',
      title,
      infoHash: hash,
      magnetUri: magnet,
      sizeBytes,
      seeders: null,
      leechers: null,
      quality: classifyTorrentQuality(title),
      sourceUrl: /^https?:\/\//i.test(guid) ? guid : null,
      publishedAt,
      category
    });
  }
  return hits;
}

export function parseKnabenHtml(body: string): TorrentSearchHit[] {
  const rowRe = /<tr[^>]*data-id="([^"]+)"[^>]*>(.*?)<\/tr>/gis;
  const cellRe = /<td[^>]*>(.*?)<\/td>/gis;
  const titleLinkRe = /<a[^>]*title="([^"]+)"[^>]*href="(magnet:[^"]+)"/i;
  const bytesRe = /title="(\d+)\s+Bytes"/i;
  const hashRe = /btih:([a-f0-9]{40})/i;
  const hits: TorrentSearchHit[] = [];
  for (const row of body.matchAll(rowRe)) {
    const dataId = (row[1] ?? '').trim().toLowerCase();
    const cells = [...(row[2] ?? '').matchAll(cellRe)].map((cell) => cell[1] ?? '');
    if (cells.length < 6) continue;
    const categories = stripTags(cells[0]);
    if (!/\b(audio|music)\b/i.test(categories)) continue;
    const link = titleLinkRe.exec(cells[1]);
    if (!link) continue;
    const title = decodeEntities(link[1]).trim();
    const magnet = decodeEntities(link[2]).trim();
    if (!title || !/^magnet:/i.test(magnet)) continue;
    const hash = /^[0-9a-f]{40}$/.test(dataId) ? dataId : (hashRe.exec(magnet)?.[1]?.toLowerCase() ?? null);
    if (!hash) continue;
    const sizeFromTitle = bytesRe.exec(cells[2])?.[1];
    const sizeBytes = sizeFromTitle ? numberValue(sizeFromTitle) : (parseHumanSize(stripTags(cells[2])) ?? 0);
    const seeders = nullableInt(stripTags(cells[4]));
    const leechers = nullableInt(stripTags(cells[5]));
    hits.push({
      id: `knaben:${hash}`,
      providerId: 'knaben',
      providerName: 'Knaben',
      title,
      infoHash: hash,
      magnetUri: magnet,
      sizeBytes,
      seeders,
      leechers,
      quality: classifyTorrentQuality(title),
      sourceUrl: 'https://knaben.org',
      publishedAt: null,
      category: categories.slice(0, 40)
    });
  }
  return hits;
}

export class TorrentSearchClient {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly cache = new Map<string, { at: number; result: TorrentSearchResult }>();

  constructor(options: TorrentSearchClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = options.timeoutMs ?? 12000;
    this.cacheTtlMs = options.cacheTtlMs ?? 5 * 60 * 1000;
  }

  private async getText(url: string): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'application/json, application/rss+xml, application/xml, text/xml, */*'
        },
        signal: controller.signal
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      if (text.length > MAX_RESPONSE_BYTES) throw new Error('response too large');
      return text;
    } finally {
      clearTimeout(timer);
    }
  }

  private friendlyError(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    if (/abort|timeout/i.test(message)) return 'timed out';
    if (/fetch failed|network|ENOTFOUND|ECONN/i.test(message)) return 'no connection';
    return message.slice(0, 100) || 'unavailable';
  }

  async search(rawQuery: string): Promise<TorrentSearchResult> {
    const query = rawQuery.trim().replace(/\s+/g, ' ');
    if (!query) return { hits: [], errors: [] };
    const cacheKey = query.toLowerCase();
    const cached = this.cache.get(cacheKey);
    if (cached && this.now() - cached.at < this.cacheTtlMs) return cached.result;
    const queries = [query];
    if (!QUALITY_KEYWORD_RE.test(query)) queries.push(`${query} flac`);
    const errors: string[] = [];
    const tasks: Array<Promise<TorrentSearchHit[]>> = [];
    const run = (provider: string, work: () => Promise<TorrentSearchHit[]>): void => {
      tasks.push(
        work().catch((error) => {
          const message = `${provider}: ${this.friendlyError(error)}`;
          if (!errors.includes(message)) errors.push(message);
          return [];
        })
      );
    };
    for (const target of queries) {
      const encoded = encodeQuery(target);
      run('Torrents-CSV', async () =>
        parseTorrentsCsv(await this.getText(`https://torrents-csv.com/service/search?q=${encoded}&size=25`), this.now())
      );
      run('BT4G', async () => parseBt4gRss(await this.getText(`https://bt4gprx.com/search?q=${encoded}&page=rss`)));
      run('Knaben', async () => parseKnabenHtml(await this.getText(`https://knaben.org/search/${encoded}`)));
      run('The Pirate Bay', async () => parseApibay(await this.getText(`https://apibay.org/q.php?q=${encoded}&cat=100`)));
    }
    const all = (await Promise.all(tasks)).flat();
    const result: TorrentSearchResult = { hits: rankTorrentHits(all).slice(0, 40), errors };
    this.cache.set(cacheKey, { at: this.now(), result });
    return result;
  }
}
