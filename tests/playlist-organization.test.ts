import { describe, expect, it } from 'vitest';
import {
  MAX_PINNED_PLAYLISTS,
  setPlaylistPinned,
  sortPlaylistTracks
} from '../src/shared/playlists';
import { sanitizePlaylistsForSave } from '../src/main/validation';
import { makeLibrary, makePlaylist, makePlaylists, makeTrack, trackIdFor } from './helpers';

describe('playlist organization', () => {
  it('pins and unpins playlists with a four-pin cap', () => {
    const playlists = makePlaylists({
      playlists: [1, 2, 3, 4, 5].map((n) => makePlaylist({ id: `pl_pin_test_${n}`, name: `P${n}` }))
    });
    let data = setPlaylistPinned(playlists, 'pl_pin_test_1', true, 100);
    data = setPlaylistPinned(data, 'pl_pin_test_2', true, 101);
    data = setPlaylistPinned(data, 'pl_pin_test_3', true, 102);
    data = setPlaylistPinned(data, 'pl_pin_test_4', true, 103);
    expect(data.playlists.find((p) => p.id === 'pl_pin_test_1')?.pinned).toBe(true);
    expect(() => setPlaylistPinned(data, 'pl_pin_test_5', true, 104)).toThrow(/4/);
    expect(setPlaylistPinned(data, 'pl_missing', true, 105)).toBe(data);
    expect(setPlaylistPinned(data, 'pl_pin_test_1', true, 106)).toBe(data);
    const unpinned = setPlaylistPinned(data, 'pl_pin_test_1', false, 107);
    expect(unpinned.playlists.find((p) => p.id === 'pl_pin_test_1')?.pinned).toBeFalsy();
    expect(MAX_PINNED_PLAYLISTS).toBe(4);
  });

  it('sorts playlist tracks by title, artist, album, duration or date added', () => {
    const a = makeTrack({ id: trackIdFor(1), title: 'Zebra', artist: 'Alpha', album: 'First', durationMs: 300, addedAt: 5 });
    const b = makeTrack({ id: trackIdFor(2), title: 'Apple', artist: 'Zulu', album: 'Third', durationMs: 100, addedAt: 2 });
    const c = makeTrack({ id: trackIdFor(3), title: 'Mango', artist: 'Beta', album: 'Second', durationMs: 200, addedAt: 9 });
    const library = makeLibrary([a, b, c]);
    const data = makePlaylists({
      playlists: [makePlaylist({ id: 'pl_sort_me', name: 'Sort', trackIds: [a.id, b.id, c.id, 't_missing000000000'] })]
    });
    const byTitle = sortPlaylistTracks(data, 'pl_sort_me', 'title', library.tracks, 100);
    expect(byTitle.playlists[0].trackIds).toEqual([b.id, c.id, a.id, 't_missing000000000']);
    expect(byTitle.playlists[0].updatedAt).toBe(100);
    expect(sortPlaylistTracks(data, 'pl_sort_me', 'artist', library.tracks, 100).playlists[0].trackIds).toEqual([a.id, c.id, b.id, 't_missing000000000']);
    expect(sortPlaylistTracks(data, 'pl_sort_me', 'album', library.tracks, 100).playlists[0].trackIds).toEqual([a.id, c.id, b.id, 't_missing000000000']);
    expect(sortPlaylistTracks(data, 'pl_sort_me', 'added', library.tracks, 100).playlists[0].trackIds).toEqual([c.id, a.id, b.id, 't_missing000000000']);
    expect(sortPlaylistTracks(data, 'pl_sort_me', 'duration', library.tracks, 100).playlists[0].trackIds).toEqual([b.id, c.id, a.id, 't_missing000000000']);
    expect(sortPlaylistTracks(data, 'pl_missing', 'title', library.tracks, 100)).toBe(data);
    // Already sorted is a no-op.
    const alreadySorted = { ...data, playlists: [{ ...data.playlists[0], trackIds: [b.id, c.id, a.id] }] };
    expect(sortPlaylistTracks(alreadySorted, 'pl_sort_me', 'title', library.tracks, 200)).toBe(alreadySorted);
  });

  it('preserves pinned and system flags through sanitization', () => {
    const clean = sanitizePlaylistsForSave(
      makePlaylists({
        playlists: [
          { ...makePlaylist({ id: 'pl_pinned_one', name: 'Pinned' }), pinned: true },
          { ...makePlaylist({ id: 'pl_system_one', name: 'Local Files' }), system: true }
        ]
      })
    );
    expect(clean.playlists[0].pinned).toBe(true);
    expect(clean.playlists[1].system).toBe(true);
  });
});
