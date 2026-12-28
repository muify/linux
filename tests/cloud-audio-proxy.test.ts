import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { handleCloudAudioRequest } from '../src/main/cloud-audio-proxy';
import type { CloudAudioProxyDeps } from '../src/main/cloud-audio-proxy';
import { StreamCache } from '../src/main/stream-cache';
import { parseByteRange } from '../src/shared/range';
import type { CloudTrackLink, Track } from '../src/shared/types';
import { makeTempDir, makeTrack } from './helpers';

const AUDIO_URL = 'https://muify.local/audio/t_00000000000000aa';
const CONTENT = Buffer.from(Array.from({ length: 1000 }, (_, index) => index % 251));
const tempDirs: string[] = [];

interface OpenCall {
  method: 'GET' | 'HEAD';
  range?: string | null;
}

function makeCloudTrack(overrides: Partial<CloudTrackLink> = {}): Track {
  return makeTrack({
    id: 't_00000000000000aa',
    path: '',
    title: 'Cloud Song',
    cloud: {
      trackId: 'tr-1',
      artistId: null,
      albumId: null,
      streamPath: '/v1/tracks/tr-1/audio',
      audioAvailable: true,
      audioStatus: 'available',
      sha256: 'sha-1',
      sizeBytes: CONTENT.length,
      downloadedAt: 1700000000000,
      contentType: 'audio/mpeg',
      provider: null,
      license: null,
      sourceUrl: null,
      updatedAt: 1,
      ...overrides
    }
  });
}

async function createCache(options: { maxBytes?: number; now?: () => number } = {}): Promise<{
  cache: StreamCache;
  dir: string;
}> {
  const dir = makeTempDir('muify-proxy-cache-');
  tempDirs.push(dir);
  const cache = new StreamCache({ dir, ...options });
  await cache.init();
  return { cache, dir };
}

function makeUpstream(content: Buffer = CONTENT): {
  openCloudAudio: CloudAudioProxyDeps['openCloudAudio'];
  calls: OpenCall[];
} {
  const calls: OpenCall[] = [];
  const openCloudAudio = async (_track: Track, opts: OpenCall): Promise<Response | null> => {
    calls.push({ method: opts.method, range: opts.range });
    const total = content.length;
    const parsed = parseByteRange(opts.range ?? null, total);
    const baseHeaders = { 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes' };
    if (parsed === null) {
      const headers = { ...baseHeaders, 'Content-Length': String(total) };
      if (opts.method === 'HEAD') return new Response(null, { status: 200, headers });
      return new Response(new Uint8Array(content), { status: 200, headers });
    }
    if (parsed === 'unsatisfiable') {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
    }
    const slice = new Uint8Array(content.subarray(parsed.start, parsed.end + 1));
    const headers = {
      ...baseHeaders,
      'Content-Range': `bytes ${parsed.start}-${parsed.end}/${total}`,
      'Content-Length': String(slice.length)
    };
    if (opts.method === 'HEAD') return new Response(null, { status: 206, headers });
    return new Response(slice, { status: 206, headers });
  };
  return { openCloudAudio, calls };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('handleCloudAudioRequest', () => {
  it('streams a full GET, self-caches it, and serves the second GET with zero upstream calls', async () => {
    const { cache } = await createCache();
    const { openCloudAudio, calls } = makeUpstream();
    const track = makeCloudTrack();

    const first = await handleCloudAudioRequest(new Request(AUDIO_URL), track, { openCloudAudio, cache });
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toBe('audio/mpeg');
    expect(first.headers.get('accept-ranges')).toBe('bytes');
    expect(first.headers.get('content-length')).toBe('1000');
    expect(first.headers.get('content-range')).toBeNull();
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(first.headers.get('access-control-allow-origin')).toBe('*');
    expect(Buffer.from(await first.arrayBuffer())).toEqual(CONTENT);
    expect(calls).toEqual([{ method: 'GET', range: 'bytes=0-999' }]);

    const key = StreamCache.keyFor(track.cloud!)!;
    const entry = await cache.load(key);
    expect(entry).not.toBeNull();
    expect(entry!.intervals).toEqual([{ start: 0, end: 999 }]);
    expect(entry!.bytes).toBe(1000);
    expect(entry!.contentType).toBe('audio/mpeg');
    expect(entry!.trackId).toBe('tr-1');
    expect(entry!.revision).toBe('sha-1');
    expect(await cache.status()).toMatchObject({ bytes: 1000, entries: 1 });

    const second = await handleCloudAudioRequest(new Request(AUDIO_URL), track, { openCloudAudio, cache });
    expect(second.status).toBe(200);
    expect(second.headers.get('content-length')).toBe('1000');
    expect(second.headers.get('content-range')).toBeNull();
    expect(Buffer.from(await second.arrayBuffer())).toEqual(CONTENT);
    expect(calls).toHaveLength(1);
  });

  it('serves a Range seek to the middle from cache and fetches only the missing range', async () => {
    const { cache } = await createCache();
    const { openCloudAudio, calls } = makeUpstream();
    const track = makeCloudTrack();

    const prefix = await handleCloudAudioRequest(
      new Request(AUDIO_URL, { headers: { Range: 'bytes=0-99' } }),
      track,
      { openCloudAudio, cache }
    );
    expect(prefix.status).toBe(206);
    expect(Buffer.from(await prefix.arrayBuffer())).toEqual(CONTENT.subarray(0, 100));
    expect(calls).toEqual([{ method: 'GET', range: 'bytes=0-99' }]);
    calls.length = 0;

    const seek = await handleCloudAudioRequest(
      new Request(AUDIO_URL, { headers: { Range: 'bytes=50-199' } }),
      track,
      { openCloudAudio, cache }
    );
    expect(seek.status).toBe(206);
    expect(seek.headers.get('content-range')).toBe('bytes 50-199/1000');
    expect(seek.headers.get('content-length')).toBe('150');
    expect(Buffer.from(await seek.arrayBuffer())).toEqual(CONTENT.subarray(50, 200));
    expect(calls).toEqual([{ method: 'GET', range: 'bytes=100-199' }]);
    expect((await cache.load(StreamCache.keyFor(track.cloud!)!))!.intervals).toEqual([{ start: 0, end: 199 }]);
  });

  it('fetches a fresh range from upstream on an empty cache and caches just that range', async () => {
    const { cache } = await createCache();
    const { openCloudAudio, calls } = makeUpstream();
    const track = makeCloudTrack();

    const middle = await handleCloudAudioRequest(
      new Request(AUDIO_URL, { headers: { Range: 'bytes=400-499' } }),
      track,
      { openCloudAudio, cache }
    );
    expect(middle.status).toBe(206);
    expect(middle.headers.get('content-range')).toBe('bytes 400-499/1000');
    expect(middle.headers.get('content-length')).toBe('100');
    expect(Buffer.from(await middle.arrayBuffer())).toEqual(CONTENT.subarray(400, 500));
    expect(calls).toEqual([{ method: 'GET', range: 'bytes=400-499' }]);
    const entry = await cache.load(StreamCache.keyFor(track.cloud!)!);
    expect(entry!.intervals).toEqual([{ start: 400, end: 499 }]);
    expect(entry!.bytes).toBe(100);
  });

  it('interleaves cached and missing segments in order for a span with a cached middle', async () => {
    const { cache } = await createCache();
    const track = makeCloudTrack();
    const key = StreamCache.keyFor(track.cloud!)!;
    const writer = await cache.createWriter(key, {
      trackId: 'tr-1',
      revision: 'sha-1',
      totalSize: 1000,
      contentType: 'audio/mpeg'
    });
    await writer.writeAt(400, new Uint8Array(CONTENT.subarray(400, 500)));
    await writer.addInterval(400, 499);
    await writer.close();

    const { openCloudAudio, calls } = makeUpstream();
    const response = await handleCloudAudioRequest(
      new Request(AUDIO_URL, { headers: { Range: 'bytes=300-599' } }),
      track,
      { openCloudAudio, cache }
    );
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 300-599/1000');
    expect(response.headers.get('content-length')).toBe('300');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(CONTENT.subarray(300, 600));
    expect(calls).toEqual([
      { method: 'GET', range: 'bytes=300-399' },
      { method: 'GET', range: 'bytes=500-599' }
    ]);
    const entry = await cache.load(key);
    expect(entry!.intervals).toEqual([{ start: 300, end: 599 }]);
    expect(entry!.bytes).toBe(300);
  });

  it('serves a fully cached range offline with zero upstream calls and updates lastAccess', async () => {
    let clock = 1000;
    const { cache } = await createCache({ now: () => clock });
    const { openCloudAudio, calls } = makeUpstream();
    const track = makeCloudTrack();
    const key = StreamCache.keyFor(track.cloud!)!;

    const first = await handleCloudAudioRequest(new Request(AUDIO_URL), track, { openCloudAudio, cache });
    await first.arrayBuffer();
    expect((await cache.load(key))!.lastAccess).toBe(1000);
    clock = 2000;

    const second = await handleCloudAudioRequest(
      new Request(AUDIO_URL, { headers: { Range: 'bytes=100-199' } }),
      track,
      { openCloudAudio, cache }
    );
    expect(second.status).toBe(206);
    expect(second.headers.get('content-range')).toBe('bytes 100-199/1000');
    expect(Buffer.from(await second.arrayBuffer())).toEqual(CONTENT.subarray(100, 200));
    expect(calls).toHaveLength(1);
    expect((await cache.load(key))!.lastAccess).toBe(2000);
  });

  it('handles suffix and open-ended ranges', async () => {
    const suffixCache = await createCache();
    const suffixUpstream = makeUpstream();
    const track = makeCloudTrack();
    const suffix = await handleCloudAudioRequest(
      new Request(AUDIO_URL, { headers: { Range: 'bytes=-100' } }),
      track,
      { openCloudAudio: suffixUpstream.openCloudAudio, cache: suffixCache.cache }
    );
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get('content-range')).toBe('bytes 900-999/1000');
    expect(suffix.headers.get('content-length')).toBe('100');
    expect(Buffer.from(await suffix.arrayBuffer())).toEqual(CONTENT.subarray(900));
    expect(suffixUpstream.calls).toEqual([{ method: 'GET', range: 'bytes=900-999' }]);
    expect((await suffixCache.cache.load(StreamCache.keyFor(track.cloud!)!))!.intervals).toEqual([
      { start: 900, end: 999 }
    ]);

    const openCache = await createCache();
    const openUpstream = makeUpstream();
    const open = await handleCloudAudioRequest(
      new Request(AUDIO_URL, { headers: { Range: 'bytes=500-' } }),
      track,
      { openCloudAudio: openUpstream.openCloudAudio, cache: openCache.cache }
    );
    expect(open.status).toBe(206);
    expect(open.headers.get('content-range')).toBe('bytes 500-999/1000');
    expect(Buffer.from(await open.arrayBuffer())).toEqual(CONTENT.subarray(500));
    expect(openUpstream.calls).toEqual([{ method: 'GET', range: 'bytes=500-999' }]);
  });

  it('returns 416 with Content-Range for unsatisfiable ranges without calling upstream', async () => {
    const { cache } = await createCache();
    const { openCloudAudio, calls } = makeUpstream();
    const track = makeCloudTrack();

    for (const range of ['bytes=2000-3000', 'bytes=500-400', 'bytes=1000-']) {
      const response = await handleCloudAudioRequest(
        new Request(AUDIO_URL, { headers: { Range: range } }),
        track,
        { openCloudAudio, cache }
      );
      expect(response.status).toBe(416);
      expect(response.headers.get('content-range')).toBe('bytes */1000');
      expect(response.headers.get('accept-ranges')).toBe('bytes');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.arrayBuffer()).toHaveProperty('byteLength', 0);
    }
    expect(calls).toEqual([]);
    expect(await cache.status()).toMatchObject({ bytes: 0, entries: 0 });
  });

  it('caches only the received prefix when the client cancels mid-stream and resumes from there', async () => {
    const { cache } = await createCache();
    const track = makeCloudTrack();
    const key = StreamCache.keyFor(track.cloud!)!;
    const prefix = new Uint8Array(CONTENT.subarray(0, 256));
    let upstreamCancelled = false;
    const abortCalls: OpenCall[] = [];
    const openCloudAudio = async (_track: Track, opts: OpenCall): Promise<Response | null> => {
      abortCalls.push({ method: opts.method, range: opts.range });
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(prefix);
        },
        cancel() {
          upstreamCancelled = true;
        }
      });
      return new Response(stream, {
        status: 206,
        headers: {
          'Content-Type': 'audio/mpeg',
          'Content-Range': `bytes 0-${CONTENT.length - 1}/${CONTENT.length}`,
          'Content-Length': String(CONTENT.length)
        }
      });
    };

    const response = await handleCloudAudioRequest(new Request(AUDIO_URL), track, { openCloudAudio, cache });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(Buffer.from(first.value!)).toEqual(Buffer.from(prefix));
    await reader.cancel('stop');

    expect(upstreamCancelled).toBe(true);
    const entry = await cache.load(key);
    expect(entry).not.toBeNull();
    expect(entry!.intervals).toEqual([{ start: 0, end: 255 }]);
    expect(entry!.bytes).toBe(256);

    const followUp = makeUpstream();
    const second = await handleCloudAudioRequest(new Request(AUDIO_URL), track, {
      openCloudAudio: followUp.openCloudAudio,
      cache
    });
    expect(Buffer.from(await second.arrayBuffer())).toEqual(CONTENT);
    expect(followUp.calls).toEqual([{ method: 'GET', range: 'bytes=256-999' }]);
    expect((await cache.load(key))!.intervals).toEqual([{ start: 0, end: 999 }]);
  });

  it('cleans up, persists the prefix and releases the key lock when request.signal aborts mid-stream', async () => {
    const { cache } = await createCache();
    const track = makeCloudTrack();
    const key = StreamCache.keyFor(track.cloud!)!;
    const prefix = new Uint8Array(CONTENT.subarray(0, 256));
    let upstreamCancelled = false;
    const firstCalls: OpenCall[] = [];
    const normal = makeUpstream();
    const openCloudAudio: CloudAudioProxyDeps['openCloudAudio'] = async (_track, opts) => {
      if (opts.method === 'GET' && opts.range === 'bytes=0-999') {
        firstCalls.push({ method: opts.method, range: opts.range });
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(prefix);
          },
          cancel() {
            upstreamCancelled = true;
          }
        });
        return new Response(stream, {
          status: 206,
          headers: {
            'Content-Type': 'audio/mpeg',
            'Content-Range': `bytes 0-${CONTENT.length - 1}/${CONTENT.length}`,
            'Content-Length': String(CONTENT.length)
          }
        });
      }
      return await normal.openCloudAudio(_track, opts);
    };

    const abortController = new AbortController();
    const request = new Request(AUDIO_URL, { signal: abortController.signal });
    const response = await handleCloudAudioRequest(request, track, { openCloudAudio, cache });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(Buffer.from(first.value!)).toEqual(Buffer.from(prefix));

    abortController.abort();
    await expect(reader.read()).rejects.toBeTruthy();

    expect(firstCalls).toEqual([{ method: 'GET', range: 'bytes=0-999' }]);
    expect(upstreamCancelled).toBe(true);
    const entry = await cache.load(key);
    expect(entry).not.toBeNull();
    expect(entry!.intervals).toEqual([{ start: 0, end: 255 }]);
    expect(entry!.bytes).toBe(256);

    // A subsequent request must not hang: the per-key lock was released.
    const second = await handleCloudAudioRequest(new Request(AUDIO_URL), track, { openCloudAudio, cache });
    expect(second.status).toBe(200);
    expect(Buffer.from(await second.arrayBuffer())).toEqual(CONTENT);
    expect(normal.calls).toEqual([{ method: 'GET', range: 'bytes=256-999' }]);
    expect((await cache.load(key))!.intervals).toEqual([{ start: 0, end: 999 }]);
  });

  it('aborts an in-flight upstream header fetch and releases the key lock when the request aborts', async () => {
    const { cache } = await createCache();
    const track = makeCloudTrack();
    let firstSignalAborted = false;
    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    let hangCalls = 0;
    const normal = makeUpstream();
    const openCloudAudio: CloudAudioProxyDeps['openCloudAudio'] = async (target, opts) => {
      if (hangCalls === 0) {
        hangCalls += 1;
        resolveStarted();
        return await new Promise<Response>((_resolve, reject) => {
          const signal = opts.signal ?? null;
          if (signal?.aborted) {
            firstSignalAborted = true;
            reject(new Error('aborted'));
            return;
          }
          signal?.addEventListener(
            'abort',
            () => {
              firstSignalAborted = true;
              reject(new Error('aborted'));
            },
            { once: true }
          );
        });
      }
      return await normal.openCloudAudio(target, opts);
    };

    const controller = new AbortController();
    const request = new Request(AUDIO_URL, { signal: controller.signal });
    const responsePromise = handleCloudAudioRequest(request, track, { openCloudAudio, cache });
    await started;
    controller.abort();
    const timeout = new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('timed out')), 1000));
    const response = await Promise.race([responsePromise, timeout]);
    expect(response.status).toBe(404);
    expect(firstSignalAborted).toBe(true);
    expect(await cache.status()).toMatchObject({ bytes: 0, entries: 0 });

    // The next request must not wait on the abandoned upstream fetch or its lock.
    const followUp = await Promise.race([
      handleCloudAudioRequest(new Request(AUDIO_URL), track, { openCloudAudio, cache }),
      timeout
    ]);
    expect(followUp.status).toBe(200);
    expect(Buffer.from(await followUp.arrayBuffer())).toEqual(CONTENT);
    expect(normal.calls).toEqual([{ method: 'GET', range: 'bytes=0-999' }]);
  });

  it('aborts an in-flight missing-segment header fetch when a stream request aborts', async () => {
    const { cache } = await createCache();
    const track = makeCloudTrack();
    const key = StreamCache.keyFor(track.cloud!)!;
    const writer = await cache.createWriter(key, {
      trackId: 'tr-1',
      revision: 'sha-1',
      totalSize: 1000,
      contentType: 'audio/mpeg'
    });
    await writer.writeAt(0, new Uint8Array(CONTENT.subarray(0, 256)));
    await writer.addInterval(0, 255);
    await writer.close();

    let hangSignalAborted = false;
    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    let hangCalls = 0;
    const normal = makeUpstream();
    const openCloudAudio: CloudAudioProxyDeps['openCloudAudio'] = async (target, opts) => {
      if (opts.range === 'bytes=256-999' && hangCalls === 0) {
        hangCalls += 1;
        resolveStarted();
        return await new Promise<Response>((_resolve, reject) => {
          const signal = opts.signal ?? null;
          const onAbort = () => {
            hangSignalAborted = true;
            reject(new Error('aborted'));
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      return await normal.openCloudAudio(target, opts);
    };

    const controller = new AbortController();
    const request = new Request(AUDIO_URL, { signal: controller.signal });
    const response = await handleCloudAudioRequest(request, track, { openCloudAudio, cache });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(Buffer.from(first.value!)).toEqual(Buffer.from(CONTENT.subarray(0, 256)));

    await started;
    controller.abort();
    const readTimeout = new Promise<never>((_resolve, reject) =>
      setTimeout(() => reject(new Error('timed out waiting for abort')), 1000)
    );
    await expect(Promise.race([reader.read(), readTimeout])).rejects.toBeTruthy();
    expect(hangSignalAborted).toBe(true);

    const timeout = new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('timed out')), 1000));
    const followUp = await Promise.race([
      handleCloudAudioRequest(new Request(AUDIO_URL), track, { openCloudAudio, cache }),
      timeout
    ]);
    expect(followUp.status).toBe(200);
    expect(Buffer.from(await followUp.arrayBuffer())).toEqual(CONTENT);
    expect(normal.calls).toEqual([{ method: 'GET', range: 'bytes=256-999' }]);
  });

  it('threads the request abort signal through cache-less passthrough requests', async () => {
    const track = makeCloudTrack();
    let parsedSignal: AbortSignal | null | undefined;
    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const openCloudAudio: CloudAudioProxyDeps['openCloudAudio'] = async (_target, opts) => {
      parsedSignal = opts.signal ?? null;
      resolveStarted();
      return await new Promise<Response>((_resolve, reject) => {
        opts.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    };
    const controller = new AbortController();
    const request = new Request(AUDIO_URL, { signal: controller.signal });
    const pending = handleCloudAudioRequest(request, track, { openCloudAudio, cache: null });
    await started;
    controller.abort();
    const timeout = new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('timed out')), 1000));
    const response = await Promise.race([pending, timeout]);
    expect(response.status).toBe(404);
    expect(parsedSignal?.aborted).toBe(true);
  });

  it('releases the key lock if the request signal is already aborted', async () => {
    const { cache } = await createCache();
    const track = makeCloudTrack();
    const { openCloudAudio, calls } = makeUpstream();
    const abortController = new AbortController();
    abortController.abort();
    const request = new Request(AUDIO_URL, { signal: abortController.signal });
    const response = await handleCloudAudioRequest(request, track, { openCloudAudio, cache });
    expect(response.status).toBe(404);
    expect(calls).toEqual([]);
    expect(await cache.status()).toMatchObject({ bytes: 0, entries: 0 });

    const followUp = await handleCloudAudioRequest(new Request(AUDIO_URL), track, { openCloudAudio, cache });
    expect(followUp.status).toBe(200);
    expect(Buffer.from(await followUp.arrayBuffer())).toEqual(CONTENT);
    expect(calls).toHaveLength(1);
  });

  it('does not cache upstream null/non-2xx errors and recovers on the next request', async () => {
    const { cache, dir } = await createCache();
    const track = makeCloudTrack();

    const failing: CloudAudioProxyDeps['openCloudAudio'] = async () => new Response('boom', { status: 500 });
    const failed = await handleCloudAudioRequest(new Request(AUDIO_URL), track, { openCloudAudio: failing, cache });
    expect(failed.status).toBe(404);
    expect(await cache.status()).toMatchObject({ bytes: 0, entries: 0 });

    const missing = await handleCloudAudioRequest(new Request(AUDIO_URL), track, {
      openCloudAudio: async () => null,
      cache
    });
    expect(missing.status).toBe(404);
    expect(await cache.status()).toMatchObject({ bytes: 0, entries: 0 });
    expect(fs.readdirSync(path.join(dir, 'entries'))).toEqual([]);

    const good = makeUpstream();
    const ok = await handleCloudAudioRequest(new Request(AUDIO_URL), track, {
      openCloudAudio: good.openCloudAudio,
      cache
    });
    expect(ok.status).toBe(200);
    expect(Buffer.from(await ok.arrayBuffer())).toEqual(CONTENT);
    expect(good.calls).toHaveLength(1);
  });

  it('passes through upstream bytes without caching when the cache is disabled', async () => {
    const { openCloudAudio, calls } = makeUpstream();
    const response = await handleCloudAudioRequest(
      new Request(AUDIO_URL, { headers: { Range: 'bytes=10-19' } }),
      makeCloudTrack(),
      { openCloudAudio, cache: null }
    );
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 10-19/1000');
    expect(response.headers.get('content-length')).toBe('10');
    expect(response.headers.get('content-type')).toBe('audio/mpeg');
    expect(response.headers.get('accept-ranges')).toBe('bytes');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(CONTENT.subarray(10, 20));
    expect(calls).toEqual([{ method: 'GET', range: 'bytes=10-19' }]);
  });

  it('passes HEAD requests straight through without touching the cache', async () => {
    const { cache } = await createCache();
    const { openCloudAudio, calls } = makeUpstream();
    const response = await handleCloudAudioRequest(
      new Request(AUDIO_URL, { method: 'HEAD', headers: { Range: 'bytes=10-19' } }),
      makeCloudTrack(),
      { openCloudAudio, cache }
    );
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 10-19/1000');
    expect(response.headers.get('content-length')).toBe('10');
    expect((await response.arrayBuffer()).byteLength).toBe(0);
    expect(calls).toEqual([{ method: 'HEAD', range: 'bytes=10-19' }]);
    expect(await cache.status()).toMatchObject({ bytes: 0, entries: 0 });
  });

  it('passes through when the cloud link has no usable size or key', async () => {
    const { cache } = await createCache();
    const { openCloudAudio, calls } = makeUpstream();
    const noSize = makeCloudTrack({ sizeBytes: 0 });
    const response = await handleCloudAudioRequest(new Request(AUDIO_URL), noSize, { openCloudAudio, cache });
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(CONTENT);
    expect(calls).toEqual([{ method: 'GET', range: null }]);
    expect(await cache.status()).toMatchObject({ entries: 0, bytes: 0 });

    const noRevision = makeCloudTrack({ sha256: null, downloadedAt: null });
    const calls2: OpenCall[] = [];
    const upstream2: CloudAudioProxyDeps['openCloudAudio'] = async (_track, opts) => {
      calls2.push({ method: opts.method, range: opts.range });
      return new Response(new Uint8Array(CONTENT), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
    };
    const revResponse = await handleCloudAudioRequest(new Request(AUDIO_URL), noRevision, {
      openCloudAudio: upstream2,
      cache
    });
    expect(revResponse.status).toBe(200);
    expect(Buffer.from(await revResponse.arrayBuffer())).toEqual(CONTENT);
    expect(calls2).toEqual([{ method: 'GET', range: null }]);
    expect(await cache.status()).toMatchObject({ entries: 0, bytes: 0 });
  });

  it('falls back to passthrough when cache setup throws', async () => {
    const logs: string[] = [];
    const brokenCache = {
      load: async (): Promise<never> => {
        throw new Error('disk offline');
      }
    } as unknown as StreamCache;
    const { openCloudAudio, calls } = makeUpstream();
    const response = await handleCloudAudioRequest(
      new Request(AUDIO_URL, { headers: { Range: 'bytes=20-29' } }),
      makeCloudTrack(),
      { openCloudAudio, cache: brokenCache, log: (message) => logs.push(message) }
    );
    expect(response.status).toBe(206);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(CONTENT.subarray(20, 30));
    expect(calls).toEqual([{ method: 'GET', range: 'bytes=20-29' }]);
    expect(logs.length).toBeGreaterThan(0);
  });

  it('falls back to upstream when a cached range can no longer be read from disk', async () => {
    const { cache, dir } = await createCache();
    const track = makeCloudTrack();
    const key = StreamCache.keyFor(track.cloud!)!;
    const writer = await cache.createWriter(key, {
      trackId: 'tr-1',
      revision: 'sha-1',
      totalSize: 1000,
      contentType: 'audio/mpeg'
    });
    await writer.writeAt(0, new Uint8Array(CONTENT.subarray(0, 100)));
    await writer.addInterval(0, 99);
    await writer.close();
    fs.unlinkSync(path.join(dir, 'entries', `${key}.data`));

    const logs: string[] = [];
    const { openCloudAudio, calls } = makeUpstream();
    const response = await handleCloudAudioRequest(new Request(AUDIO_URL), track, {
      openCloudAudio,
      cache,
      log: (message) => logs.push(message)
    });
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(CONTENT);
    expect(calls).toEqual([
      { method: 'GET', range: 'bytes=0-99' },
      { method: 'GET', range: 'bytes=100-999' }
    ]);
    expect(logs.length).toBeGreaterThan(0);
    expect((await cache.load(key))!.intervals).toEqual([{ start: 0, end: 999 }]);
  });

  it('handles upstream 200 responses that ignore Range by slicing the requested bytes', async () => {
    const { cache } = await createCache();
    const track = makeCloudTrack();
    const calls: OpenCall[] = [];
    const openCloudAudio: CloudAudioProxyDeps['openCloudAudio'] = async (_track, opts) => {
      calls.push({ method: opts.method, range: opts.range });
      return new Response(new Uint8Array(CONTENT), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': String(CONTENT.length) }
      });
    };
    const response = await handleCloudAudioRequest(
      new Request(AUDIO_URL, { headers: { Range: 'bytes=10-19' } }),
      track,
      { openCloudAudio, cache }
    );
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 10-19/1000');
    expect(response.headers.get('content-length')).toBe('10');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(CONTENT.subarray(10, 20));
    expect(calls).toEqual([{ method: 'GET', range: 'bytes=10-19' }]);
    const entry = await cache.load(StreamCache.keyFor(track.cloud!)!);
    expect(entry!.intervals).toEqual([{ start: 10, end: 19 }]);
    expect(entry!.bytes).toBe(10);
  });

  it('falls back to a mime type from the track path when the link has no contentType', async () => {
    const { cache } = await createCache();
    const { openCloudAudio } = makeUpstream();
    const track = makeCloudTrack({ contentType: null });
    track.path = '';
    const response = await handleCloudAudioRequest(new Request(AUDIO_URL), track, { openCloudAudio, cache });
    expect(response.headers.get('content-type')).toBe('audio/mpeg');
    await response.arrayBuffer();
  });
});
