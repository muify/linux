import { describe, expect, it } from 'vitest';
import { editDistanceWithin, searchLibrary } from '../src/shared/search';
import { buildUnifiedSearchView, scoreUnifiedQuery } from '../src/shared/unified-search';
import { makeLibrary, makePlaylists, makeTrack, trackIdFor } from './helpers';

describe('unified-search & typo-tolerant smart matching', () => {
  it('supports bounded Damerau-Levenshtein typo matching in local search', () => {
    expect(editDistanceWithin('satelites', 'satellites', 2)).toBe(1);
    expect(editDistanceWithin('anathma', 'anathema', 2)).toBe(1);
    expect(editDistanceWithin('completely', 'different', 2)).toBe(3);

    const track = makeTrack({
      id: trackIdFor(1),
      title: 'Distant Satellites',
      artist: 'Anathema',
      album: 'Distant Satellites',
      albumArtist: 'Anathema'
    });
    const library = makeLibrary([track]);
    const local = searchLibrary(library, makePlaylists(), 'distant satelites');
    expect(local.songs.map((t) => t.title)).toEqual(['Distant Satellites']);
  });

  it('merges local, cloud, catalog, and Internet Archive into one deduped view with artwork backfill', () => {
    const localTrack = makeTrack({
      id: trackIdFor(1),
      title: 'Distant Satellites',
      artist: 'Anathema',
      album: 'Distant Satellites',
      albumArtist: 'Anathema',
      coverUrl: undefined
    });
    const library = makeLibrary([localTrack]);
    const local = searchLibrary(library, makePlaylists(), 'distant satellites');

    const view = buildUnifiedSearchView({
      query: 'distant satellites',
      local,
      cloud: {
        query: 'distant satellites',
        artists: [
          {
            id: 'ar-anathema',
            name: 'Anathema',
            imageUrl: null,
            bio: null,
            albumCount: 10,
            trackCount: 100,
            inArchive: true
          },
          {
            id: 'ar-valen',
            name: 'Valen',
            imageUrl: 'https://cdn.example/valen.jpg',
            bio: null,
            albumCount: 0,
            trackCount: 0,
            inArchive: false,
            externalIds: { itunes: '99' }
          }
        ],
        albums: [
          {
            id: 'al-ds',
            artistId: 'ar-anathema',
            artistName: 'Anathema',
            title: 'Distant Satellites',
            year: 2014,
            albumType: 'album',
            coverUrl: 'https://cdn.example/ds.jpg',
            trackCount: 10,
            genres: [],
            inArchive: true
          }
        ],
        tracks: [
          {
            id: 'tr-ds',
            artistId: 'ar-anathema',
            albumId: 'al-ds',
            albumTitle: 'Distant Satellites',
            title: 'Distant Satellites',
            artists: ['Anathema'],
            durationMs: 497000,
            coverUrl: 'https://cdn.example/ds-track.jpg',
            audioAvailable: true,
            inArchive: true
          }
        ]
      },
      catalog: {
        artists: [
          {
            providerId: 'deezer',
            providerItemId: '101',
            name: 'Anathema',
            imageUrl: 'https://cdn.example/anathema-photo.jpg',
            genres: ['rock'],
            sourceUrl: null,
            mbid: null,
            disambiguation: null
          },
          {
            providerId: 'itunes',
            providerItemId: '202',
            name: 'Elixir 9',
            imageUrl: null,
            genres: ['electronic'],
            sourceUrl: null,
            mbid: null,
            disambiguation: null
          }
        ],
        albums: [
          {
            providerId: 'itunes',
            providerItemId: '301',
            title: 'Distant Satellites',
            artistName: 'Anathema',
            year: 2014,
            releaseDate: '2014-06-09',
            albumType: 'album',
            coverUrl: 'https://cdn.example/ds-itunes.jpg',
            trackCount: 10,
            label: null,
            genres: [],
            tags: [],
            mbid: null,
            sourceUrl: null,
            externalIds: { itunes: '301' },
            tracks: [],
            sources: ['itunes']
          }
        ],
        tracks: [
          {
            track: {
              title: 'Distant Satellites',
              artists: ['Elixir 9'],
              durationMs: 149000,
              trackNumber: 1,
              discNumber: 1,
              explicit: false,
              isrc: null,
              mbid: null,
              providerId: '401'
            },
            albumTitle: 'Inching At Lightspeed',
            albumArtist: 'Elixir 9',
            albumProviderId: '501',
            albumCoverUrl: 'https://cdn.example/ial.jpg',
            year: 2020,
            releaseDate: '2020-01-01',
            albumType: 'album',
            providerId: 'itunes'
          }
        ]
      },
      archive: [
        {
          identifier: 'distant-sat-cc',
          title: 'Distant Satellites Acoustic',
          creator: 'Indie Crew',
          year: 2019,
          licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
          licenseLabel: 'CC BY',
          coverUrl: 'https://archive.org/services/img/distant-sat-cc',
          downloads: 120,
          pageUrl: 'https://archive.org/details/distant-sat-cc'
        }
      ]
    });

    // Local track wins and gets artwork backfilled from cloud/album.
    const anathemaSongs = view.songs.filter(
      (item) => (item.origin === 'local' ? item.track.title : '') === 'Distant Satellites'
    );
    expect(anathemaSongs).toHaveLength(1);
    expect(anathemaSongs[0].coverUrl).toBe('https://cdn.example/ds.jpg');

    // Anathema artist deduped and imageUrl backfilled from catalog.
    const anathemaArtists = view.artists.filter((item) =>
      (item.origin === 'local' ? item.artist.name : item.artist.name).toLowerCase() === 'anathema'
    );
    expect(anathemaArtists).toHaveLength(1);
    expect(anathemaArtists[0].imageUrl).toBe('https://cdn.example/anathema-photo.jpg');

    // Internet Archive release merged right into albums without separate section.
    expect(view.albums.some((item) => item.origin === 'archive' && item.item.identifier === 'distant-sat-cc')).toBe(true);
    // Anathema album deduped.
    const dsAlbums = view.albums.filter((item) =>
      (item.origin === 'local' ? item.album.title : item.origin === 'archive' ? item.item.title : item.album.title) ===
      'Distant Satellites'
    );
    expect(dsAlbums).toHaveLength(1);
    expect(dsAlbums[0].coverUrl).toBe('https://cdn.example/ds.jpg');

    // Missing archive artists only include non-archive discovered artists (not Anathema).
    expect(view.missingArchiveArtists).toContain('Valen');
    expect(view.missingArchiveArtists).toContain('Elixir 9');
    expect(view.missingArchiveArtists).not.toContain('Anathema');
    expect(view.top?.kind).toBe('track');
  });

  it('ranks exact matches above prefix, all-tokens, and fuzzy matches', () => {
    const exact = scoreUnifiedQuery('distant satellites', 'Distant Satellites');
    const prefix = scoreUnifiedQuery('distant satellites', 'Distant Satellites (Live)');
    const tokens = scoreUnifiedQuery('satellites distant', 'Distant Satellites');
    const fuzzy = scoreUnifiedQuery('distant satelites', 'Distant Satellites');
    expect(exact).toBeGreaterThan(prefix);
    expect(prefix).toBeGreaterThan(tokens);
    expect(tokens).toBeGreaterThan(fuzzy);
  });
});
