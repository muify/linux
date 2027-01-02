import { describe, expect, it } from 'vitest';
import { computeNext, createQueue, withShuffle } from '../src/shared/queue';
import type { CloudTrackLink, QueueSnapshot, QueueEntry, Track } from '../src/shared/types';
import {
  MAX_CLOUD_PREFETCH_LOOKAHEAD,
  effectivePlaybackEngineKind,
  isCloudTrackCacheable,
  planNextPreload,
  planPlaybackTrack,
  queueNeedsUnifiedSeamlessEngine,
  selectCloudPrefetchEntries,
  shouldStopInactiveEngine
} from '../src/renderer/src/state/player-logic';
import type { PlaybackEngineKind } from '../src/renderer/src/state/player-logic';
import { makeTrack } from './helpers';

const cloudOn = { enabled: true, hasToken: true };
const cloudOff = { enabled: false, hasToken: false };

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
    cloud: cloudLink({ trackId: id }),
    ...overrides
  });
}

function localTrack(id: string, title = 'Local Track'): Track {
  return makeTrack({ id, title });
}

function selectNext(
  snapshot: QueueSnapshot,
  tracksById: Record<string, Track>,
  cloud: { enabled: boolean; hasToken: boolean },
  currentKind: PlaybackEngineKind | null,
  isPlaying = true
): ReturnType<typeof planNextPreload> {
  const nextIndex = computeNext(snapshot, { automatic: true });
  const nextEntry: QueueEntry | null = nextIndex !== null ? snapshot.queue[nextIndex] ?? null : null;
  const nextTrack = nextEntry ? tracksById[nextEntry.trackId] : undefined;
  return planNextPreload({ isPlaying, currentKind, nextEntry, nextTrack, cloud });
}

describe('planNextPreload', () => {
  it('prefetches a stream next track when the current track is local', () => {
    const local = localTrack('t-local');
    const stream = streamTrack('t-stream');
    const tracks = { [local.id]: local, [stream.id]: stream };
    const snapshot = createQueue([local.id, stream.id], 0);
    const plan = selectNext(snapshot, tracks, cloudOn, 'local');
    expect(plan).toEqual({
      streamNext: { entry: snapshot.queue[1], track: stream },
      seamlessNext: null
    });
  });

  it('prefetches a stream next track when the current track is streaming', () => {
    const first = streamTrack('t-stream-1');
    const second = streamTrack('t-stream-2');
    const tracks = { [first.id]: first, [second.id]: second };
    const snapshot = createQueue([first.id, second.id], 0);
    const plan = selectNext(snapshot, tracks, cloudOn, 'stream');
    expect(plan).toEqual({
      streamNext: { entry: snapshot.queue[1], track: second },
      seamlessNext: null
    });
  });

  it('preloads a local next track in seamless only for local→local', () => {
    const first = localTrack('t-local-1');
    const second = localTrack('t-local-2');
    const tracks = { [first.id]: first, [second.id]: second };
    const snapshot = createQueue([first.id, second.id], 0);
    expect(selectNext(snapshot, tracks, cloudOn, 'local')).toEqual({
      streamNext: null,
      seamlessNext: { entry: snapshot.queue[1], track: second }
    });
    // Seamless never schedules a local next while the stream engine is active;
    // cross-engine transitions advance through onEnded → JUMP instead.
    expect(selectNext(snapshot, tracks, cloudOn, 'stream')).toEqual({
      streamNext: null,
      seamlessNext: null
    });
  });

  it('clears every preload while paused or stopped', () => {
    const local = localTrack('t-local');
    const stream = streamTrack('t-stream');
    const tracks = { [local.id]: local, [stream.id]: stream };
    const snapshot = createQueue([local.id, stream.id], 0);
    expect(selectNext(snapshot, tracks, cloudOn, 'local', false)).toEqual({
      streamNext: null,
      seamlessNext: null
    });
  });

  it('clears preloads when the next track cannot be played', () => {
    const local = localTrack('t-local');
    const unavailable = streamTrack('t-unavailable', 'Unavailable', {
      cloud: cloudLink({ audioAvailable: false })
    });
    const tracks = { [local.id]: local, [unavailable.id]: unavailable };
    const snapshot = createQueue([local.id, unavailable.id], 0);
    expect(selectNext(snapshot, tracks, cloudOn, 'local')).toEqual({
      streamNext: null,
      seamlessNext: null
    });

    const stream = streamTrack('t-stream');
    const streamTracks = { [stream.id]: stream };
    const streamQueue = createQueue([stream.id], 0, { repeat: 'all' });
    // Cloud disabled means no streamable next → clear the stream preload.
    expect(selectNext(streamQueue, streamTracks, cloudOff, 'stream')).toEqual({
      streamNext: null,
      seamlessNext: null
    });
  });

  it('clears preloads when there is no next entry at the end of the queue', () => {
    const local = localTrack('t-local');
    const tracks = { [local.id]: local };
    const snapshot = createQueue([local.id], 0);
    expect(selectNext(snapshot, tracks, cloudOn, 'local')).toEqual({
      streamNext: null,
      seamlessNext: null
    });
  });

  it('replaces the selection when queue order or shuffle changes the next entry', () => {
    const local = localTrack('t-local');
    const a = streamTrack('t-stream-a');
    const b = streamTrack('t-stream-b');
    const tracks = { [local.id]: local, [a.id]: a, [b.id]: b };
    const ordered = createQueue([local.id, a.id, b.id], 0);
    const orderedPlan = selectNext(ordered, tracks, cloudOn, 'local');
    expect(orderedPlan.streamNext?.entry).toEqual(ordered.queue[1]);
    expect(orderedPlan.streamNext?.track).toBe(a);

    const shuffled = withShuffle(ordered, true, () => 0);
    expect(shuffled.queue[1]?.trackId).toBe(b.id);
    const shuffledPlan = selectNext(shuffled, tracks, cloudOn, 'local');
    expect(shuffledPlan.streamNext?.entry).toEqual(shuffled.queue[1]);
    expect(shuffledPlan.streamNext?.track).toBe(b);
  });

  it('follows repeat-one and repeat-all next resolution', () => {
    const stream = streamTrack('t-stream');
    const local = localTrack('t-local');
    const tracks = { [stream.id]: stream, [local.id]: local };
    const repeatOne = createQueue([stream.id, local.id], 0, { repeat: 'one' });
    expect(selectNext(repeatOne, tracks, cloudOn, 'stream')).toEqual({
      streamNext: { entry: repeatOne.queue[0], track: stream },
      seamlessNext: null
    });

    const repeatAll = createQueue([stream.id, local.id], 1, { repeat: 'all' });
    // Current entry is local; repeat-all wraps to the stream entry at index 0.
    expect(selectNext(repeatAll, tracks, cloudOn, 'local')).toEqual({
      streamNext: { entry: repeatAll.queue[0], track: stream },
      seamlessNext: null
    });
  });
});

describe('unified local/cloud lossless medleys', () => {
  it('detects mixed local and cloud queues for unified seamless playback while keeping cloud-only queues progressive', () => {
    const local = localTrack('t-local-mix');
    const stream = streamTrack('t-stream-mix');
    const stream2 = streamTrack('t-stream-mix-2');
    const unavailable = streamTrack('t-unavailable-mix', 'Unavailable', {
      cloud: cloudLink({ audioAvailable: false })
    });
    const tracks = {
      [local.id]: local,
      [stream.id]: stream,
      [stream2.id]: stream2,
      [unavailable.id]: unavailable
    };

    expect(queueNeedsUnifiedSeamlessEngine(createQueue([local.id, stream.id], 0).queue, tracks, cloudOn)).toBe(true);
    expect(queueNeedsUnifiedSeamlessEngine(createQueue([stream.id, local.id], 0).queue, tracks, cloudOn)).toBe(true);
    expect(queueNeedsUnifiedSeamlessEngine(createQueue([stream.id, stream2.id], 0).queue, tracks, cloudOn)).toBe(false);
    expect(queueNeedsUnifiedSeamlessEngine(createQueue([local.id], 0).queue, tracks, cloudOn)).toBe(false);
    expect(queueNeedsUnifiedSeamlessEngine(createQueue([stream.id], 0).queue, tracks, cloudOn)).toBe(false);
    expect(queueNeedsUnifiedSeamlessEngine(createQueue([local.id, stream.id], 0).queue, tracks, cloudOff)).toBe(false);
    expect(queueNeedsUnifiedSeamlessEngine(createQueue([local.id, unavailable.id], 0).queue, tracks, cloudOn)).toBe(false);
  });

  it('selects upcoming playable cacheable cloud entries in order with wrap, dedupe and lookahead cap', () => {
    const local = localTrack('t-loc');
    const cacheable = (id: string) =>
      streamTrack(id, id, { cloud: cloudLink({ sha256: `sha-${id}`, sizeBytes: 12345 }) });
    const uncacheableNoRev = streamTrack('s-norev', 'NoRev', {
      cloud: cloudLink({ sha256: null, downloadedAt: null, sizeBytes: 12345 })
    });
    const uncacheableNoSize = streamTrack('s-nosize', 'NoSize', {
      cloud: cloudLink({ sha256: 'sha-nosize', sizeBytes: 0 })
    });
    const streams = Array.from({ length: MAX_CLOUD_PREFETCH_LOOKAHEAD + 2 }, (_, i) => cacheable(`s-${i}`));
    const tracks: Record<string, Track> = {
      [local.id]: local,
      [uncacheableNoRev.id]: uncacheableNoRev,
      [uncacheableNoSize.id]: uncacheableNoSize
    };
    for (const s of streams) tracks[s.id] = s;

    expect(isCloudTrackCacheable(streams[0])).toBe(true);
    expect(isCloudTrackCacheable(uncacheableNoRev)).toBe(false);
    expect(isCloudTrackCacheable(uncacheableNoSize)).toBe(false);

    const queue = createQueue(
      [local.id, uncacheableNoRev.id, uncacheableNoSize.id, ...streams.map((s) => s.id), streams[0]!.id],
      0
    ).queue;
    const selected = selectCloudPrefetchEntries(queue, 0, 'off', tracks, cloudOn);
    expect(selected.map((e) => e.trackId)).toEqual(
      streams.slice(0, MAX_CLOUD_PREFETCH_LOOKAHEAD).map((s) => s.id)
    );
    expect(selectCloudPrefetchEntries(queue, 0, 'one', tracks, cloudOn)).toEqual([]);
    expect(selectCloudPrefetchEntries(queue, 0, 'off', tracks, cloudOff)).toEqual([]);

    const wrapQueue = createQueue([streams[0]!.id, local.id, streams[1]!.id], 2).queue;
    expect(selectCloudPrefetchEntries(wrapQueue, 2, 'all', tracks, cloudOn).map((e) => e.trackId)).toEqual([
      streams[0]!.id
    ]);
    expect(selectCloudPrefetchEntries(wrapQueue, 2, 'off', tracks, cloudOn)).toEqual([]);
  });

  it('routes playable cloud tracks through the decoded seamless engine in a mixed queue', () => {
    const local = localTrack('t-local-route');
    const stream = streamTrack('t-stream-route');
    const unavailable = streamTrack('t-unavailable-route', 'Unavailable', {
      cloud: cloudLink({ audioAvailable: false })
    });

    expect(effectivePlaybackEngineKind(local, cloudOn, true)).toBe('local');
    expect(effectivePlaybackEngineKind(stream, cloudOn, true)).toBe('local');
    expect(effectivePlaybackEngineKind(stream, cloudOn, false)).toBe('stream');
    expect(effectivePlaybackEngineKind(unavailable, cloudOn, true)).toBeNull();
    expect(effectivePlaybackEngineKind(stream, cloudOff, true)).toBeNull();

    expect(planPlaybackTrack(stream, cloudOn, true, true)).toEqual({
      engineKind: 'local',
      reportUnplayable: false,
      message: null
    });
    expect(planPlaybackTrack(stream, cloudOff, true, true).engineKind).toBeNull();
    expect(planPlaybackTrack(stream, cloudOff, false, true).reportUnplayable).toBe(false);
  });

  it('preloads local and cloud next tracks on one seamless timeline in a mixed queue', () => {
    const localA = localTrack('t-local-a');
    const localB = localTrack('t-local-b');
    const streamA = streamTrack('t-stream-a');
    const streamB = streamTrack('t-stream-b');
    const localToStream = createQueue([localA.id, streamA.id], 0);
    const streamToLocal = createQueue([streamA.id, localB.id], 0);
    const streamToStream = createQueue([streamA.id, streamB.id], 0);
    const localToLocal = createQueue([localA.id, localB.id], 0);

    const tracks = {
      [localA.id]: localA,
      [localB.id]: localB,
      [streamA.id]: streamA,
      [streamB.id]: streamB
    };

    expect(planNextPreload({
      isPlaying: true,
      currentKind: 'local',
      nextEntry: localToStream.queue[1],
      nextTrack: streamA,
      cloud: cloudOn,
      unifiedSeamless: true
    })).toEqual({
      streamNext: null,
      seamlessNext: { entry: localToStream.queue[1], track: streamA }
    });

    // Cloud → downloaded: the next downloaded track is scheduled on the same seamless timeline.
    expect(planNextPreload({
      isPlaying: true,
      currentKind: 'local',
      nextEntry: streamToLocal.queue[1],
      nextTrack: localB,
      cloud: cloudOn,
      unifiedSeamless: true
    })).toEqual({
      streamNext: null,
      seamlessNext: { entry: streamToLocal.queue[1], track: localB }
    });

    expect(planNextPreload({
      isPlaying: true,
      currentKind: 'stream',
      nextEntry: streamToLocal.queue[1],
      nextTrack: localB,
      cloud: cloudOn,
      unifiedSeamless: true
    })).toEqual({
      streamNext: null,
      seamlessNext: { entry: streamToLocal.queue[1], track: localB }
    });

    expect(planNextPreload({
      isPlaying: true,
      currentKind: 'local',
      nextEntry: streamToStream.queue[1],
      nextTrack: streamB,
      cloud: cloudOn,
      unifiedSeamless: true
    })).toEqual({
      streamNext: null,
      seamlessNext: { entry: streamToStream.queue[1], track: streamB }
    });

    expect(planNextPreload({
      isPlaying: true,
      currentKind: 'local',
      nextEntry: localToLocal.queue[1],
      nextTrack: localB,
      cloud: cloudOn,
      unifiedSeamless: true
    })).toEqual({
      streamNext: null,
      seamlessNext: { entry: localToLocal.queue[1], track: localB }
    });
  });

  it('still clears unified preloads while paused or when cloud streaming is unavailable', () => {
    const local = localTrack('t-local-paused');
    const stream = streamTrack('t-stream-paused');
    const snapshot = createQueue([local.id, stream.id], 0);
    expect(planNextPreload({
      isPlaying: false,
      currentKind: 'local',
      nextEntry: snapshot.queue[1],
      nextTrack: stream,
      cloud: cloudOn,
      unifiedSeamless: true
    })).toEqual({ streamNext: null, seamlessNext: null });

    expect(planNextPreload({
      isPlaying: true,
      currentKind: 'local',
      nextEntry: snapshot.queue[1],
      nextTrack: stream,
      cloud: cloudOff,
      unifiedSeamless: true
    })).toEqual({ streamNext: null, seamlessNext: null });
  });
});

describe('shouldStopInactiveEngine', () => {
  it('preserves a preload-only engine so its next-target setNext stays a no-op', () => {
    expect(shouldStopInactiveEngine(null)).toBe(false);
  });

  it('stops an engine that has active playback', () => {
    expect(shouldStopInactiveEngine('entry-active')).toBe(true);
  });
});
