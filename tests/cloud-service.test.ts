import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { JsonStore } from '../src/main/store';
import { LibraryService } from '../src/main/library';
import { PlaylistService } from '../src/main/playlists';
import { CloudService } from '../src/main/cloud-service';
import { sanitizeLibraryData, sanitizePlaylistsForSave } from '../src/main/validation';
import { defaultCloudState, resolveCloudRowState, sanitizeCloudState } from '../src/shared/cloud';
import { CLOUD_ARCHIVE_PLAYLIST_ID, cloudTrackLocalId } from '../src/shared/cloud-merge';
import type { CloudMergeProfiles } from '../src/shared/cloud-merge';
import { CLOUD_CATALOG_REVISION } from '../src/shared/cloud';
import { albumIdFor, artistIdFor } from '../src/shared/library';
import { emptyLibrary } from '../src/shared/types';
import type { CloudState, CloudStatus } from '../src/shared/cloud';
import type { CloudDownloadRequestResult, CloudTrackStatus } from '../src/main/cloud-client';
import type { LibraryData, PlaylistsData } from '../src/shared/types';
import { ACOUSTIC_DIR, ACOUSTIC_TRACKS, makeTempDir, makeTrack } from './helpers';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function waitFor(check: () => boolean, timeoutMs = 1000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for condition.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const IMPORT_ARTIST_ID = 'ar-3333333333333333';
const IMPORT_ALBUM_ID = 'al-4444444444444444';
const IMPORT_ALBUM2_ID = 'al-5555555555555555';
const IMPORT_TRACK_A = 'tr-6666666666666666';
const IMPORT_TRACK_B = 'tr-7777777777777777';
const IMPORT_TRACK_C = 'tr-8888888888888888';

function importArtistDoc() {
  return {
    id: IMPORT_ARTIST_ID,
    name: 'Cloud Artist',
    imageUrl: 'https://img.example/cloud-artist.jpg',
    bio: 'Cloud bio',
    genres: ['indie'],
    externalIds: { musicbrainz: '11111111-2222-3333-4444-555555555555' },
    updatedAt: 1
  };
}

function importAlbumDocs() {
  return [
    {
      id: IMPORT_ALBUM_ID,
      artistId: IMPORT_ARTIST_ID,
      title: 'Cloud Album',
      year: 2024,
      albumType: 'album',
      coverUrl: 'https://img.example/cloud.jpg',
      genres: ['indie'],
      trackCount: 2,
      sources: ['spotify-art']
    },
    {
      id: IMPORT_ALBUM2_ID,
      artistId: IMPORT_ARTIST_ID,
      title: 'Cloud Album Two',
      year: 2025,
      albumType: 'ep',
      coverUrl: null,
      genres: [],
      trackCount: 1
    }
  ];
}

function importTrackDocs() {
  const base = {
    artistId: IMPORT_ARTIST_ID,
    artists: ['Cloud Artist'],
    audio: { status: 'none', available: false },
    updatedAt: 1
  };
  return [
    { ...base, id: IMPORT_TRACK_A, albumId: IMPORT_ALBUM_ID, albumTitle: 'Cloud Album', title: 'Cloud Song A', durationMs: 200000, trackNumber: 1 },
    { ...base, id: IMPORT_TRACK_B, albumId: IMPORT_ALBUM_ID, albumTitle: 'Cloud Album', title: 'Cloud Song B', durationMs: 210000, trackNumber: 2 },
    { ...base, id: IMPORT_TRACK_C, albumId: IMPORT_ALBUM2_ID, albumTitle: 'Cloud Album Two', title: 'Cloud Song C', durationMs: 180000, trackNumber: 1 }
  ];
}

function importSearchJson() {
  return {
    query: 'cloud',
    artists: [
      {
        id: IMPORT_ARTIST_ID,
        name: 'Cloud Artist',
        imageUrl: 'https://img.example/cloud-artist.jpg',
        bio: 'Cloud bio',
        albumCount: 2,
        trackCount: 3
      }
    ],
    albums: [
      {
        id: IMPORT_ALBUM_ID,
        artistId: IMPORT_ARTIST_ID,
        artistName: 'Cloud Artist',
        title: 'Cloud Album',
        year: 2024,
        albumType: 'album',
        coverUrl: 'https://img.example/cloud.jpg',
        trackCount: 2,
        genres: ['indie']
      }
    ],
    tracks: [
      {
        id: IMPORT_TRACK_A,
        artistId: IMPORT_ARTIST_ID,
        albumId: IMPORT_ALBUM_ID,
        albumTitle: 'Cloud Album',
        title: 'Cloud Song A',
        artists: ['Cloud Artist'],
        durationMs: 200000
      }
    ]
  };
}

const TOKEN = 'mfy_secret_token_for_tests_987654321';
const TRACK_ID = 'tr-aaaaaaaaaaaaaaaa';
const SECOND_TRACK_ID = 'tr-bbbbbbbbbbbbbbbb';

function statsJson() {
  return {
    updatedAt: 50,
    artists: { total: 1, followed: 1, saved: 0, metadataDone: 1, metadataPending: 0, metadataError: 0, verified: 0, autoVerified: 1, needsReview: 0, unverified: 0 },
    albums: { total: 1 },
    tracks: { total: 1, withAudio: 1, queued: 0, downloading: 0, failed: 0, needsSource: 0, noAudio: 0 },
    audio: { bytes: 12345 },
    archive: { completionPercent: 100, metadataPercent: 100 },
    jobs: { queued: 0, running: 0, done: 1, failed: 0, needsSource: 0 }
  };
}

function manifestJson(kind: 'artists' | 'albums' | 'tracks', serverTime = 9000000, extraTrack = false) {
  if (kind === 'artists') {
    return { items: [{ _id: 'ar-1111111111111111', name: 'Anathema', imageUrl: null, genres: ['doom'] }], nextCursor: null, serverTime };
  }
  if (kind === 'albums') {
    return {
      items: [{ _id: 'al-2222222222222222', artistId: 'ar-1111111111111111', title: 'Eternity', year: 1996, coverUrl: null, genres: ['doom'] }],
      nextCursor: null,
      serverTime
    };
  }
  const first = {
    _id: TRACK_ID,
    artistId: 'ar-1111111111111111',
    albumId: 'al-2222222222222222',
    albumTitle: 'Eternity',
    title: 'The Beloved',
    artists: ['Anathema'],
    durationMs: 300000,
    trackNumber: 2,
    discNumber: 1,
    isrc: 'GBAAA0400123',
    audio: { status: 'available', provider: 'upload', sizeBytes: 12345, contentType: 'audio/mpeg', bitrateKbps: 320, available: true, streamUrl: `/v1/tracks/${TRACK_ID}/audio` },
    license: 'CC-BY-4.0',
    sourceUrl: 'https://archive.org/details/example',
    updatedAt: 8000000
  };
  const second = {
    ...first,
    _id: SECOND_TRACK_ID,
    title: 'Fragile Dreams',
    trackNumber: 3,
    isrc: null,
    audio: { ...first.audio, streamUrl: `/v1/tracks/${SECOND_TRACK_ID}/audio` }
  };
  return { items: extraTrack ? [first, second] : [first], nextCursor: null, serverTime };
}

function trackStatus(id: string, overrides: Partial<CloudTrackStatus> = {}): CloudTrackStatus {
  return {
    id,
    found: true,
    audioStatus: 'available',
    audioAvailable: true,
    streamUrl: `/v1/tracks/${id}/audio`,
    audioSha256: null,
    audioSizeBytes: 0,
    audioContentType: null,
    audioDownloadedAt: null,
    updatedAt: 9000000,
    ...overrides
  };
}

function missingTrackStatus(id: string): CloudTrackStatus {
  return {
    id,
    found: false,
    audioStatus: '',
    audioAvailable: false,
    streamUrl: null,
    audioSha256: null,
    audioSizeBytes: 0,
    audioContentType: null,
    audioDownloadedAt: null,
    updatedAt: 0
  };
}

function createHarness(
  options: {
    audioAvailable?: boolean;
    extraTrack?: boolean;
    trackStatuses?: Record<string, Partial<CloudTrackStatus>>;
    requestResult?: Partial<CloudDownloadRequestResult>;
    applyCloudProfiles?: (profiles: CloudMergeProfiles) => Promise<void>;
  } = {}
) {
  const root = makeTempDir('muify-cloud-');
  temps.push(root);
  const libraryStore = new JsonStore<LibraryData>(path.join(root, 'library.json'), emptyLibrary, (raw) => sanitizeLibraryData(raw));
  const playlistStore = new JsonStore<PlaylistsData>(path.join(root, 'playlists.json'), () => ({ version: 1, likedTrackIds: [], likedUpdatedAt: 0, playlists: [] }), (raw) => {
    try {
      return sanitizePlaylistsForSave(raw);
    } catch {
      return null;
    }
  });
  const cloudStore = new JsonStore<CloudState>(path.join(root, 'cloud.json'), defaultCloudState, (raw) => sanitizeCloudState(raw));
  const libraryUpdates: LibraryData[] = [];
  const libraryService = new LibraryService(libraryStore, path.join(root, 'covers'), {
    onLibraryUpdated: (library) => libraryUpdates.push(library)
  });
  const playlistUpdates: PlaylistsData[] = [];
  const playlistService = new PlaylistService(playlistStore, { onUpdated: (data) => playlistUpdates.push(data) });
  const states: unknown[] = [];
  const progress: unknown[] = [];
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: string | null }> = [];
  const audioBytes = fs.readFileSync(path.join(ACOUSTIC_DIR, ACOUSTIC_TRACKS[0]));
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: href, method: init?.method ?? 'GET', headers, body: typeof init?.body === 'string' ? init.body : null });
    if (href.includes('/v1/search?')) {
      return new Response(JSON.stringify(importSearchJson()), { status: 200 });
    }
    if (href.includes(`/v1/artists/${IMPORT_ARTIST_ID}/tracks`)) {
      return new Response(JSON.stringify({ items: importTrackDocs(), total: 3 }), { status: 200 });
    }
    if (href.endsWith(`/v1/artists/${IMPORT_ARTIST_ID}`)) {
      return new Response(
        JSON.stringify({ artist: importArtistDoc(), albums: importAlbumDocs(), stats: {} }),
        { status: 200 }
      );
    }
    if (href.endsWith('/v1/stats')) return new Response(JSON.stringify(statsJson()), { status: 200 });
    if (href.includes('/v1/archive/artists')) return new Response(JSON.stringify(manifestJson('artists')), { status: 200 });
    if (href.includes('/v1/archive/albums')) return new Response(JSON.stringify(manifestJson('albums')), { status: 200 });
    if (href.includes('/v1/archive/tracks')) {
      const payload = manifestJson('tracks', 9000000, options.extraTrack === true);
      if (options.audioAvailable === false) (payload.items[0] as Record<string, unknown>).audio = { status: 'none', available: false };
      return new Response(JSON.stringify(payload), { status: 200 });
    }
    if (/\/v1\/tracks\/tr-[a-z0-9]+\/audio$/.test(href)) {
      const range = headers.Range;
      if (range) {
        return new Response(audioBytes.subarray(0, 10), {
          status: 206,
          headers: { 'Content-Type': 'audio/mpeg', 'Content-Range': `bytes 0-9/${audioBytes.length}`, 'Content-Length': '10' }
        });
      }
      return new Response(audioBytes, { status: 200, headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': String(audioBytes.length) } });
    }
    if (href.endsWith('/v1/import/spotify')) {
      const parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { playlist?: unknown };
      const names = Array.isArray(parsed.playlist) ? parsed.playlist : [];
      return new Response(JSON.stringify({ created: names.length, updated: 0, total: names.length }), { status: 200 });
    }
    if (href.endsWith('/v1/requests')) {
      const body = { requestId: 'req-1', kind: 'track', queued: 1, alreadyQueued: 0, alreadyAvailable: 0, trackIds: [TRACK_ID] };
      return new Response(JSON.stringify({ ...body, ...(options.requestResult ?? {}) }), { status: 200 });
    }
    if (href.endsWith('/v1/tracks/status')) {
      const parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { ids?: unknown };
      const ids = Array.isArray(parsed.ids) ? parsed.ids.filter((entry): entry is string => typeof entry === 'string') : [];
      const items = ids.map((id) => {
        const override = options.trackStatuses?.[id];
        return override ? { id, ...override } : { id, found: false };
      });
      return new Response(JSON.stringify({ items, serverTime: 10000000 }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  const cloudService = new CloudService({
    store: cloudStore,
    libraryService,
    playlistService,
    userDataDir: root,
    fetchImpl: fakeFetch,
    onState: (status) => states.push(status),
    onProgress: (value) => progress.push(value),
    now: () => 10000000,
    applyCloudProfiles: options.applyCloudProfiles
  });
  return { root, libraryStore, playlistStore, cloudStore, libraryService, playlistService, cloudService, calls, states, progress, libraryUpdates, playlistUpdates, audioBytes, fakeFetch };
}

describe('CloudService', () => {
  it('connects by validating the token, stores it privately and never returns it in status', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await expect(h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: '' })).rejects.toThrow(/token/i);
    await expect(h.cloudService.configure({ baseUrl: '', token: TOKEN })).rejects.toThrow(/valid/i);
    await expect(h.cloudService.configure({ baseUrl: 'ftp://bad', token: TOKEN })).rejects.toThrow(/valid/i);
    const status = await h.cloudService.configure({ baseUrl: 'https://muify.example.test/', token: TOKEN });
    expect(status).toMatchObject({ enabled: true, hasToken: true, baseUrl: 'https://muify.example.test', syncing: false });
    expect(status.stats?.tracks.total).toBe(1);
    expect(status.offlineDownloads).toEqual({});
    expect(JSON.stringify(status)).not.toContain(TOKEN);
    expect(h.cloudStore.get()).toMatchObject({ enabled: true, token: TOKEN, baseUrl: 'https://muify.example.test' });
    const persisted = JSON.parse(fs.readFileSync(path.join(h.root, 'cloud.json'), 'utf8'));
    expect(persisted.token).toBe(TOKEN);
  });

  it('syncs archive manifests into the library and Cloud Archive playlist, then syncs incrementally', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    const result = await h.cloudService.syncNow();
    expect(result.summary).toContain('+1 tracks');
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    const track = h.libraryService.getLibrary().tracks[localTrackId];
    expect(track).toMatchObject({ title: 'The Beloved', artist: 'Anathema', album: 'Eternity', source: 'cloud', path: '' });
    expect(track.cloud).toMatchObject({ trackId: TRACK_ID, audioAvailable: true });
    expect(h.playlistService.get().playlists.find((playlist) => playlist.id === CLOUD_ARCHIVE_PLAYLIST_ID)?.trackIds).toEqual([localTrackId]);
    const state = h.cloudStore.get();
    expect(state).toMatchObject({ lastSyncAt: 9000000, lastError: '' });
    expect(state.stats?.tracks.total).toBe(1);
    expect(h.libraryUpdates).toHaveLength(1);
    expect(h.playlistUpdates).toHaveLength(1);
    expect(h.states.length).toBeGreaterThan(0);
    expect(h.cloudService.status()).toMatchObject({ linkedTrackCount: 1 });

    const archiveCallsFirst = h.calls.filter((call) => call.url.includes('/v1/archive/'));
    expect(archiveCallsFirst.every((call) => call.url.includes('since=0'))).toBe(true);
    expect(archiveCallsFirst.every((call) => call.headers.Authorization === `Bearer ${TOKEN}`)).toBe(true);

    h.calls.length = 0;
    const second = await h.cloudService.syncNow();
    expect(second.summary).toMatch(/up to date/i);
    const archiveCallsSecond = h.calls.filter((call) => call.url.includes('/v1/archive/'));
    expect(archiveCallsSecond).toHaveLength(3);
    expect(archiveCallsSecond.every((call) => call.url.includes('since=8940000'))).toBe(true);
  });

  it('refreshes the full artist and album manifests once after a catalog revision bump', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.syncNow();
    expect(h.cloudStore.get().catalogRevision).toBe(CLOUD_CATALOG_REVISION);

    // Simulate an installation synced before album-only updates were applied:
    // the watermark is past the album change, but the merge revision is still 0.
    await h.cloudStore.save({ ...h.cloudStore.get(), lastSyncAt: 7_000_000, catalogRevision: 0 });
    h.calls.length = 0;
    await h.cloudService.syncNow();
    const archiveCalls = h.calls.filter((call) => call.url.includes('/v1/archive/'));
    const artistsCall = archiveCalls.find((call) => call.url.includes('/v1/archive/artists'));
    const albumsCall = archiveCalls.find((call) => call.url.includes('/v1/archive/albums'));
    const tracksCall = archiveCalls.find((call) => call.url.includes('/v1/archive/tracks'));
    expect(artistsCall!.url).toContain('since=0');
    expect(albumsCall!.url).toContain('since=0');
    expect(tracksCall!.url).toContain('since=6940000');
    expect(h.cloudStore.get().catalogRevision).toBe(CLOUD_CATALOG_REVISION);

    h.calls.length = 0;
    await h.cloudService.syncNow();
    const incremental = h.calls.filter((call) => call.url.includes('/v1/archive/'));
    expect(incremental).toHaveLength(3);
    expect(incremental.every((call) => call.url.includes('since=8940000'))).toBe(true);
  });

  it('passes cloud album and artist metadata profiles to the enrichment store', async () => {
    const received: CloudMergeProfiles[] = [];
    const h = createHarness({
      applyCloudProfiles: async (profiles) => {
        received.push(profiles);
      }
    });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.syncNow();
    expect(received).toHaveLength(1);
    expect(received[0].albums).toEqual([
      expect.objectContaining({
        albumId: 'album:anathema|eternity',
        title: 'Eternity',
        artistName: 'Anathema',
        genres: ['doom']
      })
    ]);
    expect(received[0].artists).toEqual([
      expect.objectContaining({ artistId: 'artist:anathema', name: 'Anathema', genres: ['doom'] })
    ]);
  });

  it('streams cloud audio with Range and auth, and stops when disconnected', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.syncNow();
    const track = h.libraryService.getLibrary().tracks[cloudTrackLocalId(TRACK_ID)];
    const response = await h.cloudService.openCloudAudio(track, { range: 'bytes=0-9' });
    expect(response?.status).toBe(206);
    expect(response?.headers.get('Content-Range')).toMatch(/bytes 0-9/);
    const audioCall = h.calls.find((call) => call.url.includes(`/v1/tracks/${TRACK_ID}/audio`) && call.headers.Range === 'bytes=0-9')!;
    expect(audioCall.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    const status = await h.cloudService.disconnect();
    expect(status).toMatchObject({ enabled: false, hasToken: false, linkedTrackCount: 1 });
    expect(h.cloudService.getState()).toMatchObject({ enabled: false, token: '' });
    expect(h.libraryService.getLibrary().tracks[cloudTrackLocalId(TRACK_ID)]).toBeTruthy();
    expect(await h.cloudService.openCloudAudio(track)).toBeNull();
  });

  it('threads a request abort signal through openCloudAudio to cancel a pending fetch', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.syncNow();
    const track = h.libraryService.getLibrary().tracks[cloudTrackLocalId(TRACK_ID)];
    const internals = h.cloudService as unknown as { fetchImpl: typeof fetch };
    const baseFetch = internals.fetchImpl;
    let seenSignal: AbortSignal | null | undefined;
    internals.fetchImpl = ((url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('/audio')) {
        seenSignal = init?.signal ?? null;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
            once: true
          });
        });
      }
      return baseFetch(url, init);
    }) as typeof fetch;
    const controller = new AbortController();
    const pending = h.cloudService.openCloudAudio(track, { range: 'bytes=0-9', signal: controller.signal });
    controller.abort();
    const timeout = new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('timed out')), 1000));
    await expect(Promise.race([pending, timeout])).rejects.toMatchObject({ code: 'aborted' });
    expect(seenSignal?.aborted).toBe(true);
    internals.fetchImpl = baseFetch;
  });

  it('keeps archive audio on demand instead of mirroring tracks in the background', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    const result = await h.cloudService.syncNow();
    expect(result.downloaded).toBe(0);
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    const track = h.libraryService.getLibrary().tracks[localTrackId];
    expect(track.path).toBe('');
    expect(fs.existsSync(path.join(h.root, 'cloud-audio'))).toBe(false);

    const onDemand = await h.cloudService.downloadTrack(localTrackId);
    expect(onDemand.alreadyDownloaded).toBe(false);
    expect(onDemand.track.path).toContain(path.join('cloud-audio'));
    expect(fs.existsSync(onDemand.track.path)).toBe(true);
    expect(h.libraryService.getLibrary().tracks[localTrackId].path).toBe(onDemand.track.path);
  });

  it('skips unavailable cloud metadata by default and only merges it when explicitly enabled', async () => {
    const h = createHarness({ audioAvailable: false });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    const connected = await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    expect(connected.includeUnavailableTracks).toBe(false);
    const sync = await h.cloudService.syncNow();
    expect(sync.tracksAdded).toBe(0);
    expect(h.cloudStore.get().lastSyncAt).toBe(9000000);
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    expect(h.libraryService.getLibrary().tracks[localTrackId]).toBeUndefined();

    const enabled = await h.cloudService.setIncludeUnavailableTracks(true);
    expect(enabled.includeUnavailableTracks).toBe(true);
    expect(h.cloudStore.get().lastSyncAt).toBeNull();
    const full = await h.cloudService.syncNow();
    expect(full.tracksAdded).toBe(1);
    expect(h.libraryService.getLibrary().tracks[localTrackId]).toBeTruthy();

    const disabled = await h.cloudService.setIncludeUnavailableTracks(false);
    expect(disabled.includeUnavailableTracks).toBe(false);
    expect(h.libraryService.getLibrary().tracks[localTrackId]).toBeUndefined();
    expect(
      h.playlistService.get().playlists.find((playlist) => playlist.id === CLOUD_ARCHIVE_PLAYLIST_ID)?.trackIds ?? []
    ).toEqual([]);
    const saved = JSON.parse(fs.readFileSync(path.join(h.root, 'library.json'), 'utf8')) as LibraryData;
    expect(saved.tracks[localTrackId]).toBeUndefined();
  });

  it('prunes unavailable cloud placeholders for existing libraries at startup', async () => {
    const h = createHarness({ audioAvailable: false });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.setIncludeUnavailableTracks(true);
    await h.cloudService.syncNow();
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    expect(h.libraryService.getLibrary().tracks[localTrackId]).toBeTruthy();
    await h.cloudStore.save({ ...h.cloudStore.get(), includeUnavailableTracks: false });
    const result = await h.cloudService.pruneUnavailableTracks();
    expect(result.removed).toBe(1);
    expect(h.libraryService.getLibrary().tracks[localTrackId]).toBeUndefined();
    const saved = JSON.parse(fs.readFileSync(path.join(h.root, 'library.json'), 'utf8')) as LibraryData;
    expect(saved.tracks[localTrackId]).toBeUndefined();
  });

  it('downloads a cloud track on demand and skips duplicates', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.syncNow();
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    const first = await h.cloudService.downloadTrack(localTrackId);
    expect(first.alreadyDownloaded).toBe(false);
    expect(first.track.path).toContain('cloud-audio');
    expect(fs.existsSync(first.track.path)).toBe(true);
    const second = await h.cloudService.downloadTrack(localTrackId);
    expect(second.alreadyDownloaded).toBe(true);
  });

  it('requests a missing cloud download through /v1/requests', async () => {
    const h = createHarness({ audioAvailable: false });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.setIncludeUnavailableTracks(true);
    await h.cloudService.syncNow();
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    const result = await h.cloudService.requestTrack(localTrackId);
    expect(result.requestId).toBe('req-1');
    const call = h.calls.find((entry) => entry.url.endsWith('/v1/requests'))!;
    expect(call.method).toBe('POST');
    expect(JSON.parse(call.body!)).toEqual({
      kind: 'track',
      artist: 'Anathema',
      album: 'Eternity',
      title: 'The Beloved',
      artistId: 'ar-1111111111111111',
      albumId: 'al-2222222222222222',
      trackId: TRACK_ID,
      isrc: 'GBAAA0400123',
      durationMs: 300000
    });
    expect(h.cloudService.pendingStatusIds()).toEqual([TRACK_ID]);
    expect(h.cloudService.pendingOfflineIds()).toEqual([]);
    expect(h.libraryService.getLibrary().tracks[localTrackId].cloud).toMatchObject({
      audioStatus: 'queued',
      audioAvailable: false,
      streamPath: null
    });
    const persisted = JSON.parse(fs.readFileSync(path.join(h.root, 'cloud.json'), 'utf8')) as CloudState;
    expect(persisted.pendingStatusTrackIds).toEqual([TRACK_ID]);
    expect(h.states.at(-1)).toMatchObject({ offlineDownloads: {} });
    await expect(h.cloudService.openCloudAudio(h.libraryService.getLibrary().tracks[localTrackId])).resolves.toBeNull();
    await expect(h.cloudService.downloadTrack(localTrackId)).rejects.toThrow(/not available|no audio/i);
  });

  it('stops an in-progress sync cleanly when cancelled', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    const serviceInternals = h.cloudService as unknown as { fetchImpl: typeof fetch };
    const baseFetch = serviceInternals.fetchImpl;
    let aborted = false;
    serviceInternals.fetchImpl = ((url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('/v1/archive/tracks')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              aborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true }
          );
        });
      }
      return baseFetch(url, init);
    }) as typeof fetch;
    const sync = h.cloudService.syncNow();
    for (let i = 0; i < 50 && h.cloudService.status().progress.phase !== 'Fetching tracks'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(h.cloudService.status().syncing).toBe(true);
    expect(h.cloudService.status().progress.phase).toBe('Fetching tracks');
    expect(h.cloudService.cancelSync()).toBe(true);
    await expect(sync).rejects.toThrow(/stopped/i);
    expect(aborted).toBe(true);
    expect(h.cloudService.status().syncing).toBe(false);
    expect(h.cloudService.cancelSync()).toBe(false);
    expect(h.cloudStore.get().lastError).toBe('');
  });

  it('records sync failures in state without leaking the token', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    // Simulate an outage by replacing fetch with an auth failure after connect.
    (h.cloudService as unknown as { fetchImpl: typeof fetch }).fetchImpl = (async () =>
      new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'Missing or invalid bearer token' } }), { status: 401 })) as typeof fetch;
    await expect(h.cloudService.syncNow()).rejects.toThrow(/token/i);
    expect(h.cloudStore.get().lastError).toMatch(/token/i);
    expect(h.cloudStore.get().lastError).not.toContain(TOKEN);
    expect(h.cloudService.status().syncing).toBe(false);
  });

  it('persists and emits polling auth errors, and clears them only on a later successful poll', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    const emittedBefore = h.states.length;

    const message = 'That cloud API token was rejected. Check the key from the admin panel and try again.';
    await h.cloudService.recordPollingAuthError(message);
    expect(h.cloudStore.get().lastError).toBe(message);
    expect(h.cloudService.status().lastError).toBe(message);
    expect(h.states.length).toBe(emittedBefore + 1);
    expect((h.states.at(-1) as CloudStatus).lastError).toBe(message);
    expect(JSON.stringify(h.states.at(-1))).not.toContain(TOKEN);
    const persisted = JSON.parse(fs.readFileSync(path.join(h.root, 'cloud.json'), 'utf8')) as CloudState;
    expect(persisted.lastError).toBe(message);

    // A second identical report does not cause another persist/emit.
    const emittedAfterFirst = h.states.length;
    await h.cloudService.recordPollingAuthError(message);
    expect(h.states.length).toBe(emittedAfterFirst);

    await h.cloudService.clearPollingAuthError();
    expect(h.cloudStore.get().lastError).toBe('');
    expect(h.cloudService.status().lastError).toBe('');
    expect((h.states.at(-1) as CloudStatus).lastError).toBe('');
    const persistedCleared = JSON.parse(fs.readFileSync(path.join(h.root, 'cloud.json'), 'utf8')) as CloudState;
    expect(persistedCleared.lastError).toBe('');
  });

  it('does not clear an unrelated sync error when no polling auth error was recorded', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    const internals = h.cloudService as unknown as { fetchImpl: typeof fetch };
    const baseFetch = internals.fetchImpl;
    internals.fetchImpl = (async () =>
      new Response(JSON.stringify({ error: { code: 'server_error', message: 'boom' } }), { status: 503 })) as typeof fetch;
    await expect(h.cloudService.syncNow()).rejects.toThrow(/server error/i);
    const syncError = h.cloudStore.get().lastError;
    expect(syncError).toMatch(/server error/i);

    await h.cloudService.clearPollingAuthError();
    expect(h.cloudStore.get().lastError).toBe(syncError);

    // Reconfiguring clears the stored error explicitly.
    internals.fetchImpl = baseFetch;
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    expect(h.cloudStore.get().lastError).toBe('');
  });

  it('requests albums and artists through /v1/requests with linked cloud ids', async () => {
    const h = createHarness({ audioAvailable: false });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.setIncludeUnavailableTracks(true);
    await h.cloudService.syncNow();
    const albumResult = await h.cloudService.requestAlbum('album:anathema|eternity');
    expect(albumResult.requestId).toBe('req-1');
    const albumCall = h.calls.filter((entry) => entry.url.endsWith('/v1/requests')).pop()!;
    expect(JSON.parse(albumCall.body!)).toEqual({
      kind: 'album',
      artist: 'Anathema',
      album: 'Eternity',
      artistId: 'ar-1111111111111111',
      albumId: 'al-2222222222222222'
    });
    const artistResult = await h.cloudService.requestArtist('artist:anathema');
    expect(artistResult.requestId).toBe('req-1');
    const artistCall = h.calls.filter((entry) => entry.url.endsWith('/v1/requests')).pop()!;
    expect(JSON.parse(artistCall.body!)).toEqual({
      kind: 'artist',
      artist: 'Anathema',
      artistId: 'ar-1111111111111111'
    });
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    expect(h.cloudService.pendingStatusIds()).toEqual([TRACK_ID]);
    expect(h.libraryService.getLibrary().tracks[localTrackId].cloud).toMatchObject({
      audioStatus: 'queued',
      audioAvailable: false,
      streamPath: null
    });
    await expect(h.cloudService.requestAlbum('album:missing|nope')).rejects.toThrow(/no longer|not found/i);
  });

  it('queues newly restored or discovered artists for cloud metadata fill', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    expect(await h.cloudService.queueArtistsForMetadata(['No Clear Mind'])).toBe(false);
    expect(h.calls.some((entry) => entry.url.endsWith('/v1/import/spotify'))).toBe(false);

    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    expect(await h.cloudService.queueArtistsForMetadata([' No Clear Mind ', 'Anathema', '', 'No Clear Mind'])).toBe(true);
    const call = h.calls.find((entry) => entry.url.endsWith('/v1/import/spotify'))!;
    expect(call.method).toBe('POST');
    expect(call.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(call.body!)).toEqual({
      followed: [],
      saved: [],
      playlist: ['No Clear Mind', 'Anathema'],
      requested: true
    });
    expect(await h.cloudService.queueArtistsForMetadata(['   '])).toBe(false);
  });

  it('fetches track statuses through the configured client and exposes pending id helpers', async () => {
    const h = createHarness({
      trackStatuses: {
        [TRACK_ID]: {
          found: true,
          audioStatus: 'available',
          audioAvailable: true,
          streamUrl: `/v1/tracks/${TRACK_ID}/audio`,
          audioSha256: null,
          audioSizeBytes: 123,
          audioContentType: 'audio/mpeg',
          audioDownloadedAt: 5,
          updatedAt: 123456
        }
      }
    });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    expect(h.cloudService.pendingStatusIds()).toEqual([]);
    expect(h.cloudService.pendingOfflineIds()).toEqual([]);
    await expect(h.cloudService.fetchTrackStatuses([TRACK_ID])).rejects.toThrow(/connect/i);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    expect(await h.cloudService.fetchTrackStatuses([])).toEqual([]);
    const statuses = await h.cloudService.fetchTrackStatuses([TRACK_ID, 'tr-unknown']);
    expect(statuses).toEqual([
      expect.objectContaining({ id: TRACK_ID, found: true, audioStatus: 'available', audioAvailable: true, audioSizeBytes: 123 }),
      {
        id: 'tr-unknown',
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
    const call = h.calls.find((entry) => entry.url.endsWith('/v1/tracks/status'))!;
    expect(call.method).toBe('POST');
    expect(call.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(call.body!)).toEqual({ ids: [TRACK_ID, 'tr-unknown'] });
  });

  it('optimistically queues requested cloud ids and polls unlinked ids too', async () => {
    const h = createHarness({
      audioAvailable: false,
      requestResult: { trackIds: [TRACK_ID, 'tr-cccccccccccccccc'] }
    });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.setIncludeUnavailableTracks(true);
    await h.cloudService.syncNow();
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    await h.cloudService.requestTrack(localTrackId);
    expect(h.cloudService.pendingStatusIds()).toEqual([TRACK_ID, 'tr-cccccccccccccccc']);
    expect(h.libraryService.getLibrary().tracks[localTrackId].cloud).toMatchObject({
      audioStatus: 'queued',
      audioAvailable: false,
      streamPath: null
    });
    const persisted = JSON.parse(fs.readFileSync(path.join(h.root, 'cloud.json'), 'utf8')) as CloudState;
    expect(persisted.pendingStatusTrackIds).toEqual([TRACK_ID, 'tr-cccccccccccccccc']);
  });

  it('queues an unlinked catalog track by metadata, links the returned cloud id and auto-downloads once available', async () => {
    const h = createHarness({
      audioAvailable: false,
      requestResult: {
        trackId: TRACK_ID,
        artistId: 'ar-1111111111111111',
        albumId: 'al-2222222222222222',
        trackIds: [TRACK_ID]
      }
    });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    const localId = 't_catalog_tightly';
    await h.libraryService.mutateLibrary((library) => ({
      ...library,
      tracks: {
        ...library.tracks,
        [localId]: makeTrack({
          id: localId,
          title: 'Shoot First',
          artist: 'The Pineapple Thief',
          album: 'Tightly Unwound',
          albumArtist: 'The Pineapple Thief',
          path: ''
        })
      }
    }));
    expect(h.libraryService.getLibrary().tracks[localId].cloud).toBeUndefined();

    expect((await h.cloudService.requestOfflineDownload(localId)).status).toBe('queued');
    const requestCall = h.calls.find((call) => call.url.endsWith('/v1/requests'))!;
    expect(JSON.parse(requestCall.body!)).toEqual({
      kind: 'track',
      artist: 'The Pineapple Thief',
      album: 'Tightly Unwound',
      title: 'Shoot First',
      durationMs: 180000
    });
    expect(h.libraryService.getLibrary().tracks[localId].cloud).toMatchObject({
      trackId: TRACK_ID,
      artistId: 'ar-1111111111111111',
      albumId: 'al-2222222222222222',
      audioStatus: 'queued',
      audioAvailable: false,
      streamPath: null
    });
    expect(h.cloudService.pendingStatusIds()).toEqual([TRACK_ID]);
    expect(h.cloudService.pendingOfflineIds()).toEqual([localId]);
    expect(h.cloudService.pollingStatusIds()).toEqual([TRACK_ID]);
    expect(h.cloudService.status().offlineDownloads[localId]).toEqual({ phase: 'queued', progress: null });

    const applied = await h.cloudService.applyStatusResults([
      trackStatus(TRACK_ID, {
        audioStatus: 'available',
        audioAvailable: true,
        streamUrl: `/v1/tracks/${TRACK_ID}/audio`,
        updatedAt: 9100000
      })
    ]);
    expect(applied.availableCloudIds).toEqual([TRACK_ID]);
    expect(applied.updatedTrackIds).toEqual([localId]);
    expect(h.libraryService.getLibrary().tracks[localId].cloud).toMatchObject({
      trackId: TRACK_ID,
      audioStatus: 'available',
      audioAvailable: true,
      streamPath: `/v1/tracks/${TRACK_ID}/audio`
    });
    await h.cloudService.autoDownloadPendingOffline(applied.availableCloudIds);
    const track = h.libraryService.getLibrary().tracks[localId];
    expect(track.path).toContain(path.join('cloud-audio'));
    expect(fs.existsSync(track.path)).toBe(true);
    expect(h.cloudService.pendingOfflineIds()).toEqual([]);
    expect(h.cloudService.pendingStatusIds()).toEqual([]);
    expect(h.cloudService.status().offlineDownloads).toEqual({});
  });

  it('links an unlinked catalog track when queued for cloud streaming', async () => {
    const h = createHarness({
      requestResult: {
        trackId: TRACK_ID,
        artistId: 'ar-1111111111111111',
        albumId: 'al-2222222222222222',
        trackIds: [TRACK_ID]
      }
    });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    const localId = 't_catalog_stream';
    await h.libraryService.mutateLibrary((library) => ({
      ...library,
      tracks: {
        ...library.tracks,
        [localId]: makeTrack({
          id: localId,
          title: 'Sinners',
          artist: 'The Pineapple Thief',
          album: 'Tightly Unwound',
          albumArtist: 'The Pineapple Thief',
          path: ''
        })
      }
    }));

    await h.cloudService.requestTrack(localId);
    expect(h.libraryService.getLibrary().tracks[localId].cloud).toMatchObject({
      trackId: TRACK_ID,
      artistId: 'ar-1111111111111111',
      albumId: 'al-2222222222222222',
      audioStatus: 'queued',
      audioAvailable: false
    });
    expect(h.cloudService.pendingStatusIds()).toEqual([TRACK_ID]);
    expect(h.cloudService.pendingOfflineIds()).toEqual([]);
    expect(h.cloudService.status().offlineDownloads).toEqual({});
  });

  it('applies status results to linked tracks, clears pending ids and counts real changes', async () => {
    const h = createHarness({ audioAvailable: false });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.setIncludeUnavailableTracks(true);
    await h.cloudService.syncNow();
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    await h.cloudService.requestTrack(localTrackId);
    expect(h.cloudService.pendingStatusIds()).toEqual([TRACK_ID]);
    const beforeCloud = h.libraryService.getLibrary().tracks[localTrackId].cloud!;
    const available = trackStatus(TRACK_ID, {
      audioStatus: 'available',
      audioAvailable: true,
      streamUrl: `/v1/tracks/${TRACK_ID}/audio`,
      audioSha256: 'ab'.repeat(32),
      audioSizeBytes: 4242,
      audioContentType: 'audio/flac',
      audioDownloadedAt: 9000000,
      updatedAt: 9500000
    });
    const result = await h.cloudService.applyStatusResults([
      available,
      trackStatus(TRACK_ID, { id: 'tr-missing', found: false, audioStatus: 'failed', audioAvailable: false })
    ]);
    expect(result).toEqual({
      availableCloudIds: [TRACK_ID],
      terminalCloudIds: [],
      updatedTrackIds: [localTrackId]
    });
    const track = h.libraryService.getLibrary().tracks[localTrackId];
    expect(track.cloud).toMatchObject({
      trackId: TRACK_ID,
      audioStatus: 'available',
      audioAvailable: true,
      streamPath: `/v1/tracks/${TRACK_ID}/audio`,
      sha256: 'ab'.repeat(32),
      sizeBytes: 4242,
      contentType: 'audio/flac',
      downloadedAt: 9000000,
      updatedAt: 9500000
    });
    await expect(h.cloudService.openCloudAudio(track, { range: 'bytes=0-9' })).resolves.toMatchObject({ status: 206 });
    expect(h.cloudService.pendingStatusIds()).toEqual([]);
    expect(h.cloudService.status().offlineDownloads).toEqual({});
    const persisted = JSON.parse(fs.readFileSync(path.join(h.root, 'cloud.json'), 'utf8')) as CloudState;
    expect(persisted.pendingStatusTrackIds).toEqual([]);

    const emissionsBeforeRepeat = h.states.length;
    const repeat = await h.cloudService.applyStatusResults([available]);
    expect(repeat).toEqual({ availableCloudIds: [TRACK_ID], terminalCloudIds: [], updatedTrackIds: [] });
    expect(h.states.length).toBe(emissionsBeforeRepeat);
    expect(h.libraryService.getLibrary().tracks[localTrackId].cloud!.updatedAt).toBe(9500000);
    expect(beforeCloud.audioStatus).not.toBe('available');
  });

  it('marks terminal offline-queued tracks failed and clears both pending sets', async () => {
    const h = createHarness({ audioAvailable: false });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.setIncludeUnavailableTracks(true);
    await h.cloudService.syncNow();
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    expect((await h.cloudService.requestOfflineDownload(localTrackId)).status).toBe('queued');
    expect(h.cloudService.pendingOfflineIds()).toEqual([localTrackId]);
    const beforeUpdatedAt = h.libraryService.getLibrary().tracks[localTrackId].cloud!.updatedAt;

    const result = await h.cloudService.applyStatusResults([
      trackStatus(TRACK_ID, {
        audioStatus: 'needs_source',
        audioAvailable: false,
        streamUrl: null,
        audioSizeBytes: 0,
        updatedAt: 1
      })
    ]);
    expect(result).toEqual({
      availableCloudIds: [],
      terminalCloudIds: [TRACK_ID],
      updatedTrackIds: [localTrackId]
    });
    expect(h.cloudService.pendingStatusIds()).toEqual([]);
    expect(h.cloudService.pendingOfflineIds()).toEqual([]);
    expect(h.cloudService.status().offlineDownloads).toEqual({
      [localTrackId]: { phase: 'failed', progress: null }
    });
    const track = h.libraryService.getLibrary().tracks[localTrackId];
    expect(track.cloud).toMatchObject({ audioStatus: 'needs_source', audioAvailable: false, streamPath: null });
    expect(track.cloud!.updatedAt).toBe(beforeUpdatedAt);
    const persisted = JSON.parse(fs.readFileSync(path.join(h.root, 'cloud.json'), 'utf8')) as CloudState;
    expect(persisted.pendingStatusTrackIds).toEqual([]);
    expect(persisted.pendingOfflineDownloadIds).toEqual([]);
    const lastState = h.states.at(-1) as CloudStatus;
    expect(lastState.offlineDownloads).toEqual({ [localTrackId]: { phase: 'failed', progress: null } });
  });

  it('treats found:false for pending status ids as terminal cleanup', async () => {
    const h = createHarness({ audioAvailable: false });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.setIncludeUnavailableTracks(true);
    await h.cloudService.syncNow();
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    await h.cloudService.requestTrack(localTrackId);
    expect(h.cloudService.pendingStatusIds()).toEqual([TRACK_ID]);

    const result = await h.cloudService.applyStatusResults([
      missingTrackStatus(TRACK_ID),
      missingTrackStatus('tr-unrelated000000')
    ]);
    expect(result).toEqual({
      availableCloudIds: [],
      terminalCloudIds: [TRACK_ID],
      updatedTrackIds: [localTrackId]
    });
    expect(h.cloudService.pendingStatusIds()).toEqual([]);
    expect(h.cloudService.pendingOfflineIds()).toEqual([]);
    expect(h.cloudService.status().offlineDownloads).toEqual({});
    const cleaned = h.libraryService.getLibrary().tracks[localTrackId];
    expect(cleaned.cloud).toMatchObject({
      audioStatus: 'failed',
      audioAvailable: false,
      streamPath: null
    });
    expect(resolveCloudRowState(cleaned, h.cloudService.status(), false)).toBe('cloud-failed');
    const persisted = JSON.parse(fs.readFileSync(path.join(h.root, 'cloud.json'), 'utf8')) as CloudState;
    expect(persisted.pendingStatusTrackIds).toEqual([]);
  });

  it('fails pending offline downloads whose cloud id is reported found:false', async () => {
    const h = createHarness({ audioAvailable: false });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.setIncludeUnavailableTracks(true);
    await h.cloudService.syncNow();
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    expect((await h.cloudService.requestOfflineDownload(localTrackId)).status).toBe('queued');
    expect(h.cloudService.pendingStatusIds()).toEqual([TRACK_ID]);
    expect(h.cloudService.pendingOfflineIds()).toEqual([localTrackId]);
    expect(h.cloudService.status().offlineDownloads[localTrackId]).toEqual({ phase: 'queued', progress: null });

    const result = await h.cloudService.applyStatusResults([missingTrackStatus(TRACK_ID)]);
    expect(result).toEqual({
      availableCloudIds: [],
      terminalCloudIds: [TRACK_ID],
      updatedTrackIds: [localTrackId]
    });
    expect(h.cloudService.pendingStatusIds()).toEqual([]);
    expect(h.cloudService.pendingOfflineIds()).toEqual([]);
    expect(h.cloudService.status().offlineDownloads).toEqual({
      [localTrackId]: { phase: 'failed', progress: null }
    });
    const cleaned = h.libraryService.getLibrary().tracks[localTrackId];
    expect(cleaned.cloud).toMatchObject({
      audioStatus: 'failed',
      audioAvailable: false,
      streamPath: null
    });
    expect(resolveCloudRowState(cleaned, h.cloudService.status(), false)).toBe('cloud-failed');
    const persisted = JSON.parse(fs.readFileSync(path.join(h.root, 'cloud.json'), 'utf8')) as CloudState;
    expect(persisted.pendingStatusTrackIds).toEqual([]);
    expect(persisted.pendingOfflineDownloadIds).toEqual([]);
  });

  it('auto-downloads pending offline tracks once their cloud audio is available', async () => {
    const h = createHarness({ audioAvailable: false });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.setIncludeUnavailableTracks(true);
    await h.cloudService.syncNow();
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    await h.cloudService.requestOfflineDownload(localTrackId);
    const applied = await h.cloudService.applyStatusResults([
      trackStatus(TRACK_ID, {
        audioStatus: 'available',
        audioAvailable: true,
        streamUrl: `/v1/tracks/${TRACK_ID}/audio`,
        updatedAt: 9100000
      })
    ]);
    expect(applied.availableCloudIds).toEqual([TRACK_ID]);
    expect(h.cloudService.pendingOfflineIds()).toEqual([localTrackId]);
    expect(h.cloudService.status().offlineDownloads[localTrackId]).toEqual({ phase: 'queued', progress: null });

    await h.cloudService.autoDownloadPendingOffline(applied.availableCloudIds);
    expect(h.cloudService.pendingOfflineIds()).toEqual([]);
    expect(h.cloudService.status().offlineDownloads).toEqual({});
    const track = h.libraryService.getLibrary().tracks[localTrackId];
    expect(track.path).toContain(path.join('cloud-audio'));
    expect(fs.existsSync(track.path)).toBe(true);
    expect(
      h.states.some((state) => (state as CloudStatus).offlineDownloads[localTrackId]?.phase === 'downloading')
    ).toBe(true);
  });

  it('marks auto-download failures and removes the pending offline entry', async () => {
    const h = createHarness({ audioAvailable: false });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.setIncludeUnavailableTracks(true);
    await h.cloudService.syncNow();
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    await h.cloudService.requestOfflineDownload(localTrackId);
    await h.cloudService.autoDownloadPendingOffline([TRACK_ID]);
    expect(h.cloudService.pendingOfflineIds()).toEqual([]);
    expect(h.cloudService.status().offlineDownloads[localTrackId]).toEqual({ phase: 'failed', progress: null });
    expect(h.libraryService.getLibrary().tracks[localTrackId].path).toBe('');
  });

  it('handles explicit offline downloads as already downloaded, downloaded and queued', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.syncNow();
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    expect(h.libraryService.getLibrary().tracks[localTrackId].cloud).toMatchObject({ audioAvailable: true });

    const downloaded = await h.cloudService.requestOfflineDownload(localTrackId);
    expect(downloaded.status).toBe('downloaded');
    expect(downloaded.track?.path).toContain(path.join('cloud-audio'));
    expect(fs.existsSync(downloaded.track!.path)).toBe(true);
    expect(h.cloudService.pendingOfflineIds()).toEqual([]);
    expect(h.cloudService.status().offlineDownloads).toEqual({});
    expect(h.calls.some((call) => call.url.endsWith('/v1/requests'))).toBe(false);

    const again = await h.cloudService.requestOfflineDownload(localTrackId);
    expect(again.status).toBe('already');
    expect(again.track?.path).toBe(downloaded.track?.path);

    const q = createHarness({ audioAvailable: false });
    await Promise.all([q.libraryStore.load(), q.playlistStore.load(), q.cloudStore.load()]);
    await q.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await q.cloudService.setIncludeUnavailableTracks(true);
    await q.cloudService.syncNow();
    const queuedTrackId = cloudTrackLocalId(TRACK_ID);
    const queued = await q.cloudService.requestOfflineDownload(queuedTrackId);
    expect(queued.status).toBe('queued');
    expect(q.calls.some((call) => call.url.endsWith('/v1/requests'))).toBe(true);
    expect(q.cloudService.pendingOfflineIds()).toEqual([queuedTrackId]);
    expect(q.cloudService.pendingStatusIds()).toEqual([TRACK_ID]);
    expect(q.cloudService.status().offlineDownloads[queuedTrackId]).toEqual({ phase: 'queued', progress: null });
    const persisted = JSON.parse(fs.readFileSync(path.join(q.root, 'cloud.json'), 'utf8')) as CloudState;
    expect(persisted.pendingOfflineDownloadIds).toEqual([queuedTrackId]);
  });

  it('does not downgrade already-available tracks when optimistically queuing an album', async () => {
    const h = createHarness({
      audioAvailable: false,
      extraTrack: true,
      requestResult: { kind: 'album', trackIds: [TRACK_ID, SECOND_TRACK_ID] }
    });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.setIncludeUnavailableTracks(true);
    await h.cloudService.syncNow();
    const missingId = cloudTrackLocalId(TRACK_ID);
    const availableId = cloudTrackLocalId(SECOND_TRACK_ID);
    expect(h.libraryService.getLibrary().tracks[missingId].cloud).toMatchObject({ audioAvailable: false });
    expect(h.libraryService.getLibrary().tracks[availableId].cloud).toMatchObject({
      audioAvailable: true,
      audioStatus: 'available'
    });

    await h.cloudService.requestAlbum('album:anathema|eternity');
    expect(h.cloudService.pendingStatusIds()).toEqual([TRACK_ID, SECOND_TRACK_ID]);
    expect(h.libraryService.getLibrary().tracks[missingId].cloud).toMatchObject({
      audioStatus: 'queued',
      audioAvailable: false,
      streamPath: null
    });
    const available = h.libraryService.getLibrary().tracks[availableId];
    expect(available.cloud).toMatchObject({
      audioStatus: 'available',
      audioAvailable: true,
      streamPath: `/v1/tracks/${SECOND_TRACK_ID}/audio`
    });
    await expect(h.cloudService.openCloudAudio(available, { range: 'bytes=0-9' })).resolves.toMatchObject({
      status: 206
    });
  });

  it('clears in-memory offline download states on disconnect and base URL changes', async () => {
    const h = createHarness({ audioAvailable: false });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.setIncludeUnavailableTracks(true);
    await h.cloudService.syncNow();
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    await h.cloudService.requestOfflineDownload(localTrackId);
    expect(h.cloudService.status().offlineDownloads[localTrackId]).toEqual({ phase: 'queued', progress: null });

    const disconnected = await h.cloudService.disconnect();
    expect(disconnected.offlineDownloads).toEqual({});
    expect(h.states.at(-1)).toMatchObject({ offlineDownloads: {} });

    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.requestOfflineDownload(localTrackId);
    expect(h.cloudService.status().offlineDownloads[localTrackId]).toEqual({ phase: 'queued', progress: null });

    const reconfigured = await h.cloudService.configure({ baseUrl: 'https://other.example.test', token: TOKEN });
    expect(reconfigured.offlineDownloads).toEqual({});
    expect(h.cloudService.status().offlineDownloads).toEqual({});
  });

  it('clears persisted pending ids when the cloud base URL changes but keeps them on same-server reconfigure', async () => {
    const h = createHarness({ audioAvailable: false });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.setIncludeUnavailableTracks(true);
    await h.cloudService.syncNow();
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    await h.cloudService.requestOfflineDownload(localTrackId);
    expect(h.cloudService.pendingStatusIds()).toEqual([TRACK_ID]);
    expect(h.cloudService.pendingOfflineIds()).toEqual([localTrackId]);

    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    expect(h.cloudService.pendingStatusIds()).toEqual([TRACK_ID]);
    expect(h.cloudService.pendingOfflineIds()).toEqual([localTrackId]);

    const reconfigured = await h.cloudService.configure({ baseUrl: 'https://other.example.test', token: TOKEN });
    expect(reconfigured.offlineDownloads).toEqual({});
    expect(h.cloudService.pendingStatusIds()).toEqual([]);
    expect(h.cloudService.pendingOfflineIds()).toEqual([]);
    const persisted = JSON.parse(fs.readFileSync(path.join(h.root, 'cloud.json'), 'utf8')) as CloudState;
    expect(persisted.pendingStatusTrackIds).toEqual([]);
    expect(persisted.pendingOfflineDownloadIds).toEqual([]);
  });

  it('restores persisted pending offline downloads across a restart and resumes them', async () => {
    const h = createHarness({
      audioAvailable: false,
      trackStatuses: {
        [TRACK_ID]: {
          found: true,
          audioStatus: 'available',
          audioAvailable: true,
          streamUrl: `/v1/tracks/${TRACK_ID}/audio`,
          audioSha256: null,
          audioSizeBytes: 0,
          audioContentType: null,
          audioDownloadedAt: null,
          updatedAt: 9200000
        }
      }
    });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.setIncludeUnavailableTracks(true);
    await h.cloudService.syncNow();
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    expect((await h.cloudService.requestOfflineDownload(localTrackId)).status).toBe('queued');
    // Simulate the app quitting after the status set was cleared (cloud audio became
    // available) but before the automatic device download finished.
    await h.cloudStore.save({ ...h.cloudStore.get(), pendingStatusTrackIds: [] });
    expect(h.cloudStore.get().pendingStatusTrackIds).toEqual([]);

    const restartedStates: CloudStatus[] = [];
    const restarted = new CloudService({
      store: h.cloudStore,
      libraryService: h.libraryService,
      playlistService: h.playlistService,
      userDataDir: h.root,
      fetchImpl: h.fakeFetch,
      onState: (status) => restartedStates.push(status),
      now: () => 10000000
    });
    expect(restarted.pendingStatusIds()).toEqual([]);
    expect(restarted.pollingStatusIds()).toEqual([TRACK_ID]);
    expect(restarted.status().offlineDownloads).toEqual({});

    await restarted.resumePendingWork();
    expect(restarted.pendingStatusIds()).toEqual([TRACK_ID]);
    expect(restarted.pollingStatusIds()).toEqual([TRACK_ID]);
    expect(restarted.status().offlineDownloads[localTrackId]).toEqual({ phase: 'queued', progress: null });
    expect(restartedStates.length).toBeGreaterThan(0);
    expect(restartedStates.at(-1)).toMatchObject({
      offlineDownloads: { [localTrackId]: { phase: 'queued', progress: null } }
    });
    const persistedAfterResume = JSON.parse(fs.readFileSync(path.join(h.root, 'cloud.json'), 'utf8')) as CloudState;
    expect(persistedAfterResume.pendingStatusTrackIds).toEqual([TRACK_ID]);
    expect(persistedAfterResume.pendingOfflineDownloadIds).toEqual([localTrackId]);

    // The poller's next tick resumes the automatic download and clears pending state.
    const statuses = await restarted.fetchTrackStatuses(restarted.pollingStatusIds());
    const applied = await restarted.applyStatusResults(statuses);
    expect(applied.availableCloudIds).toEqual([TRACK_ID]);
    await restarted.autoDownloadPendingOffline(applied.availableCloudIds);
    expect(restarted.pendingOfflineIds()).toEqual([]);
    expect(restarted.pendingStatusIds()).toEqual([]);
    expect(restarted.status().offlineDownloads).toEqual({});
    const track = h.libraryService.getLibrary().tracks[localTrackId];
    expect(track.path).toContain(path.join('cloud-audio'));
    expect(fs.existsSync(track.path)).toBe(true);
  });

  it('prunes restored pending offline downloads that are already local or gone', async () => {
    const h = createHarness({ audioAvailable: false });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.setIncludeUnavailableTracks(true);
    await h.cloudService.syncNow();
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    await h.cloudService.requestOfflineDownload(localTrackId);
    const localAudio = path.join(ACOUSTIC_DIR, ACOUSTIC_TRACKS[0]);
    await h.libraryService.mutateLibrary((library) => {
      const track = library.tracks[localTrackId];
      return {
        ...library,
        tracks: { ...library.tracks, [localTrackId]: { ...track, path: localAudio } }
      };
    });
    await h.cloudStore.save({
      ...h.cloudStore.get(),
      pendingStatusTrackIds: [],
      pendingOfflineDownloadIds: [localTrackId, 't_missing_from_library']
    });
    const restarted = new CloudService({
      store: h.cloudStore,
      libraryService: h.libraryService,
      playlistService: h.playlistService,
      userDataDir: h.root,
      fetchImpl: h.fakeFetch,
      now: () => 10000000
    });
    await restarted.resumePendingWork();
    expect(restarted.pendingOfflineIds()).toEqual([]);
    expect(restarted.pendingStatusIds()).toEqual([]);
    expect(restarted.status().offlineDownloads).toEqual({});
    const persisted = JSON.parse(fs.readFileSync(path.join(h.root, 'cloud.json'), 'utf8')) as CloudState;
    expect(persisted.pendingOfflineDownloadIds).toEqual([]);
    expect(persisted.pendingStatusTrackIds).toEqual([]);
  });

  it('deduplicates concurrent explicit offline downloads for the same track', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.syncNow();
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let audioRequests = 0;
    const internals = h.cloudService as unknown as { fetchImpl: typeof fetch };
    const baseFetch = internals.fetchImpl;
    internals.fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes(`/v1/tracks/${TRACK_ID}/audio`)) {
        audioRequests += 1;
        await gate;
      }
      return baseFetch(url, init);
    }) as typeof fetch;

    const first = h.cloudService.requestOfflineDownload(localTrackId);
    const second = h.cloudService.requestOfflineDownload(localTrackId);
    await waitFor(() => audioRequests === 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(audioRequests).toBe(1);
    releaseGate();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.status).toBe('downloaded');
    expect(secondResult.status).toBe('downloaded');
    expect(audioRequests).toBe(1);
    const track = h.libraryService.getLibrary().tracks[localTrackId];
    expect(track.path).toContain(path.join('cloud-audio'));
    expect(fs.existsSync(track.path)).toBe(true);
    expect(h.cloudService.pendingOfflineIds()).toEqual([]);
    expect(h.cloudService.status().offlineDownloads).toEqual({});
  });

  it('shares a single download when auto-download races a direct explicit download', async () => {
    const h = createHarness({ audioAvailable: false });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.setIncludeUnavailableTracks(true);
    await h.cloudService.syncNow();
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    await h.cloudService.requestOfflineDownload(localTrackId);
    const applied = await h.cloudService.applyStatusResults([
      trackStatus(TRACK_ID, {
        audioStatus: 'available',
        audioAvailable: true,
        streamUrl: `/v1/tracks/${TRACK_ID}/audio`,
        updatedAt: 9100000
      })
    ]);
    expect(applied.availableCloudIds).toEqual([TRACK_ID]);

    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let audioRequests = 0;
    const internals = h.cloudService as unknown as { fetchImpl: typeof fetch };
    const baseFetch = internals.fetchImpl;
    internals.fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes(`/v1/tracks/${TRACK_ID}/audio`)) {
        audioRequests += 1;
        await gate;
      }
      return baseFetch(url, init);
    }) as typeof fetch;

    const auto = h.cloudService.autoDownloadPendingOffline(applied.availableCloudIds);
    const direct = h.cloudService.requestOfflineDownload(localTrackId);
    await waitFor(() => audioRequests === 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(audioRequests).toBe(1);
    releaseGate();
    await Promise.all([auto, direct]);
    expect(audioRequests).toBe(1);
    const track = h.libraryService.getLibrary().tracks[localTrackId];
    expect(track.path).toContain(path.join('cloud-audio'));
    expect(fs.existsSync(track.path)).toBe(true);
    expect(h.cloudService.pendingOfflineIds()).toEqual([]);
    expect(h.cloudService.status().offlineDownloads).toEqual({});
  });

  it('clears the in-flight download guard after a failure so a retry can download', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.syncNow();
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    let audioRequests = 0;
    const internals = h.cloudService as unknown as { fetchImpl: typeof fetch };
    const baseFetch = internals.fetchImpl;
    internals.fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes(`/v1/tracks/${TRACK_ID}/audio`)) {
        audioRequests += 1;
        if (audioRequests === 1) return new Response('boom', { status: 500 });
      }
      return baseFetch(url, init);
    }) as typeof fetch;

    await expect(h.cloudService.requestOfflineDownload(localTrackId)).rejects.toThrow(/download failed|500/i);
    expect(h.cloudService.pendingOfflineIds()).toEqual([]);
    const retry = await h.cloudService.requestOfflineDownload(localTrackId);
    expect(retry.status).toBe('downloaded');
    expect(audioRequests).toBe(2);
  });

  it('prunes in-memory offline download states when a track leaves the library', async () => {
    const h = createHarness({ audioAvailable: false });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.setIncludeUnavailableTracks(true);
    await h.cloudService.syncNow();
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    await h.cloudService.requestOfflineDownload(localTrackId);
    expect(h.cloudService.status().offlineDownloads[localTrackId]).toEqual({ phase: 'queued', progress: null });

    await h.libraryService.mutateLibrary((library) => {
      const tracks = { ...library.tracks };
      delete tracks[localTrackId];
      return { ...library, tracks };
    });
    expect(h.cloudService.status().offlineDownloads).toEqual({});
  });

  it('downloads immediately when /v1/requests resolves a track to archived audio', async () => {
    const h = createHarness({
      audioAvailable: false,
      requestResult: {
        kind: 'track',
        queued: 0,
        alreadyQueued: 0,
        alreadyAvailable: 1,
        trackId: TRACK_ID,
        trackIds: [TRACK_ID],
        audioAvailable: true,
        reusedFrom: 'tr-source000000001'
      }
    });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    await h.cloudService.setIncludeUnavailableTracks(true);
    await h.cloudService.syncNow();
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    const result = await h.cloudService.requestOfflineDownload(localTrackId);
    expect(result.status).toBe('downloaded');
    const track = h.libraryService.getLibrary().tracks[localTrackId];
    expect(track.cloud).toMatchObject({
      trackId: TRACK_ID,
      audioAvailable: true,
      audioStatus: 'available'
    });
    expect(track.path).toContain('cloud-audio');
    expect(h.cloudService.pendingStatusIds()).toEqual([]);
    expect(h.cloudService.pendingOfflineIds()).toEqual([]);
    expect(h.cloudService.status().offlineDownloads).toEqual({});
  });

  it('links an unlinked request to archived audio without status polls', async () => {
    const h = createHarness({
      audioAvailable: false,
      requestResult: {
        kind: 'track',
        queued: 0,
        alreadyQueued: 0,
        alreadyAvailable: 1,
        trackId: TRACK_ID,
        trackIds: [TRACK_ID],
        artistId: 'ar-1111111111111111',
        albumId: 'al-2222222222222222',
        audioAvailable: true
      }
    });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    const localId = 't_catalog_unlinked';
    await h.libraryService.mutateLibrary((library) => ({
      ...library,
      tracks: {
        ...library.tracks,
        [localId]: makeTrack({
          id: localId,
          title: 'Big Thing (Remastered)',
          artist: 'No Clear Mind',
          album: 'Makena',
          albumArtist: 'No Clear Mind',
          path: '',
          durationMs: 330000,
          isrc: 'QZ4JJ1653119'
        })
      }
    }));
    const result = await h.cloudService.requestTrack(localId);
    expect(result.alreadyAvailable).toBe(1);
    const track = h.libraryService.getLibrary().tracks[localId];
    expect(track.cloud).toMatchObject({
      trackId: TRACK_ID,
      audioAvailable: true,
      audioStatus: 'available',
      streamPath: `/v1/tracks/${TRACK_ID}/audio`
    });
    expect(h.cloudService.pendingStatusIds()).toEqual([]);
    await expect(h.cloudService.openCloudAudio(track, { range: 'bytes=0-9' })).resolves.toMatchObject({
      status: 206
    });
    const requestCall = h.calls.find((call) => call.url.endsWith('/v1/requests'))!;
    expect(JSON.parse(requestCall.body!)).toMatchObject({
      isrc: 'QZ4JJ1653119',
      durationMs: 330000
    });
  });
  it('searches the cloud archive even before full sync is connected', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    const anonResult = await h.cloudService.searchCatalog('cloud');
    expect(anonResult).toMatchObject({ query: 'cloud' });
    expect(anonResult?.artists[0]?.name).toBe('Cloud Artist');
    expect(h.calls.find((entry) => entry.url.includes('/v1/search'))?.headers.Authorization).toBeUndefined();
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    expect(await h.cloudService.searchCatalog('   ')).toEqual({ query: '', artists: [], albums: [], tracks: [] });
    const result = await h.cloudService.searchCatalog('  cloud  ');
    expect(result).toMatchObject({ query: 'cloud' });
    expect(result?.artists[0]).toMatchObject({
      id: IMPORT_ARTIST_ID,
      name: 'Cloud Artist',
      albumCount: 2,
      trackCount: 3
    });
    expect(result?.albums[0]).toMatchObject({
      id: IMPORT_ALBUM_ID,
      title: 'Cloud Album',
      artistName: 'Cloud Artist'
    });
    expect(result?.tracks[0]).toMatchObject({
      id: IMPORT_TRACK_A,
      title: 'Cloud Song A',
      albumTitle: 'Cloud Album'
    });
    const authedCalls = h.calls.filter((entry) => entry.url.includes('/v1/search'));
    expect(authedCalls[authedCalls.length - 1]?.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('imports a cloud artist on demand with pinned metadata-only tracks', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    const artistId = await h.cloudService.importCloudArtist(IMPORT_ARTIST_ID);
    expect(artistId).toBe(artistIdFor('Cloud Artist'));
    const importedIds = new Set([IMPORT_TRACK_A, IMPORT_TRACK_B, IMPORT_TRACK_C]);
    const library = h.libraryService.getLibrary();
    const imported = Object.values(library.tracks).filter((track) => importedIds.has(track.cloud?.trackId ?? ''));
    expect(imported).toHaveLength(3);
    const trackA = imported.find((track) => track.cloud?.trackId === IMPORT_TRACK_A)!;
    expect(trackA).toMatchObject({
      title: 'Cloud Song A',
      artist: 'Cloud Artist',
      album: 'Cloud Album',
      source: 'cloud',
      format: 'Cloud',
      path: ''
    });
    expect(trackA.cloud).toMatchObject({
      trackId: IMPORT_TRACK_A,
      artistId: IMPORT_ARTIST_ID,
      albumId: IMPORT_ALBUM_ID,
      audioAvailable: false,
      pinned: true
    });
    expect(trackA.coverUrl).toBe('https://img.example/cloud.jpg');
    const cloudPlaylist = h.playlistService.get().playlists.find((playlist) => playlist.id === CLOUD_ARCHIVE_PLAYLIST_ID);
    expect(cloudPlaylist?.trackIds).toHaveLength(3);
    expect(h.cloudStore.get().includeUnavailableTracks).toBe(false);

    const pruned = await h.cloudService.pruneUnavailableTracks();
    expect(pruned.removed).toBe(0);
    expect(
      Object.values(h.libraryService.getLibrary().tracks).some((track) => track.cloud?.trackId === IMPORT_TRACK_A)
    ).toBe(true);
    await h.cloudService.syncNow();
    expect(
      Object.values(h.libraryService.getLibrary().tracks).some((track) => track.cloud?.trackId === IMPORT_TRACK_A)
    ).toBe(true);
    expect(h.cloudService.status().linkedTrackCount).toBeGreaterThanOrEqual(3);
  });

  it('imports a single cloud album or track on demand', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN });
    const albumId = await h.cloudService.importCloudAlbum(IMPORT_ARTIST_ID, IMPORT_ALBUM_ID);
    expect(albumId).toBe(albumIdFor('Cloud Artist', 'Cloud Album'));
    const afterAlbum = Object.values(h.libraryService.getLibrary().tracks);
    expect(afterAlbum.filter((track) => track.cloud?.trackId === IMPORT_TRACK_A || track.cloud?.trackId === IMPORT_TRACK_B)).toHaveLength(2);
    expect(afterAlbum.some((track) => track.cloud?.trackId === IMPORT_TRACK_C)).toBe(false);

    const trackId = await h.cloudService.importCloudTrack(IMPORT_ARTIST_ID, IMPORT_TRACK_C);
    const track = h.libraryService.getLibrary().tracks[trackId];
    expect(track).toMatchObject({ title: 'Cloud Song C', album: 'Cloud Album Two', path: '', source: 'cloud' });
    expect(track.cloud).toMatchObject({ trackId: IMPORT_TRACK_C, albumId: IMPORT_ALBUM2_ID, pinned: true });
    await expect(h.cloudService.importCloudAlbum(IMPORT_ARTIST_ID, 'al-missing')).rejects.toThrow(/no longer/);
    await expect(h.cloudService.importCloudTrack(IMPORT_ARTIST_ID, 'tr-missing')).rejects.toThrow(/no longer/);
  });

  it('imports public cloud artist metadata even before full sync is connected', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    const artistId = await h.cloudService.importCloudArtist(IMPORT_ARTIST_ID);
    expect(artistId).toBe(artistIdFor('Cloud Artist'));
    const call = h.calls.find((entry) => entry.url.includes(`/v1/artists/${IMPORT_ARTIST_ID}`));
    expect(call?.headers.Authorization).toBeUndefined();
  });
});
