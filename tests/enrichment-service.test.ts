import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { JsonStore } from '../src/main/store';
import { LibraryService } from '../src/main/library';
import { EnrichmentService } from '../src/main/enrichment-service';
import { sanitizeLibraryData } from '../src/main/validation';
import { defaultEnrichmentState, sanitizeEnrichmentState } from '../src/shared/enrichment';
import { coverIdForUrl } from '../src/shared/covers';
import type { EnrichmentState } from '../src/shared/enrichment';
import type { CatalogAlbum, CatalogSearchResult, LyricsResult, TrackEnrichment } from '../src/shared/catalog';
import type { ArtistProfile } from '../src/shared/enrichment';
import { emptyLibrary } from '../src/shared/types';
import type { LibraryData } from '../src/shared/types';
import { makeTempDir, makeTrack, trackIdFor } from './helpers';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const catalogAlbum: CatalogAlbum = {
  providerId: 'itunes',
  providerItemId: 'album-1',
  title: 'Eternity',
  artistName: 'Anathema',
  year: 1996,
  releaseDate: '1996-11-11',
  albumType: 'album',
  coverUrl: 'https://img.example/eternity.jpg',
  label: 'Peaceville',
  genres: ['Doom Metal'],
  tags: [],
  mbid: null,
  sourceUrl: null,
  externalIds: { itunes: 'album-1' },
  sources: ['itunes'],
  tracks: [
    { title: 'Sentient', artists: ['Anathema'], durationMs: 100000, trackNumber: 1, discNumber: 1, explicit: false },
    { title: 'Angelica', artists: ['Anathema'], durationMs: 200000, trackNumber: 2, discNumber: 1, explicit: false }
  ]
};

function fakeClient() {
  const calls = { album: 0, track: 0, artist: 0 };
  const client = {
    async fetchAlbumTracklist(): Promise<CatalogAlbum | null> {
      calls.album += 1;
      return catalogAlbum;
    },
    async enrichTrack(input: { title: string }): Promise<TrackEnrichment | null> {
      calls.track += 1;
      if (input.title === 'No Metadata') return null;
      return {
        durationMs: 123000,
        year: 2005,
        genres: ['Rock'],
        coverUrl: 'https://img.example/enriched.jpg',
        isrc: 'USABC1234567',
        sources: ['deezer'],
        confidence: 0.8,
        enrichedAt: 9999
      };
    },
    async enrichArtist(input: { artistId?: string; name: string }): Promise<ArtistProfile | null> {
      calls.artist += 1;
      return {
        artistId: input.artistId ?? 'artist:x',
        name: input.name,
        bio: 'Artist biography from Wikipedia with plenty of detail about the band.',
        imageUrl: 'https://img.example/artist.jpg',
        genres: ['Doom Metal'],
        tags: [],
        members: ['Member One'],
        aliases: [],
        discography: [{ title: 'Eternity', year: 1996, albumType: 'Album' }],
        sourceUrls: { wikipedia: 'https://en.wikipedia.org/wiki/Test' },
        sources: ['wikipedia'],
        enrichedAt: 9999
      };
    },
    async fetchLyrics(): Promise<LyricsResult | null> {
      return { synced: [], plain: 'Lyrics', instrumental: false };
    },
    async search(): Promise<CatalogSearchResult> {
      return { albums: [], artists: [], tracks: [] };
    }
  };
  return { client, calls };
}

async function createHarness() {
  const root = makeTempDir('muify-enrich-');
  temps.push(root);
  const libraryStore = new JsonStore<LibraryData>(path.join(root, 'library.json'), emptyLibrary, (raw) => sanitizeLibraryData(raw));
  const enrichmentStore = new JsonStore<EnrichmentState>(
    path.join(root, 'enrichment.json'),
    defaultEnrichmentState,
    (raw) => sanitizeEnrichmentState(raw)
  );
  const libraryService = new LibraryService(libraryStore, path.join(root, 'covers'));
  await Promise.all([libraryStore.load(), enrichmentStore.load()]);
  const track = makeTrack({
    id: trackIdFor(1),
    title: 'Angelica',
    artist: 'Anathema',
    album: 'Eternity',
    albumArtist: 'Anathema',
    trackNumber: 2,
    durationMs: 0,
    path: '/music/eternity/angelica.mp3',
    coverId: null
  });
  await libraryService.mutateLibrary((lib) => ({ ...lib, tracks: { ...lib.tracks, [track.id]: track } }));
  const fake = fakeClient();
  const states: EnrichmentState[] = [];
  const progress: unknown[] = [];
  const service = new EnrichmentService({
    store: enrichmentStore,
    libraryService,
    client: fake.client,
    onState: (state) => states.push(state),
    onProgress: (value) => progress.push(value),
    now: () => 5000
  });
  return { root, libraryStore, enrichmentStore, libraryService, service, fake, track, states, progress };
}

describe('EnrichmentService', () => {
  it('fetches and materializes a complete album tracklist, persists its profile and skips repeat work', async () => {
    const h = await createHarness();
    const albumId = 'album:anathema|eternity';
    expect(h.service.albumNeedsTracklist(albumId)).toBe(true);
    const result = await h.service.ensureAlbumTracklist(albumId);
    expect(result).toMatchObject({ added: 1, updated: 1 });
    expect(h.fake.calls.album).toBe(1);
    const tracks = Object.values(h.libraryService.getLibrary().tracks);
    expect(tracks).toHaveLength(2);
    expect(tracks.find((track) => track.title === 'Sentient')).toMatchObject({ source: 'catalog', path: '', durationMs: 100000 });
    expect(h.libraryService.getLibrary().tracks[h.track.id]).toMatchObject({ durationMs: 200000, path: h.track.path });
    expect(h.enrichmentStore.get().albums[albumId]).toMatchObject({ title: 'Eternity', label: 'Peaceville', trackCount: 2 });
    const persisted = JSON.parse(fs.readFileSync(path.join(h.root, 'enrichment.json'), 'utf8'));
    expect(persisted.albums[albumId].tracklist).toHaveLength(2);
    expect(h.states.length).toBeGreaterThan(0);
    const progress = h.progress as Array<{ running: boolean; phase: string }>;
    expect(progress.some((entry) => entry.running === true)).toBe(true);
    expect(progress[progress.length - 1].running).toBe(false);

    expect(h.service.albumNeedsTracklist(albumId)).toBe(false);
    await h.service.ensureAlbumTracklist(albumId);
    expect(h.fake.calls.album).toBe(1);
    await h.service.ensureAlbumTracklist(albumId, true);
    expect(h.fake.calls.album).toBe(2);
    expect(result.albumId).toBe(albumId);
  });

  it('refreshes an album tracklist when the library has fewer tracks than the profile count', async () => {
    const h = await createHarness();
    const albumId = 'album:anathema|eternity';
    await h.service.ensureAlbumTracklist(albumId);
    const profile = h.enrichmentStore.get().albums[albumId];
    await h.enrichmentStore.save({
      ...h.enrichmentStore.get(),
      albums: { [albumId]: { ...profile, trackCount: 5 } }
    });
    expect(h.service.albumNeedsTracklist(albumId)).toBe(true);
  });

  it('report friendly errors when the catalog has no album match', async () => {
    const h = await createHarness();
    h.fake.client.fetchAlbumTracklist = async () => null;
    await expect(h.service.ensureAlbumTracklist('album:anathema|eternity')).rejects.toThrow(/complete tracklist|couldn.t/i);
    expect(h.libraryService.getLibrary().tracks[h.track.id].durationMs).toBe(0);
  });

  it('enriches and persists artist profiles, skipping fresh ones unless forced', async () => {
    const h = await createHarness();
    const artistId = 'artist:anathema';
    expect(h.service.artistNeedsEnrichment(artistId)).toBe(true);
    const profile = await h.service.enrichArtist(artistId);
    expect(profile).toMatchObject({ artistId, bio: expect.stringContaining('biography'), genres: ['Doom Metal'] });
    expect(h.fake.calls.artist).toBe(1);
    expect(h.enrichmentStore.get().artists[artistId]).toMatchObject({ members: ['Member One'] });
    expect(h.service.artistNeedsEnrichment(artistId)).toBe(false);
    await h.service.enrichArtist(artistId);
    expect(h.fake.calls.artist).toBe(1);
    await h.service.enrichArtist(artistId, true);
    expect(h.fake.calls.artist).toBe(2);
  });


  it('materializes catalog tracks and albums from remote search results', async () => {
    const h = await createHarness();
    const hit = {
      track: { title: 'Remote Song', artists: ['Remote Band'], durationMs: 180000, trackNumber: 1, discNumber: 1, explicit: false, isrc: 'USXYZ0000001' },
      albumTitle: 'Remote Album',
      albumArtist: 'Remote Band',
      albumCoverUrl: 'https://img.example/remote.jpg',
      year: 2010,
      releaseDate: '2010-01-01',
      albumType: 'album',
      providerId: 'itunes'
    };
    const first = await h.service.materializeCatalogTrack(hit);
    const second = await h.service.materializeCatalogTrack(hit);
    expect(first).toBe(second);
    const track = h.libraryService.getLibrary().tracks[first];
    expect(track).toMatchObject({ title: 'Remote Song', artist: 'Remote Band', album: 'Remote Album', source: 'catalog', path: '', isrc: 'USXYZ0000001' });

    const albumId = await h.service.ensureCatalogAlbum({
      providerId: 'itunes',
      title: 'Eternity',
      artistName: 'Anathema',
      genres: [],
      tags: [],
      externalIds: {},
      tracks: [],
      sources: ['itunes']
    });
    expect(albumId).toBe('album:anathema|eternity');
    expect(Object.values(h.libraryService.getLibrary().tracks).some((entry) => entry.title === 'Sentient' && entry.source === 'catalog')).toBe(true);
  });

  it('ensures a catalog artist profile by name hint even when not in the library', async () => {
    const h = await createHarness();
    const artistId = await h.service.ensureCatalogArtist({
      providerId: 'itunes',
      name: 'Some New Artist',
      genres: [],
      mbid: 'mb-new'
    });
    expect(artistId).toBe('artist:some%20new%20artist');
    expect(h.enrichmentStore.get().artists[artistId]).toMatchObject({ name: 'Some New Artist', bio: expect.stringContaining('biography') });
  });

  it('enriches individual tracks without overwriting existing values', async () => {
    const h = await createHarness();
    const updated = await h.service.enrichTrack(h.track.id);
    expect(updated).toMatchObject({
      title: 'Angelica',
      path: h.track.path,
      durationMs: 123000,
      year: 2017,
      genre: 'Ambient',
      isrc: 'USABC1234567',
      coverUrl: 'https://img.example/enriched.jpg'
    });
    expect(h.fake.calls.track).toBe(1);
  });

  it('enriches missing library tracks with progress and skips tracks with no provider match', async () => {
    const h = await createHarness();
    const noMeta = makeTrack({ id: trackIdFor(2), title: 'No Metadata', artist: 'Unknown', album: 'Unknown', albumArtist: 'Unknown', durationMs: 0, path: '' , source: 'spotify' });
    const complete = makeTrack({
      id: trackIdFor(3),
      title: 'Complete',
      artist: 'Anathema',
      album: 'Eternity',
      albumArtist: 'Anathema',
      durationMs: 100000,
      path: '',
      source: 'spotify',
      coverId: 'a'.repeat(40) + '.jpg',
      enrichedAt: 4000
    });
    await h.libraryService.mutateLibrary((lib) => ({ ...lib, tracks: { ...lib.tracks, [noMeta.id]: noMeta, [complete.id]: complete } }));
    const summary = await h.service.enrichMissing();
    expect(summary).toMatchObject({ requested: 2, tracksUpdated: 1, failures: 1 });
    expect(h.libraryService.getLibrary().tracks[h.track.id].durationMs).toBe(123000);
    expect(h.libraryService.getLibrary().tracks[noMeta.id].title).toBe('No Metadata');
    expect(h.libraryService.getLibrary().tracks[complete.id]).toEqual(complete);
    const progress = h.progress as Array<{ processed: number; total: number; running: boolean }>;
    expect(progress.some((p) => p.total === 2 && p.processed > 0)).toBe(true);
    expect(progress[progress.length - 1].running).toBe(false);
  });

  it('supports limiting automatic enrichment batches', async () => {
    const h = await createHarness();
    for (let i = 2; i <= 5; i += 1) {
      const extra = makeTrack({ id: trackIdFor(i), title: `Song ${i}`, artist: 'Anathema', album: 'Eternity', albumArtist: 'Anathema', durationMs: 0, path: '', source: 'spotify' });
      await h.libraryService.mutateLibrary((lib) => ({ ...lib, tracks: { ...lib.tracks, [extra.id]: extra } }));
    }
    const summary = await h.service.enrichMissing({ limit: 2 });
    expect(summary.requested).toBe(2);
    expect(h.fake.calls.track).toBe(2);
  });

  it('merges cloud album and artist profiles without clobbering local tracklists', async () => {
    const h = await createHarness();
    const albumId = 'album:anathema|eternity';
    const artistId = 'artist:anathema';
    await h.service.ensureAlbumTracklist(albumId);
    await h.service.enrichArtist(artistId);
    const cloudCover = 'https://muify.ir/v1/images/cache/cover.jpg';
    const cloudImage = 'https://muify.ir/v1/images/cache/artist.jpg';
    const profiles = {
      albums: [
        {
          albumId,
          title: 'Eternity',
          artistName: 'Anathema',
          albumType: 'album',
          releaseDate: '1996-11-11',
          year: 1996,
          genres: ['rock'],
          tags: [],
          label: null,
          description: null,
          coverUrl: cloudCover,
          coverId: coverIdForUrl(cloudCover),
          trackCount: 2,
          externalIds: { deezer: '9' },
          tracklist: [],
          tracklistUpdatedAt: 0,
          sources: ['deezer'],
          enrichedAt: 6000
        }
      ],
      artists: [
        {
          artistId,
          name: 'Anathema',
          bio: 'Cloud bio.',
          imageUrl: cloudImage,
          coverId: coverIdForUrl(cloudImage),
          genres: ['doom'],
          tags: [],
          members: [],
          aliases: [],
          discography: [],
          sourceUrls: {},
          sources: ['deezer'],
          enrichedAt: 6000
        }
      ]
    };
    const before = h.states.length;
    await h.service.applyCloudProfiles(profiles);
    const state = h.enrichmentStore.get();
    expect(state.albums[albumId]).toMatchObject({
      coverUrl: cloudCover,
      coverId: coverIdForUrl(cloudCover),
      label: 'Peaceville'
    });
    expect(state.albums[albumId].genres).toEqual(expect.arrayContaining(['Doom Metal', 'rock']));
    expect(state.albums[albumId].tracklist).toHaveLength(2);
    expect(state.artists[artistId]).toMatchObject({
      imageUrl: cloudImage,
      coverId: coverIdForUrl(cloudImage),
      bio: 'Cloud bio.'
    });
    expect(h.states.length).toBeGreaterThan(before);

    const afterFirst = h.states.length;
    await h.service.applyCloudProfiles(profiles);
    expect(h.states.length).toBe(afterFirst);
  });
});

it('ignores placeholder cloud album seeds that would only add unknown metadata', async () => {
  const h = await createHarness();
  await h.service.applyCloudProfiles({
    albums: [
      {
        albumId: 'album:placeholder|stub',
        title: 'Stub',
        artistName: 'Placeholder',
        albumType: 'unknown',
        releaseDate: null,
        year: null,
        genres: [],
        tags: [],
        label: null,
        description: null,
        coverUrl: null,
        coverId: null,
        trackCount: 0,
        externalIds: {},
        tracklist: [],
        tracklistUpdatedAt: 0,
        sources: [],
        enrichedAt: 100
      }
    ],
    artists: []
  });
  expect(h.enrichmentStore.get().albums['album:placeholder|stub']).toBeUndefined();
});
