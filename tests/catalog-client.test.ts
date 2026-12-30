import { describe, expect, it } from 'vitest';
import { OpenCatalogClient } from '../src/main/catalog-client';
import { parseLrc } from '../src/shared/lyrics';
import { coverIdForUrl } from '../src/shared/covers';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('parseLrc', () => {
  it('parses timestamps, multiple stamps per line, metadata tags and blank instrumental lines', () => {
    const lines = parseLrc(
      '[ar:Artist]\n[ti:Title]\n[00:01.50]First line\n[00:05.00][01:02.25]Second line\n[00:10.00]\n[00:12.5]Last'
    );
    expect(lines).toEqual([
      { timeMs: 1500, text: 'First line' },
      { timeMs: 5000, text: 'Second line' },
      { timeMs: 10000, text: '♪' },
      { timeMs: 12500, text: 'Last' },
      { timeMs: 62250, text: 'Second line' }
    ]);
  });
});

describe('OpenCatalogClient', () => {
  it('merges and dedupes remote catalog search results', async () => {
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.hostname === 'itunes.apple.com') {
        if (url.searchParams.get('entity') === 'album') {
          return jsonResponse({
            results: [
              { wrapperType: 'collection', collectionType: 'Album', collectionId: 11, collectionName: 'Eternity', artistName: 'Anathema', releaseDate: '1996-11-11T08:00:00Z', trackCount: 12, artworkUrl100: 'https://img.example/100x100bb.jpg', primaryGenreName: 'Metal', collectionViewUrl: 'https://music.apple.com/album/11' }
            ]
          });
        }
        if (url.searchParams.get('entity') === 'musicArtist') {
          return jsonResponse({ results: [{ wrapperType: 'artist', artistId: 22, artistName: 'Anathema', primaryGenreName: 'Metal', artistLinkUrl: 'https://music.apple.com/artist/22' }] });
        }
        return jsonResponse({
          results: [
            { wrapperType: 'track', kind: 'song', trackId: 33, trackName: 'The Beloved', artistName: 'Anathema', collectionName: 'Eternity', collectionId: 11, trackNumber: 3, discNumber: 1, trackTimeMillis: 300000, artworkUrl100: 'https://img.example/100x100bb.jpg', releaseDate: '1996-11-11T08:00:00Z', primaryGenreName: 'Metal', isrc: 'GBAAA0400123', trackViewUrl: 'https://music.apple.com/song/33' }
          ]
        });
      }
      if (url.hostname === 'api.deezer.com') {
        if (url.pathname.startsWith('/search/album')) {
          return jsonResponse({ data: [{ id: 44, title: 'Eternity', artist: { name: 'Anathema' }, cover_big: 'https://img.example/dz.jpg' }] });
        }
        if (url.pathname.startsWith('/search/artist')) {
          return jsonResponse({ data: [{ id: 55, name: 'Anathema', picture_xl: 'https://img.example/artist.jpg', link: 'https://www.deezer.com/artist/55' }] });
        }
        return jsonResponse({
          data: [
            { id: 66, title: 'The Beloved', duration: 300, artist: { name: 'Anathema' }, album: { id: 44, title: 'Eternity', cover_big: 'https://img.example/dz.jpg' }, isrc: 'GBAAA0400123', track_position: 3, disk_number: 1 }
          ]
        });
      }
      if (url.hostname === 'musicbrainz.org') {
        if (url.pathname.includes('/release-group')) {
          return jsonResponse({ 'release-groups': [{ id: 'rg-1', title: 'Eternity', 'first-release-date': '1996-11-11', 'primary-type': 'Album', 'artist-credit': [{ name: 'Anathema' }] }] });
        }
        if (url.pathname.includes('/artist')) {
          return jsonResponse({ artists: [{ id: 'mb-artist-1', name: 'Anathema', country: 'GB', score: 100 }] });
        }
        return jsonResponse({ recordings: [{ id: 'rec-1', title: 'The Beloved', length: 300000, score: 100, 'artist-credit': [{ name: 'Anathema' }], releases: [{ title: 'Eternity', date: '1996-11-11' }] }] });
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;
    const client = new OpenCatalogClient({ fetchImpl: fakeFetch, musicBrainzMinIntervalMs: 0 });
    const result = await client.search('anathema');
    expect(result.albums.filter((album) => album.title === 'Eternity')).toHaveLength(1);
    expect(result.albums[0]).toMatchObject({ title: 'Eternity', artistName: 'Anathema', year: 1996 });
    expect(result.artists.filter((artist) => artist.name === 'Anathema')).toHaveLength(1);
    expect(result.artists[0]).toMatchObject({ name: 'Anathema', mbid: 'mb-artist-1' });
    expect(result.artists[0].imageUrl).toContain('artist.jpg');
    expect(result.tracks.filter((hit) => hit.track.title === 'The Beloved')).toHaveLength(1);
    expect(result.tracks[0]).toMatchObject({
      albumTitle: 'Eternity',
      albumArtist: 'Anathema',
      year: 1996,
      track: { durationMs: 300000, trackNumber: 3, isrc: 'GBAAA0400123' }
    });
  });

  it('fetches an iTunes album tracklist with artwork, label and ordered tracks', async () => {
    const urls: string[] = [];
    const fakeFetch = (async (input: string | URL | Request) => {
      const href = String(input);
      urls.push(href);
      const url = new URL(href);
      if (url.pathname === '/search') {
        return jsonResponse({
          results: [{ wrapperType: 'collection', collectionType: 'Album', collectionId: 111, collectionName: 'Eternity', artistName: 'Anathema', releaseDate: '1996-11-11T08:00:00Z', trackCount: 2, artworkUrl100: 'https://img.example/100x100bb.jpg', primaryGenreName: 'Metal', collectionViewUrl: 'https://music.apple.com/album/111', copyright: '℗ 1996 Peaceville Records' }]
        });
      }
      if (url.pathname === '/lookup') {
        return jsonResponse({
          results: [
            { wrapperType: 'collection', collectionType: 'Album', collectionId: 111, collectionName: 'Eternity', artistName: 'Anathema', releaseDate: '1996-11-11T08:00:00Z', trackCount: 2, artworkUrl100: 'https://img.example/100x100bb.jpg', primaryGenreName: 'Metal', collectionViewUrl: 'https://music.apple.com/album/111', copyright: '℗ 1996 Peaceville Records' },
            { wrapperType: 'track', kind: 'song', trackId: 2, trackName: 'Angelica', artistName: 'Anathema', collectionName: 'Eternity', collectionId: 111, trackNumber: 2, discNumber: 1, trackTimeMillis: 200000, isrc: 'GBAAA0400123', trackExplicitness: 'notExplicit', trackViewUrl: 'https://music.apple.com/song/2' },
            { wrapperType: 'track', kind: 'song', trackId: 1, trackName: 'Sentient', artistName: 'Anathema', collectionName: 'Eternity', collectionId: 111, trackNumber: 1, discNumber: 1, trackTimeMillis: 100000, trackExplicitness: 'explicit' }
          ]
        });
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;
    const client = new OpenCatalogClient({ fetchImpl: fakeFetch, musicBrainzMinIntervalMs: 0 });
    const album = await client.fetchAlbumTracklist({ title: 'Eternity', artist: 'Anathema', year: 1996 });
    expect(album).toBeTruthy();
    expect(album).toMatchObject({
      providerId: 'itunes',
      providerItemId: '111',
      title: 'Eternity',
      artistName: 'Anathema',
      year: 1996,
      releaseDate: '1996-11-11',
      albumType: 'album',
      coverUrl: 'https://img.example/600x600bb.jpg',
      label: 'Peaceville Records',
      genres: ['Metal'],
      externalIds: { itunes: '111' },
      sources: ['itunes']
    });
    expect(album!.tracks.map((track) => track.title)).toEqual(['Sentient', 'Angelica']);
    expect(album!.tracks[0]).toMatchObject({ durationMs: 100000, trackNumber: 1, discNumber: 1, explicit: true });
    expect(album!.tracks[1]).toMatchObject({ isrc: 'GBAAA0400123', explicit: false });
    expect(urls.some((href) => href.includes('/lookup?id=111'))).toBe(true);
  });

  it('falls back to Deezer when iTunes has no matching album', async () => {
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.hostname === 'itunes.apple.com') return jsonResponse({ results: [] });
      if (url.pathname.startsWith('/search/album')) {
        return jsonResponse({ data: [{ id: 777, title: 'Eternity', artist: { name: 'Anathema' }, cover_big: 'https://img.example/dz-cover.jpg', nb_tracks: 2 }] });
      }
      if (url.pathname === '/album/777') {
        return jsonResponse({
          id: 777,
          title: 'Eternity',
          artist: { name: 'Anathema' },
          release_date: '1996-11-11',
          cover_xl: 'https://img.example/dz-cover-xl.jpg',
          label: 'Peaceville',
          genres: { data: [{ name: 'Doom Metal' }] },
          tracks: {
            data: [
              { id: 1, title: 'Sentient', duration: 100, track_position: 1, disk_number: 1, artist: { name: 'Anathema' }, explicit_lyrics: false },
              { id: 2, title: 'Angelica', duration: 200, track_position: 2, disk_number: 1, artist: { name: 'Anathema' }, explicit_lyrics: false, isrc: 'GBAAA0400123' }
            ]
          }
        });
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;
    const client = new OpenCatalogClient({ fetchImpl: fakeFetch, musicBrainzMinIntervalMs: 0 });
    const album = await client.fetchAlbumTracklist({ title: 'Eternity', artist: 'Anathema' });
    expect(album).toMatchObject({
      providerId: 'deezer',
      providerItemId: '777',
      coverUrl: 'https://img.example/dz-cover-xl.jpg',
      label: 'Peaceville',
      genres: ['Doom Metal'],
      externalIds: { deezer: '777' }
    });
    expect(album!.tracks).toHaveLength(2);
    expect(album!.tracks[1]).toMatchObject({ durationMs: 200000, isrc: 'GBAAA0400123', trackNumber: 2 });
  });

  it('enriches track metadata from catalog matches', async () => {
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.hostname === 'itunes.apple.com') {
        return jsonResponse({
          results: [
            { wrapperType: 'track', kind: 'song', trackId: 1, trackName: 'The Beloved', artistName: 'Anathema', collectionName: 'Eternity', collectionId: 11, trackNumber: 3, discNumber: 1, trackTimeMillis: 300000, artworkUrl100: 'https://img.example/100x100bb.jpg', releaseDate: '1996-11-11T08:00:00Z', primaryGenreName: 'Metal', isrc: 'GBAAA0400123', trackViewUrl: 'https://music.apple.com/song/1', trackExplicitness: 'explicit' },
            { wrapperType: 'track', kind: 'song', trackId: 2, trackName: 'Unrelated Song', artistName: 'Different Band', collectionName: 'Other', trackTimeMillis: 300000 }
          ]
        });
      }
      if (url.hostname === 'api.deezer.com') {
        return jsonResponse({ data: [{ id: 5, title: 'The Beloved', duration: 300, artist: { name: 'Anathema' }, album: { title: 'Eternity', cover_big: 'https://img.example/dz.jpg' }, isrc: 'GBAAA0400123' }] });
      }
      if (url.hostname === 'musicbrainz.org') {
        return jsonResponse({ recordings: [{ id: 'rec-1', title: 'The Beloved', length: 300000, score: 100, 'artist-credit': [{ name: 'Anathema' }] }] });
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;
    const client = new OpenCatalogClient({ fetchImpl: fakeFetch, musicBrainzMinIntervalMs: 0 });
    const enrichment = await client.enrichTrack({ title: 'The Beloved', artist: 'Anathema', album: 'Eternity', durationMs: 299000 });
    expect(enrichment).toMatchObject({
      durationMs: 300000,
      trackNumber: 3,
      discNumber: 1,
      year: 1996,
      isrc: 'GBAAA0400123',
      mbid: 'rec-1',
      genres: ['Metal'],
      coverUrl: 'https://img.example/600x600bb.jpg',
      explicit: true
    });
    expect(enrichment?.sources).toEqual(expect.arrayContaining(['itunes', 'deezer', 'musicbrainz']));
    expect(enrichment?.confidence).toBeGreaterThan(0.5);
  });

  it('enriches artist profiles from Wikipedia, MusicBrainz and Deezer', async () => {
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.hostname === 'en.wikipedia.org') {
        if (url.pathname === '/w/api.php') {
          return jsonResponse({ query: { search: [{ title: 'Anathema (band)' }] } });
        }
        if (url.pathname.startsWith('/api/rest_v1/page/summary/')) {
          return jsonResponse({
            extract: 'Anathema were an English rock band formed in Liverpool in 1990. They released eleven studio albums.',
            description: 'English rock band',
            thumbnail: { source: 'https://img.example/wiki-thumb.jpg' },
            content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Anathema_(band)' } }
          });
        }
      }
      if (url.hostname === 'musicbrainz.org') {
        if (url.pathname.includes('/release-group')) {
          return jsonResponse({
            'release-groups': [
              { id: 'rg-1', title: 'Eternity', 'first-release-date': '1996-11-11', 'primary-type': 'Album', 'secondary-types': [] },
              { id: 'rg-2', title: 'Alternative 4', 'first-release-date': '1998-06-22', 'primary-type': 'Album', 'secondary-types': [] }
            ]
          });
        }
        if (url.pathname.includes('/artist')) {
          return jsonResponse({
            artists: [{ id: 'mb-artist-1', name: 'Anathema', country: 'GB', score: 100, area: { name: 'Liverpool' }, 'life-span': { begin: '1990' }, tags: [{ name: 'doom metal' }], genres: [{ name: 'Doom Metal' }] }]
          });
        }
      }
      if (url.hostname === 'api.deezer.com') {
        return jsonResponse({ data: [{ id: 55, name: 'Anathema', picture_xl: 'https://img.example/deezer-artist.jpg', link: 'https://www.deezer.com/artist/55' }] });
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;
    const client = new OpenCatalogClient({ fetchImpl: fakeFetch, musicBrainzMinIntervalMs: 0 });
    const profile = await client.enrichArtist({ artistId: 'artist:anathema', name: 'Anathema' });
    expect(profile).toMatchObject({
      artistId: 'artist:anathema',
      mbid: 'mb-artist-1',
      bio: expect.stringContaining('English rock band'),
      shortBio: expect.stringContaining('Anathema'),
      sourceUrls: { wikipedia: 'https://en.wikipedia.org/wiki/Anathema_(band)' }
    });
    expect(profile!.imageUrl).toBeTruthy();
    expect(profile!.genres).toEqual(expect.arrayContaining(['Doom Metal']));
    expect(profile!.discography.map((release) => release.title)).toEqual(expect.arrayContaining(['Eternity', 'Alternative 4']));
    expect(profile!.discography.find((release) => release.title === 'Eternity')).toMatchObject({
      year: 1996,
      albumType: 'Album',
      mbid: 'rg-1',
      coverUrl: expect.stringContaining('coverartarchive.org')
    });
    expect(profile!.sources).toEqual(expect.arrayContaining(['wikipedia', 'musicbrainz']));
  });

  it('normalizes iTunes release dates and rejects unrelated Wikipedia artist matches', async () => {
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.hostname === 'itunes.apple.com') {
        if (url.pathname === '/search') {
          if (url.searchParams.get('entity') === 'album') {
            return jsonResponse({
              results: [
                {
                  wrapperType: 'collection',
                  collectionType: 'Album',
                  collectionId: 501,
                  collectionName: 'The Cairns - EP',
                  artistName: 'Our Last Hope Lost Hope',
                  releaseDate: '2022-02-22T08:00:00Z',
                  artworkUrl100: 'https://img.example/100x100bb.jpg'
                }
              ]
            });
          }
          return jsonResponse({
            results: [
              {
                wrapperType: 'track',
                kind: 'song',
                trackId: 1,
                trackName: 'The Cairns 1: Broken Monoliths',
                artistName: 'Our Last Hope Lost Hope',
                collectionName: 'The Cairns - EP',
                collectionId: 501,
                trackNumber: 1,
                discNumber: 1,
                trackTimeMillis: 347000,
                releaseDate: '2022-02-22T08:00:00Z'
              }
            ]
          });
        }
        if (url.pathname === '/lookup') {
          return jsonResponse({
            results: [
              {
                wrapperType: 'collection',
                collectionType: 'Album',
                collectionId: 501,
                collectionName: 'The Cairns - EP',
                artistName: 'Our Last Hope Lost Hope',
                releaseDate: '2022-02-22T08:00:00Z',
                artworkUrl100: 'https://img.example/100x100bb.jpg'
              },
              {
                wrapperType: 'track',
                kind: 'song',
                trackId: 1,
                trackName: 'The Cairns 1: Broken Monoliths',
                artistName: 'Our Last Hope Lost Hope',
                collectionName: 'The Cairns - EP',
                collectionId: 501,
                trackNumber: 1,
                discNumber: 1,
                trackTimeMillis: 347000,
                releaseDate: '2022-02-22T08:00:00Z'
              }
            ]
          });
        }
        return jsonResponse({ results: [] });
      }
      if (url.hostname === 'en.wikipedia.org') {
        if (url.pathname === '/w/api.php') {
          return jsonResponse({ query: { search: [{ title: 'For King & Country (band)' }, { title: 'Low (band)' }] } });
        }
        throw new Error('unrelated Wikipedia pages must not be fetched');
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;
    const client = new OpenCatalogClient({ fetchImpl: fakeFetch, musicBrainzMinIntervalMs: 0 });
    const album = await client.fetchAlbumTracklist({ title: 'The Cairns', artist: 'Our Last Hope Lost Hope', year: 2022 });
    expect(album?.releaseDate).toBe('2022-02-22');
    const enrichment = await client.enrichTrack({
      title: 'The Cairns 1: Broken Monoliths',
      artist: 'Our Last Hope Lost Hope',
      album: 'The Cairns',
      durationMs: 347000
    });
    expect(enrichment?.releaseDate).toBe('2022-02-22');
    expect(await client.enrichArtist({ name: 'Our Last Hope Lost Hope' })).toBeNull();
  });

  it('fetches and ranks LRCLIB lyrics by duration, with synced lines and plain fallback', async () => {
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      expect(url.hostname).toBe('lrclib.net');
      expect(url.pathname).toBe('/api/search');
      expect(url.searchParams.get('track_name')).toBe('The Beloved');
      expect(url.searchParams.get('artist_name')).toBe('Anathema');
      return jsonResponse([
        { id: 1, duration: 500, syncedLyrics: '[00:01.00]Wrong', plainLyrics: 'Wrong' },
        { id: 2, duration: 300, syncedLyrics: '[00:01.00]Right line\n[00:02.00]Second', plainLyrics: 'Right line\nSecond' },
        { id: 3, duration: 302, syncedLyrics: null, plainLyrics: 'Plain version' }
      ]);
    }) as typeof fetch;
    const client = new OpenCatalogClient({ fetchImpl: fakeFetch, musicBrainzMinIntervalMs: 0 });
    const lyrics = await client.fetchLyrics({ title: 'The Beloved', artist: 'Anathema', album: 'Eternity', durationMs: 300000 });
    expect(lyrics).toEqual({
      synced: [
        { timeMs: 1000, text: 'Right line' },
        { timeMs: 2000, text: 'Second' }
      ],
      plain: 'Right line\nSecond',
      instrumental: false
    });
    const instrumentalFetch = (async () =>
      jsonResponse([{ id: 4, duration: 300, syncedLyrics: null, plainLyrics: null, instrumental: true }])) as typeof fetch;
    const instrumental = await new OpenCatalogClient({ fetchImpl: instrumentalFetch, musicBrainzMinIntervalMs: 0 }).fetchLyrics({
      title: 'The Beloved',
      artist: 'Anathema',
      album: 'Eternity',
      durationMs: 300000
    });
    expect(instrumental?.instrumental).toBe(true);
    const emptyFetch = (async () => jsonResponse([])) as typeof fetch;
    expect(
      await new OpenCatalogClient({ fetchImpl: emptyFetch, musicBrainzMinIntervalMs: 0 }).fetchLyrics({
        title: 'None',
        artist: 'Nobody',
        album: '',
        durationMs: 0
      })
    ).toBeNull();
  });

  it('returns null on provider failures instead of throwing', async () => {
    const failing = (async () => {
      throw new TypeError('network down');
    }) as typeof fetch;
    const client = new OpenCatalogClient({ fetchImpl: failing, musicBrainzMinIntervalMs: 0 });
    expect(await client.fetchAlbumTracklist({ title: 'X', artist: 'Y' })).toBeNull();
    expect(await client.enrichTrack({ title: 'X', artist: 'Y', album: '', durationMs: 0 })).toBeNull();
    expect(await client.enrichArtist({ name: 'Nobody' })).toBeNull();
    expect(await client.fetchLyrics({ title: 'X', artist: 'Y', album: '', durationMs: 0 })).toBeNull();
    expect(await client.search('nothing')).toEqual({ albums: [], artists: [], tracks: [] });
    expect(coverIdForUrl('https://img.example/600x600bb.jpg')).toBeTruthy();
  });
});
