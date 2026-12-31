import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { CloudClient, CloudClientError } from '../src/main/cloud-client';
import { DEFAULT_CLOUD_BASE_URL, cleanCloudToken, defaultCloudState, normalizeCloudBaseUrl, sanitizeCloudState } from '../src/shared/cloud';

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
    expect(normalizeCloudBaseUrl('https://api.muify.ir/')).toBe('https://api.muify.ir');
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
      includeUnavailableTracks: false,
      baseUrl: DEFAULT_CLOUD_BASE_URL,
      pendingStatusTrackIds: [],
      pendingOfflineDownloadIds: []
    });
    expect(initial).not.toHaveProperty('useForDownloads');
    const state = {
      ...initial,
      enabled: true,
      token: TOKEN,
      includeUnavailableTracks: true,
      lastSyncAt: 999,
      lastSummary: 'ok',
      lastError: '',
      stats: statsJson(),
      pendingStatusTrackIds: ['tr-aaaaaaaaaaaaaaaa'],
      pendingOfflineDownloadIds: ['tr-bbbbbbbbbbbbbbbb']
    };
    expect(sanitizeCloudState(state)).toEqual(state);
    expect(sanitizeCloudState({ ...state, baseUrl: 'https://Cloud.Example.test/' })).toMatchObject({ baseUrl: 'https://cloud.example.test' });
    const legacy = { ...state, useForDownloads: true } as Record<string, unknown>;
    delete legacy.includeUnavailableTracks;
    const cleanedLegacy = sanitizeCloudState(legacy)!;
    expect(cleanedLegacy).toMatchObject({ includeUnavailableTracks: false });
    expect(cleanedLegacy).not.toHaveProperty('useForDownloads');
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

const openServers: http.Server[] = [];

function startServer(handler: http.RequestListener, host = '127.0.0.1'): Promise<{ server: http.Server; url: string; port: number }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, host, () => {
      openServers.push(server);
      const address = server.address() as AddressInfo;
      resolve({ server, url: `http://${host}:${address.port}`, port: address.port });
    });
  });
}

afterEach(async () => {
  await Promise.all(
    openServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    )
  );
});

describe('CloudClient track statuses', () => {
  it('posts a batch status request and parses revision fields', async () => {
    const seen: Array<{ method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string }> = [];
    const srv = await startServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            items: [
              {
                id: 'tr-1',
                found: true,
                audioStatus: 'available',
                audioAvailable: true,
                streamUrl: '/v1/tracks/tr-1/audio',
                audioSha256: 'abc123',
                audioSizeBytes: 2048,
                audioContentType: 'audio/flac',
                audioDownloadedAt: 1700000000000,
                updatedAt: 1700000001000
              },
              { id: 'tr-2', found: false }
            ],
            serverTime: 1700000002000
          })
        );
      });
    });
    const client = new CloudClient(srv.url, TOKEN);
    const statuses = await client.fetchTrackStatuses(['tr-1', 'tr-2']);
    expect(seen).toHaveLength(1);
    expect(seen[0].method).toBe('POST');
    expect(seen[0].url).toBe('/v1/tracks/status');
    expect(seen[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(String(seen[0].headers['content-type'])).toContain('application/json');
    expect(JSON.parse(seen[0].body)).toEqual({ ids: ['tr-1', 'tr-2'] });
    expect(statuses).toEqual([
      {
        id: 'tr-1',
        found: true,
        audioStatus: 'available',
        audioAvailable: true,
        streamUrl: '/v1/tracks/tr-1/audio',
        audioSha256: 'abc123',
        audioSizeBytes: 2048,
        audioContentType: 'audio/flac',
        audioDownloadedAt: 1700000000000,
        updatedAt: 1700000001000
      },
      {
        id: 'tr-2',
        found: false,
        audioStatus: '',
        audioAvailable: false,
        streamUrl: null,
        audioSha256: null,
        audioSizeBytes: 0,
        audioContentType: null,
        audioDownloadedAt: null,
        updatedAt: 0
      }
    ]);
  });

  it('maps status endpoint 401 responses to a friendly auth error without leaking the token', async () => {
    const srv = await startServer((_req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'unauthorized', message: 'Missing or invalid bearer token' } }));
    });
    const client = new CloudClient(srv.url, TOKEN);
    await expect(client.fetchTrackStatuses(['tr-1'])).rejects.toMatchObject({ status: 401 });
    try {
      await client.fetchTrackStatuses(['tr-1']);
    } catch (error) {
      expect(error).toBeInstanceOf(CloudClientError);
      expect((error as Error).message).toMatch(/token/i);
      expect((error as Error).message).not.toContain(TOKEN);
    }
  });

  it('rejects malformed status payloads with an invalid_response error', async () => {
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items: 'not-an-array' }));
    });
    const client = new CloudClient(srv.url, TOKEN);
    await expect(client.fetchTrackStatuses(['tr-1'])).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('coerces status items, keeping found:false entries with safe defaults', async () => {
    const fakeFetch = (async () =>
      new Response(
        JSON.stringify({
          items: [
            { id: ' tr-1 ', found: true, audioStatus: 'queued', audioAvailable: false, streamUrl: null, audioSha256: '', audioSizeBytes: 'big', audioContentType: null, audioDownloadedAt: null, updatedAt: 123 },
            { id: 'tr-2', found: false },
            { id: 'tr-unsafe', found: true, audioStatus: 'available', audioAvailable: true, streamUrl: '//evil.example/steal', audioSizeBytes: 10, updatedAt: 5 },
            { found: true },
            'garbage'
          ]
        }),
        { status: 200 }
      )) as typeof fetch;
    const statuses = await new CloudClient(BASE, TOKEN, fakeFetch).fetchTrackStatuses(['tr-1']);
    expect(statuses).toHaveLength(3);
    expect(statuses[0]).toEqual({
      id: 'tr-1',
      found: true,
      audioStatus: 'queued',
      audioAvailable: false,
      streamUrl: null,
      audioSha256: null,
      audioSizeBytes: 0,
      audioContentType: null,
      audioDownloadedAt: null,
      updatedAt: 123
    });
    expect(statuses[1].found).toBe(false);
    expect(statuses[2].streamUrl).toBeNull();
  });
});

describe('CloudClient redirect-safe audio streaming', () => {
  it('follows cross-origin redirects without Authorization and preserves Range and method', async () => {
    const payload = Buffer.from('0123456789ABCDEFGHIJ');
    const bRequests: Array<{ method?: string; url?: string; headers: http.IncomingHttpHeaders }> = [];
    const serverB = await startServer((req, res) => {
      bRequests.push({ method: req.method, url: req.url, headers: req.headers });
      const match = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ''));
      if (!match) {
        res.writeHead(400);
        res.end('bad range');
        return;
      }
      const start = Number(match[1]);
      const end = Number(match[2]);
      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Type': 'audio/mpeg',
        'Content-Range': `bytes ${start}-${end}/${payload.length}`,
        'Content-Length': String(slice.length)
      });
      res.end(slice);
    }, 'localhost');
    const aRequests: Array<{ method?: string; url?: string; headers: http.IncomingHttpHeaders }> = [];
    const serverA = await startServer((req, res) => {
      aRequests.push({ method: req.method, url: req.url, headers: req.headers });
      res.writeHead(307, {
        Location: `${serverB.url}/bucket/obj?sig=abc`,
        'Cache-Control': 'no-store'
      });
      res.end();
    });
    const client = new CloudClient(serverA.url, TOKEN);
    const response = await client.fetchAudioPath('/v1/tracks/tr-xyz/audio', { range: 'bytes=10-19' });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 10-19/20');
    const body = Buffer.from(await response.arrayBuffer()).toString();
    expect(body).toBe('ABCDEFGHIJ');
    expect(aRequests).toHaveLength(1);
    expect(aRequests[0].method).toBe('GET');
    expect(aRequests[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(aRequests[0].headers.range).toBe('bytes=10-19');
    expect(bRequests).toHaveLength(1);
    expect(bRequests[0].method).toBe('GET');
    expect(bRequests[0].url).toBe('/bucket/obj?sig=abc');
    expect(bRequests[0].headers.authorization).toBeUndefined();
    expect(bRequests[0].headers.range).toBe('bytes=10-19');
  });

  it('keeps Authorization on same-origin redirects', async () => {
    const seen: Array<{ url?: string; headers: http.IncomingHttpHeaders }> = [];
    const srv = await startServer((req, res) => {
      seen.push({ url: req.url, headers: req.headers });
      if (req.url === '/v1/tracks/tr-same/audio') {
        res.writeHead(302, { Location: '/v1/tracks/tr-same/audio?hop=1' });
        res.end();
        return;
      }
      res.writeHead(206, {
        'Content-Type': 'audio/mpeg',
        'Content-Range': 'bytes 0-2/3',
        'Content-Length': '3'
      });
      res.end(Buffer.from('xyz'));
    });
    const client = new CloudClient(srv.url, TOKEN);
    const response = await client.fetchAudioPath('/v1/tracks/tr-same/audio');
    expect(response.status).toBe(206);
    expect(Buffer.from(await response.arrayBuffer()).toString()).toBe('xyz');
    expect(seen).toHaveLength(2);
    expect(seen[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen[1].url).toBe('/v1/tracks/tr-same/audio?hop=1');
    expect(seen[1].headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('errors after more than five redirects', async () => {
    let count = 0;
    const srv = await startServer((req, res) => {
      count += 1;
      res.writeHead(307, { Location: `/v1/tracks/tr-loop/audio?hop=${count}` });
      res.end();
    });
    const client = new CloudClient(srv.url, TOKEN);
    await expect(client.fetchAudioPath('/v1/tracks/tr-loop/audio')).rejects.toMatchObject({
      code: 'too_many_redirects'
    });
    expect(count).toBe(6);
  });

  it('follows stub 3xx responses manually and drops Authorization on cross-origin hops', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      calls.push({ url: href, init });
      if (calls.length === 1) {
        return new Response(null, { status: 307, headers: { Location: 'https://s3.example.test/obj?sig=1' } });
      }
      return new Response(new Uint8Array([9, 8, 7]), { status: 206 });
    }) as typeof fetch;
    const client = new CloudClient(BASE, TOKEN, fakeFetch);
    const response = await client.fetchAudioPath('/v1/tracks/tr-stub/audio', { range: 'bytes=4-6', method: 'HEAD' });
    expect(response.status).toBe(206);
    expect(calls).toHaveLength(2);
    expect(calls[0].init?.redirect).toBe('manual');
    expect(calls[0].init?.method).toBe('HEAD');
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect((calls[0].init?.headers as Record<string, string>).Range).toBe('bytes=4-6');
    expect(calls[1].url).toBe('https://s3.example.test/obj?sig=1');
    expect(calls[1].init?.redirect).toBe('manual');
    expect(calls[1].init?.method).toBe('HEAD');
    const secondHeaders = calls[1].init?.headers as Record<string, string>;
    expect(secondHeaders.Authorization).toBeUndefined();
    expect(secondHeaders.Range).toBe('bytes=4-6');
  });

  it('aborts an in-flight header fetch when a per-call signal aborts', async () => {
    let seenSignal: AbortSignal | null | undefined;
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      seenSignal = init?.signal;
      return await new Promise<Response>((_resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
          once: true
        });
      });
    }) as typeof fetch;
    const controller = new AbortController();
    const client = new CloudClient(BASE, TOKEN, fakeFetch);
    const pending = client.fetchAudioPath('/v1/tracks/tr-hang/audio', { signal: controller.signal });
    controller.abort();
    const timeout = new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('timed out')), 1000));
    await expect(Promise.race([pending, timeout])).rejects.toMatchObject({ code: 'aborted', status: null });
    expect(seenSignal?.aborted).toBe(true);

    // A per-call signal that is already aborted rejects before any response is returned.
    const already = new AbortController();
    already.abort();
    await expect(
      new CloudClient(BASE, TOKEN, fakeFetch).fetchAudioPath('/v1/tracks/tr-hang/audio', { signal: already.signal })
    ).rejects.toMatchObject({ code: 'aborted', status: null });
  });

  it('aborts an in-flight streaming body when the caller signal aborts', async () => {
    const srv = await startServer((_req, res) => {
      res.writeHead(206, {
        'Content-Type': 'audio/mpeg',
        'Content-Range': 'bytes 0-199/200'
      });
      res.write(Buffer.from('abc'));
      // Keep the response body open; abort must cancel it.
    });
    const controller = new AbortController();
    const client = new CloudClient(srv.url, TOKEN, fetch, controller.signal);
    const response = await client.fetchAudioPath('/v1/tracks/tr-slow/audio');
    expect(response.status).toBe(206);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(Buffer.from(first.value!).toString()).toContain('abc');
    controller.abort();
    const outcome = await Promise.race([
      reader.read().then(
        (chunk) => (chunk.done ? 'closed' : 'read'),
        () => 'rejected'
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve('still-open'), 1000))
    ]);
    expect(outcome === 'rejected' || outcome === 'closed').toBe(true);
  });
});


describe('CloudClient cloud search and artist import', () => {
  it('searches the cloud archive and sanitizes every result list', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> });
      return new Response(
        JSON.stringify({
          query: 'taylor swift',
          artists: [
            {
              id: 'ar-57a1b6092b97905d',
              name: 'Taylor Swift',
              imageUrl: 'https://cdn.example/artist.jpg',
              bio: 'Singer-songwriter',
              albumCount: 110,
              trackCount: 577
            },
            { id: 'bad id', name: 'Rejected' },
            { id: 'ar-2', name: '' }
          ],
          albums: [
            {
              id: 'al-1',
              artistId: 'ar-57a1b6092b97905d',
              artistName: 'Taylor Swift',
              title: '1989',
              year: 2014,
              albumType: 'album',
              coverUrl: 'https://cdn.example/cover.jpg',
              trackCount: 19,
              genres: ['pop', 'pop']
            },
            { id: 'al-2', title: '' }
          ],
          tracks: [
            {
              id: 'tr-1',
              artistId: 'ar-57a1b6092b97905d',
              albumId: 'al-1',
              albumTitle: '1989',
              title: 'Blank Space',
              artists: ['Taylor Swift'],
              durationMs: 231000
            },
            { id: 'bad id', title: 'Rejected track' }
          ]
        }),
        { status: 200 }
      );
    }) as typeof fetch;
    const client = new CloudClient(BASE, TOKEN, fakeFetch);
    const results = await client.search('  taylor swift  ', 5);
    expect(results.query).toBe('taylor swift');
    expect(results.artists).toEqual([
      {
        id: 'ar-57a1b6092b97905d',
        name: 'Taylor Swift',
        imageUrl: 'https://cdn.example/artist.jpg',
        bio: 'Singer-songwriter',
        albumCount: 110,
        trackCount: 577,
        inArchive: true
      }
    ]);
    expect(results.albums).toEqual([
      {
        id: 'al-1',
        artistId: 'ar-57a1b6092b97905d',
        artistName: 'Taylor Swift',
        title: '1989',
        year: 2014,
        albumType: 'album',
        coverUrl: 'https://cdn.example/cover.jpg',
        trackCount: 19,
        genres: ['pop'],
        inArchive: true
      }
    ]);
    expect(results.tracks).toEqual([
      {
        id: 'tr-1',
        artistId: 'ar-57a1b6092b97905d',
        albumId: 'al-1',
        albumTitle: '1989',
        title: 'Blank Space',
        artists: ['Taylor Swift'],
        durationMs: 231000,
        coverUrl: null,
        audioAvailable: false,
        inArchive: true
      }
    ]);
    expect(results.tracks[0].artistId).toBe('ar-57a1b6092b97905d');
    expect(calls[0].url).toBe(`${BASE}/v1/search?q=taylor+swift&type=all&limit=5`);
    expect(calls[0].headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('omits Authorization header on anonymous public search', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> });
      return new Response(JSON.stringify({ query: 'pink', artists: [], albums: [], tracks: [] }), { status: 200 });
    }) as typeof fetch;
    const client = new CloudClient(BASE, '', fakeFetch);
    await client.search('  pink   floyd  ');
    expect(calls[0].url).toBe(`${BASE}/v1/search?q=pink+floyd&type=all&limit=10`);
    expect(calls[0].headers.Authorization).toBeUndefined();
  });

  it('fetches artist details and paginates artist tracks', async () => {
    const track = (index: number) => ({
      id: `tr-${String(index).padStart(16, '0')}`,
      artistId: 'ar-1111111111111111',
      albumId: 'al-2222222222222222',
      albumTitle: 'Album',
      title: `Song ${index}`,
      artists: ['Artist'],
      durationMs: 180000
    });
    const urls: string[] = [];
    const fakeFetch = (async (url: string | URL | Request) => {
      const href = String(url);
      urls.push(href);
      if (href.endsWith('/v1/artists/ar-1111111111111111')) {
        return new Response(
          JSON.stringify({
            artist: { id: 'ar-1111111111111111', name: 'Artist', genres: ['rock'] },
            albums: [{ id: 'al-2222222222222222', title: 'Album', year: 2020 }],
            stats: {}
          }),
          { status: 200 }
        );
      }
      if (href.includes('/v1/artists/ar-1111111111111111/tracks')) {
        const offset = Number(new URL(href, BASE).searchParams.get('offset') ?? '0');
        const items = offset === 0 ? Array.from({ length: 500 }, (_, i) => track(i)) : [track(500)];
        return new Response(JSON.stringify({ items, total: 501 }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;
    const client = new CloudClient(BASE, TOKEN, fakeFetch);
    const detail = await client.fetchArtistDetail('ar-1111111111111111');
    expect(detail.artist.name).toBe('Artist');
    expect(detail.albums).toHaveLength(1);
    const tracks = await client.fetchArtistTracks('ar-1111111111111111');
    expect(tracks).toHaveLength(501);
    expect(tracks[500].id).toBe('tr-0000000000000500');
    expect(urls[1]).toContain('/v1/artists/ar-1111111111111111/tracks?limit=500&offset=0');
    expect(urls[2]).toContain('/v1/artists/ar-1111111111111111/tracks?limit=500&offset=500');
  });

  it('rejects malformed artist detail responses', async () => {
    const fakeFetch = (async () => new Response(JSON.stringify({ artist: {} }), { status: 200 })) as typeof fetch;
    const client = new CloudClient(BASE, TOKEN, fakeFetch);
    await expect(client.fetchArtistDetail('ar-1')).rejects.toMatchObject({ code: 'invalid_response' });
    await expect(client.fetchArtistDetail('')).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('calls POST /v1/search/discover and falls back to /v1/import/spotify on 404', async () => {
    const calls: string[] = [];
    const okFetch = (async (url: string | URL | Request) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ queued: 1, artistIds: ['ar-1'] }), { status: 200 });
    }) as typeof fetch;
    const okClient = new CloudClient(BASE, TOKEN, okFetch);
    expect(await okClient.discoverArtists(['Opeth'])).toBe(true);
    expect(calls).toEqual([`${BASE}/v1/search/discover`]);

    const fallbackCalls: string[] = [];
    const oldFetch = (async (url: string | URL | Request) => {
      const href = String(url);
      fallbackCalls.push(href);
      if (href.endsWith('/v1/search/discover')) {
        return new Response(JSON.stringify({ error: { code: 'not_found', message: 'no' } }), { status: 404 });
      }
      return new Response(JSON.stringify({ created: 1, updated: 0, total: 1 }), { status: 200 });
    }) as typeof fetch;
    const oldClient = new CloudClient(BASE, TOKEN, oldFetch);
    expect(await oldClient.discoverArtists(['Opeth'])).toBe(true);
    expect(fallbackCalls).toEqual([`${BASE}/v1/search/discover`, `${BASE}/v1/import/spotify`]);
  });
});
