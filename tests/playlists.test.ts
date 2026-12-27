import { describe, expect, it } from 'vitest';
import {
  addTracksToPlaylist,
  createPlaylist,
  deletePlaylist,
  isTrackLiked,
  movePlaylistTrack,
  nextPlaylistName,
  removeTrackFromPlaylist,
  setTrackLiked,
  toggleLikedTrack,
  updatePlaylistDetails,
  validatePlaylistFields
} from '../src/shared/playlists';
import type { PlaylistsData } from '../src/shared/types';
import { trackIdFor } from './helpers';

const a = trackIdFor(1);
const b = trackIdFor(2);
const c = trackIdFor(3);

function base() {
  return createPlaylist(
    { version: 1, likedTrackIds: [a], likedUpdatedAt: 5, playlists: [] },
    { id: 'pl_road_trip', name: '  Road   Trip  ', description: '  Songs for the highway  ', trackIds: [a, b, a], now: 100 }
  ).data;
}

describe('playlist validation + creation', () => {
  it('normalizes names and descriptions and removes duplicate tracks', () => {
    const data = base();
    expect(data.playlists).toHaveLength(1);
    const playlist = data.playlists[0];
    expect(playlist.name).toBe('Road Trip');
    expect(playlist.description).toBe('Songs for the highway');
    expect(playlist.trackIds).toEqual([a, b]);
    expect(playlist.createdAt).toBe(100);
    expect(playlist.updatedAt).toBe(100);
  });

  it('reports validation errors for empty or overlong fields and bad ids', () => {
    expect(validatePlaylistFields('   ').error).toMatch(/name/i);
    expect(validatePlaylistFields('x'.repeat(101)).error).toMatch(/100/);
    expect(validatePlaylistFields('ok', 'y'.repeat(301)).error).toMatch(/300/);
    expect(validatePlaylistFields('  Chill  Mix ', ' note ')).toMatchObject({ name: 'Chill Mix', description: 'note', error: null });
    expect(() => createPlaylist(base(), { id: 'bad id!', name: 'Nope' })).toThrow(/Invalid playlist id/);
    expect(() => createPlaylist(base(), { id: 'pl_road_trip', name: 'Duplicate' })).toThrow(/already exists/);
    expect(() => createPlaylist(base(), { id: 'pl_valid_id', name: '   ' })).toThrow(/name/i);
  });

  it('suggests the next unused playlist name', () => {
    expect(nextPlaylistName({ version: 1, likedTrackIds: [], likedUpdatedAt: 0, playlists: [] })).toBe('My Playlist');
    const data = base();
    expect(nextPlaylistName(data)).toBe('My Playlist');
  });
});

describe('playlist mutations', () => {
  it('updates details without mutating the original object', () => {
    const data = base();
    const updated = updatePlaylistDetails(data, 'pl_road_trip', { name: 'Night Drive', description: 'After dark' }, 200);
    expect(updated).not.toBe(data);
    expect(data.playlists[0].name).toBe('Road Trip');
    expect(updated.playlists[0]).toMatchObject({ name: 'Night Drive', description: 'After dark', updatedAt: 200 });
    expect(updatePlaylistDetails(updated, 'pl_road_trip', { name: 'Night Drive', description: 'After dark' })).toBe(updated);
    expect(updatePlaylistDetails(updated, 'pl_missing', { name: 'x' })).toBe(updated);
    expect(() => updatePlaylistDetails(updated, 'pl_road_trip', { name: '' })).toThrow(/name/i);
  });

  it('adds tracks once, ignores duplicates and reports unchanged data', () => {
    const data = base();
    const added = addTracksToPlaylist(data, 'pl_road_trip', [b, c, c, a], 300);
    expect(added.playlists[0].trackIds).toEqual([a, b, c]);
    expect(added.playlists[0].updatedAt).toBe(300);
    expect(addTracksToPlaylist(added, 'pl_road_trip', [a, c])).toBe(added);
    expect(addTracksToPlaylist(added, 'pl_unknown', [c])).toBe(added);
  });

  it('removes a track and ignores unknown playlists or tracks', () => {
    const data = base();
    const removed = removeTrackFromPlaylist(data, 'pl_road_trip', b, 400);
    expect(removed.playlists[0].trackIds).toEqual([a]);
    expect(removeTrackFromPlaylist(removed, 'pl_road_trip', b)).toBe(removed);
    expect(removeTrackFromPlaylist(removed, 'pl_nope', a)).toBe(removed);
  });

  it('reorders tracks inside a playlist and validates indexes', () => {
    let data = base();
    data = addTracksToPlaylist(data, 'pl_road_trip', [c]);
    const moved = movePlaylistTrack(data, 'pl_road_trip', 2, 0, 500);
    expect(moved.playlists[0].trackIds).toEqual([c, a, b]);
    expect(movePlaylistTrack(moved, 'pl_road_trip', 0, 0)).toBe(moved);
    expect(movePlaylistTrack(moved, 'pl_road_trip', -1, 1)).toBe(moved);
    expect(movePlaylistTrack(moved, 'pl_road_trip', 0, 9)).toBe(moved);
  });

  it('deletes playlists', () => {
    const data = base();
    expect(deletePlaylist(data, 'pl_road_trip').playlists).toEqual([]);
    expect(deletePlaylist(data, 'pl_missing')).toBe(data);
  });
});

describe('Liked Songs', () => {
  it('toggles likes newest-first and removes them again', () => {
    let data: PlaylistsData = { version: 1, likedTrackIds: [a], likedUpdatedAt: 1, playlists: [] };
    data = toggleLikedTrack(data, b, 10);
    expect(data.likedTrackIds).toEqual([b, a]);
    expect(data.likedUpdatedAt).toBe(10);
    expect(isTrackLiked(data, b)).toBe(true);
    data = toggleLikedTrack(data, b, 20);
    expect(data.likedTrackIds).toEqual([a]);
    expect(isTrackLiked(data, b)).toBe(false);
    expect(toggleLikedTrack(data, '')).toBe(data);
  });

  it('setTrackLiked is idempotent and toggleLikedTrack is pure', () => {
    const data: PlaylistsData = { version: 1, likedTrackIds: [a], likedUpdatedAt: 1, playlists: [] };
    expect(setTrackLiked(data, a, true)).toBe(data);
    const liked = setTrackLiked(data, c, true, 42);
    expect(liked.likedTrackIds).toEqual([c, a]);
    expect(data.likedTrackIds).toEqual([a]);
  });
});
