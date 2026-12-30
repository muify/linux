import { describe, expect, it } from 'vitest';
import {
  applyAlbumTracklist,
  applyTrackEnrichment,
  catalogTrackLocalId,
  defaultEnrichmentState,
  mergeAlbumProfile,
  mergeArtistProfile,
  mergeCloudAlbumProfile,
  mergeCloudArtistProfile,
  sanitizeEnrichmentState,
  wikipediaSourceMatchesName
} from '../src/shared/enrichment';
import { coverIdForUrl } from '../src/shared/covers';
import { albumIdFor, albumIdentityKey, artistIdFor, getAlbums } from '../src/shared/library';
import { makeLibrary, makeTrack, trackIdFor } from './helpers';
import type { CatalogAlbum } from '../src/shared/catalog';
import type { AlbumProfile, ArtistProfile } from '../src/shared/enrichment';

const album: CatalogAlbum = {
  providerId: 'itunes',
  providerItemId: '12345',
  title: 'Eternity',
  artistName: 'Anathema',
  year: 1996,
  releaseDate: '1996-11-11',
  albumType: 'album',
  coverUrl: 'https://img.example/eternity.jpg',
  label: 'Peaceville',
  genres: ['Doom Metal'],
  tags: ['doom'],
  externalIds: { itunes: '12345' },
  sources: ['itunes'],
  tracks: [
    { title: 'Sentient', artists: ['Anathema'], durationMs: 100000, trackNumber: 1, discNumber: 1, explicit: false },
    { title: 'Angelica', artists: ['Anathema'], durationMs: 200000, trackNumber: 2, discNumber: 1, explicit: false, isrc: 'GBAAA0400123' },
    { title: 'The Beloved', artists: ['Anathema'], durationMs: 300000, trackNumber: 3, discNumber: 1, explicit: true }
  ]
};

describe('enrichment state and pure apply helpers', () => {
  it('creates deterministic catalog track ids', () => {
    const entry = album.tracks[1];
    const id = catalogTrackLocalId('album:anathema|eternity', entry);
    expect(id).toMatch(/^t_[a-f0-9]{16}$/);
    expect(catalogTrackLocalId('album:anathema|eternity', entry)).toBe(id);
    expect(catalogTrackLocalId('album:anathema|eternity', album.tracks[2])).not.toBe(id);
  });

  it('materializes a complete album tracklist while enriching matching local tracks', () => {
    const localTrack = makeTrack({
      id: trackIdFor(1),
      title: 'Angelica',
      artist: 'Anathema',
      album: 'Eternity',
      albumArtist: 'Anathema',
      trackNumber: 2,
      durationMs: 0,
      path: '/music/eternity/angelica.mp3',
      isrc: null
    });
    const library = makeLibrary([localTrack]);
    const result = applyAlbumTracklist(library, 'album:anathema|eternity', album, 5000);
    expect(result.added).toBe(2);
    expect(result.updated).toBe(1);
    expect(result.library.tracks[localTrack.id]).toMatchObject({
      id: localTrack.id,
      path: localTrack.path,
      durationMs: 200000,
      isrc: 'GBAAA0400123',
      trackNumber: 2,
      label: 'Peaceville',
      albumType: 'album',
      releaseDate: '1996-11-11',
      coverUrl: 'https://img.example/eternity.jpg',
      coverId: coverIdForUrl('https://img.example/eternity.jpg'),
      genres: ['Doom Metal']
    });
    expect(result.library.tracks[localTrack.id].source).toBeUndefined();
    const catalogTracks = Object.values(result.library.tracks).filter((track) => track.source === 'catalog');
    expect(catalogTracks.map((track) => track.title).sort()).toEqual(['Sentient', 'The Beloved']);
    for (const track of catalogTracks) {
      expect(track).toMatchObject({
        path: '',
        artist: 'Anathema',
        album: 'Eternity',
        albumArtist: 'Anathema',
        year: 1996,
        genre: 'Doom Metal',
        format: 'Catalog'
      });
    }
    const derived = getAlbums(result.library);
    expect(derived).toHaveLength(1);
    expect(derived[0].trackIds).toHaveLength(3);
    expect(result.profile).toMatchObject({
      albumId: 'album:anathema|eternity',
      title: 'Eternity',
      artistName: 'Anathema',
      year: 1996,
      label: 'Peaceville',
      albumType: 'album',
      externalIds: { itunes: '12345' },
      sources: ['itunes']
    });
    expect(result.profile.tracklist).toHaveLength(3);
    expect(result.profile.tracklist.map((entry) => entry.materializedTrackId)).toEqual(
      expect.arrayContaining([localTrack.id, ...catalogTracks.map((track) => track.id)])
    );
  });

  it('is idempotent when the same tracklist is applied again', () => {
    const first = applyAlbumTracklist(makeLibrary([]), 'album:anathema|eternity', album, 1000);
    const second = applyAlbumTracklist(first.library, 'album:anathema|eternity', album, 2000);
    expect(second.added).toBe(0);
    expect(second.updated).toBe(0);
    expect(Object.keys(second.library.tracks).sort()).toEqual(Object.keys(first.library.tracks).sort());
  });

  it('finds catalog tracks by ISRC and by disc/track number before title', () => {
    const byIsrc = makeTrack({
      id: trackIdFor(2),
      title: 'Angelica (Remaster)',
      artist: 'Anathema',
      album: 'Eternity',
      albumArtist: 'Anathema',
      trackNumber: null,
      isrc: 'GBAAA0400123',
      durationMs: 0,
      path: ''
    });
    const result = applyAlbumTracklist(makeLibrary([byIsrc]), 'album:anathema|eternity', album, 1000);
    expect(result.library.tracks[trackIdFor(2)].title).toBe('Angelica (Remaster)');
    expect(result.library.tracks[trackIdFor(2)].durationMs).toBe(200000);
    expect(result.added).toBe(2);
  });

  it('fills missing track metadata without overwriting existing values', () => {
    const track = makeTrack({
      id: trackIdFor(3),
      title: 'Custom Title',
      artist: 'Custom Artist',
      album: 'Custom Album',
      albumArtist: 'Custom Artist',
      durationMs: 999,
      coverId: 'a'.repeat(40) + '.jpg',
      genre: 'Existing Genre',
      isrc: null,
      year: null
    });
    const enriched = applyTrackEnrichment(
      track,
      {
        title: 'Provider Title',
        artists: ['Provider Artist'],
        albumTitle: 'Provider Album',
        durationMs: 1234,
        year: 2001,
        releaseDate: '2001-02-03',
        albumType: 'album',
        genres: ['Rock'],
        tags: ['alt'],
        label: 'Label',
        isrc: 'USABC1234567',
        mbid: 'mbid-1',
        coverUrl: 'https://img.example/cover.jpg',
        sources: ['deezer', 'itunes'],
        confidence: 0.9,
        enrichedAt: 5000
      },
      6000
    );
    expect(enriched).toMatchObject({
      title: 'Custom Title',
      artist: 'Custom Artist',
      album: 'Custom Album',
      durationMs: 999,
      genre: 'Existing Genre',
      isrc: 'USABC1234567',
      mbid: 'mbid-1',
      year: 2001,
      releaseDate: '2001-02-03',
      albumType: 'album',
      genres: ['Rock'],
      tags: ['alt'],
      label: 'Label',
      coverUrl: 'https://img.example/cover.jpg',
      coverId: 'a'.repeat(40) + '.jpg',
      enrichedAt: 5000,
      enrichmentSources: ['deezer', 'itunes'],
      enrichmentConfidence: 0.9
    });
  });

  it('merges artist profiles without losing discography entries', () => {
    const base = mergeArtistProfile(undefined, {
      artistId: 'artist:anathema',
      name: 'Anathema',
      bio: 'Short bio',
      genres: ['Doom'],
      tags: [],
      members: [],
      aliases: [],
      discography: [{ title: 'Eternity', year: 1996, albumType: 'Album' }],
      sources: ['musicbrainz'],
      sourceUrls: {},
      enrichedAt: 1000
    });
    const merged = mergeArtistProfile(base, {
      artistId: 'artist:anathema',
      bio: 'A much longer biography from Wikipedia with more detail.',
      imageUrl: 'https://img.example/artist.jpg',
      genres: ['Doom', 'Progressive Rock'],
      members: ['Vincent Cavanagh'],
      tags: [],
      aliases: [],
      discography: [{ title: 'Eternity', year: 1996, albumType: 'Album', mbid: 'rg-1' }, { title: 'Alternative 4', year: 1998, albumType: 'Album' }],
      sources: ['wikipedia'],
      sourceUrls: {},
      enrichedAt: 2000
    });
    expect(merged).toMatchObject({
      name: 'Anathema',
      bio: 'A much longer biography from Wikipedia with more detail.',
      imageUrl: 'https://img.example/artist.jpg',
      coverId: coverIdForUrl('https://img.example/artist.jpg'),
      genres: ['Doom', 'Progressive Rock'],
      members: ['Vincent Cavanagh'],
      sources: ['musicbrainz', 'wikipedia']
    });
    expect(merged.discography).toHaveLength(2);
    expect(merged.discography.find((release) => release.title === 'Eternity')?.mbid).toBe('rg-1');
  });

  it('sanitizes persisted enrichment state', () => {
    const state = defaultEnrichmentState();
    expect(sanitizeEnrichmentState(state)).toEqual(state);
    expect(sanitizeEnrichmentState({ version: 2 })).toBeNull();
    expect(sanitizeEnrichmentState('bad')).toBeNull();
  });
});

describe('cloud archive metadata profiles', () => {
  const baseAlbumProfile = (overrides: Partial<AlbumProfile> = {}): AlbumProfile => ({
    albumId: 'album:anathema|eternity',
    title: 'Eternity',
    artistName: 'Anathema',
    albumType: 'album',
    releaseDate: '1996-11-11T08:00:00Z',
    year: 1996,
    genres: ['Rock'],
    tags: [],
    label: 'Dagsvärk',
    description: 'Local description',
    coverUrl: 'https://is1-ssl.mzstatic.com/cover.jpg',
    coverId: coverIdForUrl('https://is1-ssl.mzstatic.com/cover.jpg'),
    trackCount: 10,
    externalIds: { itunes: '1' },
    tracklist: [{ title: 'Sentient', artists: ['Anathema'], durationMs: 100000, trackNumber: 1, discNumber: 1, explicit: false }],
    tracklistUpdatedAt: 500,
    sources: ['itunes'],
    enrichedAt: 500,
    ...overrides
  });

  it('refreshes cloud-hosted album artwork and metadata while preserving the local tracklist', () => {
    const cloudCover = 'https://muify.ir/v1/images/cache/cover.jpg';
    const merged = mergeCloudAlbumProfile(baseAlbumProfile(), {
      albumId: 'album:anathema|eternity',
      title: 'Eternity',
      artistName: 'Anathema',
      albumType: 'EP',
      releaseDate: '1996-11-11',
      year: 1996,
      genres: ['rock'],
      tags: [],
      label: null,
      description: null,
      coverUrl: cloudCover,
      coverId: coverIdForUrl(cloudCover),
      trackCount: 12,
      externalIds: { deezer: '9' },
      tracklist: [],
      tracklistUpdatedAt: 0,
      sources: ['deezer'],
      enrichedAt: 1000
    });
    expect(merged).toMatchObject({
      coverUrl: cloudCover,
      coverId: coverIdForUrl(cloudCover),
      releaseDate: '1996-11-11',
      albumType: 'EP',
      label: 'Dagsvärk',
      description: 'Local description',
      genres: ['Rock'],
      trackCount: 12,
      externalIds: { itunes: '1', deezer: '9' },
      sources: ['itunes', 'deezer'],
      enrichedAt: 1000
    });
    expect(merged.tracklist).toHaveLength(1);
    expect(merged.tracklistUpdatedAt).toBe(500);
  });

  it('replaces a mismatched Wikipedia artist bio/image with cloud artwork but keeps discography', () => {
    const cloudImage = 'https://muify.ir/v1/images/cache/artist.jpg';
    const existing: ArtistProfile = {
      artistId: 'artist:our last hope lost hope',
      name: 'Our Last Hope Lost Hope',
      bio: 'For King & Country, formerly known as Joel & Luke, is a Christian pop duo.',
      shortBio: 'Christian pop duo',
      imageUrl: 'https://upload.wikimedia.org/wikipedia/commons/for-king.jpg',
      coverId: coverIdForUrl('https://upload.wikimedia.org/wikipedia/commons/for-king.jpg'),
      genres: [],
      tags: [],
      members: [],
      aliases: [],
      discography: [{ title: 'The Cairns', year: 2022, albumType: 'EP' }],
      sourceUrls: { wikipedia: 'https://en.wikipedia.org/wiki/For_King_%26_Country_(band)' },
      sources: ['wikipedia'],
      enrichedAt: 500
    };
    const merged = mergeCloudArtistProfile(existing, {
      artistId: 'artist:our last hope lost hope',
      name: 'Our Last Hope Lost Hope',
      bio: 'Swedish post-rock band.',
      imageUrl: cloudImage,
      coverId: coverIdForUrl(cloudImage),
      genres: ['post-rock'],
      tags: [],
      members: [],
      aliases: [],
      discography: [],
      sourceUrls: {},
      sources: ['deezer'],
      enrichedAt: 1000
    });
    expect(merged).toMatchObject({
      bio: 'Swedish post-rock band.',
      imageUrl: cloudImage,
      coverId: coverIdForUrl(cloudImage),
      sourceUrls: {},
      genres: ['post-rock']
    });
    expect(merged.discography).toHaveLength(1);
  });

  it('keeps a trusted local Wikipedia bio and never mixes cover URLs with another cover id', () => {
    expect(wikipediaSourceMatchesName('https://en.wikipedia.org/wiki/Anathema_(band)', 'Anathema')).toBe(true);
    expect(wikipediaSourceMatchesName('https://en.wikipedia.org/wiki/For_King_%26_Country_(band)', 'Our Last Hope Lost Hope')).toBe(false);
    expect(wikipediaSourceMatchesName('https://example.com/wiki/Anathema', 'Anathema')).toBe(false);

    const coverA = 'https://img.example/a.jpg';
    const coverB = 'https://img.example/b.jpg';
    const albumMerged = mergeAlbumProfile(baseAlbumProfile({ coverUrl: coverA, coverId: coverIdForUrl(coverA) }), {
      ...baseAlbumProfile(),
      coverUrl: coverB,
      coverId: coverIdForUrl(coverB)
    });
    expect(albumMerged.coverUrl).toBe(coverA);
    expect(albumMerged.coverId).toBe(coverIdForUrl(coverA));

    const artistMerged = mergeArtistProfile(
      {
        artistId: 'artist:anathema',
        name: 'Anathema',
        bio: 'Anathema were an English rock band from Liverpool with a long local biography.',
        imageUrl: coverA,
        coverId: coverIdForUrl(coverA),
        genres: ['doom'],
        tags: [],
        members: [],
        aliases: [],
        discography: [],
        sourceUrls: { wikipedia: 'https://en.wikipedia.org/wiki/Anathema_(band)' },
        sources: ['wikipedia'],
        enrichedAt: 500
      },
      {
        artistId: 'artist:anathema',
        name: 'Anathema',
        bio: 'Short cloud bio.',
        imageUrl: coverB,
        coverId: coverIdForUrl(coverB),
        genres: [],
        tags: [],
        members: [],
        aliases: [],
        discography: [],
        sourceUrls: {},
        sources: ['deezer'],
        enrichedAt: 1000
      }
    );
    expect(artistMerged.bio).toContain('long local biography');
    expect(artistMerged.imageUrl).toBe(coverA);
    expect(artistMerged.coverId).toBe(coverIdForUrl(coverA));
  });
});

describe('smart merge, provenance and pinning', () => {
  it('applies covers only when they belong to the same album release and heals mismatches', () => {
    const track = makeTrack({
      id: trackIdFor(31),
      title: 'Temporary Peace',
      artist: 'Anathema',
      album: 'Hindsight',
      albumArtist: 'Anathema',
      path: ''
    });
    const correctKey = albumIdentityKey('Anathema', 'Hindsight');
    const wrongEnrichment = {
      coverUrl: 'https://img.example/alternative4.jpg',
      coverAlbumKey: albumIdentityKey('Anathema', 'Alternative 4'),
      sources: ['itunes'],
      confidence: 0.9,
      enrichedAt: 1000
    };
    // A cover from a different album must never be attached to this track.
    const untouched = applyTrackEnrichment(track, wrongEnrichment, 1000);
    expect(untouched.coverId).toBe(track.coverId);
    expect(untouched.coverUrl).toBe(track.coverUrl);

    const storedWrongCover = makeTrack({
      ...track,
      coverId: 'b'.repeat(40) + '.jpg',
      coverUrl: 'https://img.example/wrong.jpg',
      coverAlbumKey: albumIdentityKey('Anathema', 'Alternative 4'),
      coverKind: 'cover'
    });
    const healed = applyTrackEnrichment(storedWrongCover, wrongEnrichment, 1000);
    expect(healed.coverId).toBeNull();
    expect(healed.coverUrl).toBeNull();

    const applied = applyTrackEnrichment(
      storedWrongCover,
      { ...wrongEnrichment, coverUrl: 'https://img.example/hindsight.jpg', coverAlbumKey: correctKey },
      2000
    );
    expect(applied).toMatchObject({
      coverUrl: 'https://img.example/hindsight.jpg',
      coverId: coverIdForUrl('https://img.example/hindsight.jpg'),
      coverAlbumKey: correctKey,
      coverKind: 'cover',
      coverSource: 'itunes'
    });
  });

  it('never replaces a pinned track cover', () => {
    const track = makeTrack({
      id: trackIdFor(32),
      title: 'Song',
      artist: 'Band',
      album: 'Album',
      albumArtist: 'Band',
      path: '',
      coverId: 'c'.repeat(40) + '.jpg',
      coverUrl: 'https://img.example/pinned.jpg',
      coverAlbumKey: albumIdentityKey('Band', 'Album'),
      coverPinned: true
    });
    const result = applyTrackEnrichment(
      track,
      { coverUrl: 'https://img.example/new.jpg', coverAlbumKey: albumIdentityKey('Band', 'Album'), sources: ['itunes'], enrichedAt: 2000 },
      2000
    );
    expect(result.coverId).toBe('c'.repeat(40) + '.jpg');
    expect(result.coverUrl).toBe('https://img.example/pinned.jpg');
  });

  it('merges cloud album data without downgrading stored metadata and respects pins', () => {
    const existing: AlbumProfile = {
      albumId: albumIdFor('Anathema', 'Hindsight'),
      title: 'Hindsight',
      artistName: 'Anathema',
      albumType: 'album',
      releaseDate: '2008-08-25',
      year: 2008,
      genres: ['rock'],
      tags: [],
      label: 'Peaceville',
      description: 'Local description',
      coverUrl: 'https://img.example/local.jpg',
      coverId: coverIdForUrl('https://img.example/local.jpg'),
      trackCount: 10,
      externalIds: {},
      tracklist: [],
      tracklistUpdatedAt: 0,
      sources: ['itunes'],
      enrichedAt: 100,
      pinnedFields: ['label']
    };
    const placeholder: AlbumProfile = {
      albumId: existing.albumId,
      title: 'Hindsight',
      artistName: 'Anathema',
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
      enrichedAt: 200
    };
    const merged = mergeCloudAlbumProfile(existing, placeholder);
    expect(merged.albumType).toBe('album');
    expect(merged.releaseDate).toBe('2008-08-25');
    expect(merged.year).toBe(2008);
    expect(merged.label).toBe('Peaceville');
    expect(merged.coverUrl).toBe('https://img.example/local.jpg');
    expect(merged.trackCount).toBe(10);
  });

  it('keeps pinned artist fields across cloud merges', () => {
    const existing: ArtistProfile = {
      artistId: artistIdFor('Gazpacho'),
      name: 'Gazpacho',
      bio: 'Operator biography.',
      shortBio: null,
      imageUrl: 'https://img.example/operator.jpg',
      coverId: coverIdForUrl('https://img.example/operator.jpg'),
      genres: [],
      tags: [],
      members: [],
      aliases: [],
      discography: [],
      sourceUrls: {},
      sources: ['manual'],
      enrichedAt: 100,
      pinnedFields: ['bio', 'imageUrl']
    };
    const merged = mergeCloudArtistProfile(existing, {
      artistId: existing.artistId,
      name: 'GAZPACHO',
      bio: 'Cloud biography.',
      imageUrl: 'https://muify.ir/v1/images/cache/cloud.jpg',
      coverId: coverIdForUrl('https://muify.ir/v1/images/cache/cloud.jpg'),
      genres: ['rock'],
      tags: [],
      members: [],
      aliases: [],
      discography: [],
      sourceUrls: {},
      sources: ['deezer'],
      enrichedAt: 200
    });
    expect(merged.bio).toBe('Operator biography.');
    expect(merged.imageUrl).toBe('https://img.example/operator.jpg');
    expect(merged.coverId).toBe(coverIdForUrl('https://img.example/operator.jpg'));
  });

  it('re-keys persisted album profiles to the canonical folded album identity', () => {
    const state = sanitizeEnrichmentState({
      version: 1,
      albums: {
        'album:ebi|atre to - ep': {
          albumId: 'album:ebi|atre to - ep',
          title: 'Atre To - EP',
          artistName: 'Ebi',
          albumType: 'ep',
          releaseDate: '1996-01-01',
          year: 1996,
          genres: ['pop'],
          tags: [],
          label: null,
          description: null,
          coverUrl: 'https://img.example/atreto.jpg',
          coverId: coverIdForUrl('https://img.example/atreto.jpg'),
          trackCount: 6,
          externalIds: {},
          tracklist: [],
          tracklistUpdatedAt: 0,
          sources: ['itunes'],
          enrichedAt: 100
        }
      },
      artists: {},
      updatedAt: 1
    });
    expect(state).not.toBeNull();
    const canonicalId = albumIdFor('Ebi', 'Atre To');
    expect(Object.keys(state!.albums)).toEqual([canonicalId]);
    expect(state!.albums[canonicalId].title).toBe('Atre To - EP');
  });

  it('dedupes discography releases that only differ by release decorations', () => {
    const merged = mergeArtistProfile(undefined, {
      artistId: 'artist:ebi',
      name: 'Ebi',
      genres: [],
      tags: [],
      members: [],
      aliases: [],
      discography: [
        { title: 'Mage Fereshteh Ham Badeh', year: 2008, albumType: 'single', coverUrl: 'https://img.example/a.jpg' },
        { title: 'Mage Fereshteh Ham Badeh - Single', year: 2008, albumType: 'single', coverUrl: 'https://img.example/b.jpg' }
      ],
      sourceUrls: {},
      sources: ['musicbrainz'],
      enrichedAt: 100
    });
    expect(merged.discography).toHaveLength(1);
  });

  it('re-keys persisted artist profiles to folded artist identities', () => {
    const state = sanitizeEnrichmentState({
      version: 1,
      albums: {},
      artists: {
        'artist:legacy-id': {
          artistId: 'artist:legacy-id',
          name: 'علیرضا',
          bio: 'Bio',
          genres: [],
          tags: [],
          members: [],
          aliases: [],
          discography: [],
          sourceUrls: {},
          sources: ['manual'],
          enrichedAt: 1
        }
      },
      updatedAt: 1
    });
    expect(state).not.toBeNull();
    expect(Object.keys(state!.artists)).toEqual([artistIdFor('علیرضا')]);
  });
});
