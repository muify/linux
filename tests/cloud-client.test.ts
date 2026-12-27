import { describe, expect, it } from 'vitest';
import { CloudClient, CloudClientError } from '../src/main/cloud-client';
import { cleanCloudToken, defaultCloudState, normalizeCloudBaseUrl, sanitizeCloudState } from '../src/shared/cloud';

const BASE = 'https://muify.example.test';
const TOKEN = 'mfy_test_secret_token_1234567890';

function statsJson() {
  return {
    updatedAt: 123,
    artists: { total: 5, followed: 1, saved: 2, metadataDone: 3, metadataPending: 2, metadataError: 0, verified: 1, autoVerified: 2, needsReview: 1, unverified: 1 },
    albums: { total: 10 },
    tracks: { total: 100, withAudio: 20, queued: 30, downloading: 1, failed: 2, needsSource: 4, noAudio: 43 },
    audio: { bytes: 2048 },
    archive: { completionPercent: 20, metadataPercent: 60 },
    jobs: { queued: 30, running: 1, done: 20, failed: 2, needsSource: 4 }
  };
}

describe('cloud state helpers', () => {
  it('normalizes base URLs and rejects unsafe values', () => {
    expect(normalizeCloudBaseUrl('https://muify.45-135-242-168.nip.io/')).toBe('https://muify.45-135-242-168.nip.io');
    expect(normalizeCloudBaseUrl('  https://host.example/cloud/  ')).toBe('https://host.example/cloud');
    expect(normalizeCloudBaseUrl('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787');
    expect(normalizeCloudBaseUrl('ftp://example.com')).toBeNull();
    expect(normalizeCloudBaseUrl('https://user:pass@example.com')).toBeNull();
    expect(normalizeCloudBaseUrl('https://example.com/?x=1')).toBeNull();
    expect(normalizeCloudBaseUrl('https://example.com/#hash')).toBeNull();
    expect(normalizeCloudBaseUrl('')).toBeNull();
    expect(normalizeCloudBaseUrl('not a url')).toBeNull();
  });

  it('cleans API tokens', () => {
    expect(cleanCloudToken('  mfy_abc-123  ')).toBe('mfy_abc-123');
    expect(cleanCloudToken('')).toBeNull();
    expect(cleanCloudToken('has space')).toBeNull();
    expect(cleanCloudToken('line\nbreak')).toBeNull();
    expect(cleanCloudToken('x'.repeat(513))).toBeNull();
  });

  it('round-trips persisted state and rejects corrupt files', () => {
    const initial = defaultCloudState();
    expect(initial).toMatchObject({
      enabled: false,
      token: '',
      useForDownloads: true,
      includeUnavailableTracks: false,
      baseUrl: ''
    });
    const state = {
      ...initial,
      enabled: true,
      token: TOKEN,
      useForDownloads: true,
      includeUnavailableTracks: true,
      lastSyncAt: 999,
      lastSummary: 'ok',
      lastError: '',
      stats: statsJson()
    };
    expect(sanitizeCloudState(state)).toEqual(state);
    expect(sanitizeCloudState({ ...state, baseUrl: 'https://Cloud.Example.test/' })).toMatchObject({ baseUrl: 'https://cloud.example.test' });
    const legacy = { ...state } as Record<string, unknown>;
    delete legacy.includeUnavailableTracks;
    expect(sanitizeCloudState(legacy)).toMatchObject({ includeUnavailableTracks: false });
    expect(sanitizeCloudState({ ...state, includeUnavailableTracks: 'yes' })).toMatchObject({ includeUnavailableTracks: false });
    expect(sanitizeCloudState({ ...state, version: 2 })).toBeNull();
    expect(sanitizeCloudState({ ...state, baseUrl: 'ftp://bad' })).toBeNull();
    expect(sanitizeCloudState('nope')).toBeNull();
  });
});

describe('CloudClient', () => {
  it('fetches and sanitizes archive statistics with bearer auth', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify(statsJson()), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    const client = new CloudClient(BASE, TOKEN, fakeFetch);
    const stats = await client.getStats();
    expect(stats.artists.total).toBe(5);
    expect(stats.tracks.withAudio).toBe(20);
    expect(calls[0].url).toBe(`${BASE}/v1/stats`);
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('paginates archive manifests with since, limit and cursor', async () => {
    const urls: string[] = [];
    const fakeFetch = (async (url: string | URL | Request) => {
      const href = String(url);
      urls.push(href);
      if (!href.includes('cursor=')) {
        return new Response(JSON.stringify({ items: [{ _id: 'ar-1', name: 'One' }], nextCursor: 'abc/123', serverTime: 555 }), { status: 200 });
      }
      return new Response(JSON.stringify({ items: [{ _id: 'ar-2', name: 'Two' }], nextCursor: null, serverTime: 556 }), { status: 200 });
    }) as typeof fetch;
    const client = new CloudClient(BASE, TOKEN, fakeFetch);
    const progress: Array<[number, number]> = [];
    const page = await client.fetchManifest('artists', 123, (fetched, pages) => progress.push([fetched, pages]));
    expect(page.items.map((item) => item._id)).toEqual(['ar-1', 'ar-2']);
    expect(page.pages).toBe(2);
    expect(page.serverTime).toBe(556);
    expect(progress).toEqual([
      [1, 1],
      [2, 2]
    ]);
    expect(urls[0]).toBe(`${BASE}/v1/archive/artists?since=123&limit=500`);
    expect(urls[1]).toContain('cursor=abc%2F123');
    expect(urls[1]).toContain('since=123');
  });

  it('discards filtered manifest items while paging but reports scanned progress', async () => {
    const fakeFetch = (async (url: string | URL | Request) => {
      const href = String(url);
      if (!href.includes('cursor=')) {
        return new Response(
          JSON.stringify({
            items: [
              { _id: 'keep-1', keep: true },
              { _id: 'drop-1', keep: false }
            ],
            nextCursor: 'next-page',
            serverTime: 555
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          items: [
            { _id: 'drop-2', keep: false },
            { _id: 'keep-2', keep: true }
          ],
          nextCursor: null,
          serverTime: 556
        }),
        { status: 200 }
      );
    }) as typeof fetch;
    const client = new CloudClient(BASE, TOKEN, fakeFetch);
    const progress: Array<[number, number]> = [];
    const page = await client.fetchManifest<{ _id?: string; keep?: boolean }>(
      'tracks',
      0,
      (fetched, pages) => progress.push([fetched, pages]),
      { keep: (item) => item.keep === true }
    );
    expect(page.items.map((item) => item._id)).toEqual(['keep-1', 'keep-2']);
    expect(progress).toEqual([
      [2, 1],
      [4, 2]
    ]);
    expect(page.pages).toBe(2);
    expect(page.serverTime).toBe(556);
  });

  it('maps auth, server and network errors to safe friendly messages', async () => {
    const unauthorizedFetch = (async () =>
      new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'Missing or invalid bearer token' } }), { status: 401 })) as typeof fetch;
    const unauthorized = new CloudClient(BASE, TOKEN, unauthorizedFetch);
    await expect(unauthorized.getStats()).rejects.toMatchObject({ status: 401 });
    try {
      await unauthorized.getStats();
    } catch (error) {
      expect(error).toBeInstanceOf(CloudClientError);
      expect((error as Error).message).toMatch(/token/i);
      expect((error as Error).message).not.toContain(TOKEN);
    }
    const serverFetch = (async () => new Response('oops', { status: 503 })) as typeof fetch;
    await expect(new CloudClient(BASE, TOKEN, serverFetch).getStats()).rejects.toThrow(/server error/i);
    const networkFetch = (async () => {
      throw new TypeError(`fetch failed for https://x/bot${TOKEN}`);
    }) as typeof fetch;
    try {
      await new CloudClient(BASE, TOKEN, networkFetch).getStats();
    } catch (error) {
      expect((error as Error).message).toMatch(/couldn.t reach/i);
      expect((error as Error).message).not.toContain(TOKEN);
    }
    const badJsonFetch = (async () => new Response('<html>not json</html>', { status: 200 })) as typeof fetch;
    await expect(new CloudClient(BASE, TOKEN, badJsonFetch).getStats()).rejects.toThrow(/unexpected|invalid/i);
  });

  it('streams audio with bearer auth and an optional Range header', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      seenInit = init;
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 206,
        headers: { 'Content-Type': 'audio/mpeg', 'Content-Range': 'bytes 0-2/100' }
      });
    }) as typeof fetch;
    const client = new CloudClient(BASE, TOKEN, fakeFetch);
    const response = await client.fetchAudio('tr-abc', { range: 'bytes=0-2' });
    expect(response.status).toBe(206);
    expect(seenUrl).toBe(`${BASE}/v1/tracks/tr-abc/audio`);
    const headers = seenInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(headers.Range).toBe('bytes=0-2');
  });

  it('posts cloud download requests as JSON', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      seenInit = init;
      return new Response(JSON.stringify({ requestId: 'req-1', kind: 'track', queued: 1, alreadyQueued: 0, alreadyAvailable: 0 }), { status: 200 });
    }) as typeof fetch;
    const client = new CloudClient(BASE, TOKEN, fakeFetch);
    const result = await client.requestDownload({ kind: 'track', artist: 'Band', album: 'Album', title: 'Song', trackId: 'tr-1' });
    expect(result.requestId).toBe('req-1');
    expect(seenUrl).toBe(`${BASE}/v1/requests`);
    expect(seenInit?.method).toBe('POST');
    expect(JSON.parse(String(seenInit?.body))).toEqual({ kind: 'track', artist: 'Band', album: 'Album', title: 'Song', trackId: 'tr-1' });
    const headers = seenInit?.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });
});
