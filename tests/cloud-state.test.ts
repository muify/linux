import { describe, expect, it } from 'vitest';
import {
  albumNeedsCloudRequest,
  cloudStatusFromState,
  DEFAULT_CLOUD_BASE_URL,
  defaultCloudState,
  idleCloudProgress,
  sanitizeCloudState,
  trackHasCloudAudio,
  trackNeedsCloudRequest
} from '../src/shared/cloud';
import { MAX_PENDING_CLOUD_IDS, MAX_PENDING_CLOUD_ID_LENGTH } from '../src/shared/cloud';
import type { CloudTrackLink } from '../src/shared/types';

const PENDING_CAP = 500;
const PENDING_ID_MAX = 128;

function legacyState(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    enabled: true,
    baseUrl: 'https://muify.example.test',
    token: 'mfy_secret_token_for_tests_987654321',
    includeUnavailableTracks: false,
    lastSyncAt: 1234,
    lastSummary: 'ok',
    lastError: '',
    stats: null,
    ...overrides
  };
}

describe('cloud state model', () => {
  it('exposes exported pending-set limits matching the documented caps', () => {
    expect(MAX_PENDING_CLOUD_IDS).toBe(PENDING_CAP);
    expect(MAX_PENDING_CLOUD_ID_LENGTH).toBe(PENDING_ID_MAX);
  });

  it('defaults pending sets to empty arrays and drops useForDownloads', () => {
    const initial = defaultCloudState();
    expect(initial).toEqual({
      version: 1,
      enabled: false,
      baseUrl: DEFAULT_CLOUD_BASE_URL,
      token: '',
      includeUnavailableTracks: false,
      catalogRevision: 0,
      lastSyncAt: null,
      lastSummary: '',
      lastError: '',
      stats: null,
      pendingStatusTrackIds: [],
      pendingOfflineDownloadIds: []
    });
    expect('useForDownloads' in initial).toBe(false);
    expect(sanitizeCloudState(initial)).toEqual(initial);
  });

  it('decodes legacy cloud.json files with useForDownloads and without pending keys', () => {
    const legacy = legacyState({ useForDownloads: true });
    const clean = sanitizeCloudState(legacy)!;
    expect(clean).toEqual({ ...legacyState(), catalogRevision: 0, pendingStatusTrackIds: [], pendingOfflineDownloadIds: [] });
    expect('useForDownloads' in clean).toBe(false);
    expect(clean.pendingStatusTrackIds).toEqual([]);
    expect(clean.pendingOfflineDownloadIds).toEqual([]);
  });

  it('ignores the legacy useForDownloads key regardless of its value or absence', () => {
    for (const value of [true, false, 'yes', null]) {
      const clean = sanitizeCloudState(legacyState({ useForDownloads: value }))!;
      expect(clean).not.toBeNull();
      expect('useForDownloads' in clean).toBe(false);
    }
    const withoutKey = legacyState();
    const clean = sanitizeCloudState(withoutKey)!;
    expect(clean).toEqual({ ...legacyState(), catalogRevision: 0, pendingStatusTrackIds: [], pendingOfflineDownloadIds: [] });
  });

  it('sanitizes the cloud catalog revision used for one-time catalog refreshes', () => {
    expect(sanitizeCloudState(legacyState({ catalogRevision: 3 }))!.catalogRevision).toBe(3);
    for (const value of [0, -1, '2', null, Number.NaN, 1.9]) {
      const expected = typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
      expect(sanitizeCloudState(legacyState({ catalogRevision: value }))!.catalogRevision).toBe(expected);
    }
  });

  it('accepts, trims and dedupes pending track id arrays', () => {
    const clean = sanitizeCloudState(
      legacyState({
        pendingStatusTrackIds: ['tr-aaaaaaaaaaaaaaaa', '  tr-bbbbbbbbbbbbbbbb  ', 'tr-aaaaaaaaaaaaaaaa', 'tr-cccccccccccccccc'],
        pendingOfflineDownloadIds: ['tr-bbbbbbbbbbbbbbbb', 'tr-bbbbbbbbbbbbbbbb']
      })
    )!;
    expect(clean.pendingStatusTrackIds).toEqual(['tr-aaaaaaaaaaaaaaaa', 'tr-bbbbbbbbbbbbbbbb', 'tr-cccccccccccccccc']);
    expect(clean.pendingOfflineDownloadIds).toEqual(['tr-bbbbbbbbbbbbbbbb']);
  });

  it('drops invalid pending entries and caps count and entry length', () => {
    const maxLengthId = 'i'.repeat(PENDING_ID_MAX);
    const tooLongId = 'i'.repeat(PENDING_ID_MAX + 1);
    const dirty = [
      42,
      null,
      '',
      '   ',
      'has space',
      'line\nbreak',
      'nul\u0000byte',
      tooLongId,
      'tr-ok',
      'tr-ok',
      maxLengthId,
      { id: 'tr-object' }
    ];
    const clean = sanitizeCloudState(
      legacyState({ pendingStatusTrackIds: dirty, pendingOfflineDownloadIds: dirty })
    )!;
    expect(clean.pendingStatusTrackIds).toEqual(['tr-ok', maxLengthId]);
    expect(clean.pendingOfflineDownloadIds).toEqual(['tr-ok', maxLengthId]);

    const many = Array.from({ length: PENDING_CAP + 150 }, (_, index) => `tr-${index}`);
    const capped = sanitizeCloudState(legacyState({ pendingStatusTrackIds: many }))!;
    expect(capped.pendingStatusTrackIds).toHaveLength(PENDING_CAP);
    expect(capped.pendingStatusTrackIds[0]).toBe('tr-0');
    expect(capped.pendingStatusTrackIds[PENDING_CAP - 1]).toBe(`tr-${PENDING_CAP - 1}`);
  });

  it('falls back to empty arrays when pending fields are not arrays', () => {
    for (const value of ['tr-a', null, { 0: 'tr-a' }, 7, true]) {
      const clean = sanitizeCloudState(
        legacyState({ pendingStatusTrackIds: value, pendingOfflineDownloadIds: value })
      )!;
      expect(clean.pendingStatusTrackIds).toEqual([]);
      expect(clean.pendingOfflineDownloadIds).toEqual([]);
    }
  });

  it('still rejects structurally invalid cloud state files', () => {
    expect(sanitizeCloudState(null)).toBeNull();
    expect(sanitizeCloudState('nope')).toBeNull();
    expect(sanitizeCloudState(legacyState({ version: 2 }))).toBeNull();
    expect(sanitizeCloudState(legacyState({ enabled: 'yes' }))).toBeNull();
    expect(sanitizeCloudState(legacyState({ baseUrl: 'ftp://bad' }))).toBeNull();
  });

  it('builds status without useForDownloads', () => {
    const state = sanitizeCloudState(
      legacyState({ pendingStatusTrackIds: ['tr-a'], pendingOfflineDownloadIds: ['tr-b'] })
    )!;
    const status = cloudStatusFromState(state, 4, true, idleCloudProgress());
    expect(status).toMatchObject({
      enabled: true,
      hasToken: true,
      baseUrl: 'https://muify.example.test',
      includeUnavailableTracks: false,
      linkedTrackCount: 4,
      syncing: true
    });
    expect('useForDownloads' in status).toBe(false);
    expect(JSON.stringify(status)).not.toContain(state.token);
  });
});

describe('Cloud Request indicator helpers', () => {
  const connected = { enabled: true, hasToken: true };
  const disconnected = { enabled: false, hasToken: false };
  const trackLink = (audioAvailable: boolean, audioStatus = '') =>
    ({ cloud: { audioAvailable, audioStatus } as Partial<CloudTrackLink> as CloudTrackLink });

  it('detects when the cloud already holds a track', () => {
    expect(trackHasCloudAudio(trackLink(true))).toBe(true);
    expect(trackHasCloudAudio(trackLink(false, 'available'))).toBe(true);
    expect(trackHasCloudAudio(trackLink(false, 'queued'))).toBe(false);
    expect(trackHasCloudAudio({ cloud: null })).toBe(false);
    expect(trackHasCloudAudio(null)).toBe(false);
  });

  it('shows Cloud Request only when connected and the song is not yet archived', () => {
    expect(trackNeedsCloudRequest(trackLink(false), connected)).toBe(true);
    expect(trackNeedsCloudRequest(trackLink(false, 'queued'), connected)).toBe(true);
    expect(trackNeedsCloudRequest(trackLink(true), connected)).toBe(false);
    expect(trackNeedsCloudRequest(trackLink(false), disconnected)).toBe(false);
    expect(trackNeedsCloudRequest(trackLink(false), { enabled: true, hasToken: false })).toBe(false);
  });

  it('shows album Cloud Request until every track is in the cloud', () => {
    expect(albumNeedsCloudRequest([trackLink(true), trackLink(true)], connected)).toBe(false);
    expect(albumNeedsCloudRequest([trackLink(true), trackLink(false)], connected)).toBe(true);
    expect(albumNeedsCloudRequest([trackLink(false), null], connected)).toBe(true);
    expect(albumNeedsCloudRequest([trackLink(false)], disconnected)).toBe(false);
    expect(albumNeedsCloudRequest([null, null], connected)).toBe(false);
    expect(albumNeedsCloudRequest([], connected)).toBe(false);
  });
});
