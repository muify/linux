import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { JsonStore } from '../src/main/store';
import { LibraryService } from '../src/main/library';
import { PlaylistService } from '../src/main/playlists';
import { CloudService } from '../src/main/cloud-service';
import { sanitizeLibraryData, sanitizePlaylistsForSave } from '../src/main/validation';
import { defaultCloudState, sanitizeCloudState } from '../src/shared/cloud';
import { CLOUD_ARCHIVE_PLAYLIST_ID, cloudTrackLocalId } from '../src/shared/cloud-merge';
import { emptyLibrary } from '../src/shared/types';
import type { CloudState } from '../src/shared/cloud';
import type { LibraryData, PlaylistsData } from '../src/shared/types';
import { ACOUSTIC_DIR, ACOUSTIC_TRACKS, makeTempDir } from './helpers';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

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

function createHarness(options: { audioAvailable?: boolean; extraTrack?: boolean; autoDownloadLimit?: number } = {}) {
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
    if (href.endsWith('/v1/requests')) {
      return new Response(JSON.stringify({ requestId: 'req-1', kind: 'track', queued: 1, alreadyQueued: 0, alreadyAvailable: 0, trackIds: [TRACK_ID] }), { status: 200 });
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
    autoDownloadLimit: options.autoDownloadLimit ?? 1
  });
  return { root, libraryStore, playlistStore, cloudStore, libraryService, playlistService, cloudService, calls, states, progress, libraryUpdates, playlistUpdates, audioBytes };
}

describe('CloudService', () => {
  it('connects by validating the token, stores it privately and never returns it in status', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await expect(h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: '' })).rejects.toThrow(/token/i);
    await expect(h.cloudService.configure({ baseUrl: 'ftp://bad', token: TOKEN })).rejects.toThrow(/valid/i);
    const status = await h.cloudService.configure({ baseUrl: 'https://muify.example.test/', token: TOKEN });
    expect(status).toMatchObject({ enabled: true, hasToken: true, baseUrl: 'https://muify.example.test', syncing: false });
    expect(status.stats?.tracks.total).toBe(1);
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

  it('auto-downloads available cloud audio when the setting is enabled', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN, useForDownloads: true });
    const result = await h.cloudService.syncNow();
    const localTrackId = cloudTrackLocalId(TRACK_ID);
    const track = h.libraryService.getLibrary().tracks[localTrackId];
    expect(track.path).toContain(path.join('cloud-audio'));
    expect(fs.existsSync(track.path)).toBe(true);
    expect(track).toMatchObject({ source: 'cloud', durationMs: expect.any(Number) });
    expect(track.cloud?.trackId).toBe(TRACK_ID);
    expect(track.durationMs).toBeGreaterThan(1000);
    expect(result.downloaded).toBe(1);
    expect(result.summary).toMatch(/downloaded 1 cloud audio/i);
  });

  it('batches automatic cloud downloads into one library update', async () => {
    const h = createHarness({ extraTrack: true, autoDownloadLimit: 2 });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.cloudStore.load()]);
    await h.cloudService.configure({ baseUrl: 'https://muify.example.test', token: TOKEN, useForDownloads: true });
    const result = await h.cloudService.syncNow();
    expect(result.downloaded).toBe(2);
    expect(h.libraryUpdates).toHaveLength(2);
    const first = h.libraryService.getLibrary().tracks[cloudTrackLocalId(TRACK_ID)];
    const second = h.libraryService.getLibrary().tracks[cloudTrackLocalId(SECOND_TRACK_ID)];
    expect(first.path).toContain('cloud-audio');
    expect(second.path).toContain('cloud-audio');
    expect(fs.existsSync(first.path)).toBe(true);
    expect(fs.existsSync(second.path)).toBe(true);
    expect(
      h.progress.some((entry) => typeof entry === 'object' && entry !== null && (entry as { downloaded?: number }).downloaded === 2)
    ).toBe(true);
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
      trackId: TRACK_ID
    });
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
    await expect(h.cloudService.requestAlbum('album:missing|nope')).rejects.toThrow(/no longer|not found/i);
  });
});
