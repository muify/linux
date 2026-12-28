import { describe, expect, it, vi } from 'vitest';
import type { CloudTrackLink, QueueEntry, Track } from '../src/shared/types';
import { planPlaybackTrack, playbackEngineKind, shouldStopInactiveEngine } from '../src/renderer/src/state/player-logic';
import { StreamingAudioEngine } from '../src/renderer/src/state/streaming-engine';
import type { StreamingEngineCallbacks } from '../src/renderer/src/state/streaming-engine';
import { makeTrack } from './helpers';
import { FakeAudioContext, FakeAudioElement } from './fake-web-audio';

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
    contentType: 'audio/mpeg',
    provider: null,
    license: null,
    sourceUrl: null,
    updatedAt: 1,
    ...overrides
  };
}

function streamTrack(id: string, title = 'Stream Track', overrides: Partial<Track> = {}): Track {
  return makeTrack({
    id,
    title,
    path: '',
    durationMs: 100000,
    source: 'cloud',
    cloud: cloudLink(),
    ...overrides
  });
}

function entryFor(uid: string, trackId: string): QueueEntry {
  return { uid, trackId };
}

function audioUrl(id: string): string {
  return `muify://audio/${encodeURIComponent(id)}`;
}

interface HarnessOptions {
  configureAudio?: (audio: FakeAudioElement) => void;
  withBufferingCallback?: boolean;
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
  const callbacks: StreamingEngineCallbacks = {
    onPosition: (positionMs, durationMs) => calls.positions.push([positionMs, durationMs]),
    onDuration: (durationMs) => calls.durations.push(durationMs),
    onStarted: (entry) => calls.started.push(entry),
    onBoundary: (from, to) => calls.boundaries.push([from, to]),
    onEnded: () => {
      calls.ended += 1;
    },
    onPlaybackError: (entry, track, message) => calls.errors.push([entry, track, message]),
    ...(options.withBufferingCallback === false
      ? {}
      : { onBufferingChange: (buffering: boolean) => calls.buffering.push(buffering) })
  };
  const ctx = new FakeAudioContext();
  const audios: FakeAudioElement[] = [];
  let contextCreates = 0;
  const engine = new StreamingAudioEngine(callbacks, {
    createAudio: () => {
      const audio = new FakeAudioElement();
      options.configureAudio?.(audio);
      audios.push(audio);
      return audio as unknown as HTMLAudioElement;
    },
    createContext: () => {
      contextCreates += 1;
      return ctx as unknown as AudioContext;
    }
  });
  return { engine, callbacks, calls, ctx, audios, contextCreates: () => contextCreates };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('StreamingAudioEngine start', () => {
  it('starts the cloud stream URL, plays through the shared Web Audio chain and reports callbacks', () => {
    const track = streamTrack('tr/1 x', 'Alpha');
    const entry = entryFor('u1', track.id);
    const { engine, calls, ctx, audios } = makeHarness();
    engine.start(entry, track, 0);
    expect(audios).toHaveLength(1);
    const audio = audios[0]!;
    expect(audio.src).toBe(audioUrl(track.id));
    expect(audio.preload).toBe('auto');
    expect(audio.crossOrigin).toBe('anonymous');
    expect(audio.loadCalls).toBe(1);
    expect(audio.playCalls).toBe(1);
    expect(audio.paused).toBe(false);
    expect(engine.activeUid).toBe('u1');
    expect(engine.isPlaying).toBe(true);
    expect(ctx.state).toBe('running');
    expect(ctx.sources).toHaveLength(1);
    expect(ctx.sources[0]!.audio).toBe(audio);
    expect(ctx.sources[0]!.connections).toEqual([ctx.gains[0]]);
    expect(calls.started).toEqual([entry]);
    expect(calls.durations).toContain(100000);
    expect(calls.errors).toEqual([]);
  });

  it('reports the requested start position before metadata is available', () => {
    const track = streamTrack('tr-1', 'Alpha');
    const entry = entryFor('u1', track.id);
    const { engine, calls, audios } = makeHarness();
    engine.start(entry, track, 42000);
    const audio = audios[0]!;
    expect(audio.currentTime).toBe(0);
    expect(calls.positions.at(-1)).toEqual([42000, 100000]);
  });

  it('applies a pending seek when metadata arrives', () => {
    const track = streamTrack('tr-1', 'Alpha');
    const entry = entryFor('u1', track.id);
    const { engine, calls, audios } = makeHarness();
    engine.start(entry, track, 42000);
    const audio = audios[0]!;
    audio.emitLoadedMetadata(180);
    expect(audio.currentTime).toBeCloseTo(42, 5);
    expect(calls.durations.at(-1)).toBe(180000);
    expect(calls.positions.at(-1)).toEqual([42000, 180000]);
  });

  it('applies the pending seek immediately when metadata is already ready', () => {
    const track = streamTrack('tr-1', 'Alpha');
    const entry = entryFor('u1', track.id);
    const { engine, calls, audios } = makeHarness({
      configureAudio: (audio) => {
        audio.autoMetadata = { duration: 200, readyState: 2 };
      }
    });
    engine.start(entry, track, 15000);
    const audio = audios[0]!;
    expect(audio.currentTime).toBeCloseTo(15, 5);
    expect(calls.durations.at(-1)).toBe(200000);
    expect(calls.positions.at(-1)).toEqual([15000, 200000]);
  });

  it('reports a playback error when Web Audio is unavailable', () => {
    const track = streamTrack('tr-1', 'Alpha');
    const entry = entryFor('u1', track.id);
    const calls: Array<[QueueEntry, Track, string]> = [];
    const engine = new StreamingAudioEngine(
      {
        onPosition: () => undefined,
        onDuration: () => undefined,
        onStarted: () => undefined,
        onBoundary: () => undefined,
        onEnded: () => undefined,
        onPlaybackError: (e, t, m) => calls.push([e, t, m])
      },
      {
        createAudio: () => {
          throw new Error('should not create audio');
        },
        createContext: () => {
          throw new Error('no audio context');
        }
      }
    );
    engine.start(entry, track, 0);
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toEqual(entry);
    expect(calls[0]![1]).toBe(track);
    expect(calls[0]![2]).toMatch(/Web Audio/i);
    expect(engine.activeUid).toBeNull();
  });
});

describe('StreamingAudioEngine progress events', () => {
  it('emits position on timeupdate and duration on durationchange', () => {
    const track = streamTrack('tr-1', 'Alpha');
    const entry = entryFor('u1', track.id);
    const { engine, calls, audios } = makeHarness();
    engine.start(entry, track, 0);
    const audio = audios[0]!;
    audio.emitLoadedMetadata(100);
    audio.emitTimeUpdate(12.345);
    expect(calls.positions.at(-1)).toEqual([12345, 100000]);
    audio.duration = 95.5;
    audio.emit('durationchange');
    expect(calls.durations.at(-1)).toBe(95500);
  });

  it('tracks buffering transitions without duplicate emissions', () => {
    const track = streamTrack('tr-1', 'Alpha');
    const entry = entryFor('u1', track.id);
    const { engine, calls, audios } = makeHarness();
    engine.start(entry, track, 0);
    const audio = audios[0]!;
    expect(calls.buffering).toEqual([]);
    audio.emit('waiting');
    audio.emit('waiting');
    audio.emit('playing');
    audio.emit('stalled');
    audio.emit('canplay');
    expect(calls.buffering).toEqual([true, false, true, false]);
  });

  it('ignores buffering and status events from the preloaded next element', () => {
    const first = streamTrack('tr-a', 'A');
    const second = streamTrack('tr-b', 'B');
    const entryA = entryFor('ua', first.id);
    const entryB = entryFor('ub', second.id);
    const { engine, calls, audios } = makeHarness();
    engine.start(entryA, first, 0);
    engine.setNext(entryB, second);
    const audioB = audios[1]!;
    audioB.emit('waiting');
    audioB.emit('stalled');
    audioB.emit('timeupdate');
    audioB.emitTimeUpdate(5);
    audioB.emit('durationchange');
    expect(calls.buffering).toEqual([]);
    expect(calls.positions.filter(([pos]) => pos === 5000)).toEqual([]);
    expect(calls.durations.filter((d) => d === second.durationMs)).toHaveLength(1);
  });

  it('works without the optional buffering callback', () => {
    const track = streamTrack('tr-1', 'Alpha');
    const entry = entryFor('u1', track.id);
    const { engine, audios } = makeHarness({ withBufferingCallback: false });
    engine.start(entry, track, 0);
    expect(() => audios[0]!.emit('waiting')).not.toThrow();
  });
});

describe('StreamingAudioEngine seeking', () => {
  it('clamps seeks to the duration and reports the target position', () => {
    const track = streamTrack('tr-1', 'Alpha');
    const entry = entryFor('u1', track.id);
    const { engine, calls, audios } = makeHarness();
    engine.start(entry, track, 0);
    const audio = audios[0]!;
    audio.emitLoadedMetadata(100);
    engine.seek(250000);
    expect(audio.currentTime).toBe(100);
    expect(calls.positions.at(-1)).toEqual([100000, 100000]);
    engine.seek(-20);
    expect(audio.currentTime).toBe(0);
    expect(calls.positions.at(-1)).toEqual([0, 100000]);
    engine.seek(12345);
    expect(audio.currentTime).toBeCloseTo(12.345, 5);
    expect(calls.positions.at(-1)).toEqual([12345, 100000]);
  });

  it('stores a seek made before metadata is loaded and applies it once ready', () => {
    const track = streamTrack('tr-1', 'Alpha');
    const entry = entryFor('u1', track.id);
    const { engine, calls, audios } = makeHarness();
    engine.start(entry, track, 0);
    const audio = audios[0]!;
    engine.seek(30000);
    expect(audio.currentTime).toBe(0);
    expect(calls.positions.at(-1)).toEqual([30000, 100000]);
    audio.emitLoadedMetadata(100);
    expect(audio.currentTime).toBeCloseTo(30, 5);
    expect(calls.positions.at(-1)).toEqual([30000, 100000]);
  });
});

describe('StreamingAudioEngine next-track preload and promotion', () => {
  it('preloads the next element without playing it and releases it when cleared', () => {
    const first = streamTrack('tr-a', 'A');
    const second = streamTrack('tr-b', 'B');
    const entryA = entryFor('ua', first.id);
    const entryB = entryFor('ub', second.id);
    const { engine, ctx, audios } = makeHarness();
    engine.start(entryA, first, 0);
    engine.setNext(entryB, second);
    expect(audios).toHaveLength(2);
    const audioB = audios[1]!;
    expect(audioB.src).toBe(audioUrl(second.id));
    expect(audioB.preload).toBe('auto');
    expect(audioB.crossOrigin).toBe('anonymous');
    expect(audioB.loadCalls).toBe(1);
    expect(audioB.playCalls).toBe(0);
    // A preloaded element's MediaElementSource is only attached when it is promoted/started.
    expect(ctx.sources).toHaveLength(1);
    expect(engine.activeUid).toBe('ua');

    engine.setNext(entryB, second);
    expect(audioB.loadCalls).toBe(1);
    expect(audios).toHaveLength(2);

    engine.setNext(null);
    expect(audioB.src).toBe('');
    expect(audioB.paused).toBe(true);
    expect(engine.activeUid).toBe('ua');
  });

  it('promotes the preloaded element on ended and reports started + boundary', () => {
    const first = streamTrack('tr-a', 'A');
    const second = streamTrack('tr-b', 'B');
    const third = streamTrack('tr-c', 'C');
    const entryA = entryFor('ua', first.id);
    const entryB = entryFor('ub', second.id);
    const entryC = entryFor('uc', third.id);
    const { engine, calls, ctx, audios } = makeHarness();
    engine.start(entryA, first, 0);
    engine.setNext(entryB, second);
    const audioA = audios[0]!;
    const audioB = audios[1]!;
    audioA.emitEnded();
    expect(engine.activeUid).toBe('ub');
    expect(engine.isPlaying).toBe(true);
    expect(audioA.src).toBe('');
    expect(audioB.playCalls).toBe(1);
    expect(audioB.loadCalls).toBe(1);
    expect(ctx.sources).toHaveLength(2);
    expect(ctx.sources[1]!.audio).toBe(audioB);
    expect(ctx.sources[1]!.connections).toEqual([ctx.gains[0]]);
    expect(calls.ended).toBe(0);
    expect(calls.started).toEqual([entryA, entryB]);
    expect(calls.boundaries).toEqual([[entryA, entryB]]);

    engine.setNext(entryC, third);
    expect(audios).toHaveLength(2);
    expect(audios.some((audio) => audio.src === audioUrl(third.id))).toBe(true);
  });

  it('keeps the playback position across pause/resume after promoting a preloaded element', () => {
    const first = streamTrack('tr-a', 'A');
    const second = streamTrack('tr-b', 'B');
    const entryA = entryFor('ua', first.id);
    const entryB = entryFor('ub', second.id);
    const { engine, ctx, audios } = makeHarness();
    engine.start(entryA, first, 0);
    engine.setNext(entryB, second);
    const audioB = audios[1]!;
    audioB.emitLoadedMetadata(120);
    audios[0]!.emitEnded();
    expect(engine.activeUid).toBe('ub');
    audioB.emitTimeUpdate(30);
    engine.pause();
    expect(ctx.state).toBe('suspended');
    engine.resume();
    expect(audioB.currentTime).toBeCloseTo(30, 5);
  });

  it('reports ended and clears state when there is no next track', () => {
    const track = streamTrack('tr-a', 'A');
    const entry = entryFor('ua', track.id);
    const { engine, calls, ctx, audios } = makeHarness();
    engine.start(entry, track, 0);
    audios[0]!.emitEnded();
    expect(calls.ended).toBe(1);
    expect(calls.boundaries).toEqual([]);
    expect(engine.activeUid).toBeNull();
    expect(engine.isPlaying).toBe(false);
    expect(audios[0]!.src).toBe('');
    expect(ctx.state).toBe('suspended');
  });

  it('ends instead of promoting when stopAtTrackEnd is set', () => {
    const first = streamTrack('tr-a', 'A');
    const second = streamTrack('tr-b', 'B');
    const entryA = entryFor('ua', first.id);
    const entryB = entryFor('ub', second.id);
    const { engine, calls, audios } = makeHarness();
    engine.start(entryA, first, 0);
    engine.setNext(entryB, second);
    engine.setStopAtTrackEnd(true);
    const audioA = audios[0]!;
    const audioB = audios[1]!;
    audioA.emitEnded();
    expect(calls.ended).toBe(1);
    expect(calls.boundaries).toEqual([]);
    expect(audioB.playCalls).toBe(0);
    expect(audioB.src).toBe('');
    expect(engine.activeUid).toBeNull();
  });
});

describe('StreamingAudioEngine cross-engine preload', () => {
  it('preloads with no active stream, no AudioContext, no playback and no callbacks', () => {
    const track = streamTrack('tr/next x', 'Next');
    const entry = entryFor('un', track.id);
    const { engine, calls, ctx, audios, contextCreates } = makeHarness();
    engine.setNext(entry, track);
    expect(audios).toHaveLength(1);
    const audio = audios[0]!;
    expect(audio.src).toBe(audioUrl(track.id));
    expect(audio.preload).toBe('auto');
    expect(audio.crossOrigin).toBe('anonymous');
    expect(audio.loadCalls).toBe(1);
    expect(audio.playCalls).toBe(0);
    expect(audio.paused).toBe(true);
    expect(audio.listenerCount()).toBeGreaterThan(0);
    expect(contextCreates()).toBe(0);
    expect(ctx.resumeCalls).toBe(0);
    expect(ctx.sources).toHaveLength(0);
    expect(engine.activeUid).toBeNull();
    expect(engine.isPlaying).toBe(false);
    expect(calls).toMatchObject({
      started: [],
      boundaries: [],
      ended: 0,
      errors: [],
      buffering: []
    });
    expect(calls.positions).toEqual([]);
    expect(calls.durations).toEqual([]);

    // Media events from an idle preload never leak callbacks.
    audio.emitLoadedMetadata(90);
    audio.emitTimeUpdate(12);
    audio.emit('waiting');
    audio.emit('error');
    expect(calls.positions).toEqual([]);
    expect(calls.durations).toEqual([]);
    expect(calls.errors).toEqual([]);
    expect(calls.buffering).toEqual([]);
  });

  it('treats a repeated setNext for the same entry/track as a no-op', () => {
    const first = streamTrack('tr-a', 'A');
    const second = streamTrack('tr-b', 'B');
    const entry = entryFor('ub', second.id);
    const { engine, audios, contextCreates } = makeHarness();
    engine.setNext(entry, second);
    const audio = audios[0]!;
    engine.setNext({ ...entry }, { ...second });
    expect(audios).toHaveLength(1);
    expect(audio.loadCalls).toBe(1);
    expect(audio.src).toBe(audioUrl(second.id));
    expect(contextCreates()).toBe(0);
    void first;
  });

  it('releases the old preload before loading a changed next target on the same pooled element', () => {
    const second = streamTrack('tr-b', 'B');
    const third = streamTrack('tr-c', 'C');
    const entryB = entryFor('ub', second.id);
    const entryC = entryFor('uc', third.id);
    const { engine, ctx, audios, contextCreates } = makeHarness();
    engine.setNext(entryB, second);
    const audio = audios[0]!;
    const initialListeners = audio.listenerCount();
    expect(initialListeners).toBeGreaterThan(0);
    expect(audio.src).toBe(audioUrl(second.id));

    const loads: string[] = [];
    const originalLoad = audio.load.bind(audio);
    audio.load = () => {
      loads.push(audio.src);
      originalLoad();
    };
    const removeAttributeSpy = vi.spyOn(audio, 'removeAttribute');

    engine.setNext(entryC, third);
    expect(removeAttributeSpy).toHaveBeenCalledWith('src');
    expect(loads[0]).toBe('');
    expect(loads.at(-1)).toBe(audioUrl(third.id));
    expect(audios).toHaveLength(1);
    expect(audio.src).toBe(audioUrl(third.id));
    expect(audio.loadCalls).toBeGreaterThanOrEqual(3);
    expect(audio.playCalls).toBe(0);
    expect(audio.listenerCount()).toBe(initialListeners);
    expect(contextCreates()).toBe(0);
    expect(ctx.sources).toHaveLength(0);
  });

  it('starts an adopted preload without reloading or creating a second element', () => {
    const track = streamTrack('tr-b', 'B');
    const entry = entryFor('ub', track.id);
    const { engine, calls, ctx, audios, contextCreates } = makeHarness();
    engine.setNext(entry, track);
    const audio = audios[0]!;
    audio.emitLoadedMetadata(120);
    expect(contextCreates()).toBe(0);
    expect(audio.currentTime).toBe(0);

    engine.start(entry, track, 15000);
    expect(audios).toHaveLength(1);
    expect(contextCreates()).toBe(1);
    expect(audio.loadCalls).toBe(1);
    expect(audio.playCalls).toBe(1);
    expect(audio.paused).toBe(false);
    expect(audio.crossOrigin).toBe('anonymous');
    expect(audio.currentTime).toBeCloseTo(15, 5);
    expect(ctx.sources).toHaveLength(1);
    expect(ctx.sources[0]!.audio).toBe(audio);
    expect(ctx.sources[0]!.connections).toEqual([ctx.gains[0]]);
    expect(engine.activeUid).toBe('ub');
    expect(engine.isPlaying).toBe(true);
    expect(calls.started).toEqual([entry]);
    expect(calls.positions.at(-1)).toEqual([15000, 120000]);
    expect(calls.errors).toEqual([]);
  });

  it('adopts a matching preload when switching from another active stream', () => {
    const first = streamTrack('tr-a', 'A');
    const second = streamTrack('tr-b', 'B');
    const entryA = entryFor('ua', first.id);
    const entryB = entryFor('ub', second.id);
    const { engine, ctx, audios } = makeHarness();
    engine.start(entryA, first, 0);
    engine.setNext(entryB, second);
    const audioA = audios[0]!;
    const audioB = audios[1]!;
    expect(ctx.sources).toHaveLength(1);

    engine.start(entryB, second, 0);
    expect(audios).toHaveLength(2);
    expect(audioA.src).toBe('');
    expect(audioA.paused).toBe(true);
    expect(audioB.src).toBe(audioUrl(second.id));
    expect(audioB.loadCalls).toBe(1);
    expect(audioB.playCalls).toBe(1);
    expect(audioB.paused).toBe(false);
    expect(engine.activeUid).toBe('ub');
    expect(ctx.sources).toHaveLength(2);
    expect(ctx.sources[1]!.audio).toBe(audioB);
    expect(ctx.sources[1]!.connections).toEqual([ctx.gains[0]]);
  });

  it('releases a mismatched preload and starts fresh when entries differ', () => {
    const second = streamTrack('tr-b', 'B');
    const third = streamTrack('tr-c', 'C');
    const entryB = entryFor('ub', second.id);
    const entryC = entryFor('uc', third.id);
    const { engine, calls, audios, contextCreates } = makeHarness();
    engine.setNext(entryB, second);
    const audio = audios[0]!;
    expect(audio.src).toBe(audioUrl(second.id));

    engine.start(entryC, third, 0);
    expect(audios).toHaveLength(1);
    expect(contextCreates()).toBe(1);
    expect(audio.src).toBe(audioUrl(third.id));
    expect(audio.loadCalls).toBeGreaterThanOrEqual(2);
    expect(audio.playCalls).toBe(1);
    expect(audio.paused).toBe(false);
    expect(engine.activeUid).toBe('uc');
    expect(calls.started).toEqual([entryC]);
    expect(calls.errors).toEqual([]);
  });

  it('releases the preloaded element and listeners on pause, then re-arms cleanly', () => {
    const second = streamTrack('tr-b', 'B');
    const entryB = entryFor('ub', second.id);
    const { engine, ctx, audios, contextCreates } = makeHarness();
    engine.setNext(entryB, second);
    const audio = audios[0]!;
    expect(audio.listenerCount()).toBeGreaterThan(0);
    engine.pause();
    expect(audio.src).toBe('');
    expect(audio.paused).toBe(true);
    expect(audio.listenerCount()).toBe(0);
    expect(contextCreates()).toBe(0);
    expect(ctx.suspendCalls).toBe(0);

    engine.setNext(entryB, second);
    expect(audio.src).toBe(audioUrl(second.id));
    expect(audio.listenerCount()).toBeGreaterThan(0);
    expect(audio.playCalls).toBe(0);
  });

  it('releases a preloaded next track when active playback is paused', () => {
    const first = streamTrack('tr-a', 'A');
    const second = streamTrack('tr-b', 'B');
    const entryA = entryFor('ua', first.id);
    const entryB = entryFor('ub', second.id);
    const { engine, ctx, audios } = makeHarness();
    engine.start(entryA, first, 0);
    engine.setNext(entryB, second);
    const audioA = audios[0]!;
    const audioB = audios[1]!;
    engine.pause();
    expect(audioA.paused).toBe(true);
    expect(audioA.listenerCount()).toBeGreaterThan(0);
    expect(audioB.src).toBe('');
    expect(audioB.paused).toBe(true);
    expect(audioB.listenerCount()).toBe(0);
    expect(ctx.state).toBe('suspended');
  });

  it('releases a preload-only element on stop and dispose without creating an AudioContext', () => {
    const second = streamTrack('tr-b', 'B');
    const entryB = entryFor('ub', second.id);

    const stopHarness = makeHarness();
    stopHarness.engine.setNext(entryB, second);
    const stopAudio = stopHarness.audios[0]!;
    stopHarness.engine.stop();
    expect(stopAudio.src).toBe('');
    expect(stopAudio.paused).toBe(true);
    expect(stopAudio.listenerCount()).toBe(0);
    expect(stopHarness.contextCreates()).toBe(0);
    expect(stopHarness.ctx.suspendCalls).toBe(0);

    const disposeHarness = makeHarness();
    disposeHarness.engine.setNext(entryB, second);
    const disposeAudio = disposeHarness.audios[0]!;
    disposeHarness.engine.dispose();
    expect(disposeAudio.src).toBe('');
    expect(disposeAudio.paused).toBe(true);
    expect(disposeAudio.listenerCount()).toBe(0);
    expect(disposeHarness.contextCreates()).toBe(0);
    expect(disposeHarness.ctx.closeCalls).toBe(0);
  });

  it('releases an adopted preload when Web Audio is unavailable at start', () => {
    const track = streamTrack('tr-b', 'B');
    const entry = entryFor('ub', track.id);
    const errors: Array<[QueueEntry, Track, string]> = [];
    const audios: FakeAudioElement[] = [];
    const engine = new StreamingAudioEngine(
      {
        onPosition: () => undefined,
        onDuration: () => undefined,
        onStarted: () => undefined,
        onBoundary: () => undefined,
        onEnded: () => undefined,
        onPlaybackError: (e, t, m) => errors.push([e, t, m])
      },
      {
        createAudio: () => {
          const audio = new FakeAudioElement();
          audios.push(audio);
          return audio as unknown as HTMLAudioElement;
        },
        createContext: () => {
          throw new Error('no audio context');
        }
      }
    );
    engine.setNext(entry, track);
    expect(audios).toHaveLength(1);
    const audio = audios[0]!;
    engine.start(entry, track, 0);
    expect(errors).toHaveLength(1);
    expect(errors[0]![2]).toMatch(/Web Audio/i);
    expect(audio.src).toBe('');
    expect(audio.paused).toBe(true);
    expect(audio.listenerCount()).toBe(0);
    expect(audio.playCalls).toBe(0);
    expect(engine.activeUid).toBeNull();
  });

  it('applies an adopted preload pending seek once metadata arrives', () => {
    const track = streamTrack('tr-b', 'B');
    const entry = entryFor('ub', track.id);
    const { engine, calls, audios } = makeHarness();
    engine.setNext(entry, track);
    const audio = audios[0]!;
    engine.start(entry, track, 42000);
    expect(audio.loadCalls).toBe(1);
    expect(audio.currentTime).toBe(0);
    expect(calls.positions.at(-1)).toEqual([42000, track.durationMs]);
    audio.emitLoadedMetadata(180);
    expect(audio.currentTime).toBeCloseTo(42, 5);
    expect(calls.durations.at(-1)).toBe(180000);
    expect(calls.positions.at(-1)).toEqual([42000, 180000]);
  });

  it('keeps a preload-only stream preload intact across player sync re-runs', () => {
    const track = streamTrack('tr-b', 'B');
    const entry = entryFor('ub', track.id);
    const { engine, ctx, audios, contextCreates } = makeHarness();
    engine.setNext(entry, track);
    const audio = audios[0]!;
    expect(engine.activeUid).toBeNull();

    // Player sync re-run while a local track plays with the same stream next:
    // the preload-only other engine is not stopped, so setNext stays a no-op.
    expect(shouldStopInactiveEngine(engine.activeUid)).toBe(false);
    if (shouldStopInactiveEngine(engine.activeUid)) engine.stop();
    engine.setNext(entry, track);
    expect(audios).toHaveLength(1);
    expect(audio.src).toBe(audioUrl(track.id));
    expect(audio.loadCalls).toBe(1);
    expect(audio.playCalls).toBe(0);
    expect(audio.listenerCount()).toBeGreaterThan(0);
    expect(contextCreates()).toBe(0);
    expect(ctx.sources).toHaveLength(0);

    // An engine with active playback is stopped and releases its handles/listeners.
    engine.start(entry, track, 0);
    expect(shouldStopInactiveEngine(engine.activeUid)).toBe(true);
    engine.stop();
    expect(audio.src).toBe('');
    expect(audio.paused).toBe(true);
    expect(audio.listenerCount()).toBe(0);
  });
});

describe('StreamingAudioEngine transport controls', () => {
  it('pauses the element and suspends the AudioContext, then resumes both', () => {
    const track = streamTrack('tr-a', 'A');
    const entry = entryFor('ua', track.id);
    const { engine, calls, ctx, audios } = makeHarness();
    engine.start(entry, track, 0);
    const audio = audios[0]!;
    audio.emitLoadedMetadata(100);
    audio.emitTimeUpdate(12.5);
    engine.pause();
    expect(audio.paused).toBe(true);
    expect(audio.pauseCalls).toBe(1);
    expect(ctx.state).toBe('suspended');
    expect(engine.isPlaying).toBe(false);
    expect(calls.positions.at(-1)).toEqual([12500, 100000]);
    engine.resume();
    expect(ctx.state).toBe('running');
    expect(audio.playCalls).toBe(2);
    expect(audio.paused).toBe(false);
    expect(engine.isPlaying).toBe(true);
  });

  it('stops and releases both active and next elements', () => {
    const first = streamTrack('tr-a', 'A');
    const second = streamTrack('tr-b', 'B');
    const entryA = entryFor('ua', first.id);
    const entryB = entryFor('ub', second.id);
    const { engine, calls, ctx, audios } = makeHarness();
    engine.start(entryA, first, 0);
    engine.setNext(entryB, second);
    engine.stop();
    expect(engine.activeUid).toBeNull();
    expect(engine.isPlaying).toBe(false);
    expect(calls.ended).toBe(0);
    for (const audio of audios) {
      expect(audio.src).toBe('');
      expect(audio.paused).toBe(true);
    }
    expect(ctx.state).toBe('suspended');
  });
});

describe('StreamingAudioEngine errors', () => {
  it('reports a rejected play() promise as a playback error', async () => {
    const track = streamTrack('tr-a', 'Alpha');
    const entry = entryFor('ua', track.id);
    const { engine, calls, ctx, audios } = makeHarness({
      configureAudio: (audio) => {
        audio.playHandler = () => Promise.reject(new Error('NotAllowedError'));
      }
    });
    engine.start(entry, track, 0);
    expect(audios).toHaveLength(1);
    await flush();
    expect(calls.errors).toHaveLength(1);
    const [errorEntry, errorTrack, message] = calls.errors[0]!;
    expect(errorEntry).toEqual(entry);
    expect(errorTrack).toBe(track);
    expect(message).toContain('Alpha');
    expect(engine.activeUid).toBeNull();
    expect(ctx.state).toBe('suspended');
  });

  it('ignores an AbortError caused by pausing mid-play', async () => {
    let rejectPlay!: (error: unknown) => void;
    const pending = new Promise<void>((_resolve, reject) => {
      rejectPlay = reject;
    });
    const track = streamTrack('tr-a', 'Alpha');
    const entry = entryFor('ua', track.id);
    const { engine, calls } = makeHarness({
      configureAudio: (audio) => {
        audio.playHandler = () => pending;
      }
    });
    engine.start(entry, track, 0);
    engine.pause();
    rejectPlay(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    await flush();
    expect(calls.errors).toEqual([]);
  });

  it('ignores the stale play() completion from a previous track when the pooled element is reused', async () => {
    const rejections: Array<(error: unknown) => void> = [];
    const trackA = streamTrack('tr-a', 'Alpha');
    const trackB = streamTrack('tr-b', 'Beta');
    const entryA = entryFor('ua', trackA.id);
    const entryB = entryFor('ub', trackB.id);
    const { engine, calls, audios } = makeHarness({
      configureAudio: (audio) => {
        audio.playHandler = () =>
          new Promise<void>((_resolve, reject) => {
            rejections.push(reject);
          });
      }
    });
    engine.start(entryA, trackA, 0);
    expect(rejections).toHaveLength(1);
    engine.start(entryB, trackB, 0);
    expect(audios).toHaveLength(1);
    expect(rejections).toHaveLength(2);
    // The paused/load()'d element rejects the old A play() promise after B already owns the handle.
    rejections[0]!(Object.assign(new Error('The play() request was interrupted'), { name: 'AbortError' }));
    await flush();
    expect(calls.errors).toEqual([]);
    expect(engine.activeUid).toBe('ub');
    expect(engine.isPlaying).toBe(true);
    // A genuine failure of the current play() attempt is still reported.
    rejections[1]!(new Error('NotSupportedError'));
    await flush();
    expect(calls.errors).toHaveLength(1);
    expect(calls.errors[0]![0]).toEqual(entryB);
  });

  it('reports media element error events as playback errors', () => {
    const track = streamTrack('tr-a', 'Alpha');
    const entry = entryFor('ua', track.id);
    const { engine, calls, audios } = makeHarness();
    engine.start(entry, track, 0);
    const audio = audios[0]!;
    audio.error = { code: 4, message: 'MEDIA_ERR_SRC_NOT_SUPPORTED' };
    audio.emit('error');
    expect(calls.errors).toHaveLength(1);
    expect(calls.errors[0]![2]).toContain('Alpha');
    expect(engine.activeUid).toBeNull();
  });
});

describe('StreamingAudioEngine settings', () => {
  it('applies volume, EQ, normalize and playback rate to the graph and elements', () => {
    const first = streamTrack('tr-a', 'A');
    const second = streamTrack('tr-b', 'B');
    const entryA = entryFor('ua', first.id);
    const entryB = entryFor('ub', second.id);
    const { engine, ctx, audios } = makeHarness();
    engine.setVolume(0.5, false);
    engine.setAudioChain('rock', true);
    engine.setPlaybackRate(1.5);
    engine.start(entryA, first, 0);
    engine.setNext(entryB, second);
    const master = ctx.gains[1]!;
    expect(master.gain.value).toBe(0.5);
    expect(ctx.biquads).toHaveLength(3);
    expect(ctx.compressors).toHaveLength(1);
    expect(audios[0]!.playbackRate).toBe(1.5);
    expect(audios[1]!.playbackRate).toBe(1.5);
    engine.setVolume(0.5, true);
    expect(master.gain.value).toBe(0);
    engine.setPlaybackRate(5);
    expect(audios[0]!.playbackRate).toBe(2);
    engine.setPlaybackRate(0.1);
    expect(audios[0]!.playbackRate).toBe(0.5);
    engine.setPlaybackRate(Number.NaN);
    expect(audios[0]!.playbackRate).toBe(1);
  });
});

describe('StreamingAudioEngine dispose', () => {
  it('cleans up listeners, sources, chain and timers without leaking', () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const first = streamTrack('tr-a', 'A');
    const second = streamTrack('tr-b', 'B');
    const entryA = entryFor('ua', first.id);
    const entryB = entryFor('ub', second.id);
    const { engine, calls, ctx, audios } = makeHarness();
    engine.start(entryA, first, 0);
    engine.setNext(entryB, second);
    expect(audios.every((audio) => audio.listenerCount() > 0)).toBe(true);
    engine.dispose();
    expect(ctx.closeCalls).toBe(1);
    for (const audio of audios) {
      expect(audio.src).toBe('');
      expect(audio.listenerCount()).toBe(0);
    }
    for (const source of ctx.sources) {
      expect(source.connections).toEqual([]);
    }
    expect(ctx.gains[0]!.connections).toEqual([]);
    expect(ctx.gains[1]!.connections).toEqual([]);
    expect(setIntervalSpy).not.toHaveBeenCalled();
    setIntervalSpy.mockRestore();

    const startedBefore = calls.started.length;
    const errorsBefore = calls.errors.length;
    engine.dispose();
    expect(ctx.closeCalls).toBe(1);
    engine.start(entryA, first, 0);
    engine.setNext(entryB, second);
    engine.setVolume(0.1, false);
    engine.seek(1000);
    engine.pause();
    engine.resume();
    engine.stop();
    expect(audios).toHaveLength(2);
    expect(calls.started.length).toBe(startedBefore);
    expect(calls.errors.length).toBe(errorsBefore);
  });
});

describe('playbackEngineKind', () => {
  const cloudOn = { enabled: true, hasToken: true };

  it('returns null for missing tracks', () => {
    expect(playbackEngineKind(null, cloudOn)).toBeNull();
    expect(playbackEngineKind(undefined, cloudOn)).toBeNull();
  });

  it('prefers local file playback when a path exists', () => {
    const local = makeTrack({ id: 't-local', title: 'Local' });
    expect(playbackEngineKind(local, cloudOn)).toBe('local');
    expect(playbackEngineKind(local, { enabled: false, hasToken: false })).toBe('local');
  });

  it('streams cloud-ready tracks without a local path', () => {
    const streamable = streamTrack('tr-1');
    expect(playbackEngineKind(streamable, cloudOn)).toBe('stream');
  });

  it('returns null when the track cannot be played locally or streamed', () => {
    const unavailable = streamTrack('tr-1', 'Unavailable', {
      cloud: cloudLink({ audioAvailable: false })
    });
    expect(playbackEngineKind(unavailable, cloudOn)).toBeNull();
    const noCloud = makeTrack({ id: 't-meta', title: 'Meta', path: '', cloud: null });
    expect(playbackEngineKind(noCloud, cloudOn)).toBeNull();
    const noLink = makeTrack({ id: 't-meta2', title: 'Meta2', path: '' });
    expect(playbackEngineKind(noLink, cloudOn)).toBeNull();
    const streamable = streamTrack('tr-1');
    expect(playbackEngineKind(streamable, { enabled: false, hasToken: true })).toBeNull();
    expect(playbackEngineKind(streamable, { enabled: true, hasToken: false })).toBeNull();
  });
});

describe('planPlaybackTrack', () => {
  const cloudOn = { enabled: true, hasToken: true };
  const cloudOff = { enabled: false, hasToken: false };

  it('plans local and stream playback without reporting errors', () => {
    const local = makeTrack({ id: 't-local', title: 'Local' });
    expect(planPlaybackTrack(local, cloudOn, true)).toEqual({
      engineKind: 'local',
      reportUnplayable: false,
      message: null
    });
    const streamable = streamTrack('tr-1');
    expect(planPlaybackTrack(streamable, cloudOn, true)).toEqual({
      engineKind: 'stream',
      reportUnplayable: false,
      message: null
    });
  });

  it('returns an idle plan for a missing track or a stopped player', () => {
    expect(planPlaybackTrack(undefined, cloudOn, true)).toEqual({
      engineKind: null,
      reportUnplayable: false,
      message: null
    });
    const unavailable = streamTrack('tr-1', 'Unavailable', {
      cloud: cloudLink({ audioAvailable: false })
    });
    expect(planPlaybackTrack(unavailable, cloudOn, false)).toEqual({
      engineKind: null,
      reportUnplayable: false,
      message: null
    });
  });

  it('routes an unplayable track while playing through onPlaybackError with a specific message', () => {
    const cloudMissingAudio = streamTrack('tr-1', 'Pending Track', {
      cloud: cloudLink({ audioAvailable: false })
    });
    const plan = planPlaybackTrack(cloudMissingAudio, cloudOn, true);
    expect(plan.engineKind).toBeNull();
    expect(plan.reportUnplayable).toBe(true);
    expect(plan.message).toContain('Pending Track');
    expect(plan.message).toMatch(/cloud archive/i);

    const cloudReadyButDisabled = streamTrack('tr-2', 'Cloud Ready', {
      cloud: cloudLink({ audioAvailable: true })
    });
    const disabledPlan = planPlaybackTrack(cloudReadyButDisabled, cloudOff, true);
    expect(disabledPlan.reportUnplayable).toBe(true);
    expect(disabledPlan.message).toContain('Cloud Ready');
    expect(disabledPlan.message).toMatch(/connect to the cloud archive/i);

    const metadataOnly = makeTrack({ id: 't-meta', title: 'Metadata Only', path: '', cloud: null });
    const metaPlan = planPlaybackTrack(metadataOnly, cloudOn, true);
    expect(metaPlan.reportUnplayable).toBe(true);
    expect(metaPlan.message).toContain('Metadata Only');
    expect(metaPlan.message).toMatch(/metadata-only/i);
  });
});
