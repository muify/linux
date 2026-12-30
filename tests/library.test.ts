import { describe, expect, it } from 'vitest';
import {
  albumIdFor,
  albumIdentityKey,
  artistIdFor,
  canonicalAlbumTitle,
  formatBitrate,
  formatBytes,
  formatDuration,
  formatLongDuration,
  formatSampleRate,
  getAlbums,
  getArtists,
  getGenres,
  getLibraryStats,
  getMixes,
  normalizeText,
  playlistCoverIds,
  playlistDurationMs,
  songCountLabel
} from '../src/shared/library';
import { makeLibrary, makePlaylist, makePlaylists, makeTrack, trackIdFor } from './helpers';

const t1 = makeTrack({ id: trackIdFor(1), title: 'Seeker', album: 'The Run', artist: 'Kai Engel', albumArtist: 'Kai Engel', genre: 'Ambient', trackNumber: 1, durationMs: 276872, coverId: 'aaaaaaaaaaaaaaaaaaaaaaaa.png', addedAt: 10 });
const t3 = makeTrack({ id: trackIdFor(2), title: 'Harbor', album: 'The Run', artist: 'Kai Engel', albumArtist: 'Kai Engel', genre: 'Ambient', trackNumber: 3, durationMs: 240039, coverId: 'aaaaaaaaaaaaaaaaaaaaaaaa.png', addedAt: 11 });
const t2 = makeTrack({ id: trackIdFor(3), title: 'One Fine Day', album: 'Audionautix: Acoustic', artist: 'Jason Shaw', albumArtist: 'Jason Shaw', genre: 'Acoustic', trackNumber: 1, year: 2011, durationMs: 103340, coverId: 'bbbbbbbbbbbbbbbbbbbbbbbb.png', addedAt: 12 });
const t4 = makeTrack({ id: trackIdFor(4), title: 'Lazy Day', album: 'Audionautix: Acoustic', artist: 'Jason Shaw', albumArtist: 'Jason Shaw', genre: 'Acoustic', trackNumber: 4, year: 2011, durationMs: 133904, coverId: null, addedAt: 13 });
// Deliberately insert out of track-number order.
const library = makeLibrary([t1, t3, t2, t4]);

describe('formatting helpers', () => {
  it('formats durations for tracks, totals and edge cases', () => {
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(95000)).toBe('1:35');
    expect(formatDuration(276872)).toBe('4:36');
    expect(formatDuration(3723000)).toBe('1:02:03');
    expect(formatDuration(-5)).toBe('0:00');
    expect(formatLongDuration(0)).toBe('0 min');
    expect(formatLongDuration(10000)).toBe('less than a minute');
    expect(formatLongDuration(21 * 60000)).toBe('21 min');
    expect(formatLongDuration(84 * 60000)).toBe('1 hr 24 min');
    expect(formatLongDuration(120 * 60000)).toBe('2 hr');
  });

  it('formats bytes, bitrates, sample rates and counts', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(4.2 * 1024 * 1024)).toBe('4.2 MB');
    expect(formatBytes(20 * 1024 * 1024)).toBe('20.0 MB');
    expect(formatBytes(150 * 1024 * 1024)).toBe('150 MB');
    expect(formatBitrate(320000)).toBe('320 kbps');
    expect(formatBitrate(null)).toBe('Unknown');
    expect(formatSampleRate(44100)).toBe('44.1 kHz');
    expect(formatSampleRate(48000)).toBe('48 kHz');
    expect(songCountLabel(1)).toBe('1 song');
    expect(songCountLabel(3)).toBe('3 songs');
  });

  it('normalizes accents and whitespace for search', () => {
    expect(normalizeText('  Café   SOL ')).toBe('cafe sol');
    expect(normalizeText('Kaï Engel')).toBe('kai engel');
  });
});

describe('library selectors', () => {
  it('groups albums in track order with summed durations and covers', () => {
    const albums = getAlbums(library);
    expect(albums.map((album) => album.title)).toEqual(['Audionautix: Acoustic', 'The Run']);
    const run = albums.find((album) => album.title === 'The Run')!;
    expect(run.trackIds).toEqual([t1.id, t3.id]);
    expect(run.durationMs).toBe(276872 + 240039);
    expect(run.coverId).toBe('aaaaaaaaaaaaaaaaaaaaaaaa.png');
    expect(run.year).toBe(2017);
    expect(run.addedAt).toBe(11);
    const acoustic = albums.find((album) => album.title === 'Audionautix: Acoustic')!;
    expect(acoustic.trackIds[0]).toBe(t2.id);
    expect(acoustic.id).toBe(albumIdFor('Jason Shaw', 'Audionautix: Acoustic'));
  });

  it('derives artists, their albums and cover art', () => {
    const artists = getArtists(library);
    expect(artists.map((artist) => artist.name)).toEqual(['Jason Shaw', 'Kai Engel']);
    const kai = artists.find((artist) => artist.name === 'Kai Engel')!;
    expect(kai.id).toBe(artistIdFor('Kai Engel'));
    expect(kai.trackIds).toEqual([t1.id, t3.id]);
    expect(kai.albumIds).toHaveLength(1);
    expect(kai.coverId).toBe('aaaaaaaaaaaaaaaaaaaaaaaa.png');
    expect(kai.durationMs).toBe(276872 + 240039);
  });

  it('counts genres, library stats and playlist metadata', () => {
    expect(getGenres(library)).toEqual([
      { name: 'Acoustic', count: 2 },
      { name: 'Ambient', count: 2 }
    ]);
    expect(getLibraryStats(library)).toMatchObject({ trackCount: 4, albumCount: 2, artistCount: 2 });
    const playlist = makePlaylist({ id: 'pl_test_1', name: 'Mix', trackIds: [t1.id, 't_missing000000000', t2.id, t3.id] });
    expect(playlistDurationMs(playlist.trackIds, library.tracks)).toBe(276872 + 103340 + 240039);
    expect(playlistCoverIds(playlist, library.tracks)).toEqual(['aaaaaaaaaaaaaaaaaaaaaaaa.png', 'bbbbbbbbbbbbbbbbbbbbbbbb.png']);
  });

  it('builds genre, liked and library mixes from the local library', () => {
    const mixes = getMixes(library, makePlaylists());
    expect(mixes.map((mix) => mix.title)).toEqual(['Acoustic Mix', 'Ambient Mix', 'Library Mix']);
    expect(mixes[1].trackIds).toEqual([t1.id, t3.id]);
    expect(mixes[1].coverIds).toEqual(['aaaaaaaaaaaaaaaaaaaaaaaa.png']);
    expect(mixes.find((mix) => mix.id === 'mix:library')!.trackIds.slice().sort()).toEqual([t1.id, t2.id, t3.id, t4.id].sort());

    const withLikes = getMixes(library, makePlaylists({ likedTrackIds: [t4.id, t2.id, t1.id] }));
    expect(withLikes.map((mix) => mix.title)).toEqual(['Acoustic Mix', 'Ambient Mix', 'Liked Songs Mix']);
    expect(withLikes[2].trackIds).toEqual([t4.id, t2.id, t1.id]);
    expect(withLikes[2].subtitle).toContain('3 songs');
    expect(getMixes(makeLibrary([]), makePlaylists())).toEqual([]);
  });

  it('folds neutral release decorations into one album release', () => {
    const plain = makeTrack({ id: trackIdFor(41), title: 'Geryeh Nakon', artist: 'Ebi', album: 'Atre To', albumArtist: 'Ebi', path: '' });
    const decorated = makeTrack({ id: trackIdFor(42), title: 'Mehmooni', artist: 'Ebi', album: 'Atre To - EP', albumArtist: 'Ebi', path: '' });
    const albums = getAlbums(makeLibrary([plain, decorated]));
    expect(albums).toHaveLength(1);
    expect(albums[0].title).toBe('Atre To');
    expect(albums[0].trackIds).toHaveLength(2);
    expect(canonicalAlbumTitle('Mage Fereshteh Ham Badeh - Single')).toBe('Mage Fereshteh Ham Badeh');
    expect(albumIdFor('Ebi', 'Atre To - EP')).toBe(albumIdFor('Ebi', 'Atre To'));
    expect(albumIdentityKey('Ebi', 'Atre To - EP')).toBe(albumIdentityKey('Ebi', 'Atre To'));
  });

  it('merges imported and archive spellings of the same artist and album', () => {
    const archive = makeTrack({
      id: trackIdFor(51),
      title: 'Geryeh Nakon',
      artist: 'علیرضا',
      album: 'آلبوم',
      albumArtist: 'علیرضا',
      path: '',
      source: 'cloud'
    });
    const imported = makeTrack({
      id: trackIdFor(52),
      title: 'Geryeh Nakon',
      artist: 'عليرضا',
      album: 'آلبوم - EP',
      albumArtist: 'عليرضا',
      path: '',
      source: 'spotify'
    });
    const lib = makeLibrary([archive, imported]);
    const albums = getAlbums(lib);
    expect(albums).toHaveLength(1);
    expect(albums[0].trackIds).toHaveLength(2);
    const artists = getArtists(lib, albums);
    expect(artists).toHaveLength(1);
    expect(artists[0].trackIds).toHaveLength(2);
  });

  it('folds translated album subtitles but keeps distinct version subtitles', () => {
    expect(canonicalAlbumTitle('Bazam Bekhand ( بازم بخند ) - Single')).toBe('Bazam Bekhand');
    expect(canonicalAlbumTitle('Addicted (ਆਦੀ)')).toBe('Addicted');
    expect(canonicalAlbumTitle('Девочка сказка (Cover)')).toBe('Девочка сказка (Cover)');
    expect(canonicalAlbumTitle('Song (Live)')).toBe('Song (Live)');
  });
});
