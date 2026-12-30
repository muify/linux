import { describe, expect, it } from 'vitest';
import { searchLibrary, searchTotal } from '../src/shared/search';
import { makeLibrary, makePlaylist, makePlaylists, makeTrack, trackIdFor } from './helpers';

const t1 = makeTrack({ id: trackIdFor(1), title: 'Seeker', artist: 'Kai Engel', album: 'The Run', albumArtist: 'Kai Engel', genre: 'Ambient', trackNumber: 1 });
const t2 = makeTrack({ id: trackIdFor(2), title: 'Harbor', artist: 'Kai Engel', album: 'The Run', albumArtist: 'Kai Engel', genre: 'Ambient', trackNumber: 3 });
const t3 = makeTrack({ id: trackIdFor(3), title: 'Café Lights', artist: 'Jason Shaw', album: 'Audionautix: Acoustic', albumArtist: 'Jason Shaw', genre: 'Acoustic', trackNumber: 1 });
const t4 = makeTrack({ id: trackIdFor(4), title: 'Lazy Day', artist: 'Jason Shaw', album: 'Audionautix: Acoustic', albumArtist: 'Jason Shaw', genre: 'Acoustic', trackNumber: 4 });
const library = makeLibrary([t1, t2, t3, t4]);
const playlists = makePlaylists({
  likedTrackIds: [t1.id, t3.id],
  playlists: [
    makePlaylist({ id: 'pl_late_night', name: 'Late Night Focus', description: 'Slow ambient instrumentals for deep work', trackIds: [t1.id, t2.id] }),
    makePlaylist({ id: 'pl_summer', name: 'Summer Drive', description: 'Acoustic guitar for the road', trackIds: [t3.id, t4.id] })
  ]
});

describe('searchLibrary', () => {
  it('returns empty results for a blank query', () => {
    const result = searchLibrary(library, playlists, '   ');
    expect(result.songs).toEqual([]);
    expect(result.albums).toEqual([]);
    expect(result.artists).toEqual([]);
    expect(result.playlists).toEqual([]);
    expect(result.top).toBeNull();
  });

  it('finds songs by title and makes an exact title the top result', () => {
    const result = searchLibrary(library, playlists, 'Seeker');
    expect(result.songs.map((track) => track.title)).toEqual(['Seeker']);
    expect(result.top).toMatchObject({ type: 'track' });
  });

  it('prefers the artist as top result when searching an artist name', () => {
    const result = searchLibrary(library, playlists, 'kai engel');
    expect(result.artists.map((artist) => artist.name)).toEqual(['Kai Engel']);
    expect(result.top).toEqual({ type: 'artist', artist: expect.objectContaining({ name: 'Kai Engel' }) });
    expect(result.songs.map((track) => track.title).sort()).toEqual(['Harbor', 'Seeker']);
  });

  it('returns albums and their songs for an album query', () => {
    const result = searchLibrary(library, playlists, 'the run');
    expect(result.albums.map((album) => album.title)).toEqual(['The Run']);
    expect(result.songs.map((track) => track.title).sort()).toEqual(['Harbor', 'Seeker']);
    expect(result.top).toMatchObject({ type: 'album' });
  });

  it('finds playlists by name and description', () => {
    expect(searchLibrary(library, playlists, 'late night').playlists.map((p) => p.name)).toEqual(['Late Night Focus']);
    expect(searchLibrary(library, playlists, 'guitar').playlists.map((p) => p.name)).toEqual(['Summer Drive']);
    expect(searchLibrary(library, playlists, 'late night').top).toMatchObject({ type: 'playlist' });
  });

  it('matches across multiple tokens in any order', () => {
    const result = searchLibrary(library, playlists, 'shaw lazy');
    expect(result.songs.map((track) => track.title)).toEqual(['Lazy Day']);
  });

  it('is case- and accent-insensitive', () => {
    const result = searchLibrary(library, playlists, 'cafe');
    expect(result.songs.map((track) => track.title)).toEqual(['Café Lights']);
    expect(searchLibrary(library, playlists, 'CAFÉ').songs).toHaveLength(1);
  });

  it('searches genres for songs and albums', () => {
    const result = searchLibrary(library, playlists, 'acoustic');
    expect(result.songs.map((track) => track.title).sort()).toEqual(['Café Lights', 'Lazy Day']);
    expect(result.albums.map((album) => album.title)).toEqual(['Audionautix: Acoustic']);
    expect(result.artists.map((artist) => artist.name)).toEqual(['Jason Shaw']);
  });

  it('returns no matches for unrelated queries', () => {
    const result = searchLibrary(library, playlists, 'zzzz-nothing');
    expect(searchTotal(result)).toBe(0);
    expect(result.top).toBeNull();
  });

  it('refreshes its cached index when the library or playlists change', () => {
    const refreshedLibrary = makeLibrary([
      ...library.tracks ? Object.values(library.tracks) : [],
      makeTrack({ id: trackIdFor(5), title: 'New Horizon', artist: 'Fresh Artist', album: 'New Album', albumArtist: 'Fresh Artist' })
    ]);
    expect(searchLibrary(refreshedLibrary, playlists, 'horizon').songs.map((track) => track.title)).toEqual(['New Horizon']);
    const refreshedPlaylists = makePlaylists({
      ...playlists,
      playlists: [...playlists.playlists, makePlaylist({ id: 'pl_new', name: 'New Mix', description: '', trackIds: [] })]
    });
    expect(searchLibrary(library, refreshedPlaylists, 'new mix').playlists.map((playlist) => playlist.name)).toEqual(['New Mix']);
  });

  it('respects the per-section limit', () => {
    const result = searchLibrary(library, playlists, 'kai engel', { limitPerSection: 1 });
    expect(result.songs).toHaveLength(1);
    expect(result.artists).toHaveLength(1);
  });

  it('finds imported tracks across spelling variants in the library search', () => {
    const imported = makeTrack({
      id: trackIdFor(61),
      title: 'Geryeh Nakon',
      artist: 'عليرضا',
      album: 'آلبوم',
      albumArtist: 'عليرضا',
      path: '',
      source: 'spotify'
    });
    const customLibrary = makeLibrary([imported]);
    const result = searchLibrary(customLibrary, makePlaylists(), 'علیرضا');
    expect(result.songs.map((track) => track.id)).toEqual([imported.id]);
    expect(result.artists).toHaveLength(1);
    expect(result.artists[0].name).toBe('عليرضا');
  });
});
