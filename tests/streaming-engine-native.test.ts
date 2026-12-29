import { describe, expect, it } from 'vitest';
import type { CloudTrackLink, QueueEntry, Track } from '../src/shared/types';
import { StreamingAudioEngine } from '../src/renderer/src/state/streaming-engine';
import type { StreamingEngineOptions } from '../src/renderer/src/state/streaming-engine';
import { makeTrack } from './helpers';
import { FakeAudioContext, FakeAudioElement } from './fake-web-audio';

function audioUrl(trackId: string): string {
  return `muify://audio/${encodeURIComponent(trackId)}`;
}

function entryFor(uid: string, trackId: string): QueueEntry {
  return { uid, trackId };
}

function cloudLink(overrides: Partial<CloudTrackLink> = {}): CloudTrackLink {
  return {
    trackId: 'tr-1',
    artistId: null,
    albumId: null,
    streamPath: '/v1/tracks/tr-1/audio',
    audioAvailable: true,
    audioStatus: 'available',
    sha256: null,
    sizeBytes: 0,
    downloadedAt: null,
    contentType: 'audio/flac',
    provider: null,
    license: null,
    sourceUrl: null,
    updatedAt: 1,
    ...overrides
  };
}

function cloudFlacTrack(id: string, overrides: Partial<Track> = {}): Track {
  return makeTrack({
    id,
    title: 'Cloud FLAC',
    path: '',
    format: 'Cloud',
    sampleRate: null,
    durationMs: 100_000,
    source: 'cloud',
    cloud: cloudLink({ trackId: id }),
    ...overrides
  });
}

function flacHeader(sampleRate: number, channels: number, bitsPerSample: number): Uint8Array {
  const bytes = new Uint8Array(42);
  bytes.set([0x66, 0x4c, 0x61, 0x43], 0);
  bytes[4] = 0x80;
  bytes[7] = 34;
  const bps = bitsPerSample - 1;
  bytes[18] = (sampleRate >> 12) & 0xff;
  bytes[19] = (sampleRate >> 4) & 0xff;
  bytes[20] = ((sampleRate & 0x0f) << 4) | (((channels - 1) & 0x07) << 1) | ((bps >> 4) & 0x01);
  bytes[21] = (bps & 0x0f) << 4;
  return bytes;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

function response(bytes: ArrayBuffer, status: number): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-length': String(bytes.byteLength) }),
    body: null,
    arrayBuffer: async () => bytes
  } as unknown as Response;
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

interface HarnessOptions {
  losslessAudio?: boolean;
  sniffTimeoutMs?: number;
}

function abortError(): Error {
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

function makeHarness(options: HarnessOptions = {}) {
  const calls = {
    positions: [] as Array<[number, number]>,
    durations: [] as number[],
    started: [] as QueueEntry[],
    boundaries: [] as Array<[QueueEntry, QueueEntry]>,
    ended: 0,
    errors: [] as Array<[QueueEntry, Track, string]>,
    buffering: [] as boolean[]
  };
  const contexts: FakeAudioContext[] = [];
  const contextRequests: Array<number | null> = [];
  const audios: FakeAudioElement[] = [];
  const fetches: Array<{ url: string; range: string | null }> = [];
  const sniffBytes = new Map<string, ArrayBuffer>();
  const failOnceSniffs = new Set<string>();
  const hangingSniffs = new Set<string>();

  const createContext = (sampleRate?: number | null): AudioContext => {
    const requested = sampleRate ?? null;
    contextRequests.push(requested);
    const ctx = new FakeAudioContext();
    ctx.sampleRate = requested ?? 48_000;
    contexts.push(ctx);
    return ctx as unknown as AudioContext;
  };

  const fetchAudio = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const range = new Headers(init?.headers).get('range');
    fetches.push({ url, range });
    if (range && hangingSniffs.has(url)) {
      return await new Promise<Response>((_, reject) => {
        if (init?.signal?.aborted) {
          reject(abortError());
          return;
        }
        init?.signal?.addEventListener('abort', () => reject(abortError()), { once: true });
      });
    }
    if (range && failOnceSniffs.has(url)) {
      failOnceSniffs.delete(url);
      return response(new ArrayBuffer(0), 500);
    }
    const bytes = sniffBytes.get(url);
    if (!bytes) return response(new ArrayBuffer(0), 404);
    return response(bytes, 206);
  }) as typeof fetch;

  const engineOptions: StreamingEngineOptions = {
    losslessAudio: options.losslessAudio ?? true,
    sniffTimeoutMs: options.sniffTimeoutMs,
    createAudio: () => {
      const audio = new FakeAudioElement();
      audios.push(audio);
      return audio as unknown as HTMLAudioElement;
    },
    createContext,
    fetchAudio
  };

  const engine = new StreamingAudioEngine(
    {
      onPosition: (positionMs, durationMs) => calls.positions.push([positionMs, durationMs]),
      onDuration: (durationMs) => calls.durations.push(durationMs),
      onStarted: (entry) => calls.started.push(entry),
      onBoundary: (from, to) => calls.boundaries.push([from, to]),
      onEnded: () => {
        calls.ended += 1;
      },
      onPlaybackError: (entry, track, message) => calls.errors.push([entry, track, message]),
      onBufferingChange: (buffering) => calls.buffering.push(buffering)
    },
    engineOptions
  );

  const registerSniff = (trackId: string, bytes: Uint8Array) => {
    sniffBytes.set(audioUrl(trackId), toArrayBuffer(bytes));
  };
  const failSniffOnce = (trackId: string) => {
    failOnceSniffs.add(audioUrl(trackId));
  };
  const hangSniff = (trackId: string) => {
    hangingSniffs.add(audioUrl(trackId));
    sniffBytes.delete(audioUrl(trackId));
  };

  return {
    engine,
    calls,
    contexts,
    contextRequests,
    audios,
    fetches,
    registerSniff,
    failSniffOnce,
    hangSniff
  };
}

describe('StreamingAudioEngine lossless native rates', () => {
  it('uses track metadata rates and swaps context when the rate changes', () => {
    const h = makeHarness({ losslessAudio: true });
    const first = makeTrack({ id: 't-44', title: '44 kHz', format: 'MP3', sampleRate: 44_100 });
    const second = makeTrack({ id: 't-48', title: '48 kHz', format: 'M4A', sampleRate: 48_000 });

    h.engine.start(entryFor('u44', first.id), first, 0);

    expect(h.contextRequests).toEqual([44_100]);
    expect(h.contexts[0]!.sampleRate).toBe(44_100);
    expect(h.audios).toHaveLength(1);
    expect(h.audios[0]!.src).toBe(audioUrl(first.id));
    expect(h.audios[0]!.playCalls).toBe(1);

    h.engine.start(entryFor('u48', second.id), second, 0);

    expect(h.contextRequests).toEqual([44_100, 48_000]);
    expect(h.contexts[0]!.closeCalls).toBe(1);
    expect(h.contexts[1]!.sampleRate).toBe(48_000);
    expect(h.audios).toHaveLength(2);
    expect(h.audios[1]!.src).toBe(audioUrl(second.id));
    expect(h.audios[1]!.playCalls).toBe(1);
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });

  it('sniffs a cloud FLAC STREAMINFO header to pick its native sample rate', async () => {
    const h = makeHarness({ losslessAudio: true });
    const track = cloudFlacTrack('t-flac-cloud');
    h.registerSniff(track.id, flacHeader(96_000, 2, 24));
    const entry = entryFor('u-flac', track.id);

    h.engine.start(entry, track, 0);
    await flush();

    expect(h.fetches).toEqual([{ url: audioUrl(track.id), range: 'bytes=0-63' }]);
    expect(h.contextRequests).toEqual([96_000]);
    expect(h.contexts[0]!.sampleRate).toBe(96_000);
    expect(h.audios).toHaveLength(1);
    expect(h.audios[0]!.src).toBe(audioUrl(track.id));
    expect(h.audios[0]!.playCalls).toBe(1);
    h.audios[0]!.emitLoadedMetadata(100);
    h.audios[0]!.emitTimeUpdate(12.5);
    expect(h.engine.getPositionMs()).toBe(12_500);
    expect(h.calls.started).toEqual([entry]);
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });

  it('falls back to track metadata or the default context when sniffing is not FLAC', async () => {
    const withMetadata = makeHarness({ losslessAudio: true });
    const nonFlac = cloudFlacTrack('t-nonflac', { sampleRate: 48_000 });
    withMetadata.registerSniff(nonFlac.id, new TextEncoder().encode('ID3not-flac-header'));
    withMetadata.engine.start(entryFor('u-nonflac', nonFlac.id), nonFlac, 0);
    await flush();
    expect(withMetadata.contextRequests).toEqual([48_000]);
    expect(withMetadata.audios).toHaveLength(1);
    expect(withMetadata.calls.errors).toEqual([]);
    withMetadata.engine.dispose();

    const noMetadata = makeHarness({ losslessAudio: true });
    const unknown = cloudFlacTrack('t-unknown');
    noMetadata.registerSniff(unknown.id, new TextEncoder().encode('ID3still-not-flac'));
    noMetadata.engine.start(entryFor('u-unknown', unknown.id), unknown, 0);
    await flush();
    expect(noMetadata.contextRequests).toEqual([null]);
    expect(noMetadata.contexts[0]!.sampleRate).toBe(48_000);
    expect(noMetadata.calls.errors).toEqual([]);
    noMetadata.engine.dispose();
  });

  it('keeps the existing default AudioContext when lossless mode is off', () => {
    const h = makeHarness({ losslessAudio: false });
    const flac = makeTrack({
      id: 't-legacy-flac',
      title: 'Legacy FLAC',
      format: 'FLAC',
      sampleRate: 96_000
    });

    h.engine.start(entryFor('u-legacy', flac.id), flac, 0);

    expect(h.fetches).toEqual([]);
    expect(h.contextRequests).toEqual([null]);
    expect(h.contexts[0]!.sampleRate).toBe(48_000);
    expect(h.audios).toHaveLength(1);
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });

  it('promotes same-rate preloads on one context but ends for a different-rate next track', () => {
    const h = makeHarness({ losslessAudio: true });
    const a = makeTrack({ id: 't-a', title: 'A', format: 'MP3', sampleRate: 44_100 });
    const same = makeTrack({ id: 't-same', title: 'Same', format: 'MP3', sampleRate: 44_100 });
    const ea = entryFor('ua', a.id);
    const esame = entryFor('usame', same.id);

    h.engine.start(ea, a, 0);
    h.engine.setNext(esame, same);
    expect(h.audios).toHaveLength(2);
    h.audios[0]!.emitEnded();
    expect(h.calls.boundaries).toEqual([[ea, esame]]);
    expect(h.calls.ended).toBe(0);
    expect(h.contextRequests).toEqual([44_100]);
    expect(h.audios[1]!.playCalls).toBe(1);
    h.engine.dispose();

    const diff = makeHarness({ losslessAudio: true });
    const high = makeTrack({ id: 't-high', title: 'High', format: 'M4A', sampleRate: 48_000 });
    const eb = entryFor('ub', high.id);
    diff.engine.start(ea, a, 0);
    diff.engine.setNext(eb, high);
    expect(diff.audios).toHaveLength(1);
    diff.audios[0]!.emitEnded();
    expect(diff.calls.ended).toBe(1);
    expect(diff.calls.boundaries).toEqual([]);
    expect(diff.engine.activeUid).toBeNull();
    diff.engine.start(eb, high, 0);
    expect(diff.contextRequests).toEqual([44_100, 48_000]);
    expect(diff.contexts[0]!.closeCalls).toBe(1);
    expect(diff.audios).toHaveLength(2);
    expect(diff.audios[1]!.src).toBe(audioUrl(high.id));
    diff.engine.dispose();
  });
});

describe('StreamingAudioEngine pending FLAC sniff robustness', () => {
  it('keeps a next-track preload scheduled while a FLAC start is waiting on its sniff', async () => {
    const h = makeHarness({ losslessAudio: true });
    const a = cloudFlacTrack('t-pending-a');
    h.registerSniff(a.id, flacHeader(96_000, 2, 24));
    const b = makeTrack({
      id: 't-pending-b',
      title: 'Pending B',
      path: '',
      format: 'MP3',
      sampleRate: 96_000,
      durationMs: 100_000,
      source: 'cloud',
      cloud: cloudLink({ trackId: 't-pending-b', contentType: 'audio/mpeg' })
    });
    const ea = entryFor('u-pending-a', a.id);
    const eb = entryFor('u-pending-b', b.id);

    h.engine.start(ea, a, 0);
    expect(h.contextRequests).toEqual([]);
    h.engine.setNext(eb, b);
    await flush();

    expect(h.contextRequests).toEqual([96_000]);
    expect(h.audios).toHaveLength(2);
    const audioA = h.audios.find((audio) => audio.src === audioUrl(a.id))!;
    const audioB = h.audios.find((audio) => audio.src === audioUrl(b.id))!;
    expect(audioA).toBeDefined();
    expect(audioB).toBeDefined();

    audioA.emitEnded();

    expect(h.calls.boundaries).toEqual([[ea, eb]]);
    expect(h.calls.ended).toBe(0);
    expect(h.engine.activeUid).toBe('u-pending-b');
    expect(audioB.playCalls).toBe(1);
    h.engine.dispose();
  });

  it('sniffs FLAC streams when content type and metadata are unknown', async () => {
    const h = makeHarness({ losslessAudio: true });
    const track = makeTrack({
      id: 't-generic-flac',
      title: 'Generic FLAC',
      path: '',
      format: 'Cloud',
      sampleRate: null,
      durationMs: 100_000,
      source: 'cloud',
      cloud: cloudLink({ trackId: 't-generic-flac', contentType: null })
    });
    h.registerSniff(track.id, flacHeader(96_000, 2, 24));

    h.engine.start(entryFor('u-generic', track.id), track, 0);
    await flush();

    expect(h.fetches).toEqual([{ url: audioUrl(track.id), range: 'bytes=0-63' }]);
    expect(h.contextRequests).toEqual([96_000]);
    expect(h.audios).toHaveLength(1);
    expect(h.audios[0]!.src).toBe(audioUrl(track.id));
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });

  it('does not cache a transient sniff failure and retries on a later start', async () => {
    const h = makeHarness({ losslessAudio: true });
    const track = cloudFlacTrack('t-retry-flac');
    h.registerSniff(track.id, flacHeader(96_000, 2, 24));
    h.failSniffOnce(track.id);
    const entry = entryFor('u-retry', track.id);

    h.engine.start(entry, track, 0);
    await flush();
    expect(h.fetches).toHaveLength(1);
    expect(h.contextRequests).toEqual([null]);
    expect(h.audios).toHaveLength(1);
    expect(h.calls.errors).toEqual([]);

    h.engine.stop();
    h.engine.start(entry, track, 0);
    await flush();

    expect(h.fetches).toHaveLength(2);
    expect(h.contextRequests).toEqual([null, 96_000]);
    expect(h.audios).toHaveLength(2);
    expect(h.contexts[0]!.closeCalls).toBe(1);
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });

  it('times out a stalled sniff and starts with the fallback context', async () => {
    const h = makeHarness({ losslessAudio: true, sniffTimeoutMs: 20 });
    const track = cloudFlacTrack('t-stall-flac');
    h.hangSniff(track.id);
    const entry = entryFor('u-stall', track.id);

    h.engine.start(entry, track, 0);
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(h.fetches).toHaveLength(1);
    expect(h.contextRequests).toEqual([null]);
    expect(h.audios).toHaveLength(1);
    expect(h.audios[0]!.src).toBe(audioUrl(track.id));
    expect(h.engine.activeUid).toBe('u-stall');
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });

  it('aborts a pending sniff cleanly on stop', async () => {
    const h = makeHarness({ losslessAudio: true, sniffTimeoutMs: 1_000 });
    const track = cloudFlacTrack('t-stop-flac');
    h.hangSniff(track.id);

    h.engine.start(entryFor('u-stop', track.id), track, 0);
    h.engine.stop();
    await flush();

    expect(h.contextRequests).toEqual([]);
    expect(h.audios).toEqual([]);
    expect(h.engine.activeUid).toBeNull();
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });

  it('reuses an unsourced preload across a context rate change', async () => {
    const h = makeHarness({ losslessAudio: true });
    const active = makeTrack({ id: 't-rate-a', title: 'Rate A', format: 'MP3', sampleRate: 44_100 });
    const pendingNext = cloudFlacTrack('t-rate-b', {
      cloud: cloudLink({ trackId: 't-rate-b', contentType: 'audio/flac' })
    });
    h.registerSniff(pendingNext.id, flacHeader(96_000, 2, 24));
    const ea = entryFor('u-rate-a', active.id);
    const eb = entryFor('u-rate-b', pendingNext.id);

    h.engine.start(ea, active, 0);
    h.engine.setNext(eb, pendingNext);
    await flush();
    expect(h.audios).toHaveLength(2);
    const preloaded = h.audios.find((audio) => audio.src === audioUrl(pendingNext.id))!;
    expect(preloaded).toBeDefined();

    h.engine.start(eb, pendingNext, 0);
    await flush();

    expect(h.contextRequests).toEqual([44_100, 96_000]);
    expect(h.contexts[0]!.closeCalls).toBe(1);
    expect(h.audios).toHaveLength(2);
    expect(preloaded.playCalls).toBe(1);
    expect(h.engine.activeUid).toBe('u-rate-b');
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });
});
