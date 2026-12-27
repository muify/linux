import { archiveTrackLocalId } from '../shared/archive';
import type { ArchiveItem, ArchiveSearchItem, ArchiveTrack } from '../shared/archive';

/** Keyless Internet Archive client for Creative Commons / public-domain netlabel audio. */

export class ArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveError';
  }
}

export interface ArchiveClientOptions {
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
}

const USER_AGENT = 'Muify/1.0 (Linux; music client)';
const MIN_TRACK_BYTES = 200 * 1024;
const MAX_TRACKS = 80;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function cleanText(value: string, max = 300): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function decodeEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_match, code) => String.fromCodePoint(Number(code)).slice(0, 2))
    .replace(/&#x([0-9a-f]+);/gi, (_match, code) => String.fromCodePoint(parseInt(code, 16)).slice(0, 2));
}

function cleanDescription(value: unknown): string {
  const raw = text(value);
  if (!raw) return '';
  const stripped = raw
    .replace(/<(br|\/p|\/div|\/li|\/h\d)\b[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  return cleanText(decodeEntities(stripped), 2000);
}

function parseYear(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1500 && value <= 2199) {
    return Math.trunc(value);
  }
  const raw = text(value);
  if (!raw) return null;
  const match = /\b(1[5-9]\d{2}|20\d{2}|21\d{2})\b/.exec(raw);
  return match ? Number(match[1]) : null;
}

function parseDurationMs(value: unknown): number {
  const raw = text(value);
  if (!raw) return 0;
  if (raw.includes(':')) {
    const parts = raw.split(':').map((part) => Number(part));
    if (parts.some((part) => !Number.isFinite(part))) return 0;
    let seconds = 0;
    for (const part of parts) seconds = seconds * 60 + part;
    return Math.max(0, Math.round(seconds * 1000));
  }
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0;
}

function parseSize(value: unknown): number {
  const raw = typeof value === 'number' ? value : Number(text(value));
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0;
}

function parseTrackNumber(value: unknown): number | null {
  const raw = text(value);
  const match = /\d+/.exec(raw);
  if (!match) return null;
  const parsed = Number(match[0]);
  return parsed > 0 ? parsed : null;
}

function fallbackTitle(fileName: string): string {
  const base = fileName.replace(/^.*\//, '').replace(/\.[a-z0-9]{2,5}$/i, '');
  const cleaned = base
    .replace(/^\s*\d{1,3}\s*[-._)]\s*/, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || base || 'Untitled Track';
}

export function licenseLabel(rawUrl: string | null | undefined): string {
  const raw = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!raw) return 'Licence unknown';
  const lower = raw.toLowerCase();
  if (lower.includes('publicdomain/zero') || lower.includes('cc0')) return 'CC0 1.0';
  if (lower.includes('publicdomain')) return 'Public Domain';
  const match = /\/licenses\/([a-z-]+)\/(\d+(?:\.\d+)?)/i.exec(raw);
  if (match) return `CC ${match[1].toUpperCase()} ${match[2]}`;
  return 'Licence unknown';
}

export class InternetArchiveClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly itemCache = new Map<string, ArchiveItem>();

  constructor(options: ArchiveClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.requestTimeoutMs ?? 12000;
  }

  isAllowedLicense(rawUrl: string | null | undefined, permissiveOnly: boolean): boolean {
    if (typeof rawUrl !== 'string') return false;
    const url = rawUrl.trim().toLowerCase();
    if (!url.startsWith('https://') && !url.startsWith('http://')) return false;
    const isCc = url.includes('creativecommons.org');
    const isPublicDomain = url.includes('publicdomain');
    if (!isCc && !isPublicDomain) return false;
    if (permissiveOnly) {
      if (url.includes('publicdomain/zero') || url.includes('publicdomain/mark')) return true;
      if (/licenses\/[a-z-]*(nc|nd)/i.test(url) || url.includes('-nc') || url.includes('-nd')) return false;
    }
    return true;
  }

  private async getJson(url: string): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
        signal: controller.signal
      });
      if (!response.ok) throw new ArchiveError(`Internet Archive request failed (${response.status}).`);
      const body = await response.text();
      try {
        return JSON.parse(body);
      } catch {
        throw new ArchiveError('Internet Archive returned an unexpected response.');
      }
    } catch (error) {
      if (error instanceof ArchiveError) throw error;
      throw new ArchiveError("Couldn't reach the Internet Archive. Check your connection and try again.");
    } finally {
      clearTimeout(timer);
    }
  }

  async search(
    rawQuery: string,
    options: { permissiveOnly?: boolean; rows?: number; page?: number } = {}
  ): Promise<ArchiveSearchItem[]> {
    const cleaned = cleanText(rawQuery.replace(/["\\()]/g, ' '), 200);
    if (!cleaned) return [];
    const permissiveOnly = options.permissiveOnly !== false;
    const rows = Math.max(1, Math.min(50, Math.trunc(options.rows ?? 24)));
    const page = Math.max(1, Math.trunc(options.page ?? 1));
    const licenseClause = permissiveOnly
      ? ' AND licenseurl:(*creativecommons.org* OR *publicdomain*) AND -licenseurl:(*nc* OR *nd*)'
      : ' AND licenseurl:(*creativecommons.org* OR *publicdomain*)';
    const lucene =
      'mediatype:audio AND collection:netlabels AND format:(MP3)' +
      licenseClause +
      ` AND (title:(${cleaned}) OR creator:(${cleaned}) OR subject:(${cleaned}))`;
    const params = new URLSearchParams();
    params.set('q', lucene);
    for (const field of ['identifier', 'title', 'creator', 'year', 'licenseurl', 'downloads']) {
      params.append('fl[]', field);
    }
    params.append('sort[]', 'downloads desc');
    params.set('rows', String(rows));
    params.set('page', String(page));
    params.set('output', 'json');
    const root = await this.getJson(`https://archive.org/advancedsearch.php?${params.toString()}`);
    const response = isRecord(root) && isRecord(root.response) ? root.response : {};
    const docs = Array.isArray(response.docs) ? response.docs : [];
    const items: ArchiveSearchItem[] = [];
    for (const doc of docs) {
      if (!isRecord(doc)) continue;
      const identifier = text(doc.identifier);
      if (!identifier) continue;
      const licenseUrl = text(doc.licenseurl) || null;
      if (!this.isAllowedLicense(licenseUrl, permissiveOnly)) continue;
      const creator = cleanText(text(doc.creator) || 'Various Artists', 200);
      items.push({
        identifier,
        title: cleanText(text(doc.title) || identifier, 300),
        creator,
        year: parseYear(doc.year ?? doc.date),
        licenseUrl,
        licenseLabel: licenseLabel(licenseUrl),
        coverUrl: `https://archive.org/services/img/${encodeURIComponent(identifier)}`,
        downloads: parseSize(doc.downloads),
        pageUrl: `https://archive.org/details/${encodeURIComponent(identifier)}`
      });
    }
    return items;
  }

  async item(rawIdentifier: string): Promise<ArchiveItem> {
    const identifier = rawIdentifier.trim();
    if (!identifier || !/^[A-Za-z0-9._-]{1,200}$/.test(identifier)) {
      throw new ArchiveError('Invalid Internet Archive identifier.');
    }
    const cached = this.itemCache.get(identifier);
    if (cached) return cached;
    const root = await this.getJson(`https://archive.org/metadata/${encodeURIComponent(identifier)}`);
    if (!isRecord(root) || !isRecord(root.metadata)) {
      throw new ArchiveError('This Internet Archive item has no metadata.');
    }
    const metadata = root.metadata;
    const files = Array.isArray(root.files) ? root.files : [];
    const title = cleanText(text(metadata.title) || identifier, 300);
    const creatorRaw =
      text(metadata.creator) ||
      (files
        .map((file) => (isRecord(file) ? text(file.artist) : ''))
        .find((value) => value.length > 0) as string | undefined) ||
      'Various Artists';
    const creator = cleanText(creatorRaw, 200);
    const licenseUrl = text(metadata.licenseurl) || null;
    const label = licenseLabel(licenseUrl);
    const year = parseYear(metadata.year ?? metadata.date);
    const pageUrl = `https://archive.org/details/${encodeURIComponent(identifier)}`;
    const coverUrl = `https://archive.org/services/img/${encodeURIComponent(identifier)}`;
    const description = cleanDescription(metadata.description);

    interface Candidate {
      file: Record<string, unknown>;
      name: string;
      size: number;
      order: number;
    }
    const candidates: Candidate[] = [];
    files.forEach((element, index) => {
      if (!isRecord(element)) return;
      const name = text(element.name);
      if (!name || !name.toLowerCase().endsWith('.mp3')) return;
      if (name.startsWith('__') || name.toLowerCase().includes('spectrogram')) return;
      const format = text(element.format);
      if (/64Kbps|32Kbps|16Kbps/i.test(format)) return;
      if (/_64kb|_32kb/i.test(name)) return;
      const size = parseSize(element.size);
      if (size > 0 && size < MIN_TRACK_BYTES) return;
      const order = parseTrackNumber(element.track) ?? (index + 1);
      candidates.push({ file: element, name, size, order });
    });

    const groups = new Map<string, Candidate>();
    for (const candidate of candidates) {
      const trackNo = parseTrackNumber(candidate.file.track);
      const titleKey = text(candidate.file.title).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
      const key =
        trackNo !== null && titleKey
          ? `t${trackNo}:${titleKey}`
          : candidate.name
              .replace(/\.[a-z0-9]{2,5}$/i, '')
              .toLowerCase()
              .replace(/(_vbr|_128|_256|_320|_hifi|_64|_32|_lofi)$/i, '')
              .replace(/[ _-]+/g, '');
      const existing = groups.get(key);
      if (!existing || candidate.size > existing.size) groups.set(key, candidate);
    }
    const deduped = [...groups.values()].sort(
      (a, b) => a.order - b.order || a.name.toLowerCase().localeCompare(b.name.toLowerCase())
    );
    const truncated = deduped.length > MAX_TRACKS;
    const chosen = deduped.slice(0, MAX_TRACKS);

    const tracks: ArchiveTrack[] = chosen.map((candidate, index) => {
      const file = candidate.file;
      const trackTitle = cleanText(text(file.title) || fallbackTitle(candidate.name), 300);
      const trackArtist = cleanText(text(file.artist) || creator, 200);
      const trackNumber = parseTrackNumber(file.track) ?? index + 1;
      const durationMs = parseDurationMs(file.length);
      const downloadUrl = `https://archive.org/download/${encodeURIComponent(identifier)}/${encodeURIComponent(candidate.name)}`;
      const attribution = `${trackArtist} — "${trackTitle}"${year ? ` (${year})` : ''}. ${
        label !== 'Licence unknown' ? `License: ${label}. ` : ''
      }Source: ${pageUrl}`;
      return {
        id: archiveTrackLocalId(identifier, candidate.name),
        title: trackTitle,
        artists: [trackArtist],
        durationMs,
        trackNumber,
        fileName: candidate.name,
        downloadUrl,
        sizeBytes: candidate.size,
        coverUrl,
        licenseUrl,
        license: label,
        sourceUrl: pageUrl,
        attribution
      };
    });

    const item: ArchiveItem = {
      identifier,
      title,
      creator,
      description,
      year,
      licenseUrl,
      licenseLabel: label,
      coverUrl,
      pageUrl,
      tracks,
      truncated
    };
    this.itemCache.set(identifier, item);
    return item;
  }
}
