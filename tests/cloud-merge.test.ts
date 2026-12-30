import { describe, expect, it } from 'vitest';
import {
  CLOUD_ARCHIVE_PLAYLIST_ID,
  cloudTrackLocalId,
  mergeCloudArchive
} from '../src/shared/cloud-merge';
import { coverIdForUrl } from '../src/shared/covers';
import { albumIdFor, albumIdentityKey, artistIdFor, getAlbums, getArtists } from '../src/shared/library';
import { makeLibrary, makePlaylist, makePlaylists, makeTrack, trackIdFor } from './helpers';
import type { LibraryData, PlaylistsData, Track } from '../src/shared/types';

const now = 1_800_000_000_000;

function cloudTrack(overrides: Record<string, unknown> = {}) {
  return {
    _id: 'tr-aaaaaaaaaaaaaaaa',
    artistId: 'ar-1111111111111111',
    albumId: 'al-2222222222222222',
    albumTitle: 'Eternity',
    title: 'The Beloved',
    artists: ['Anathema'],
    durationMs: 300000,
    trackNumber: 2,
    discNumber: 1,
    isrc: 'GBAAA0400123',
    explicit: false,
    audio: {
      status: 'available',
      provider: 'upload',
      sha256: 'a'.repeat(64),
      sizeBytes: 1234567,
      downloadedAt: 1_700_000_000_123,
      contentType: 'audio/mpeg',
      bitrateKbps: 320,
      available: true,
      streamUrl: '/v1/tracks/tr-aaaaaaaaaaaaaaaa/audio'
    },
    license: 'CC-BY-4.0',
    sourceUrl: 'https://archive.org/details/example',
    updatedAt: 1_700_000_000_000,
    ...overrides
  };
}

const artists = [
  { _id: 'ar-1111111111111111', name: 'Anathema', imageUrl: 'https://img.example/artist.jpg', genres: ['doom metal'] }
];
const albums = [
  {
    _id: 'al-2222222222222222',
    artistId: 'ar-1111111111111111',
    title: 'Eternity',
    year: 1996,
    coverUrl: 'https://img.example/eternity.jpg',
    genres: ['death doom'],
    albumType: 'album'
  }
];

function musicOnly(library: LibraryData): LibraryData {
  return { ...library, tracks: Object.fromEntries(Object.entries(library.tracks).filter(([, t]) => !t.cloud)) };
}

describe('mergeCloudArchive', () => {
  it('adds cloud tracks as metadata-only library entries with deterministic ids and links', () => {
    const library = makeLibrary([]);
    const result = mergeCloudArchive(library, makePlaylists(), {
      artists,
      albums,
      tracks: [cloudTrack()],
      now
    });
    const id = cloudTrackLocalId('tr-aaaaaaaaaaaaaaaa');
    const track = result.library.tracks[id];
    expect(track).toBeTruthy();
    expect(track).toMatchObject({
      id,
      path: '',
      source: 'cloud',
      title: 'The Beloved',
      artist: 'Anathema',
      album: 'Eternity',
      albumArtist: 'Anathema',
      trackNumber: 2,
      discNumber: 1,
      year: 1996,
      genre: 'death doom',
      durationMs: 300000,
      isrc: 'GBAAA0400123',
      explicit: false,
      format: 'Cloud',
      bitrate: 320000,
      size: 1234567,
      coverUrl: 'https://img.example/eternity.jpg',
      coverId: coverIdForUrl('https://img.example/eternity.jpg'),
      addedAt: now,
      updatedAt: 1_700_000_000_000
    });
    expect(track.cloud).toMatchObject({
      trackId: 'tr-aaaaaaaaaaaaaaaa',
      artistId: 'ar-1111111111111111',
      albumId: 'al-2222222222222222',
      audioAvailable: true,
      audioStatus: 'available',
      streamPath: '/v1/tracks/tr-aaaaaaaaaaaaaaaa/audio',
      provider: 'upload',
      license: 'CC-BY-4.0',
      sourceUrl: 'https://archive.org/details/example',
      sha256: 'a'.repeat(64),
      sizeBytes: 1234567,
      downloadedAt: 1_700_000_000_123,
      contentType: 'audio/mpeg'
    });
    expect(result.summary).toMatchObject({ tracksAdded: 1, tracksUpdated: 0, cloudTracks: 1, cloudAlbums: 1, cloudArtists: 1 });
    expect(Object.values(result.library.tracks)).toHaveLength(1);
    expect(result.library.folders).toBe(library.folders);
  });

  it('derives cloud albums and artists through the existing selectors', () => {
    const result = mergeCloudArchive(makeLibrary([]), makePlaylists(), {
      artists,
      albums,
      tracks: [cloudTrack(), cloudTrack({ _id: 'tr-bbbbbbbbbbbbbbbb', title: 'Fragile Dreams', trackNumber: 3, isrc: null })],
      now
    });
    const derivedAlbums = getAlbums(result.library);
    expect(derivedAlbums).toHaveLength(1);
    expect(derivedAlbums[0]).toMatchObject({ title: 'Eternity', artist: 'Anathema', year: 1996, coverId: coverIdForUrl('https://img.example/eternity.jpg') });
    const derivedArtists = getArtists(result.library, derivedAlbums);
    expect(derivedArtists.map((artist) => artist.name)).toEqual(['Anathema']);
  });

  it('creates and maintains a Cloud Archive playlist without touching user playlists or likes', () => {
    const library = makeLibrary([makeTrack({ id: trackIdFor(1), title: 'Local', path: '/music/local.mp3' })]);
    const playlists = makePlaylists({
      likedTrackIds: [trackIdFor(1)],
      playlists: [makePlaylist({ id: 'pl_user_mix', name: 'My Mix', trackIds: [trackIdFor(1)] })]
    });
    const first = mergeCloudArchive(library, playlists, {
      artists,
      albums,
      tracks: [cloudTrack()],
      now
    });
    const cloudPlaylist = first.playlists.playlists.find((playlist) => playlist.id === CLOUD_ARCHIVE_PLAYLIST_ID)!;
    expect(cloudPlaylist).toMatchObject({ name: 'Cloud Archive' });
    expect(cloudPlaylist.trackIds).toEqual([cloudTrackLocalId('tr-aaaaaaaaaaaaaaaa')]);
    expect(first.playlists.likedTrackIds).toEqual([trackIdFor(1)]);
    expect(first.playlists.playlists.find((playlist) => playlist.id === 'pl_user_mix')?.trackIds).toEqual([trackIdFor(1)]);
    expect(first.playlists.playlists).toHaveLength(2);

    const second = mergeCloudArchive(first.library, first.playlists, {
      artists,
      albums,
      tracks: [cloudTrack(), cloudTrack({ _id: 'tr-cccccccccccccccc', title: 'Angelica', isrc: null })],
      now: now + 1000
    });
    const updated = second.playlists.playlists.find((playlist) => playlist.id === CLOUD_ARCHIVE_PLAYLIST_ID)!;
    expect(updated.trackIds).toEqual([
      cloudTrackLocalId('tr-aaaaaaaaaaaaaaaa'),
      cloudTrackLocalId('tr-cccccccccccccccc')
    ]);
    expect(second.playlists.playlists).toHaveLength(2);
  });

  it('merges into a matching local track, preserving its file and id while applying cloud metadata', () => {
    const local = makeTrack({
      id: trackIdFor(9),
      title: 'The Beloved',
      artist: 'Anathema',
      album: 'Eternity',
      albumArtist: 'Anathema',
      genre: null,
      trackNumber: null,
      durationMs: 299000,
      path: '/music/anathema/eternity/the-beloved.mp3',
      format: 'MP3',
      bitrate: 192000,
      sampleRate: 44100,
      size: 9999999,
      mtimeMs: 1234,
      coverId: null,
      addedAt: 111,
      updatedAt: 222
    });
    const library = makeLibrary([local, makeTrack({ id: trackIdFor(10), title: 'Other', artist: 'Someone', album: 'Else', albumArtist: 'Someone' })]);
    const result = mergeCloudArchive(library, makePlaylists(), {
      artists,
      albums,
      tracks: [cloudTrack()],
      now
    });
    expect(Object.keys(result.library.tracks).sort()).toEqual([trackIdFor(9), trackIdFor(10)].sort());
    const merged = result.library.tracks[trackIdFor(9)];
    expect(merged).toMatchObject({
      id: local.id,
      path: local.path,
      addedAt: 111,
      format: 'MP3',
      bitrate: 192000,
      sampleRate: 44100,
      size: 9999999,
      mtimeMs: 1234,
      artist: 'Anathema',
      album: 'Eternity',
      albumArtist: 'Anathema',
      title: 'The Beloved',
      trackNumber: 2,
      year: 1996,
      genre: 'death doom',
      durationMs: 300000,
      isrc: 'GBAAA0400123',
      coverUrl: 'https://img.example/eternity.jpg',
      coverId: coverIdForUrl('https://img.example/eternity.jpg')
    });
    expect(merged.source).toBeUndefined();
    expect(merged.cloud?.trackId).toBe('tr-aaaaaaaaaaaaaaaa');
    expect(result.summary).toMatchObject({ tracksAdded: 0, tracksUpdated: 1, tracksMatched: 1 });
    expect(result.library.tracks[trackIdFor(10)]).toEqual(library.tracks[trackIdFor(10)]);
    expect(result.playlists.playlists.find((playlist) => playlist.id === CLOUD_ARCHIVE_PLAYLIST_ID)?.trackIds).toEqual([
      trackIdFor(9)
    ]);
  });

  it('matches existing tracks by ISRC and by previous cloud link before name matching', () => {
    const byIsrc = makeTrack({
      id: trackIdFor(3),
      title: 'Different Title',
      artist: 'Different Artist',
      album: 'Different Album',
      albumArtist: 'Different Artist',
      isrc: 'GBAAA0400123'
    });
    const linkedLibrary = mergeCloudArchive(makeLibrary([byIsrc]), makePlaylists(), {
      artists,
      albums,
      tracks: [cloudTrack()],
      now
    });
    expect(Object.keys(linkedLibrary.library.tracks)).toEqual([trackIdFor(3)]);
    const renamed = mergeCloudArchive(linkedLibrary.library, linkedLibrary.playlists, {
      artists,
      albums,
      tracks: [cloudTrack({ title: 'Renamed By Cloud', isrc: null })],
      now: now + 1
    });
    expect(Object.keys(renamed.library.tracks)).toEqual([trackIdFor(3)]);
    expect(renamed.library.tracks[trackIdFor(3)].title).toBe('Renamed By Cloud');
  });

  it('keeps local-only tracks, folders and unrelated source tracks untouched', () => {
    const spotify = makeTrack({
      id: trackIdFor(5),
      title: 'Imported Song',
      artist: 'Imported Artist',
      album: 'Imported Album',
      albumArtist: 'Imported Artist',
      path: '',
      source: 'spotify'
    });
    const library = makeLibrary([spotify]);
    const result = mergeCloudArchive(library, makePlaylists(), {
      artists,
      albums,
      tracks: [cloudTrack()],
      now
    });
    expect(result.library.tracks[trackIdFor(5)]).toEqual(spotify);
    expect(result.library.folders).toEqual(library.folders);
    expect(musicOnly(result.library)).toEqual(library);
  });

  it('handles empty manifests and missing album/artist docs defensively', () => {
    const library = makeLibrary([]);
    const empty = mergeCloudArchive(library, makePlaylists(), { artists: [], albums: [], tracks: [], now });
    expect(empty.library).toBe(library);
    expect(empty.summary.tracksAdded).toBe(0);
    const partial = mergeCloudArchive(library, makePlaylists(), {
      artists: [],
      albums: [],
      tracks: [
        cloudTrack({
          _id: 'tr-dddddddddddddddd',
          title: 'Orphan',
          artists: ['Solo'],
          albumTitle: null,
          albumId: null,
          albumDoc: undefined,
          audio: { status: 'none', available: false }
        })
      ],
      now
    });
    const orphan = partial.library.tracks[cloudTrackLocalId('tr-dddddddddddddddd')];
    expect(orphan).toMatchObject({ title: 'Orphan', artist: 'Solo', album: 'Unknown Album', albumArtist: 'Solo', year: null, coverId: null });
    expect(orphan.cloud).toMatchObject({ audioAvailable: false, streamPath: null });
  });

  it('counts updated only when cloud-provided fields actually change', () => {
    const first = mergeCloudArchive(makeLibrary([]), makePlaylists(), {
      artists,
      albums,
      tracks: [cloudTrack()],
      now
    });
    const second = mergeCloudArchive(first.library, first.playlists, {
      artists,
      albums,
      tracks: [cloudTrack()],
      now: now + 1000
    });
    expect(second.summary).toMatchObject({ tracksAdded: 0, tracksUpdated: 0, cloudTracks: 1 });
  });

  it('populates audio-scoped revision fields and normalizes missing or invalid values', () => {
    const clean = mergeCloudArchive(makeLibrary([]), makePlaylists(), {
      artists,
      albums,
      tracks: [
        cloudTrack({ audio: { status: 'available', available: true, streamUrl: null, sizeBytes: -5, downloadedAt: 0, sha256: '   ', contentType: 42 } }),
        cloudTrack({
          _id: 'tr-eeeeeeeeeeeeeeee',
          title: 'Upper Hash',
          isrc: null,
          audio: {
            status: 'available',
            available: true,
            sha256: `  ${'B'.repeat(64)}  `,
            sizeBytes: 2048.9,
            downloadedAt: 1_700_000_000_456.7,
            contentType: 'audio/flac'
          }
        })
      ],
      now
    });
    const minimal = clean.library.tracks[cloudTrackLocalId('tr-aaaaaaaaaaaaaaaa')];
    expect(minimal.cloud).toMatchObject({
      sha256: null,
      sizeBytes: 0,
      downloadedAt: null,
      contentType: null
    });
    const upper = clean.library.tracks[cloudTrackLocalId('tr-eeeeeeeeeeeeeeee')];
    expect(upper.cloud).toMatchObject({
      sha256: 'b'.repeat(64),
      sizeBytes: 2048,
      downloadedAt: 1_700_000_000_456,
      contentType: 'audio/flac'
    });
  });

  it('updates cloud links when the audio revision changes and stays idempotent otherwise', () => {
    const first = mergeCloudArchive(makeLibrary([]), makePlaylists(), {
      artists,
      albums,
      tracks: [cloudTrack()],
      now
    });
    const changed = mergeCloudArchive(first.library, first.playlists, {
      artists,
      albums,
      tracks: [
        cloudTrack({
          audio: {
            status: 'available',
            provider: 'upload',
            sha256: 'c'.repeat(64),
            sizeBytes: 2222222,
            downloadedAt: 1_700_000_009_999,
            contentType: 'audio/flac',
            bitrateKbps: 320,
            available: true,
            streamUrl: '/v1/tracks/tr-aaaaaaaaaaaaaaaa/audio'
          }
        })
      ],
      now: now + 1000
    });
    expect(changed.summary).toMatchObject({ tracksAdded: 0, tracksUpdated: 1, tracksMatched: 1 });
    expect(changed.library.tracks[cloudTrackLocalId('tr-aaaaaaaaaaaaaaaa')].cloud).toMatchObject({
      sha256: 'c'.repeat(64),
      sizeBytes: 2222222,
      downloadedAt: 1_700_000_009_999,
      contentType: 'audio/flac'
    });
  });

  it('skips metadata-only cloud tracks when unavailable archive sync is disabled', () => {
    const queued = cloudTrack({
      _id: 'tr-bbbbbbbbbbbbbbbb',
      title: 'Queued Song',
      isrc: null,
      audio: { status: 'queued', available: false }
    });
    const result = mergeCloudArchive(makeLibrary([]), makePlaylists(), {
      artists,
      albums,
      tracks: [cloudTrack(), queued],
      now,
      includeUnavailableTracks: false
    });
    expect(Object.keys(result.library.tracks)).toEqual([cloudTrackLocalId('tr-aaaaaaaaaaaaaaaa')]);
    expect(result.summary).toMatchObject({ tracksAdded: 1, tracksRemoved: 0 });
    expect(result.playlists.playlists.find((playlist) => playlist.id === CLOUD_ARCHIVE_PLAYLIST_ID)?.trackIds).toEqual([
      cloudTrackLocalId('tr-aaaaaaaaaaaaaaaa')
    ]);
  });

  it('applies album-only manifest updates (artwork host migration) to existing cloud tracks', () => {
    const oldCover = 'https://muify.45-135-242-168.nip.io/v1/images/cache/cover.jpg';
    const newCover = 'https://muify.ir/v1/images/cache/cover.jpg';
    const oldArtistImage = 'https://muify.45-135-242-168.nip.io/v1/images/cache/artist.jpg';
    const newArtistImage = 'https://muify.ir/v1/images/cache/artist.jpg';
    const seeded = mergeCloudArchive(makeLibrary([]), makePlaylists(), {
      artists: [{ ...artists[0], imageUrl: oldArtistImage }],
      albums: [{ ...albums[0], coverUrl: oldCover }],
      tracks: [cloudTrack()],
      now
    });
    const id = cloudTrackLocalId('tr-aaaaaaaaaaaaaaaa');
    expect(seeded.library.tracks[id]).toMatchObject({ coverUrl: oldCover, coverId: coverIdForUrl(oldCover) });

    const migrated = mergeCloudArchive(seeded.library, seeded.playlists, {
      artists: [{ ...artists[0], imageUrl: newArtistImage, bio: 'English doom metal band.', updatedAt: now + 500 }],
      albums: [
        {
          ...albums[0],
          coverUrl: newCover,
          releaseDate: '1996-11-11T08:00:00Z',
          label: 'Peaceville',
          albumType: 'album',
          trackCount: 12,
          updatedAt: now + 500
        }
      ],
      tracks: [],
      now: now + 1000
    });
    const track = migrated.library.tracks[id];
    expect(track).toMatchObject({ coverUrl: newCover, coverId: coverIdForUrl(newCover) });
    expect(migrated.summary).toMatchObject({ tracksUpdated: 1, tracksAdded: 0, cloudTracks: 0 });
    expect(migrated.library).not.toBe(seeded.library);
    const albumProfile = migrated.profiles.albums.find((profile) => profile.albumId === albumIdFor('Anathema', 'Eternity'));
    expect(albumProfile).toMatchObject({
      title: 'Eternity',
      artistName: 'Anathema',
      releaseDate: '1996-11-11',
      albumType: 'album',
      label: 'Peaceville',
      coverUrl: newCover,
      coverId: coverIdForUrl(newCover),
      genres: ['death doom'],
      trackCount: 12,
      enrichedAt: now + 500
    });
    const artistProfile = migrated.profiles.artists.find((profile) => profile.artistId === artistIdFor('Anathema'));
    expect(artistProfile).toMatchObject({
      name: 'Anathema',
      imageUrl: newArtistImage,
      coverId: coverIdForUrl(newArtistImage),
      bio: 'English doom metal band.',
      genres: ['doom metal'],
      enrichedAt: now + 500
    });

    const repeat = mergeCloudArchive(migrated.library, migrated.playlists, {
      artists: [{ ...artists[0], imageUrl: newArtistImage, bio: 'English doom metal band.', updatedAt: now + 500 }],
      albums: [
        {
          ...albums[0],
          coverUrl: newCover,
          releaseDate: '1996-11-11T08:00:00Z',
          label: 'Peaceville',
          albumType: 'album',
          trackCount: 12,
          updatedAt: now + 500
        }
      ],
      tracks: [],
      now: now + 2000
    });
    expect(repeat.library).toBe(migrated.library);
    expect(repeat.summary.tracksUpdated).toBe(0);
  });

  it('leaves unrelated local tracks untouched and returns no profiles when nothing matches', () => {
    const local = makeTrack({
      id: trackIdFor(11),
      title: 'Local',
      artist: 'Local Artist',
      album: 'Local Album',
      albumArtist: 'Local Artist',
      coverUrl: 'https://local.example/cover.jpg',
      coverId: coverIdForUrl('https://local.example/cover.jpg')
    });
    const library = makeLibrary([local]);
    const result = mergeCloudArchive(library, makePlaylists(), {
      artists: [{ _id: 'ar-9999999999999999', name: 'Cloud Artist', imageUrl: 'https://img.example/a.jpg' }],
      albums: [{ _id: 'al-9999999999999999', artistId: 'ar-9999999999999999', title: 'Unrelated', coverUrl: 'https://img.example/c.jpg' }],
      tracks: [],
      now
    });
    expect(result.library).toBe(library);
    expect(result.profiles).toEqual({ albums: [], artists: [] });
  });

  it('prunes existing metadata-only cloud placeholders without touching available, local or imported tracks', () => {
    const queued = cloudTrack({
      _id: 'tr-bbbbbbbbbbbbbbbb',
      title: 'Queued Song',
      isrc: null,
      audio: { status: 'queued', available: false }
    });
    const seeded = mergeCloudArchive(makeLibrary([]), makePlaylists(), {
      artists,
      albums,
      tracks: [cloudTrack(), queued],
      now
    });
    expect(Object.keys(seeded.library.tracks)).toHaveLength(2);
    const importedWithCloudLink = {
      ...makeTrack({
        id: trackIdFor(8),
        title: 'Imported Song',
        artist: 'Imported Artist',
        album: 'Imported Album',
        albumArtist: 'Imported Artist',
        path: '',
        source: 'spotify'
      }),
      cloud: {
        trackId: 'tr-dddddddddddddddd',
        artistId: null,
        albumId: null,
        streamPath: null,
        audioAvailable: false,
        audioStatus: 'none',
        sha256: null,
        sizeBytes: 0,
        downloadedAt: null,
        contentType: null,
        provider: null,
        license: null,
        sourceUrl: null,
        updatedAt: 1
      }
    };
    const libraryWithImport: LibraryData = {
      ...seeded.library,
      tracks: { ...seeded.library.tracks, [importedWithCloudLink.id]: importedWithCloudLink }
    };
    const pruned = mergeCloudArchive(libraryWithImport, seeded.playlists, {
      artists: [],
      albums: [],
      tracks: [],
      now: now + 1,
      includeUnavailableTracks: false
    });
    expect(Object.keys(pruned.library.tracks).sort()).toEqual(
      [cloudTrackLocalId('tr-aaaaaaaaaaaaaaaa'), importedWithCloudLink.id].sort()
    );
    expect(pruned.summary.tracksRemoved).toBe(1);
    expect(pruned.playlists.playlists.find((playlist) => playlist.id === CLOUD_ARCHIVE_PLAYLIST_ID)?.trackIds).toEqual([
      cloudTrackLocalId('tr-aaaaaaaaaaaaaaaa'),
      importedWithCloudLink.id
    ]);
    const again = mergeCloudArchive(pruned.library, pruned.playlists, {
      artists: [],
      albums: [],
      tracks: [],
      now: now + 2,
      includeUnavailableTracks: false
    });
    expect(again.library).toBe(pruned.library);
    expect(again.playlists).toBe(pruned.playlists);
    expect(again.summary.tracksRemoved).toBe(0);
  });
});

describe('pinned cloud imports', () => {
  it('keeps pinned metadata-only tracks through prune and later merges', () => {
    const metadataOnly = () => cloudTrack({ audio: { status: 'none', available: false } });
    const seeded = mergeCloudArchive(makeLibrary([]), makePlaylists(), {
      artists,
      albums,
      tracks: [metadataOnly()],
      now,
      includeUnavailableTracks: true
    });
    const id = cloudTrackLocalId('tr-aaaaaaaaaaaaaaaa');
    expect(seeded.library.tracks[id]).toBeTruthy();
    const pinnedLibrary: LibraryData = {
      ...seeded.library,
      tracks: {
        ...seeded.library.tracks,
        [id]: { ...seeded.library.tracks[id], cloud: { ...seeded.library.tracks[id].cloud!, pinned: true } }
      }
    };
    const pruned = mergeCloudArchive(pinnedLibrary, seeded.playlists, {
      artists: [],
      albums: [],
      tracks: [],
      now: now + 1,
      includeUnavailableTracks: false
    });
    expect(pruned.summary.tracksRemoved).toBe(0);
    expect(pruned.library.tracks[id]?.cloud).toMatchObject({ trackId: 'tr-aaaaaaaaaaaaaaaa', pinned: true });

    const merged = mergeCloudArchive(pruned.library, pruned.playlists, {
      artists,
      albums,
      tracks: [metadataOnly()],
      now: now + 2,
      includeUnavailableTracks: true
    });
    expect(merged.library.tracks[id]?.cloud).toMatchObject({
      trackId: 'tr-aaaaaaaaaaaaaaaa',
      pinned: true
    });
  });
});

describe('canonical cloud album identity', () => {
  it('collapses duplicate provider album spellings into one library album', () => {
    const first = cloudTrack({ _id: 'tr-aaaaaaaaaaaaaaa1', albumId: 'al-1', albumTitle: null, title: 'Geryeh Nakon', isrc: 'USAAA0000001' });
    const second = cloudTrack({ _id: 'tr-bbbbbbbbbbbbbbb2', albumId: 'al-2', albumTitle: null, title: 'Mehmooni', isrc: null });
    const albums = [
      { _id: 'al-1', artistId: 'ar-1111111111111111', title: 'Atre To', year: 1996, coverUrl: 'https://muify.ir/v1/images/cache/a.jpg', sources: ['deezer'] },
      { _id: 'al-2', artistId: 'ar-1111111111111111', title: 'Atre To - EP', year: 1996, coverUrl: 'https://muify.ir/v1/images/cache/b.jpg', sources: ['itunes'] }
    ];
    const artists = [{ _id: 'ar-1111111111111111', name: 'Ebi' }];
    const result = mergeCloudArchive(makeLibrary([]), makePlaylists(), {
      artists,
      albums,
      tracks: [first, second],
      now
    });
    const derived = getAlbums(result.library);
    expect(derived).toHaveLength(1);
    expect(derived[0].title).toBe('Atre To');
    expect(derived[0].trackIds).toHaveLength(2);
    const localTracks = Object.values(result.library.tracks);
    expect(localTracks.every((track) => track.album === 'Atre To')).toBe(true);
    expect(localTracks.every((track) => track.coverAlbumKey === albumIdentityKey('Ebi', 'Atre To'))).toBe(true);
  });
});
