import { describe, expect, it } from 'vitest';
import type { QueueEntry, Track } from '../src/shared/types';
import { SeamlessAudioEngine } from '../src/renderer/src/state/seamless-engine';
import type { SeamlessEngineOptions } from '../src/renderer/src/state/seamless-engine';
import { makeTrack } from './helpers';
import { FakeAudioContext, FakeAudioElement } from './fake-web-audio';

interface DecodeSpec {
  channels: number;
  durationSec: number;
  leadingSilentSec?: number;
  trailingSilentSec?: number;
  amplitude?: number;
}

interface FlacHeaderSpec {
  sampleRate: number;
  channels?: number;
  bitsPerSample?: number;
  totalSamples?: number;
}

interface Registration {
  spec: DecodeSpec | null;
  flac?: FlacHeaderSpec;
  bytes?: Uint8Array;
  sniffBytes?: Uint8Array;
}

interface HarnessOptions {
  losslessAudio?: boolean;
  memoryLimitBytes?: number;
  defaultSampleRate?: number;
  maxOutputChannels?: number;
}

function audioUrl(trackId: string): string {
  return `muify://audio/${encodeURIComponent(trackId)}`;
}

function entryFor(uid: string, trackId: string): QueueEntry {
  return { uid, trackId };
}

function localFlac(id: string, title: string, overrides: Partial<Track> = {}): Track {
  return makeTrack({
    id,
    title,
    path: `/music/${id}.flac`,
    format: 'FLAC',
    sampleRate: 44_100,
    durationMs: 2_000,
    ...overrides
  });
}

function cloudFlac(id: string, title: string, overrides: Partial<Track> = {}): Track {
  return makeTrack({
    id,
    title,
    path: '',
    format: 'FLAC',
    sampleRate: 44_100,
    durationMs: 2_000,
    source: 'cloud',
    cloud: {
      trackId: `tr-${id}`,
      artistId: null,
      albumId: null,
      streamPath: `/v1/tracks/tr-${id}/audio`,
      audioAvailable: true,
      audioStatus: 'available',
      sha256: null,
      sizeBytes: 0,
      downloadedAt: null,
      contentType: 'audio/flac',
      provider: null,
      license: null,
      sourceUrl: null,
      updatedAt: 1
    },
    ...overrides
  });
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

function makeFlacHeader(options: FlacHeaderSpec): Uint8Array {
  const sampleRate = options.sampleRate;
  const channels = options.channels ?? 2;
  const bitsPerSample = options.bitsPerSample ?? 16;
  const totalSamples = options.totalSamples ?? 0;
  const bytes = new Uint8Array(42);
  bytes.set([0x66, 0x4c, 0x61, 0x43], 0);
  bytes[4] = 0x80;
  bytes[7] = 34;
  const bps = bitsPerSample - 1;
  bytes[18] = (sampleRate >> 12) & 0xff;
  bytes[19] = (sampleRate >> 4) & 0xff;
  bytes[20] = ((sampleRate & 0x0f) << 4) | (((channels - 1) & 0x07) << 1) | ((bps >> 4) & 0x01);
  bytes[21] = ((bps & 0x0f) << 4) | (Math.floor(totalSamples / 2 ** 32) & 0x0f);
  const low = totalSamples >>> 0;
  bytes[22] = (low >>> 24) & 0xff;
  bytes[23] = (low >>> 16) & 0xff;
  bytes[24] = (low >>> 8) & 0xff;
  bytes[25] = low & 0xff;
  return bytes;
}

function response(bytes: ArrayBuffer, status: number, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    body: null,
    arrayBuffer: async () => bytes
  } as unknown as Response;
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function buildBuffer(ctx: FakeAudioContext, spec: DecodeSpec): ReturnType<FakeAudioContext['createBuffer']> {
  const length = Math.max(1, Math.round(spec.durationSec * ctx.sampleRate));
  const buffer = ctx.createBuffer(spec.channels, length, ctx.sampleRate);
  const leading = Math.min(length, Math.max(0, Math.round((spec.leadingSilentSec ?? 0) * ctx.sampleRate)));
  const trailing = Math.min(length - leading, Math.max(0, Math.round((spec.trailingSilentSec ?? 0) * ctx.sampleRate)));
  const amplitude = spec.amplitude ?? 0.1;
  for (let channel = 0; channel < spec.channels; channel += 1) {
    const data = buffer.getChannelData(channel);
    const weight = channel === 0 ? 1 : 0.75;
    for (let i = leading; i < length - trailing; i += 1) {
      data[i] = (i % 2 === 0 ? amplitude : -amplitude) * weight;
    }
  }
  return buffer;
}

function makeHarness(options: HarnessOptions = {}) {
  const calls = {
    positions: [] as Array<[number, number]>,
    durations: [] as number[],
    started: [] as QueueEntry[],
    boundaries: [] as Array<[QueueEntry, QueueEntry]>,
    ended: 0,
    errors: [] as Array<[QueueEntry, Track, string]>
  };
  const contexts: FakeAudioContext[] = [];
  const contextRequests: Array<number | null> = [];
  const audios: FakeAudioElement[] = [];
  const fetches: Array<{ url: string; range: string | null }> = [];
  const specs = new WeakMap<ArrayBuffer, DecodeSpec | null>();
  const urls = new Map<string, { bytes: ArrayBuffer; sniff: ArrayBuffer }>();

  const createContext = (sampleRate: number | null): AudioContext => {
    contextRequests.push(sampleRate);
    const ctx = new FakeAudioContext();
    ctx.sampleRate = sampleRate ?? options.defaultSampleRate ?? 48_000;
    ctx.destination.maxChannelCount = options.maxOutputChannels ?? 2;
    ctx.destination.channelCount = Math.min(2, ctx.destination.maxChannelCount);
    ctx.decodeHandler = (bytes) => {
      const spec = specs.get(bytes);
      if (!spec) throw new Error('decode failed: no fixture spec');
      return buildBuffer(ctx, spec);
    };
    contexts.push(ctx);
    return ctx as unknown as AudioContext;
  };

  const fetchAudio = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const range = new Headers(init?.headers).get('range');
    fetches.push({ url, range });
    const entry = urls.get(url);
    if (!entry) return response(new ArrayBuffer(0), 404);
    if (range) {
      return response(entry.sniff, 206, { 'content-length': String(entry.sniff.byteLength) });
    }
    return response(entry.bytes, 200, { 'content-length': String(entry.bytes.byteLength) });
  }) as typeof fetch;

  const engineOptions: SeamlessEngineOptions = {
    losslessAudio: options.losslessAudio ?? true,
    memoryLimitBytes: options.memoryLimitBytes,
    createContext,
    createAudio: () => {
      const audio = new FakeAudioElement();
      audios.push(audio);
      return audio as unknown as HTMLAudioElement;
    },
    fetchAudio
  };

  const engine = new SeamlessAudioEngine(
    {
      onPosition: (positionMs, durationMs) => calls.positions.push([positionMs, durationMs]),
      onDuration: (durationMs) => calls.durations.push(durationMs),
      onStarted: (entry) => calls.started.push(entry),
      onBoundary: (from, to) => calls.boundaries.push([from, to]),
      onEnded: () => {
        calls.ended += 1;
      },
      onPlaybackError: (entry, track, message) => calls.errors.push([entry, track, message])
    },
    engineOptions
  );

  const register = (track: Track, registration: Registration) => {
    const url = audioUrl(track.id);
    let bytes: ArrayBuffer;
    let sniff: ArrayBuffer;
    if (registration.flac) {
      const header = makeFlacHeader(registration.flac);
      bytes = toArrayBuffer(header);
      sniff = registration.sniffBytes ? toArrayBuffer(registration.sniffBytes) : toArrayBuffer(header);
    } else {
      const raw = registration.bytes ?? new TextEncoder().encode(`ID3mock:${track.id}`);
      bytes = toArrayBuffer(raw);
      sniff = registration.sniffBytes ? toArrayBuffer(registration.sniffBytes) : toArrayBuffer(raw);
    }
    specs.set(bytes, registration.spec);
    urls.set(url, { bytes, sniff });
    return { bytes, sniff, url };
  };

  return { engine, calls, contexts, contextRequests, audios, fetches, register, urlFor: audioUrl };
}

describe('SeamlessAudioEngine lossless mode', () => {
  it('keeps FLAC at its native rate and channels while trimming edge silence', async () => {
    const h = makeHarness();
    const track = localFlac('t-flac-441', 'Song', { durationMs: 2_000 });
    h.register(track, {
      flac: { sampleRate: 44_100, channels: 2, bitsPerSample: 24 },
      spec: { channels: 2, durationSec: 2, leadingSilentSec: 0.25 }
    });
    const entry = entryFor('u1', track.id);

    h.engine.start(entry, track, 0);
    await flush();

    expect(h.contextRequests).toEqual([44_100]);
    expect(h.contexts).toHaveLength(1);
    const ctx = h.contexts[0]!;
    expect(ctx.decodeCalls).toHaveLength(1);
    expect(ctx.bufferSources).toHaveLength(1);
    const node = ctx.bufferSources[0]!;
    expect(node.buffer!.sampleRate).toBe(44_100);
    expect(node.buffer!.numberOfChannels).toBe(2);
    expect(node.startCalls[0]!.offset).toBeCloseTo(0.25, 6);
    expect(node.startCalls[0]!.duration).toBeCloseTo(1.75, 6);
    expect(h.calls.started).toEqual([entry]);
    expect(h.calls.durations.at(-1)).toBe(2_000);
    expect(h.calls.positions.length).toBeGreaterThan(0);
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });

  it('keeps the promoted next track intact when the next-next track is scheduled at the boundary', async () => {
    const h = makeHarness();
    const a = localFlac('t-chain-a', 'Chain A', { durationMs: 2_000 });
    const b = localFlac('t-chain-b', 'Chain B', { durationMs: 2_000 });
    const c = localFlac('t-chain-c', 'Chain C', { durationMs: 2_000 });
    for (const track of [a, b, c]) {
      h.register(track, {
        flac: { sampleRate: 44_100, channels: 2, bitsPerSample: 16 },
        spec: { channels: 2, durationSec: 2 }
      });
    }
    const ea = entryFor('ua-chain', a.id);
    const eb = entryFor('ub-chain', b.id);
    const ec = entryFor('uc-chain', c.id);

    h.engine.start(ea, a, 0);
    await flush();
    h.engine.setNext(eb, b);
    await flush();
    const ctx = h.contexts[0]!;
    expect(ctx.bufferSources).toHaveLength(2);

    ctx.bufferSources[0]!.emitEnded();
    expect(h.calls.boundaries).toEqual([[ea, eb]]);
    const second = ctx.bufferSources[1]!;
    // Mimic player.tsx scheduling the following track from onBoundary.
    h.engine.setNext(ec, c);
    await flush();

    const third = ctx.bufferSources[2]!;
    expect(ctx.bufferSources).toHaveLength(3);
    expect(second.stopCalls).toBe(0);
    const secondEnd = second.startCalls[0]!.when + second.startCalls[0]!.duration!;
    expect(second.startCalls[0]!.duration).toBeCloseTo(2, 6);
    expect(third.startCalls[0]!.when).toBeCloseTo(secondEnd, 6);

    second.emitEnded();
    expect(h.calls.boundaries).toEqual([[ea, eb], [eb, ec]]);
    expect(third.stopCalls).toBe(0);
    expect(h.engine.activeUid).toBe('uc-chain');
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });

  it('prefetches same-rate lossless FLAC even when the next track has no metadata rate', async () => {
    const h = makeHarness();
    const a = localFlac('t-norate-a', 'No-rate A', { durationMs: 2_000 });
    const b = localFlac('t-norate-b', 'No-rate B', { sampleRate: null, durationMs: 1_500 });
    h.register(a, {
      flac: { sampleRate: 44_100, channels: 2, bitsPerSample: 16 },
      spec: { channels: 2, durationSec: 2 }
    });
    h.register(b, {
      flac: { sampleRate: 44_100, channels: 2, bitsPerSample: 16 },
      spec: { channels: 2, durationSec: 1.5 }
    });
    const ea = entryFor('ua-norate', a.id);
    const eb = entryFor('ub-norate', b.id);

    h.engine.start(ea, a, 0);
    await flush();
    h.engine.setNext(eb, b);
    await flush();

    expect(h.contextRequests).toEqual([44_100]);
    const ctx = h.contexts[0]!;
    expect(ctx.bufferSources).toHaveLength(2);
    const first = ctx.bufferSources[0]!;
    const second = ctx.bufferSources[1]!;
    const firstEnd = first.startCalls[0]!.when + first.startCalls[0]!.duration!;
    expect(second.startCalls[0]!.when).toBeCloseTo(firstEnd, 6);
    expect(second.startCalls[0]!.offset).toBe(0);
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });

  it('prefetches a cloud next track immediately even when the local current track is long', async () => {
    const h = makeHarness();
    const local = localFlac('t-long-local', 'Long local', { sampleRate: 8_000, durationMs: 60_000 });
    const cloud = cloudFlac('t-next-cloud', 'Next cloud', { sampleRate: 8_000, durationMs: 2_000 });
    h.register(local, {
      flac: { sampleRate: 8_000, channels: 2, bitsPerSample: 16 },
      spec: { channels: 2, durationSec: 60 }
    });
    h.register(cloud, {
      flac: { sampleRate: 8_000, channels: 2, bitsPerSample: 16 },
      spec: { channels: 2, durationSec: 2 }
    });
    const eLocal = entryFor('u-long-local', local.id);
    const eCloud = entryFor('u-next-cloud', cloud.id);

    h.engine.start(eLocal, local, 0);
    await flush();
    h.engine.setNext(eCloud, cloud);
    await flush();

    const ctx = h.contexts[0]!;
    expect(ctx.decodeCalls).toHaveLength(2);
    expect(ctx.bufferSources).toHaveLength(2);
    const first = ctx.bufferSources[0]!;
    const second = ctx.bufferSources[1]!;
    const firstEnd = first.startCalls[0]!.when + first.startCalls[0]!.duration!;
    expect(second.startCalls[0]!.when).toBeCloseTo(firstEnd, 6);
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });

  it('schedules a cloud-streamed FLAC into a downloaded FLAC sample-continuously', async () => {
    const h = makeHarness();
    const cloud = cloudFlac('t-cloud-a', 'Cloud A', { durationMs: 2_000 });
    const downloaded = localFlac('t-local-b', 'Downloaded B', { durationMs: 1_500 });
    h.register(cloud, {
      flac: { sampleRate: 44_100, channels: 2, bitsPerSample: 24 },
      spec: { channels: 2, durationSec: 2, leadingSilentSec: 0.1, trailingSilentSec: 0.3 }
    });
    h.register(downloaded, {
      flac: { sampleRate: 44_100, channels: 2, bitsPerSample: 16 },
      spec: { channels: 2, durationSec: 1.5, leadingSilentSec: 0.2 }
    });
    const eCloud = entryFor('u-cloud-a', cloud.id);
    const eLocal = entryFor('u-local-b', downloaded.id);

    h.engine.start(eCloud, cloud, 0);
    await flush();
    h.engine.setNext(eLocal, downloaded);
    await flush();

    expect(h.contextRequests).toEqual([44_100]);
    const ctx = h.contexts[0]!;
    expect(ctx.bufferSources).toHaveLength(2);
    const first = ctx.bufferSources[0]!;
    const second = ctx.bufferSources[1]!;
    expect(first.buffer!.sampleRate).toBe(44_100);
    expect(second.buffer!.sampleRate).toBe(44_100);
    const firstEnd = first.startCalls[0]!.when + first.startCalls[0]!.duration!;
    expect(second.startCalls[0]!.when).toBeCloseTo(firstEnd, 6);
    expect(second.startCalls[0]!.offset).toBeCloseTo(0.2, 6);
    expect(h.calls.ended).toBe(0);
    expect(h.calls.errors).toEqual([]);

    first.emitEnded();
    expect(h.calls.ended).toBe(0);
    expect(h.calls.boundaries).toEqual([[eCloud, eLocal]]);
    expect(h.engine.activeUid).toBe('u-local-b');
    h.engine.dispose();
  });

  it('keeps a lossless medley sample-continuous after trimming edge silence at native rate', async () => {
    const h = makeHarness();
    const a = localFlac('t-medley-a', 'Medley A', { durationMs: 2_000 });
    const b = localFlac('t-medley-b', 'Medley B', { durationMs: 1_500 });
    h.register(a, {
      flac: { sampleRate: 44_100, channels: 2, bitsPerSample: 16 },
      spec: { channels: 2, durationSec: 2, leadingSilentSec: 0.25, trailingSilentSec: 0.5 }
    });
    h.register(b, {
      flac: { sampleRate: 44_100, channels: 2, bitsPerSample: 16 },
      spec: { channels: 2, durationSec: 1.5, leadingSilentSec: 0.2 }
    });
    const ea = entryFor('ua-medley', a.id);
    const eb = entryFor('ub-medley', b.id);

    h.engine.start(ea, a, 0);
    await flush();
    h.engine.setNext(eb, b);
    await flush();

    expect(h.contextRequests).toEqual([44_100]);
    const ctx = h.contexts[0]!;
    expect(ctx.bufferSources).toHaveLength(2);
    const first = ctx.bufferSources[0]!;
    const second = ctx.bufferSources[1]!;
    expect(first.startCalls[0]!.offset).toBeCloseTo(0.25, 6);
    expect(first.startCalls[0]!.duration).toBeCloseTo(1.285, 4);
    expect(second.startCalls[0]!.offset).toBeCloseTo(0.2, 6);
    expect(second.startCalls[0]!.duration).toBeCloseTo(1.3, 6);
    const firstEnd = first.startCalls[0]!.when + first.startCalls[0]!.duration!;
    expect(second.startCalls[0]!.when).toBeCloseTo(firstEnd, 6);
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });

  it('decodes 96 kHz FLAC at 96 kHz and keeps MP3 at its 44.1 kHz metadata rate', async () => {
    const h = makeHarness();
    const hiRes = localFlac('t-hires', 'Hi-Res', { sampleRate: 96_000, durationMs: 1_000 });
    h.register(hiRes, {
      flac: { sampleRate: 96_000, channels: 2, bitsPerSample: 24 },
      spec: { channels: 2, durationSec: 1 }
    });
    h.engine.start(entryFor('u-hires', hiRes.id), hiRes, 0);
    await flush();
    expect(h.contextRequests).toEqual([96_000]);
    expect(h.contexts[0]!.bufferSources[0]!.buffer!.sampleRate).toBe(96_000);

    h.engine.stop();
    const mp3 = makeTrack({
      id: 't-mp3',
      title: 'MP3 320',
      path: '/music/mp3.mp3',
      format: 'MP3',
      sampleRate: 44_100,
      durationMs: 1_000
    });
    h.register(mp3, {
      bytes: new TextEncoder().encode('ID3mock-mp3-bytes'),
      spec: { channels: 2, durationSec: 1 }
    });
    h.engine.start(entryFor('u-mp3', mp3.id), mp3, 0);
    await flush();

    expect(h.contextRequests).toEqual([96_000, 44_100]);
    const mp3Ctx = h.contexts[1]!;
    expect(mp3Ctx.sampleRate).toBe(44_100);
    expect(mp3Ctx.bufferSources[0]!.buffer!.sampleRate).toBe(44_100);
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });

  it('uses a system-default context when neither FLAC info nor metadata provides a rate', async () => {
    const h = makeHarness({ defaultSampleRate: 44_100 });
    const track = makeTrack({
      id: 't-unknown',
      title: 'Unknown rate',
      format: 'MP3',
      sampleRate: null,
      durationMs: 1_000
    });
    h.register(track, {
      bytes: new TextEncoder().encode('ID3unknown-rate'),
      spec: { channels: 2, durationSec: 1 }
    });

    h.engine.start(entryFor('u-unknown', track.id), track, 0);
    await flush();

    expect(h.contextRequests).toEqual([null]);
    expect(h.contexts[0]!.sampleRate).toBe(44_100);
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });

  it('preserves mono and folds surround only when the output cannot expose it', async () => {
    const monoHarness = makeHarness();
    const mono = localFlac('t-mono', 'Mono', { sampleRate: 48_000, durationMs: 1_000 });
    monoHarness.register(mono, {
      flac: { sampleRate: 48_000, channels: 1, bitsPerSample: 16 },
      spec: { channels: 1, durationSec: 1 }
    });
    monoHarness.engine.start(entryFor('u-mono', mono.id), mono, 0);
    await flush();
    expect(monoHarness.contexts[0]!.bufferSources[0]!.buffer!.numberOfChannels).toBe(1);
    expect(monoHarness.contexts[0]!.buffers).toHaveLength(1);
    monoHarness.engine.dispose();

    const stereoOut = makeHarness({ maxOutputChannels: 2 });
    const surround = localFlac('t-surround', 'Surround', { sampleRate: 48_000, durationMs: 1_000 });
    stereoOut.register(surround, {
      flac: { sampleRate: 48_000, channels: 6, bitsPerSample: 24 },
      spec: { channels: 6, durationSec: 1 }
    });
    stereoOut.engine.start(entryFor('u-surround', surround.id), surround, 0);
    await flush();
    expect(stereoOut.contexts[0]!.bufferSources[0]!.buffer!.numberOfChannels).toBe(2);
    stereoOut.engine.dispose();

    const surroundOut = makeHarness({ maxOutputChannels: 6 });
    surroundOut.register(surround, {
      flac: { sampleRate: 48_000, channels: 6, bitsPerSample: 24 },
      spec: { channels: 6, durationSec: 1 }
    });
    surroundOut.engine.start(entryFor('u-surround', surround.id), surround, 0);
    await flush();
    const native = surroundOut.contexts[0]!;
    expect(native.bufferSources[0]!.buffer!.numberOfChannels).toBe(6);
    expect(native.destination.channelCount).toBe(6);
    surroundOut.engine.dispose();
  });
});

describe('SeamlessAudioEngine normalized (legacy) mode', () => {
  it('normalizes mono to 48 kHz stereo and trims edge silence when lossless is off', async () => {
    const h = makeHarness({ losslessAudio: false });
    const track = localFlac('t-legacy', 'Legacy', { sampleRate: 44_100, durationMs: 2_000 });
    h.register(track, {
      flac: { sampleRate: 44_100, channels: 1, bitsPerSample: 16 },
      spec: { channels: 1, durationSec: 2, leadingSilentSec: 0.25 }
    });

    h.engine.start(entryFor('u-legacy', track.id), track, 0);
    await flush();

    expect(h.contextRequests).toEqual([48_000]);
    const ctx = h.contexts[0]!;
    expect(ctx.decodeCalls).toHaveLength(1);
    const node = ctx.bufferSources[0]!;
    expect(node.buffer!.sampleRate).toBe(48_000);
    expect(node.buffer!.numberOfChannels).toBe(2);
    expect(node.buffer!.length).toBe(2 * 48_000);
    expect(node.startCalls[0]!.offset).toBeCloseTo(0.25, 6);
    expect(node.startCalls[0]!.duration).toBeCloseTo(1.75, 6);
    expect(h.calls.durations.at(-1)).toBe(2_000);
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });

  it('switches pipeline mode for subsequent starts through setLosslessAudio', async () => {
    const h = makeHarness({ losslessAudio: true });
    const track = localFlac('t-toggle', 'Toggle', { sampleRate: 44_100, durationMs: 2_000 });
    h.register(track, {
      flac: { sampleRate: 44_100, channels: 2, bitsPerSample: 16 },
      spec: { channels: 2, durationSec: 2, leadingSilentSec: 0.25 }
    });
    const entry = entryFor('u-toggle', track.id);

    h.engine.start(entry, track, 0);
    await flush();
    expect(h.contexts[0]!.bufferSources[0]!.startCalls[0]!.offset).toBeCloseTo(0.25, 6);

    h.engine.stop();
    h.engine.setLosslessAudio(false);
    h.register(track, {
      flac: { sampleRate: 44_100, channels: 2, bitsPerSample: 16 },
      spec: { channels: 2, durationSec: 2, leadingSilentSec: 0.25 }
    });
    h.engine.start(entry, track, 0);
    await flush();

    expect(h.contextRequests).toEqual([44_100, 48_000]);
    const legacyCtx = h.contexts[1]!;
    expect(legacyCtx.bufferSources[0]!.startCalls[0]!.offset).toBeCloseTo(0.25, 6);
    h.engine.dispose();
  });
});

describe('SeamlessAudioEngine gapless and rate boundaries', () => {
  it('schedules same-rate next tracks sample-continuously on one context', async () => {
    const h = makeHarness();
    const a = localFlac('t-a', 'A', { durationMs: 5_000 });
    const b = localFlac('t-b', 'B', { durationMs: 3_000 });
    h.register(a, {
      flac: { sampleRate: 44_100, channels: 2, bitsPerSample: 16 },
      spec: { channels: 2, durationSec: 5 }
    });
    h.register(b, {
      flac: { sampleRate: 44_100, channels: 2, bitsPerSample: 16 },
      spec: { channels: 2, durationSec: 3 }
    });
    const ea = entryFor('ua', a.id);
    const eb = entryFor('ub', b.id);

    h.engine.start(ea, a, 0);
    await flush();
    h.engine.setNext(eb, b);
    await flush();

    expect(h.contextRequests).toEqual([44_100]);
    expect(h.contexts).toHaveLength(1);
    const ctx = h.contexts[0]!;
    expect(ctx.decodeCalls).toHaveLength(2);
    expect(ctx.bufferSources).toHaveLength(2);
    const first = ctx.bufferSources[0]!;
    const second = ctx.bufferSources[1]!;
    const firstEnd = first.startCalls[0]!.when + first.startCalls[0]!.duration!;
    expect(second.startCalls[0]!.when).toBeCloseTo(firstEnd, 6);
    expect(second.startCalls[0]!.offset).toBe(0);
    expect(h.calls.ended).toBe(0);
    expect(h.calls.boundaries).toEqual([]);

    first.emitEnded();

    expect(h.calls.ended).toBe(0);
    expect(h.calls.boundaries).toEqual([[ea, eb]]);
    expect(h.calls.started).toEqual([ea, eb]);
    expect(h.engine.activeUid).toBe('ub');
    h.engine.dispose();
  });

  it('schedules mono and stereo lossless tracks sample-continuously on the stereo destination', async () => {
    const h = makeHarness({ maxOutputChannels: 2 });
    const stereo = localFlac('t-st-mon', 'Stereo', { durationMs: 2_000 });
    const mono = localFlac('t-mon-st', 'Mono', { durationMs: 2_000 });
    h.register(stereo, {
      flac: { sampleRate: 44_100, channels: 2, bitsPerSample: 16 },
      spec: { channels: 2, durationSec: 2 }
    });
    h.register(mono, {
      flac: { sampleRate: 44_100, channels: 1, bitsPerSample: 16 },
      spec: { channels: 1, durationSec: 2 }
    });
    const es = entryFor('u-st-mon', stereo.id);
    const em = entryFor('u-mon-st', mono.id);

    h.engine.start(es, stereo, 0);
    await flush();
    h.engine.setNext(em, mono);
    await flush();

    const ctx = h.contexts[0]!;
    expect(ctx.bufferSources).toHaveLength(2);
    const first = ctx.bufferSources[0]!;
    const second = ctx.bufferSources[1]!;
    expect(first.buffer!.numberOfChannels).toBe(2);
    expect(second.buffer!.numberOfChannels).toBe(1);
    const firstEnd = first.startCalls[0]!.when + first.startCalls[0]!.duration!;
    expect(second.startCalls[0]!.when).toBeCloseTo(firstEnd, 6);
    expect(ctx.destination.channelCount).toBe(2);
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });

  it('does not prefetch a different-rate next track and starts a new context at its rate', async () => {
    const h = makeHarness();
    const a = localFlac('t-44', '44 kHz', { durationMs: 5_000 });
    const b = localFlac('t-48', '48 kHz', { sampleRate: 48_000, durationMs: 2_000 });
    h.register(a, {
      flac: { sampleRate: 44_100, channels: 2, bitsPerSample: 16 },
      spec: { channels: 2, durationSec: 5 }
    });
    h.register(b, {
      flac: { sampleRate: 48_000, channels: 2, bitsPerSample: 24 },
      spec: { channels: 2, durationSec: 2 }
    });
    const ea = entryFor('ua', a.id);
    const eb = entryFor('ub', b.id);

    h.engine.start(ea, a, 0);
    await flush();
    h.engine.setNext(eb, b);
    await flush();

    expect(h.contextRequests).toEqual([44_100]);
    expect(h.contexts[0]!.decodeCalls).toHaveLength(1);
    expect(h.contexts[0]!.bufferSources).toHaveLength(1);

    h.contexts[0]!.bufferSources[0]!.emitEnded();
    expect(h.calls.ended).toBe(1);
    expect(h.calls.boundaries).toEqual([]);
    expect(h.engine.activeUid).toBeNull();

    h.engine.start(eb, b, 0);
    await flush();

    expect(h.contextRequests).toEqual([44_100, 48_000]);
    expect(h.contexts[0]!.closeCalls).toBe(1);
    expect(h.contexts[1]!.sampleRate).toBe(48_000);
    expect(h.contexts[1]!.bufferSources).toHaveLength(1);
    expect(h.engine.activeUid).toBe('ub');
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });

  it('skips early next-track decoding when active plus next PCM exceeds the memory limit', async () => {
    const h = makeHarness({ memoryLimitBytes: 2_000_000 });
    const a = localFlac('t-mem-a', 'A', { durationMs: 5_000 });
    const b = localFlac('t-mem-b', 'B', { durationMs: 5_000 });
    h.register(a, {
      flac: { sampleRate: 44_100, channels: 2, bitsPerSample: 16 },
      spec: { channels: 2, durationSec: 5 }
    });
    h.register(b, {
      flac: { sampleRate: 44_100, channels: 2, bitsPerSample: 16 },
      spec: { channels: 2, durationSec: 5 }
    });
    const ea = entryFor('ua', a.id);
    const eb = entryFor('ub', b.id);

    h.engine.start(ea, a, 0);
    await flush();
    h.engine.setNext(eb, b);
    await flush();

    const ctx = h.contexts[0]!;
    expect(ctx.decodeCalls).toHaveLength(1);
    expect(ctx.bufferSources).toHaveLength(1);

    ctx.bufferSources[0]!.emitEnded();
    expect(h.calls.ended).toBe(1);

    h.engine.start(eb, b, 0);
    await flush();

    expect(h.contextRequests).toEqual([44_100]);
    expect(ctx.decodeCalls).toHaveLength(2);
    expect(ctx.bufferSources).toHaveLength(2);
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });
});

describe('SeamlessAudioEngine streaming fallback and errors', () => {
  it('streams over-limit tracks through HTMLAudioElement at the sniffed FLAC rate', async () => {
    const h = makeHarness({ memoryLimitBytes: 1_000_000 });
    const track = localFlac('t-long', 'Long', { durationMs: 5_000, sampleRate: 48_000 });
    h.register(track, {
      flac: { sampleRate: 44_100, channels: 2, bitsPerSample: 24 },
      spec: { channels: 2, durationSec: 5 }
    });
    const entry = entryFor('u-long', track.id);

    h.engine.start(entry, track, 1_000);
    await flush();

    expect(h.fetches).toEqual([{ url: h.urlFor(track.id), range: 'bytes=0-63' }]);
    expect(h.contextRequests).toEqual([44_100]);
    expect(h.contexts).toHaveLength(1);
    expect(h.contexts[0]!.decodeCalls).toEqual([]);
    expect(h.audios).toHaveLength(1);
    const audio = h.audios[0]!;
    expect(audio.src).toBe(h.urlFor(track.id));
    expect(audio.playCalls).toBeGreaterThan(0);
    expect(h.engine.activeUid).toBe('u-long');
    expect(h.engine.isPlaying).toBe(true);
    expect(h.calls.started).toEqual([entry]);
    expect(h.calls.errors).toEqual([]);

    audio.emitEnded();

    expect(h.calls.ended).toBe(1);
    expect(h.contexts[0]!.closeCalls).toBe(1);
    expect(h.engine.activeUid).toBeNull();
    h.engine.dispose();
  });

  it('supports pause, resume, seek and stop on the streaming fallback', async () => {
    const h = makeHarness({ memoryLimitBytes: 1_000_000 });
    const track = localFlac('t-long-controls', 'Long controls', { durationMs: 5_000 });
    h.register(track, {
      flac: { sampleRate: 44_100, channels: 2, bitsPerSample: 24 },
      spec: { channels: 2, durationSec: 5 }
    });
    const entry = entryFor('u-controls', track.id);

    h.engine.start(entry, track, 0);
    await flush();
    const audio = h.audios[0]!;
    const ctx = h.contexts[0]!;
    expect(ctx.state).toBe('running');
    expect(audio.paused).toBe(false);

    audio.emitLoadedMetadata(5);
    audio.emitTimeUpdate(1.25);
    expect(h.engine.getPositionMs()).toBe(1250);
    h.engine.pause();
    expect(audio.paused).toBe(true);
    expect(ctx.state).toBe('suspended');
    expect(h.calls.positions.at(-1)?.[0]).toBe(1250);

    const playsBefore = audio.playCalls;
    h.engine.resume();
    expect(audio.playCalls).toBeGreaterThan(playsBefore);
    expect(audio.paused).toBe(false);
    expect(ctx.state).toBe('running');

    h.engine.seek(3_000);
    expect(audio.currentTime).toBeCloseTo(3, 5);
    expect(h.calls.positions.at(-1)?.[0]).toBe(3000);

    h.engine.stop();
    expect(h.engine.activeUid).toBeNull();
    expect(ctx.closeCalls).toBe(1);
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });

  it('falls back to track metadata rate or the system default when sniffing is not FLAC', async () => {
    const withMeta = makeHarness({ memoryLimitBytes: 1_000_000 });
    const mp3 = makeTrack({
      id: 't-long-mp3',
      title: 'Long MP3',
      format: 'MP3',
      sampleRate: 48_000,
      durationMs: 10_000
    });
    withMeta.register(mp3, {
      bytes: new TextEncoder().encode('ID3not-a-flac-header'),
      spec: { channels: 2, durationSec: 10 }
    });
    withMeta.engine.start(entryFor('u-mp3', mp3.id), mp3, 0);
    await flush();
    expect(withMeta.fetches).toEqual([{ url: withMeta.urlFor(mp3.id), range: 'bytes=0-63' }]);
    expect(withMeta.contextRequests).toEqual([48_000]);
    expect(withMeta.audios).toHaveLength(1);
    withMeta.engine.dispose();

    const unknown = makeHarness({ memoryLimitBytes: 1_000_000, defaultSampleRate: 44_100 });
    const noRate = makeTrack({
      id: 't-long-unknown',
      title: 'Long unknown',
      format: 'MP3',
      sampleRate: null,
      durationMs: 10_000
    });
    unknown.register(noRate, {
      bytes: new TextEncoder().encode('ID3another-non-flac'),
      spec: { channels: 2, durationSec: 10 }
    });
    unknown.engine.start(entryFor('u-unknown', noRate.id), noRate, 0);
    await flush();
    expect(unknown.contextRequests).toEqual([null]);
    expect(unknown.contexts[0]!.sampleRate).toBe(44_100);
    expect(unknown.calls.errors).toEqual([]);
    unknown.engine.dispose();
  });

  it('reports fetch and decode failures and clears active state without crashing', async () => {
    const h = makeHarness();
    const missing = localFlac('t-missing', 'Missing');
    h.engine.start(entryFor('u-missing', missing.id), missing, 0);
    await flush();

    expect(h.calls.errors).toHaveLength(1);
    expect(h.calls.errors[0]![2]).toContain('Couldn’t play “Missing”');
    expect(h.engine.activeUid).toBeNull();
    expect(h.engine.isPlaying).toBe(false);

    const bad = localFlac('t-bad', 'Bad');
    h.register(bad, {
      flac: { sampleRate: 44_100, channels: 2, bitsPerSample: 16 },
      spec: null
    });
    h.engine.start(entryFor('u-bad', bad.id), bad, 0);
    await flush();

    expect(h.calls.errors).toHaveLength(2);
    expect(h.calls.errors[1]![2]).toContain('Couldn’t play “Bad”');
    expect(h.engine.activeUid).toBeNull();
    h.engine.dispose();
  });
});

describe('SeamlessAudioEngine multichannel transitions', () => {
  it('keeps the active destination layout while prefetching a different-channel next track', async () => {
    const h = makeHarness({ maxOutputChannels: 6 });
    const stereo = localFlac('t-stereo', 'Stereo', { durationMs: 5_000 });
    const surround = localFlac('t-6ch', 'Surround', { durationMs: 3_000 });
    h.register(stereo, {
      flac: { sampleRate: 44_100, channels: 2, bitsPerSample: 24 },
      spec: { channels: 2, durationSec: 5 }
    });
    h.register(surround, {
      flac: { sampleRate: 44_100, channels: 6, bitsPerSample: 24 },
      spec: { channels: 6, durationSec: 3 }
    });
    const eStereo = entryFor('u-stereo', stereo.id);
    const eSurround = entryFor('u-6ch', surround.id);

    h.engine.start(eStereo, stereo, 0);
    await flush();
    const ctx = h.contexts[0]!;
    expect(ctx.destination.channelCount).toBe(2);
    expect(ctx.bufferSources).toHaveLength(1);

    h.engine.setNext(eSurround, surround);
    await flush();

    expect(ctx.decodeCalls).toHaveLength(2);
    expect(ctx.destination.channelCount).toBe(2);
    expect(ctx.bufferSources).toHaveLength(1);
    expect(h.calls.ended).toBe(0);
    expect(h.calls.boundaries).toEqual([]);

    ctx.bufferSources[0]!.emitEnded();
    expect(h.calls.ended).toBe(1);
    expect(h.calls.boundaries).toEqual([]);
    expect(h.engine.activeUid).toBeNull();

    h.engine.start(eSurround, surround, 0);
    await flush();

    expect(h.contextRequests).toEqual([44_100]);
    expect(ctx.destination.channelCount).toBe(6);
    expect(ctx.bufferSources).toHaveLength(2);
    expect(ctx.bufferSources[1]!.buffer!.numberOfChannels).toBe(6);
    expect(h.engine.activeUid).toBe('u-6ch');
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });

  it('applies channel-aware normalization and resets layout when switching to legacy stereo', async () => {
    const h = makeHarness({ maxOutputChannels: 6 });
    h.engine.setAudioChain('rock', true);
    const surround = localFlac('t-mix-6', 'Surround mix', { sampleRate: 48_000, durationMs: 1_000 });
    const stereo = localFlac('t-mix-2', 'Stereo mix', { sampleRate: 48_000, durationMs: 1_000 });
    h.register(surround, {
      flac: { sampleRate: 48_000, channels: 6, bitsPerSample: 24 },
      spec: { channels: 6, durationSec: 1 }
    });
    h.register(stereo, {
      flac: { sampleRate: 48_000, channels: 2, bitsPerSample: 16 },
      spec: { channels: 2, durationSec: 1 }
    });
    const eSurround = entryFor('u-mix-6', surround.id);
    const eStereo = entryFor('u-mix-2', stereo.id);

    h.engine.start(eSurround, surround, 0);
    await flush();
    const ctx = h.contexts[0]!;
    expect(ctx.destination.channelCount).toBe(6);
    expect(ctx.compressors.every((compressor) => compressor.connections.length === 0)).toBe(true);

    h.engine.stop();
    h.engine.setLosslessAudio(false);
    h.engine.start(eStereo, stereo, 0);
    await flush();

    expect(h.contextRequests).toEqual([48_000]);
    expect(ctx.destination.channelCount).toBe(2);
    expect(ctx.compressors.at(-1)!.connections).toEqual([ctx.gains[1]]);
    expect(ctx.bufferSources.at(-1)!.buffer!.numberOfChannels).toBe(2);
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });

  it('prefetches gaplessly when metadata rates are absent on a default-rate context', async () => {
    const h = makeHarness({ defaultSampleRate: 48_000 });
    const a = makeTrack({
      id: 't-default-a',
      title: 'Default A',
      format: 'MP3',
      sampleRate: null,
      durationMs: 5_000
    });
    const b = makeTrack({
      id: 't-default-b',
      title: 'Default B',
      format: 'MP3',
      sampleRate: null,
      durationMs: 3_000
    });
    h.register(a, {
      bytes: new TextEncoder().encode('ID3default-a'),
      spec: { channels: 2, durationSec: 5 }
    });
    h.register(b, {
      bytes: new TextEncoder().encode('ID3default-b'),
      spec: { channels: 2, durationSec: 3 }
    });
    const ea = entryFor('u-default-a', a.id);
    const eb = entryFor('u-default-b', b.id);

    h.engine.start(ea, a, 0);
    await flush();
    h.engine.setNext(eb, b);
    await flush();

    const ctx = h.contexts[0]!;
    expect(h.contextRequests).toEqual([null]);
    expect(ctx.decodeCalls).toHaveLength(2);
    expect(ctx.bufferSources).toHaveLength(2);
    const first = ctx.bufferSources[0]!;
    const second = ctx.bufferSources[1]!;
    expect(second.startCalls[0]!.when).toBeCloseTo(
      first.startCalls[0]!.when + first.startCalls[0]!.duration!,
      6
    );
    first.emitEnded();
    expect(h.calls.boundaries).toEqual([[ea, eb]]);
    expect(h.calls.ended).toBe(0);
    expect(h.engine.activeUid).toBe('u-default-b');
    h.engine.dispose();
  });

  it('accounts for the temporary stereo downmix copy in the memory budget', async () => {
    const h = makeHarness({ memoryLimitBytes: 6_000_000, maxOutputChannels: 2 });
    const surround = localFlac('t-peak', 'Surround peak', { durationMs: 5_000 });
    h.register(surround, {
      flac: { sampleRate: 44_100, channels: 6, bitsPerSample: 24 },
      spec: { channels: 6, durationSec: 5 }
    });
    const entry = entryFor('u-peak', surround.id);

    h.engine.start(entry, surround, 0);
    await flush();
    await flush();

    expect(h.contexts).toHaveLength(1);
    expect(h.contexts[0]!.decodeCalls).toEqual([]);
    expect(h.audios).toHaveLength(1);
    expect(h.audios[0]!.src).toBe(h.urlFor(surround.id));
    expect(h.engine.activeUid).toBe('u-peak');
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });

  it('falls back to streaming when FLAC STREAMINFO shows a multichannel track exceeds the budget', async () => {
    const h = makeHarness({ memoryLimitBytes: 2_000_000, maxOutputChannels: 6 });
    const track = localFlac('t-6ch-long', 'Long surround', { durationMs: 5_000 });
    h.register(track, {
      flac: { sampleRate: 44_100, channels: 6, bitsPerSample: 24 },
      spec: { channels: 6, durationSec: 5 }
    });
    const entry = entryFor('u-6ch-long', track.id);

    h.engine.start(entry, track, 0);
    await flush();
    await flush();

    expect(h.contextRequests).toEqual([44_100]);
    expect(h.contexts).toHaveLength(1);
    expect(h.contexts[0]!.decodeCalls).toEqual([]);
    expect(h.audios).toHaveLength(1);
    expect(h.audios[0]!.src).toBe(h.urlFor(track.id));
    expect(h.fetches).toEqual([{ url: h.urlFor(track.id), range: null }]);
    expect(h.engine.activeUid).toBe('u-6ch-long');
    expect(h.engine.isPlaying).toBe(true);
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });

  it('skips next-track prefetch when the decoded FLAC channel count would exceed the budget', async () => {
    const h = makeHarness({ memoryLimitBytes: 4_000_000, maxOutputChannels: 2 });
    const active = localFlac('t-stereo-mem', 'Stereo', { durationMs: 5_000 });
    const next = localFlac('t-6ch-mem', 'Surround next', { durationMs: 5_000 });
    h.register(active, {
      flac: { sampleRate: 44_100, channels: 2, bitsPerSample: 24 },
      spec: { channels: 2, durationSec: 5 }
    });
    h.register(next, {
      flac: { sampleRate: 44_100, channels: 6, bitsPerSample: 24 },
      spec: { channels: 6, durationSec: 5 }
    });
    const eActive = entryFor('u-active', active.id);
    const eNext = entryFor('u-next', next.id);

    h.engine.start(eActive, active, 0);
    await flush();
    h.engine.setNext(eNext, next);
    await flush();

    const ctx = h.contexts[0]!;
    expect(ctx.decodeCalls).toHaveLength(1);
    expect(ctx.bufferSources).toHaveLength(1);
    expect(h.fetches.filter((fetch) => !fetch.range)).toHaveLength(2);
    expect(h.calls.errors).toEqual([]);
    h.engine.dispose();
  });
});
