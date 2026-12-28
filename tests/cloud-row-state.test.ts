import { describe, expect, it, vi } from 'vitest';
import {
  idleCloudProgress,
  planMissingDownloads,
  resolveCloudRowState
} from '../src/shared/cloud';
import type { CloudStatus } from '../src/shared/cloud';
import type { CloudTrackLink, Track } from '../src/shared/types';
import { performTrackActivation, resolveTrackActivation } from '../src/renderer/src/state/player-logic';
import type { TrackActivationExecutionInput, TrackActivationInput } from '../src/renderer/src/state/player-logic';
import { makeTrack } from './helpers';

function cloudLink(overrides: Partial<CloudTrackLink> = {}): CloudTrackLink {
  return {
    trackId: 'tr-aaaaaaaaaaaaaaaa',
    artistId: 'ar-1111111111111111',
    albumId: 'al-1111111111111111',
    streamPath: '/v1/tracks/tr-aaaaaaaaaaaaaaaa/audio',
    audioAvailable: false,
    audioStatus: 'none',
    sha256: null,
    sizeBytes: 0,
    downloadedAt: null,
    contentType: null,
    provider: null,
    license: null,
    sourceUrl: null,
    updatedAt: 1,
    ...overrides
  };
}

function cloudStatus(overrides: Partial<CloudStatus> = {}): CloudStatus {
  return {
    enabled: true,
    hasToken: true,
    baseUrl: 'https://muify.example.test',
    includeUnavailableTracks: false,
    lastSyncAt: null,
    lastSummary: '',
    lastError: '',
    stats: null,
    linkedTrackCount: 0,
    syncing: false,
    progress: idleCloudProgress(),
    offlineDownloads: {},
    ...overrides
  };
}

function remoteTrack(overrides: Partial<Track> = {}): Track {
  return makeTrack({ title: 'The Beloved', path: '', ...overrides });
}

describe('resolveCloudRowState', () => {
  it('reports local files first regardless of cloud state', () => {
    const track = remoteTrack({
      path: '/music/The Beloved.mp3',
      cloud: cloudLink({ audioAvailable: true, audioStatus: 'available' })
    });
    const cloud = cloudStatus({ offlineDownloads: { [track.id]: { phase: 'downloading', progress: null } } });
    expect(resolveCloudRowState(track, cloud, true)).toBe('local');
    expect(resolveCloudRowState(track, cloudStatus(), true)).toBe('local');
  });

  it('prefers explicit offline download phases over cloud readiness', () => {
    const track = remoteTrack({ cloud: cloudLink({ audioAvailable: true, audioStatus: 'available' }) });
    expect(
      resolveCloudRowState(
        track,
        cloudStatus({ offlineDownloads: { [track.id]: { phase: 'downloading', progress: 0.4 } } }),
        false
      )
    ).toBe('offline-downloading');
    expect(
      resolveCloudRowState(track, cloudStatus({ offlineDownloads: { [track.id]: { phase: 'queued', progress: null } } }), false)
    ).toBe('offline-queued');
  });

  it('falls through a failed offline download to the cloud state', () => {
    const ready = remoteTrack({ cloud: cloudLink({ audioAvailable: true, audioStatus: 'available' }) });
    expect(
      resolveCloudRowState(ready, cloudStatus({ offlineDownloads: { [ready.id]: { phase: 'failed', progress: null } } }), false)
    ).toBe('cloud-ready');
    const failed = remoteTrack({ cloud: cloudLink({ audioAvailable: false, audioStatus: 'failed' }) });
    expect(
      resolveCloudRowState(failed, cloudStatus({ offlineDownloads: { [failed.id]: { phase: 'failed', progress: null } } }), false)
    ).toBe('cloud-failed');
    const unlinked = remoteTrack();
    expect(
      resolveCloudRowState(unlinked, cloudStatus({ offlineDownloads: { [unlinked.id]: { phase: 'failed', progress: null } } }), false)
    ).toBe('unavailable');
  });

  it('reports cloud-ready for available cloud audio when connected', () => {
    const track = remoteTrack({ cloud: cloudLink({ audioAvailable: true, audioStatus: 'available' }) });
    expect(resolveCloudRowState(track, cloudStatus(), false)).toBe('cloud-ready');
    // Audio availability wins even while the server still reports acquiring.
    const linking = remoteTrack({ cloud: cloudLink({ audioAvailable: true, audioStatus: 'downloading' }) });
    expect(resolveCloudRowState(linking, cloudStatus(), false)).toBe('cloud-ready');
  });

  it('reports acquiring, queued and failed cloud link statuses', () => {
    const acquiring = remoteTrack({ cloud: cloudLink({ audioStatus: 'downloading' }) });
    expect(resolveCloudRowState(acquiring, cloudStatus(), false)).toBe('cloud-acquiring');
    const queued = remoteTrack({ cloud: cloudLink({ audioStatus: 'queued' }) });
    expect(resolveCloudRowState(queued, cloudStatus(), false)).toBe('cloud-queued');
    for (const status of ['failed', 'needs_source']) {
      const failed = remoteTrack({ cloud: cloudLink({ audioStatus: status }) });
      expect(resolveCloudRowState(failed, cloudStatus(), false)).toBe('cloud-failed');
    }
  });

  it('reports unavailable when not linked, not connected or audio status is unknown', () => {
    const track = remoteTrack();
    expect(resolveCloudRowState(track, cloudStatus(), false)).toBe('unavailable');
    const ready = remoteTrack({ cloud: cloudLink({ audioAvailable: true, audioStatus: 'available' }) });
    expect(resolveCloudRowState(ready, cloudStatus({ enabled: false }), false)).toBe('unavailable');
    expect(resolveCloudRowState(ready, cloudStatus({ hasToken: false }), false)).toBe('unavailable');
    expect(resolveCloudRowState(ready, cloudStatus({ enabled: false, hasToken: false }), false)).toBe('unavailable');
    const acquiring = remoteTrack({ cloud: cloudLink({ audioStatus: 'downloading' }) });
    expect(resolveCloudRowState(acquiring, cloudStatus({ enabled: false }), false)).toBe('unavailable');
    const none = remoteTrack({ cloud: cloudLink({ audioStatus: 'none' }) });
    expect(resolveCloudRowState(none, cloudStatus(), false)).toBe('unavailable');
    const unknown = remoteTrack({ cloud: cloudLink({ audioStatus: '' }) });
    expect(resolveCloudRowState(unknown, cloudStatus(), false)).toBe('unavailable');
  });
});

describe('resolveTrackActivation', () => {
  const baseInput = {
    cloud: cloudStatus(),
    hasLocalFile: false,
    downloadStatus: null,
    smartPhase: null
  } as const;

  it('plays local files and cloud-ready streams', () => {
    const local = makeTrack({ title: 'Local', path: '/music/local.mp3' });
    expect(resolveTrackActivation({ ...baseInput, track: local, hasLocalFile: true })).toBe('play');
    const ready = remoteTrack({ cloud: cloudLink({ audioAvailable: true, audioStatus: 'available' }) });
    expect(resolveTrackActivation({ ...baseInput, track: ready })).toBe('play');
    // Disconnected cloud-ready tracks are not playable.
    expect(resolveTrackActivation({ ...baseInput, track: ready, cloud: cloudStatus({ enabled: false }) })).toBe('use-download');
  });

  it('shows in-progress device downloads and smart searches before queuing cloud work', () => {
    const cloudQueued = remoteTrack({ cloud: cloudLink({ audioStatus: 'queued' }) });
    for (const status of ['queued', 'downloading', 'paused'] as const) {
      expect(
        resolveTrackActivation({ ...baseInput, track: cloudQueued, downloadStatus: status })
      ).toBe('download-in-progress');
    }
    for (const phase of ['queued', 'searching', 'downloading'] as const) {
      expect(
        resolveTrackActivation({ ...baseInput, track: cloudQueued, downloadStatus: null, smartPhase: phase })
      ).toBe('smart-in-progress');
    }
    // Device download status wins over a running smart search.
    expect(
      resolveTrackActivation({ ...baseInput, track: cloudQueued, downloadStatus: 'downloading', smartPhase: 'searching' })
    ).toBe('download-in-progress');
  });

  it('does not re-request cloud work already queued, acquiring or downloading offline', () => {
    const queued = remoteTrack({ cloud: cloudLink({ audioStatus: 'queued' }) });
    expect(resolveTrackActivation({ ...baseInput, track: queued })).toBe('cloud-queued');
    const acquiring = remoteTrack({ cloud: cloudLink({ audioStatus: 'downloading' }) });
    expect(resolveTrackActivation({ ...baseInput, track: acquiring })).toBe('cloud-acquiring');
    const offlineDownloading = remoteTrack({ cloud: cloudLink({ audioAvailable: false, audioStatus: 'available' }) });
    expect(
      resolveTrackActivation({
        ...baseInput,
        track: offlineDownloading,
        cloud: cloudStatus({ offlineDownloads: { [offlineDownloading.id]: { phase: 'downloading', progress: null } } })
      })
    ).toBe('offline-downloading');
    const offlineQueued = remoteTrack({ cloud: cloudLink({ audioAvailable: false, audioStatus: 'queued' }) });
    expect(
      resolveTrackActivation({
        ...baseInput,
        track: offlineQueued,
        cloud: cloudStatus({ offlineDownloads: { [offlineQueued.id]: { phase: 'queued', progress: null } } })
      })
    ).toBe('offline-queued');
    // A cloud-ready track with an offline download running still streams on play (no new request).
    const ready = remoteTrack({ cloud: cloudLink({ audioAvailable: true, audioStatus: 'available' }) });
    expect(
      resolveTrackActivation({
        ...baseInput,
        track: ready,
        cloud: cloudStatus({ offlineDownloads: { [ready.id]: { phase: 'downloading', progress: null } } })
      })
    ).toBe('play');
    // A failed offline download with no stale cloud queued state can be retried.
    const failed = remoteTrack({ cloud: cloudLink({ audioStatus: 'failed' }) });
    expect(
      resolveTrackActivation({
        ...baseInput,
        track: failed,
        cloud: cloudStatus({ offlineDownloads: { [failed.id]: { phase: 'failed', progress: null } } })
      })
    ).toBe('queue-cloud');
  });

  it('queues any missing track when cloud is connected and otherwise points to Download', () => {
    const failed = remoteTrack({ cloud: cloudLink({ audioStatus: 'failed' }) });
    expect(resolveTrackActivation({ ...baseInput, track: failed })).toBe('queue-cloud');
    const unavailableLinked = remoteTrack({ cloud: cloudLink({ audioStatus: 'none' }) });
    expect(resolveTrackActivation({ ...baseInput, track: unavailableLinked })).toBe('queue-cloud');
    const plain = remoteTrack();
    expect(resolveTrackActivation({ ...baseInput, track: plain })).toBe('queue-cloud');
    expect(
      resolveTrackActivation({ ...baseInput, track: plain, cloud: cloudStatus({ enabled: false }) })
    ).toBe('use-download');
    expect(
      resolveTrackActivation({ ...baseInput, track: plain, cloud: cloudStatus({ hasToken: false }) })
    ).toBe('use-download');
    const linked = remoteTrack({ cloud: cloudLink({ audioStatus: 'queued' }) });
    expect(
      resolveTrackActivation({ ...baseInput, track: linked, cloud: cloudStatus({ hasToken: false }) })
    ).toBe('use-download');
    // Failed smart searches / completed downloads do not block activation.
    expect(resolveTrackActivation({ ...baseInput, track: failed, smartPhase: 'failed' })).toBe('queue-cloud');
    const ready = remoteTrack({ cloud: cloudLink({ audioAvailable: true, audioStatus: 'available' }) });
    expect(resolveTrackActivation({ ...baseInput, track: ready, downloadStatus: 'completed' })).toBe('play');
  });
});

describe('performTrackActivation', () => {
  function handlers() {
    return {
      play: vi.fn(),
      togglePlay: vi.fn(),
      requestCloudTrack: vi.fn(),
      info: vi.fn()
    };
  }

  function input(overrides: Partial<TrackActivationExecutionInput> = {}): TrackActivationExecutionInput {
    return {
      track: remoteTrack({ cloud: cloudLink({ audioStatus: 'queued' }) }),
      cloud: cloudStatus(),
      hasLocalFile: false,
      downloadStatus: null,
      smartPhase: null,
      isCurrentTrack: false,
      smartMessage: null,
      ...overrides
    };
  }

  it('plays or toggles playable tracks and requests cloud work exactly once when needed', () => {
    const ready = remoteTrack({ cloud: cloudLink({ audioAvailable: true, audioStatus: 'available' }) });
    const playHandlers = handlers();
    performTrackActivation(input({ track: ready, isCurrentTrack: false }), playHandlers);
    expect(playHandlers.play).toHaveBeenCalledTimes(1);
    expect(playHandlers.togglePlay).not.toHaveBeenCalled();

    const toggleHandlers = handlers();
    performTrackActivation(input({ track: ready, isCurrentTrack: true }), toggleHandlers);
    expect(toggleHandlers.togglePlay).toHaveBeenCalledTimes(1);
    expect(toggleHandlers.play).not.toHaveBeenCalled();

    const queueHandlers = handlers();
    performTrackActivation(
      input({ track: remoteTrack({ cloud: cloudLink({ audioStatus: 'none' }) }) }),
      queueHandlers
    );
    expect(queueHandlers.requestCloudTrack).toHaveBeenCalledTimes(1);
    expect(queueHandlers.play).not.toHaveBeenCalled();
    expect(queueHandlers.info).not.toHaveBeenCalled();
  });

  it('does not re-request cloud work for queued, acquiring or offline-downloading tracks', () => {
    const cases: Array<{ label: string; overrides: Partial<TrackActivationInput> }> = [];
    const queued = remoteTrack({ cloud: cloudLink({ audioStatus: 'queued' }) });
    cases.push({ label: 'cloud-queued', overrides: { track: queued } });
    const acquiring = remoteTrack({ cloud: cloudLink({ audioStatus: 'downloading' }) });
    cases.push({ label: 'cloud-acquiring', overrides: { track: acquiring } });
    const offlineDownloading = remoteTrack({ cloud: cloudLink({ audioAvailable: false, audioStatus: 'available' }) });
    cases.push({
      label: 'offline-downloading',
      overrides: {
        track: offlineDownloading,
        cloud: cloudStatus({ offlineDownloads: { [offlineDownloading.id]: { phase: 'downloading', progress: null } } })
      }
    });
    const offlineQueued = remoteTrack({ cloud: cloudLink({ audioStatus: 'queued' }) });
    cases.push({
      label: 'offline-queued',
      overrides: {
        track: offlineQueued,
        cloud: cloudStatus({ offlineDownloads: { [offlineQueued.id]: { phase: 'queued', progress: null } } })
      }
    });
    for (const entry of cases) {
      const h = handlers();
      const action = performTrackActivation(input(entry.overrides), h);
      expect(action).toBe(entry.label);
      expect(h.requestCloudTrack).not.toHaveBeenCalled();
      expect(h.play).not.toHaveBeenCalled();
      expect(h.togglePlay).not.toHaveBeenCalled();
      expect(h.info).toHaveBeenCalledTimes(1);
    }
  });

  it('shows in-progress download and smart search messages without requesting or playing', () => {
    const queuedTrack = remoteTrack({ cloud: cloudLink({ audioStatus: 'queued' }) });
    for (const downloadStatus of ['queued', 'downloading', 'paused'] as const) {
      const h = handlers();
      const action = performTrackActivation(
        input({ track: queuedTrack, downloadStatus }),
        h
      );
      expect(action).toBe('download-in-progress');
      expect(h.requestCloudTrack).not.toHaveBeenCalled();
      expect(h.info).toHaveBeenCalledTimes(1);
    }
    const smart = handlers();
    performTrackActivation(
      input({ track: queuedTrack, smartPhase: 'searching', smartMessage: 'Searching sources…' }),
      smart
    );
    expect(smart.requestCloudTrack).not.toHaveBeenCalled();
    expect(smart.info).toHaveBeenCalledWith('Searching sources…');

    const plain = handlers();
    expect(
      performTrackActivation(
        input({ track: remoteTrack(), cloud: cloudStatus({ enabled: false, hasToken: false }) }),
        plain
      )
    ).toBe('use-download');
    expect(plain.requestCloudTrack).not.toHaveBeenCalled();
    expect(plain.info).toHaveBeenCalledWith('Use Download to save this track to this computer.');
  });
});

describe('planMissingDownloads', () => {
  it('routes every missing track through the cloud archive when connected, including unlinked tracks', () => {
    const cloudReady = remoteTrack({ id: 't_cloud_ready', cloud: cloudLink({ audioAvailable: true, audioStatus: 'available' }) });
    const cloudQueued = remoteTrack({ id: 't_cloud_queued', cloud: cloudLink({ audioStatus: 'queued' }) });
    const plain = remoteTrack({ id: 't_plain' });
    const local = makeTrack({
      id: 't_local',
      title: 'Local',
      cloud: cloudLink({ audioAvailable: true, audioStatus: 'available' })
    });
    const plan = planMissingDownloads([cloudReady, local, cloudQueued, plain, null], cloudStatus());
    expect(plan).toEqual({
      cloudTrackIds: ['t_cloud_ready', 't_cloud_queued', 't_plain'],
      smartTrackIds: []
    });
  });

  it('routes everything to smart downloads when the cloud is disconnected', () => {
    const cloudReady = remoteTrack({ id: 't_cloud_ready', cloud: cloudLink({ audioAvailable: true, audioStatus: 'available' }) });
    const plain = remoteTrack({ id: 't_plain' });
    expect(planMissingDownloads([cloudReady, plain], cloudStatus({ enabled: false }))).toEqual({
      cloudTrackIds: [],
      smartTrackIds: ['t_cloud_ready', 't_plain']
    });
    expect(planMissingDownloads([cloudReady, plain], cloudStatus({ hasToken: false }))).toEqual({
      cloudTrackIds: [],
      smartTrackIds: ['t_cloud_ready', 't_plain']
    });
  });
});
