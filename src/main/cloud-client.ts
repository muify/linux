import { sanitizeCloudStats } from '../shared/cloud-merge';
import type { CloudStats } from '../shared/cloud-merge';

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
}

const USER_AGENT = 'Muify/1.0 (Linux; local music client)';
const MANIFEST_LIMIT = 500;
const MAX_MANIFEST_PAGES = 500;
const REQUEST_TIMEOUT_MS = 25_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class CloudClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly signal: AbortSignal | null = null
  ) {}

  private linkAbort(controller: AbortController): () => void {
    const signal = this.signal;
    if (!signal) return () => undefined;
    if (signal.aborted) {
      controller.abort();
      return () => undefined;
    }
    const onAbort = () => controller.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    return () => signal.removeEventListener('abort', onAbort);
  }

  private abortError(): CloudClientError {
    return this.signal?.aborted
      ? new CloudClientError('Cloud sync stopped.', null, 'aborted')
      : new CloudClientError('The cloud archive took too long to respond. Try again.', null, 'timeout');
  }

  private url(pathname: string): string {
    return `${this.baseUrl.replace(/\/+$/, '')}${pathname}`;
  }

  private authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Accept: 'application/json',
      Authorization: `Bearer ${this.token}`,
      'User-Agent': USER_AGENT,
      ...extra
    };
  }

  private httpError(status: number, body: unknown): CloudClientError {
    const envelope = isRecord(body) && isRecord(body.error) ? body.error : null;
    const code = envelope && typeof envelope.code === 'string' ? envelope.code : null;
    const serverMessage = envelope && typeof envelope.message === 'string' ? envelope.message.trim().slice(0, 240) : '';
    if (status === 401) {
      return new CloudClientError('That cloud API token was rejected. Check the key from the admin panel and try again.', status, code ?? 'unauthorized');
    }
    if (status === 403) {
      return new CloudClientError('The cloud archive refused that request (403).', status, code ?? 'forbidden');
    }
    if (status === 404) {
      return new CloudClientError('The cloud archive could not find that item or API endpoint.', status, code ?? 'not_found');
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

  async fetchAudioPath(
    streamPath: string,
    options: { range?: string | null; method?: 'GET' | 'HEAD' } = {}
  ): Promise<Response> {
    const pathname = streamPath.startsWith('/v1/') ? streamPath : `/v1/${streamPath.replace(/^\/+/, '')}`;
    const headers = this.authHeaders();
    delete headers.Accept;
    if (options.range) headers.Range = options.range;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const unlinkAbort = this.linkAbort(controller);
    try {
      return await this.fetchImpl(this.url(pathname), {
        method: options.method ?? 'GET',
        headers,
        signal: controller.signal
      });
    } catch {
      if (controller.signal.aborted) throw this.abortError();
      throw new CloudClientError("Couldn't reach the cloud archive. Check your connection and try again.");
    } finally {
      clearTimeout(timer);
      unlinkAbort();
    }
  }

  async fetchAudio(
    trackId: string,
    options: { range?: string | null; method?: 'GET' | 'HEAD' } = {}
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
}
