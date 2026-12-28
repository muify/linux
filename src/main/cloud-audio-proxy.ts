import { contentRangeHeader, mergeRanges, parseByteRange, subtractRanges } from '../shared/range';
import type { ByteRange } from '../shared/range';
import type { Track } from '../shared/types';
import { cloudRevisionFor, StreamCache } from './stream-cache';
import type { StreamCacheWriter } from './stream-cache';

export interface CloudAudioProxyDeps {
  openCloudAudio: (
    track: Track,
    opts: { method: 'GET' | 'HEAD'; range?: string | null; signal?: AbortSignal | null }
  ) => Promise<Response | null>;
  cache: StreamCache | null;
  log?: (message: string) => void;
}

interface PlannedSegment {
  kind: 'cached' | 'missing';
  start: number;
  end: number;
  prefetched?: Response;
}

interface ActiveCached {
  kind: 'cached';
  start: number;
  end: number;
  pos: number;
  stream: NodeJS.ReadableStream & { destroy?: () => void };
  iterator: AsyncIterator<Uint8Array>;
}

interface ActiveMissing {
  kind: 'missing';
  start: number;
  end: number;
  pos: number;
  lastProcessed: number;
  reader: ReadableStreamDefaultReader<Uint8Array> | null;
  skip: number;
  remaining: number;
  committed: boolean;
}

const MEDIA_CORS_HEADERS: ReadonlyArray<[string, string]> = [
  ['Access-Control-Allow-Origin', '*'],
  ['Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS'],
  ['Access-Control-Allow-Headers', 'Range'],
  ['Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges, Content-Type']
];

const keyLocks = new Map<string, Promise<void>>();

async function acquireKeyLock(key: string): Promise<() => void> {
  const previous = keyLocks.get(key) ?? Promise.resolve();
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const tail = previous.then(() => gate);
  keyLocks.set(key, tail);
  await previous;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseGate();
    if (keyLocks.get(key) === tail) keyLocks.delete(key);
  };
}

function mediaCorsHeaders(base: HeadersInit = {}): Headers {
  const headers = new Headers(base);
  for (const [name, value] of MEDIA_CORS_HEADERS) headers.set(name, value);
  return headers;
}

function notFound(): Response {
  return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
}

function mimeForAudioPath(filePath: string): string {
  const extension = filePath.includes('.') ? filePath.slice(filePath.lastIndexOf('.')).toLowerCase() : '';
  switch (extension) {
    case '.mp3':
      return 'audio/mpeg';
    case '.flac':
      return 'audio/flac';
    case '.m4a':
      return 'audio/mp4';
    case '.ogg':
    case '.oga':
    case '.opus':
      return 'audio/ogg';
    case '.wav':
      return 'audio/wav';
    case '.webm':
      return 'audio/webm';
    default:
      return 'application/octet-stream';
  }
}

function nonBlank(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function contentTypeFor(track: Track, cached: string | null): string {
  return nonBlank(track.cloud?.contentType) ?? nonBlank(cached) ?? mimeForAudioPath(track.path || '.mp3');
}

function clipIntervals(intervals: ReadonlyArray<ByteRange>, totalSize: number): ByteRange[] {
  const max = totalSize - 1;
  const clipped: ByteRange[] = [];
  for (const interval of intervals) {
    const start = Math.max(0, interval.start);
    const end = Math.min(max, interval.end);
    if (start <= end) clipped.push({ start, end });
  }
  return mergeRanges(clipped);
}

function planSegments(start: number, end: number, cached: ReadonlyArray<ByteRange>): PlannedSegment[] {
  const clipped = clipIntervals(cached, end + 1).filter((interval) => interval.end >= start);
  const bounded = mergeRanges(
    clipped.map((interval) => ({ start: Math.max(interval.start, start), end: Math.min(interval.end, end) }))
  );
  const missing = subtractRanges(start, end, bounded);
  const segments: PlannedSegment[] = [];
  for (const interval of bounded) segments.push({ kind: 'cached', start: interval.start, end: interval.end });
  for (const interval of missing) segments.push({ kind: 'missing', start: interval.start, end: interval.end });
  segments.sort((a, b) => a.start - b.start);
  return segments;
}

async function cancelResponseBody(response: Response | null | undefined): Promise<void> {
  if (!response?.body) return;
  try {
    await response.body.cancel();
  } catch {
    // Redirect/error bodies are often empty; ignoring cancel failures is safe.
  }
}

async function passthrough(request: Request, track: Track, deps: CloudAudioProxyDeps): Promise<Response> {
  try {
    const method = request.method === 'HEAD' ? 'HEAD' : 'GET';
    const range = request.headers.get('range');
    const upstream = await deps.openCloudAudio(track, { method, range, signal: request.signal });
    if (!upstream) return notFound();
    if (upstream.status !== 200 && upstream.status !== 206) return notFound();
    const headers = mediaCorsHeaders();
    for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    if (!headers.has('content-type')) headers.set('content-type', mimeForAudioPath(track.path || '.mp3'));
    headers.set('cache-control', 'no-store');
    if (!headers.has('accept-ranges')) headers.set('accept-ranges', 'bytes');
    if (method === 'HEAD' || !upstream.body) {
      return new Response(null, { status: upstream.status, headers });
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  } catch {
    return notFound();
  }
}

interface StreamStateOptions {
  track: Track;
  deps: CloudAudioProxyDeps;
  cache: StreamCache;
  key: string;
  revision: string;
  totalSize: number;
  contentType: string;
  queue: PlannedSegment[];
  releaseLock: () => void;
  signal?: AbortSignal | null;
}

class StreamState {
  private readonly track: Track;
  private readonly deps: CloudAudioProxyDeps;
  private readonly cache: StreamCache;
  private readonly key: string;
  private readonly revision: string;
  private readonly totalSize: number;
  private readonly contentType: string;
  private readonly queue: PlannedSegment[];
  private readonly releaseLock: () => void;
  private signal: AbortSignal | null;
  private readonly onAbort: () => void;
  private readonly upstreamController = new AbortController();
  private controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  private cancelPromise: Promise<void> | null = null;
  private completed = false;

  private activeCached: ActiveCached | null = null;
  private activeMissing: ActiveMissing | null = null;
  private activeAbort: (() => Promise<void> | void) | null = null;

  private writer: StreamCacheWriter | null = null;
  private writerBroken = false;
  private writerFailed = false;

  private cancelled = false;
  private finished = false;
  private cleanupPromise: Promise<void> | null = null;
  private inFlightPull: Promise<void> | null = null;

  constructor(options: StreamStateOptions) {
    this.track = options.track;
    this.deps = options.deps;
    this.cache = options.cache;
    this.key = options.key;
    this.revision = options.revision;
    this.totalSize = options.totalSize;
    this.contentType = options.contentType;
    this.queue = options.queue;
    this.releaseLock = options.releaseLock;
    this.signal = options.signal ?? null;
    this.onAbort = () => {
      void this.cancel('request aborted');
    };
    if (this.signal) {
      if (this.signal.aborted) {
        void this.cancel('request aborted');
      } else {
        this.signal.addEventListener('abort', this.onAbort, { once: true });
      }
    }
  }

  pull(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
    this.controller = controller;
    if (this.cancelled) {
      this.failController();
      return Promise.resolve();
    }
    if (this.finished) return Promise.resolve();
    const op = this.pump(controller);
    this.inFlightPull = op;
    return op.finally(() => {
      if (this.inFlightPull === op) this.inFlightPull = null;
    });
  }

  cancel(reason?: unknown): Promise<void> {
    void reason;
    if (this.cancelPromise) return this.cancelPromise;
    this.cancelled = true;
    // Abort any in-flight upstream header fetch immediately so cancel does not
    // wait for the network timeout while holding the per-key cache lock.
    this.upstreamController.abort();
    this.cancelPromise = (async () => {
      const abort = this.activeAbort;
      this.activeAbort = null;
      if (abort) {
        try {
          await abort();
        } catch {
          // Cancelling an upstream request is best-effort.
        }
      }
      if (this.inFlightPull) {
        try {
          await this.inFlightPull;
        } catch {
          // Pull errors during cancel are swallowed.
        }
      }
      await this.cleanup();
    })();
    return this.cancelPromise;
  }

  private failController(): void {
    if (!this.controller) return;
    try {
      this.controller.error(new Error('Request aborted.'));
    } catch {
      // The stream was already closed, errored or cancelled.
    }
  }

  private log(message: string): void {
    this.deps.log?.(message);
  }

  private async pump(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
    try {
      while (!this.cancelled) {
        const desired = controller.desiredSize;
        if (desired !== null && desired <= 0) return;

        if (!this.activeCached && !this.activeMissing) {
          const segment = this.queue.shift();
          if (!segment) {
            await this.finish(controller);
            return;
          }
          if (segment.kind === 'cached') {
            await this.startCached(segment);
          } else {
            await this.startMissing(segment);
          }
          if (this.cancelled) return;
          if (!this.activeCached && !this.activeMissing) continue;
        }

        if (this.activeCached) {
          await this.pumpCached(controller);
        } else if (this.activeMissing) {
          await this.pumpMissing(controller);
        }
        if (this.cancelled) return;
      }
    } catch (error) {
      if (this.cancelled) return;
      await this.cleanup();
      if (!this.cancelled) {
        try {
          controller.error(error);
        } catch {
          // The stream was already errored or cancelled.
        }
      }
    }
  }

  private async finish(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
    this.completed = true;
    await this.cleanup();
    try {
      controller.close();
    } catch {
      // Ignore close races.
    }
  }

  private async startCached(segment: PlannedSegment): Promise<void> {
    try {
      const stream = await this.cache.readStream(this.key, segment.start, segment.end);
      const iterable = stream as unknown as AsyncIterable<Uint8Array>;
      const iterator = iterable[Symbol.asyncIterator]();
      const active: ActiveCached = {
        kind: 'cached',
        start: segment.start,
        end: segment.end,
        pos: segment.start,
        stream: stream as unknown as ActiveCached['stream'],
        iterator
      };
      active.stream.on?.('error', () => undefined);
      this.activeCached = active;
      this.activeAbort = () => {
        try {
          active.stream.destroy?.();
        } catch {
          // Ignore destroy failures.
        }
      };
    } catch (error) {
      this.log(
        `stream cache read unavailable, fetching from upstream: ${error instanceof Error ? error.message : String(error)}`
      );
      this.queue.unshift({ kind: 'missing', start: segment.start, end: segment.end });
    }
  }

  private async pumpCached(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
    const active = this.activeCached;
    if (!active) return;
    let result: IteratorResult<Uint8Array>;
    try {
      result = await active.iterator.next();
    } catch (error) {
      this.activeAbort = null;
      this.activeCached = null;
      this.destroyCached(active);
      if (this.cancelled) return;
      this.log(
        `stream cache read failed, refetching from upstream: ${error instanceof Error ? error.message : String(error)}`
      );
      if (active.pos <= active.end) this.queue.unshift({ kind: 'missing', start: active.pos, end: active.end });
      return;
    }
    if (this.cancelled) return;
    if (result.done) {
      this.activeAbort = null;
      this.activeCached = null;
      this.destroyCached(active);
      if (active.pos <= active.end) {
        this.log('stream cache slice ended early, refetching from upstream');
        this.queue.unshift({ kind: 'missing', start: active.pos, end: active.end });
      }
      return;
    }
    const value = result.value as Uint8Array;
    let chunk: Uint8Array = value;
    const remaining = active.end + 1 - active.pos;
    if (chunk.byteLength > remaining) chunk = chunk.subarray(0, remaining);
    if (chunk.byteLength > 0) {
      controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      active.pos += chunk.byteLength;
    }
    if (active.pos > active.end) {
      this.activeAbort = null;
      this.activeCached = null;
      this.destroyCached(active);
    }
  }

  private destroyCached(active: ActiveCached): void {
    try {
      const result = active.iterator.return?.();
      if (result) void Promise.resolve(result).catch(() => undefined);
    } catch {
      // Ignore iterator cleanup errors.
    }
    try {
      active.stream.destroy?.();
    } catch {
      // Ignore destroy errors.
    }
  }

  private async openUpstream(segment: PlannedSegment): Promise<Response | null> {
    try {
      return await this.deps.openCloudAudio(this.track, {
        method: 'GET',
        range: `bytes=${segment.start}-${segment.end}`,
        signal: this.upstreamController.signal
      });
    } catch (error) {
      if (!this.cancelled && !this.upstreamController.signal.aborted) {
        this.log(`cloud audio upstream failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return null;
    }
  }

  private async startMissing(segment: PlannedSegment): Promise<void> {
    let upstream = segment.prefetched ?? null;
    if (!upstream) upstream = await this.openUpstream(segment);
    if (this.cancelled) {
      await cancelResponseBody(upstream);
      return;
    }
    if (!upstream || (upstream.status !== 200 && upstream.status !== 206) || !upstream.body) {
      await cancelResponseBody(upstream);
      throw new Error('Cloud audio upstream request failed.');
    }
    const status = upstream.status;
    const reader = upstream.body.getReader();
    const active: ActiveMissing = {
      kind: 'missing',
      start: segment.start,
      end: segment.end,
      pos: segment.start,
      lastProcessed: segment.start - 1,
      reader,
      skip: status === 200 ? segment.start : 0,
      remaining: segment.end - segment.start + 1,
      committed: false
    };
    this.activeMissing = active;
    this.activeAbort = async () => {
      try {
        await reader.cancel();
      } catch {
        // Upstream body may already be closed.
      }
    };
  }

  private async writeChunk(offset: number, chunk: Uint8Array): Promise<void> {
    if (this.writerBroken || this.writerFailed) return;
    if (!this.writer) {
      try {
        this.writer = await this.cache.createWriter(this.key, {
          trackId: this.track.cloud?.trackId ?? '',
          revision: this.revision,
          totalSize: this.totalSize,
          contentType: this.contentType
        });
      } catch (error) {
        this.writerFailed = true;
        this.log(
          `stream cache writer unavailable, streaming uncached: ${error instanceof Error ? error.message : String(error)}`
        );
        return;
      }
    }
    try {
      await this.writer.writeAt(offset, chunk);
    } catch (error) {
      this.log(
        `stream cache write failed, streaming uncached: ${error instanceof Error ? error.message : String(error)}`
      );
      this.writerBroken = true;
      const broken = this.writer;
      this.writer = null;
      if (broken) {
        try {
          await broken.close();
        } catch {
          // Ignore close failures on a broken writer.
        }
      }
    }
  }

  private async completeMissing(active: ActiveMissing): Promise<void> {
    this.activeAbort = null;
    const reader = active.reader;
    active.reader = null;
    if (reader) {
      try {
        await reader.cancel();
      } catch {
        // Reader may already be exhausted.
      }
    }
    if (this.writer && !this.writerBroken && !this.writerFailed) {
      try {
        await this.writer.addInterval(active.start, active.end);
        active.committed = true;
      } catch (error) {
        this.log(
          `stream cache interval commit failed: ${error instanceof Error ? error.message : String(error)}`
        );
        this.writerBroken = true;
        const broken = this.writer;
        this.writer = null;
        if (broken) {
          try {
            await broken.close();
          } catch {
            // Ignore close failures on a broken writer.
          }
        }
      }
    }
    if (this.activeMissing === active) this.activeMissing = null;
  }

  private async pumpMissing(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
    const active = this.activeMissing;
    if (!active) return;
    if (!active.reader) throw new Error('Cloud audio upstream reader is missing.');
    const result = await active.reader.read();
    if (this.cancelled) return;
    if (result.done) {
      if (active.remaining > 0) throw new Error('Cloud audio upstream ended early.');
      await this.completeMissing(active);
      return;
    }
    let chunk: Uint8Array = result.value;
    if (active.skip > 0) {
      if (chunk.byteLength <= active.skip) {
        active.skip -= chunk.byteLength;
        return;
      }
      chunk = chunk.subarray(active.skip);
      active.skip = 0;
    }
    if (chunk.byteLength > active.remaining) chunk = chunk.subarray(0, active.remaining);
    if (chunk.byteLength === 0) return;
    const offset = active.pos;
    await this.writeChunk(offset, chunk);
    if (this.cancelled) return;
    controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    active.pos += chunk.byteLength;
    active.lastProcessed = active.pos - 1;
    active.remaining -= chunk.byteLength;
    if (active.remaining <= 0) await this.completeMissing(active);
  }

  private cleanup(): Promise<void> {
    if (this.cleanupPromise) return this.cleanupPromise;
    this.cleanupPromise = (async () => {
      this.finished = true;
      if (this.signal) {
        try {
          this.signal.removeEventListener('abort', this.onAbort);
        } catch {
          // Ignore listener removal failures.
        }
        this.signal = null;
      }
      const abort = this.activeAbort;
      this.activeAbort = null;
      if (abort) {
        try {
          await abort();
        } catch {
          // Ignore abort failures during cleanup.
        }
      }
      for (const segment of this.queue) {
        if (segment.prefetched) {
          const prefetched = segment.prefetched;
          segment.prefetched = undefined;
          await cancelResponseBody(prefetched);
        }
      }
      const activeMissing = this.activeMissing;
      this.activeMissing = null;
      if (activeMissing?.reader) {
        const reader = activeMissing.reader;
        activeMissing.reader = null;
        try {
          await reader.cancel();
        } catch {
          // Ignore reader cancel failures.
        }
      }
      if (this.activeCached) {
        const cached = this.activeCached;
        this.activeCached = null;
        this.destroyCached(cached);
      }

      const writer = this.writer;
      this.writer = null;
      if (writer) {
        try {
          if (
            !this.writerBroken &&
            !this.writerFailed &&
            activeMissing &&
            !activeMissing.committed &&
            activeMissing.lastProcessed >= activeMissing.start
          ) {
            await writer.addInterval(activeMissing.start, activeMissing.lastProcessed);
          }
        } catch (error) {
          this.log(
            `stream cache partial interval commit failed: ${error instanceof Error ? error.message : String(error)}`
          );
        }
        try {
          await writer.close();
        } catch (error) {
          this.log(
            `stream cache writer close failed: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }

      try {
        await this.cache.touch(this.key);
      } catch (error) {
        this.log(`stream cache touch failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        await this.cache.enforceBudget(this.key);
      } catch (error) {
        this.log(`stream cache budget enforcement failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        this.releaseLock();
      } catch {
        // Release is idempotent; ignore.
      }
      if (this.cancelled && !this.completed) this.failController();
    })();
    return this.cleanupPromise;
  }
}

async function buildCachedResponse(
  track: Track,
  deps: CloudAudioProxyDeps,
  cache: StreamCache,
  key: string,
  revision: string,
  totalSize: number,
  start: number,
  end: number,
  rangeRequested: boolean,
  signal: AbortSignal,
  releaseLock: () => void
): Promise<Response> {
  if (signal.aborted) {
    releaseLock();
    return notFound();
  }
  let entry = await cache.load(key);
  if (entry && entry.totalSize !== totalSize) entry = null;
  const cachedIntervals = entry ? clipIntervals(entry.intervals, totalSize) : [];
  const contentType = contentTypeFor(track, entry?.contentType ?? null);
  const status = rangeRequested ? 206 : 200;
  const headerInit: Record<string, string> = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Content-Length': String(end - start + 1),
    'Cache-Control': 'no-store'
  };
  if (status === 206) headerInit['Content-Range'] = contentRangeHeader(start, end, totalSize);
  const headers = mediaCorsHeaders(headerInit);
  const queue = planSegments(start, end, cachedIntervals);
  if (signal.aborted) {
    releaseLock();
    return notFound();
  }

  // Prefetch the first missing segment before sending headers so upstream
  // failures still surface as a clean error response instead of a broken
  // media stream (and are never cached).
  if (queue.length > 0 && queue[0].kind === 'missing') {
    const first = queue[0];
    let upstream: Response | null;
    try {
      upstream = await deps.openCloudAudio(track, {
        method: 'GET',
        range: `bytes=${first.start}-${first.end}`,
        signal
      });
    } catch (error) {
      releaseLock();
      if (!signal.aborted) {
        deps.log?.(`cloud audio upstream failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return notFound();
    }
    if (!upstream || (upstream.status !== 200 && upstream.status !== 206) || !upstream.body) {
      await cancelResponseBody(upstream);
      releaseLock();
      return notFound();
    }
    first.prefetched = upstream;
  }
  if (signal.aborted) {
    for (const segment of queue) {
      if (segment.prefetched) {
        const prefetched = segment.prefetched;
        segment.prefetched = undefined;
        await cancelResponseBody(prefetched);
      }
    }
    releaseLock();
    return notFound();
  }

  const state = new StreamState({
    track,
    deps,
    cache,
    key,
    revision,
    totalSize,
    contentType,
    queue,
    releaseLock,
    signal
  });
  const stream = new ReadableStream<Uint8Array>({
    pull: (controller) => state.pull(controller),
    cancel: (reason) => state.cancel(reason)
  });
  return new Response(stream, { status, headers });
}

/**
 * Serve a cloud-linked track's audio through the range-aware stream cache.
 * Local files are handled by the caller before this function is invoked.
 */
export async function handleCloudAudioRequest(
  request: Request,
  track: Track,
  deps: CloudAudioProxyDeps
): Promise<Response> {
  const link = track.cloud;
  const cache = deps.cache;
  if (request.method !== 'GET' || !cache || !link) {
    return await passthrough(request, track, deps);
  }
  const totalSize = link.sizeBytes;
  const key = StreamCache.keyFor(link);
  const revision = cloudRevisionFor(link);
  if (!key || !revision || !Number.isSafeInteger(totalSize) || totalSize <= 0) {
    return await passthrough(request, track, deps);
  }
  const parsedRange = parseByteRange(request.headers.get('range'), totalSize);
  if (parsedRange === 'unsatisfiable') {
    return new Response(null, {
      status: 416,
      headers: mediaCorsHeaders({
        'Content-Range': `bytes */${totalSize}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store'
      })
    });
  }
  const rangeRequested = parsedRange !== null;
  const start = parsedRange ? parsedRange.start : 0;
  const end = parsedRange ? parsedRange.end : totalSize - 1;

  const releaseLock = await acquireKeyLock(key);
  try {
    return await buildCachedResponse(
      track,
      deps,
      cache,
      key,
      revision,
      totalSize,
      start,
      end,
      rangeRequested,
      request.signal,
      releaseLock
    );
  } catch (error) {
    releaseLock();
    deps.log?.(
      `cloud stream cache unavailable, serving upstream directly: ${error instanceof Error ? error.message : String(error)}`
    );
    return await passthrough(request, track, deps);
  }
}
