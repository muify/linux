import { sanitizeCloudStats } from '../shared/cloud-merge';
import type { CloudStats, CloudTrackDoc } from '../shared/cloud-merge';
import type { CloudAlbumDoc, CloudArtistDoc } from '../shared/cloud-metadata';
import type { CloudSearchAlbum, CloudSearchArtist, CloudSearchResult, CloudSearchTrack } from '../shared/cloud';

/** HTTP client for the Muify Cloud Provider `/v1` API. */

export class CloudClientError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
    readonly code: string | null = null
  ) {
    super(message);
    this.name = 'CloudClientError';
  }
}

/** Friendly first-party copy for server entitlement errors, matched exactly by the renderer's localizer. */
const ENTITLEMENT_MESSAGES: Record<string, string> = {
  daily_stream_limit: 'You’ve reached today’s streaming limit. It resets at midnight.',
  daily_download_limit: 'You’ve reached today’s download limit. It resets at midnight.',
  daily_request_limit: 'You’ve reached today’s request limit. It resets at midnight.',
  download_quota_exceeded: 'Your download allowance is used up.',
  plan_required: 'This feature needs a Premium subscription.'
};

export interface CloudManifestResult<T = Record<string, unknown>> {
  items: T[];
  serverTime: number;
  pages: number;
}

export interface CloudDownloadRequest {
  kind: 'track' | 'album' | 'artist';
  artist?: string;
  album?: string;
  title?: string;
  artistId?: string;
  albumId?: string;
  trackId?: string;
  isrc?: string;
  durationMs?: number;
  artists?: string[];
}

export interface CloudDownloadRequestResult {
  requestId: string;
  kind: string;
  queued: number;
  alreadyQueued: number;
  alreadyAvailable: number;
  trackIds: string[];
  artistId?: string | null;
  albumId?: string | null;
  trackId?: string | null;
  artistCreated?: boolean;
  albumCreated?: boolean;
  trackCreated?: boolean;
  audioAvailable?: boolean;
  reusedFrom?: string | null;
  canonicalTrackId?: string | null;
}

export interface CloudImportResult {
  created: number;
  updated: number;
  total: number;
}

export interface CloudTrackStatus {
  id: string;
  found: boolean;
  audioStatus: string;
  audioAvailable: boolean;
  streamUrl: string | null;
  audioSha256: string | null;
  audioSizeBytes: number;
  audioContentType: string | null;
  audioDownloadedAt: number | null;
  updatedAt: number;
}

const USER_AGENT = 'Muify/1.0 (Linux; local music client)';
const MANIFEST_LIMIT = 500;
const MAX_MANIFEST_PAGES = 500;
const MAX_AUDIO_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const REQUEST_TIMEOUT_MS = 25_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function trimmedString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function positiveTimestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
}

function safeStreamPath(value: unknown): string | null {
  const path = trimmedString(value);
  if (!path || !path.startsWith('/') || path.startsWith('//')) return null;
  return path;
}

function cloudSearchText(value: unknown, max: number): string {
  const text = trimmedString(value);
  if (!text) return '';
  return text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function cloudSearchUrl(value: unknown): string | null {
  const text = trimmedString(value);
  if (!text || text.length > 2048) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password) return null;
    return text;
  } catch {
    return null;
  }
}

function cloudEntityId(value: unknown): string | null {
  const text = trimmedString(value);
  if (!text || text.length > 128 || !/^[A-Za-z0-9_-]+$/.test(text)) return null;
  return text;
}

function cloudSearchList(value: unknown, max: number, maxLength: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const text = cloudSearchText(entry, maxLength);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

function positiveYear(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1500 && value <= 2199
    ? Math.trunc(value)
    : null;
}

function cloudExternalIds(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    const k = cloudSearchText(key, 40);
    const v = cloudSearchText(raw, 160);
    if (k && v) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export class CloudClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly signal: AbortSignal | null = null
  ) {}

  private linkAbort(controller: AbortController, extra: AbortSignal | null = null): () => void {
    const signals: AbortSignal[] = [];
    if (this.signal) signals.push(this.signal);
    if (extra) signals.push(extra);
    if (signals.length === 0) return () => undefined;
    const cleanups: Array<() => void> = [];
    for (const signal of signals) {
      if (signal.aborted) {
        controller.abort();
        break;
      }
      const onAbort = () => controller.abort();
      signal.addEventListener('abort', onAbort, { once: true });
      cleanups.push(() => signal.removeEventListener('abort', onAbort));
    }
    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  }

  private abortError(extra: AbortSignal | null = null): CloudClientError {
    if (this.signal?.aborted) return new CloudClientError('Cloud sync stopped.', null, 'aborted');
    if (extra?.aborted) return new CloudClientError('Cloud audio request was cancelled.', null, 'aborted');
    return new CloudClientError('The cloud archive took too long to respond. Try again.', null, 'timeout');
  }

  private url(pathname: string): string {
    return `${this.baseUrl.replace(/\/+$/, '')}${pathname}`;
  }

  private authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
      ...extra
    };
    const token = this.token.trim();
    if (token.length > 0) headers.Authorization = `Bearer ${token}`;
    return headers;
  }

  private httpError(status: number, body: unknown): CloudClientError {
    const envelope = isRecord(body) && isRecord(body.error) ? body.error : null;
    const code = envelope && typeof envelope.code === 'string' ? envelope.code : null;
    const serverMessage = envelope && typeof envelope.message === 'string' ? envelope.message.trim().slice(0, 240) : '';
    // Entitlement errors get stable, friendly copy localized by the renderer instead of
    // surfacing raw server text or internal quota numbers.
    const entitlementMessage = code ? ENTITLEMENT_MESSAGES[code] : undefined;
    if (entitlementMessage) return new CloudClientError(entitlementMessage, status, code);
    if (status === 401) {
      return new CloudClientError('That cloud API token was rejected. Check the key from the admin panel and try again.', status, code ?? 'unauthorized');
    }
    if (status === 403) {
      return new CloudClientError('The cloud archive refused that request (403).', status, code ?? 'forbidden');
    }
    if (status === 404) {
      return new CloudClientError('The cloud archive could not find that item or API endpoint.', status, code ?? 'not_found');
    }
    if (status === 429) {
      return new CloudClientError('Too many requests right now. Try again shortly.', status, code ?? 'rate_limited');
    }
    if (status >= 500) {
      return new CloudClientError(`The cloud archive had a server error (${status}). Try again later.`, status, code ?? 'server_error');
    }
    return new CloudClientError(serverMessage || `Cloud archive request failed (${status}).`, status, code);
  }

  private async requestJson<T>(pathname: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const headers = this.authHeaders(init.body !== undefined ? { 'Content-Type': 'application/json' } : {});
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const unlinkAbort = this.linkAbort(controller);
    let response: Response;
    let text = '';
    try {
      response = await this.fetchImpl(this.url(pathname), {
        method: init.method ?? 'GET',
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: controller.signal
      });
      try {
        text = await response.text();
      } catch {
        if (controller.signal.aborted) throw this.abortError();
        text = '';
      }
    } catch (error) {
      if (error instanceof CloudClientError) throw error;
      if (controller.signal.aborted) throw this.abortError();
      throw new CloudClientError("Couldn't reach the cloud archive. Check your connection and the server URL.");
    } finally {
      clearTimeout(timer);
      unlinkAbort();
    }
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (!response!.ok) throw this.httpError(response!.status, parsed);
    if (parsed === null) throw new CloudClientError('The cloud archive returned an unexpected response.', response!.status, 'invalid_response');
    return parsed as T;
  }

  async getStats(): Promise<CloudStats> {
    const raw = await this.requestJson<unknown>('/v1/stats');
    if (!isRecord(raw) || !isRecord(raw.artists) || !isRecord(raw.tracks)) {
      throw new CloudClientError('The cloud archive returned unexpected statistics.', null, 'invalid_stats');
    }
    const stats = sanitizeCloudStats(raw);
    if (!stats) throw new CloudClientError('The cloud archive returned unexpected statistics.', null, 'invalid_stats');
    return stats;
  }

  async fetchManifest<T = Record<string, unknown>>(
    kind: 'artists' | 'albums' | 'tracks',
    since: number,
    onProgress?: (fetched: number, pages: number) => void,
    options: { keep?: (item: T) => boolean } = {}
  ): Promise<CloudManifestResult<T>> {
    const safeSince = Number.isFinite(since) && since > 0 ? Math.trunc(since) : 0;
    const items: T[] = [];
    let scanned = 0;
    let cursor: string | null = null;
    let pages = 0;
    let serverTime = 0;
    while (pages < MAX_MANIFEST_PAGES) {
      const params = new URLSearchParams({ since: String(safeSince), limit: String(MANIFEST_LIMIT) });
      if (cursor) params.set('cursor', cursor);
      const data = await this.requestJson<unknown>(`/v1/archive/${kind}?${params.toString()}`);
      if (!isRecord(data) || !Array.isArray(data.items)) {
        throw new CloudClientError('The cloud archive returned an unexpected manifest.', null, 'invalid_manifest');
      }
      pages += 1;
      for (const item of data.items) {
        if (!isRecord(item)) continue;
        scanned += 1;
        const typed = item as T;
        if (!options.keep || options.keep(typed)) items.push(typed);
      }
      onProgress?.(scanned, pages);
      if (typeof data.serverTime === 'number' && Number.isFinite(data.serverTime) && data.serverTime > serverTime) {
        serverTime = Math.trunc(data.serverTime);
      }
      const next = typeof data.nextCursor === 'string' && data.nextCursor.trim().length > 0 ? data.nextCursor : null;
      if (!next) break;
      if (next === cursor) {
        throw new CloudClientError('Cloud archive pagination did not advance.', null, 'invalid_manifest');
      }
      cursor = next;
    }
    return { items, serverTime, pages };
  }

  async fetchTrackStatuses(ids: string[]): Promise<CloudTrackStatus[]> {
    const raw = await this.requestJson<unknown>('/v1/tracks/status', { method: 'POST', body: { ids } });
    if (!isRecord(raw) || !Array.isArray(raw.items)) {
      throw new CloudClientError('The cloud archive returned an unexpected response.', null, 'invalid_response');
    }
    const statuses: CloudTrackStatus[] = [];
    for (const item of raw.items) {
      if (!isRecord(item)) continue;
      const id = trimmedString(item.id);
      if (!id) continue;
      const found = item.found === true;
      if (!found) {
        statuses.push({
          id,
          found: false,
          audioStatus: '',
          audioAvailable: false,
          streamUrl: null,
          audioSha256: null,
          audioSizeBytes: 0,
          audioContentType: null,
          audioDownloadedAt: null,
          updatedAt: 0
        });
        continue;
      }
      statuses.push({
        id,
        found: true,
        audioStatus: trimmedString(item.audioStatus) ?? '',
        audioAvailable: item.audioAvailable === true,
        streamUrl: safeStreamPath(item.streamUrl),
        audioSha256: trimmedString(item.audioSha256),
        audioSizeBytes: nonNegativeInt(item.audioSizeBytes),
        audioContentType: trimmedString(item.audioContentType),
        audioDownloadedAt: positiveTimestamp(item.audioDownloadedAt),
        updatedAt: nonNegativeInt(item.updatedAt)
      });
    }
    return statuses;
  }

  async search(query: string, limit = 10): Promise<CloudSearchResult> {
    const trimmed = query.replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!trimmed) return { query: '', artists: [], albums: [], tracks: [] };
    const bounded = Math.max(1, Math.min(25, Number.isFinite(limit) ? Math.trunc(limit) : 10));
    const params = new URLSearchParams({ q: trimmed, type: 'all', limit: String(bounded) });
    const raw = await this.requestJson<unknown>(`/v1/search?${params.toString()}`);
    if (!isRecord(raw)) {
      throw new CloudClientError('The cloud archive returned unexpected search results.', null, 'invalid_response');
    }
    const itemsOf = (value: unknown): Record<string, unknown>[] =>
      Array.isArray(value) ? value.filter(isRecord) : [];
    const artists: CloudSearchArtist[] = [];
    for (const item of itemsOf(raw.artists)) {
      const id = cloudEntityId(item.id);
      const name = cloudSearchText(item.name, 200);
      if (!id || !name) continue;
      artists.push({
        id,
        name,
        imageUrl: cloudSearchUrl(item.imageUrl),
        bio: cloudSearchText(item.bio, 600) || null,
        albumCount: nonNegativeInt(item.albumCount),
        trackCount: nonNegativeInt(item.trackCount),
        inArchive: item.inArchive !== false,
        ...(cloudExternalIds(item.externalIds) ? { externalIds: cloudExternalIds(item.externalIds) } : {})
      });
    }
    const albums: CloudSearchAlbum[] = [];
    for (const item of itemsOf(raw.albums)) {
      const id = cloudEntityId(item.id ?? item._id);
      const title = cloudSearchText(item.title, 300);
      if (!id || !title) continue;
      albums.push({
        id,
        artistId: cloudEntityId(item.artistId),
        artistName: cloudSearchText(item.artistName, 200) || 'Unknown Artist',
        title,
        year: positiveYear(item.year),
        albumType: cloudSearchText(item.albumType, 40) || null,
        coverUrl: cloudSearchUrl(item.coverUrl),
        trackCount: nonNegativeInt(item.trackCount),
        genres: cloudSearchList(item.genres, 6, 60),
        inArchive: item.inArchive !== false,
        ...(cloudExternalIds(item.externalIds) ? { externalIds: cloudExternalIds(item.externalIds) } : {})
      });
    }
    const tracks: CloudSearchTrack[] = [];
    for (const item of itemsOf(raw.tracks)) {
      const id = cloudEntityId(item.id ?? item._id);
      const title = cloudSearchText(item.title, 300);
      if (!id || !title) continue;
      const audio = isRecord(item.audio) ? item.audio : null;
      const audioAvailable = Boolean(audio && (audio.available === true || audio.status === 'available'));
      tracks.push({
        id,
        artistId: cloudEntityId(item.artistId),
        albumId: cloudEntityId(item.albumId),
        albumTitle: cloudSearchText(item.albumTitle, 300),
        title,
        artists: cloudSearchList(item.artists, 12, 200),
        durationMs: nonNegativeInt(item.durationMs),
        coverUrl: cloudSearchUrl(item.coverUrl),
        audioAvailable,
        inArchive: item.inArchive !== false,
        ...(cloudExternalIds(item.externalIds) ? { externalIds: cloudExternalIds(item.externalIds) } : {})
      });
    }
    const topRaw = isRecord(raw.topResult) ? raw.topResult : null;
    const topKind = topRaw ? trimmedString(topRaw.kind) : null;
    const topId = topRaw ? cloudEntityId(topRaw.id) : null;
    const topResult: CloudSearchResult['topResult'] =
      (topKind === 'artist' || topKind === 'album' || topKind === 'track') && topId
        ? { kind: topKind as 'artist' | 'album' | 'track', id: topId }
        : null;
    const schemaVersion =
      typeof raw.schemaVersion === 'number' && Number.isFinite(raw.schemaVersion)
        ? Math.trunc(raw.schemaVersion)
        : undefined;
    return {
      ...(schemaVersion !== undefined ? { schemaVersion } : {}),
      ...(topResult ? { topResult } : {}),
      query: trimmed,
      artists: artists.slice(0, bounded),
      albums: albums.slice(0, bounded),
      tracks: tracks.slice(0, bounded)
    };
  }

  async fetchArtistDetail(
    artistId: string,
    name?: string
  ): Promise<{ artist: CloudArtistDoc; albums: CloudAlbumDoc[] }> {
    const id = trimmedString(artistId);
    if (!id || id.length > 128) throw new CloudClientError('Invalid artist id.', null, 'invalid_request');
    const cleanName = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
    const qs = cleanName ? `?${new URLSearchParams({ name: cleanName }).toString()}` : '';
    const raw = await this.requestJson<unknown>(`/v1/artists/${encodeURIComponent(id)}${qs}`);
    if (!isRecord(raw) || !isRecord(raw.artist) || !Array.isArray(raw.albums)) {
      throw new CloudClientError('The cloud archive returned unexpected artist details.', null, 'invalid_response');
    }
    if (!trimmedString(raw.artist.name)) {
      throw new CloudClientError('The cloud archive returned unexpected artist details.', null, 'invalid_response');
    }
    return {
      artist: raw.artist as unknown as CloudArtistDoc,
      albums: raw.albums.filter(isRecord) as unknown as CloudAlbumDoc[]
    };
  }

  async fetchArtistTracks(artistId: string): Promise<CloudTrackDoc[]> {
    const id = trimmedString(artistId);
    if (!id || id.length > 128) throw new CloudClientError('Invalid artist id.', null, 'invalid_request');
    const PAGE_SIZE = 500;
    const MAX_PAGES = 20;
    const out: CloudTrackDoc[] = [];
    let offset = 0;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
      const raw = await this.requestJson<unknown>(
        `/v1/artists/${encodeURIComponent(id)}/tracks?${params.toString()}`
      );
      if (!isRecord(raw) || !Array.isArray(raw.items)) {
        throw new CloudClientError('The cloud archive returned unexpected tracks.', null, 'invalid_response');
      }
      const items = raw.items.filter(isRecord);
      for (const item of items) {
        const docId = trimmedString(item._id) ?? trimmedString(item.id);
        if (!docId || !trimmedString(item.title)) continue;
        out.push(item as unknown as CloudTrackDoc);
      }
      offset += items.length;
      const total = typeof raw.total === 'number' && Number.isFinite(raw.total) ? Math.trunc(raw.total) : null;
      if (items.length === 0) break;
      if (total !== null && offset >= total) break;
      if (items.length < PAGE_SIZE) break;
    }
    return out;
  }

  private originOf(href: string): string | null {
    try {
      return new URL(href).origin;
    } catch {
      return null;
    }
  }

  private resolveRedirectUrl(currentUrl: string, location: string, status: number): string {
    let next: URL;
    try {
      next = new URL(location, currentUrl);
    } catch {
      throw new CloudClientError('The cloud archive returned an invalid redirect.', status, 'invalid_redirect');
    }
    if (next.protocol !== 'http:' && next.protocol !== 'https:') {
      throw new CloudClientError('The cloud archive returned an invalid redirect.', status, 'invalid_redirect');
    }
    return next.toString();
  }

  /**
   * Fetches an audio stream, following redirects manually so `Authorization` is
   * only sent to the configured cloud origin (S3 presigned URLs must not receive
   * it). `Range` and the HTTP method are preserved on every hop. The timeout only
   * bounds the response headers; the caller abort signal also cancels the body.
   */
  async fetchAudioPath(
    streamPath: string,
    options: { range?: string | null; method?: 'GET' | 'HEAD'; signal?: AbortSignal | null } = {}
  ): Promise<Response> {
    const pathname = streamPath.startsWith('/v1/') ? streamPath : `/v1/${streamPath.replace(/^\/+/, '')}`;
    const method = options.method ?? 'GET';
    const baseOrigin = this.originOf(this.baseUrl);
    const extraSignal = options.signal ?? null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const unlinkAbort = this.linkAbort(controller, extraSignal);
    let currentUrl = this.url(pathname);
    let redirects = 0;
    try {
      for (;;) {
        const headers = this.authHeaders();
        delete headers.Accept;
        if (options.range) headers.Range = options.range;
        if (baseOrigin === null || this.originOf(currentUrl) !== baseOrigin) {
          delete headers.Authorization;
        }
        const response = await this.fetchImpl(currentUrl, {
          method,
          headers,
          redirect: 'manual',
          signal: controller.signal
        });
        if (!REDIRECT_STATUSES.has(response.status)) {
          clearTimeout(timer);
          return response;
        }
        const location = response.headers.get('location');
        if (!location) {
          clearTimeout(timer);
          return response;
        }
        if (redirects >= MAX_AUDIO_REDIRECTS) {
          throw new CloudClientError('The cloud archive redirected too many times.', response.status, 'too_many_redirects');
        }
        try {
          await response.body?.cancel();
        } catch {
          // Redirect responses usually have an empty body; ignore cancel failures.
        }
        currentUrl = this.resolveRedirectUrl(currentUrl, location, response.status);
        redirects += 1;
      }
    } catch (error) {
      clearTimeout(timer);
      unlinkAbort();
      if (error instanceof CloudClientError) throw error;
      if (controller.signal.aborted) throw this.abortError(extraSignal);
      throw new CloudClientError("Couldn't reach the cloud archive. Check your connection and try again.");
    }
  }

  async fetchAudio(
    trackId: string,
    options: { range?: string | null; method?: 'GET' | 'HEAD'; signal?: AbortSignal | null } = {}
  ): Promise<Response> {
    return this.fetchAudioPath(`/v1/tracks/${encodeURIComponent(trackId)}/audio`, options);
  }

  async requestDownload(body: CloudDownloadRequest): Promise<CloudDownloadRequestResult> {
    const raw = await this.requestJson<unknown>('/v1/requests', { method: 'POST', body });
    if (!isRecord(raw) || typeof raw.requestId !== 'string') {
      throw new CloudClientError('The cloud archive returned an unexpected response.', null, 'invalid_response');
    }
    return raw as unknown as CloudDownloadRequestResult;
  }

  /**
   * `POST /v1/import/spotify` with `requested: true` — queues discovered/new
   * artists for the unified cloud archive metadata fill (crawl + merge).
   */
  async importArtists(names: string[]): Promise<CloudImportResult> {
    const raw = await this.requestJson<unknown>('/v1/import/spotify', {
      method: 'POST',
      body: { followed: [], saved: [], playlist: names, requested: true }
    });
    if (!isRecord(raw)) {
      throw new CloudClientError('The cloud archive returned an unexpected response.', null, 'invalid_response');
    }
    return {
      created: nonNegativeInt(raw.created) ?? 0,
      updated: nonNegativeInt(raw.updated) ?? 0,
      total: nonNegativeInt(raw.total) ?? 0
    };
  }

  /**
   * `POST /v1/search/discover` — queues search-discovered missing artists with
   * highest priority. Falls back to `importArtists` on older servers (404/405).
   */
  async discoverArtists(names: string[]): Promise<boolean> {
    const cleaned = names.map((n) => n.trim()).filter(Boolean).slice(0, 5);
    if (cleaned.length === 0) return false;
    try {
      await this.requestJson<unknown>('/v1/search/discover', {
        method: 'POST',
        body: { artists: cleaned }
      });
      return true;
    } catch (error) {
      if (error instanceof CloudClientError && (error.status === 404 || error.status === 405)) {
        await this.importArtists(cleaned);
        return true;
      }
      throw error;
    }
  }
}
