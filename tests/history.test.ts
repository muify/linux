import { describe, expect, it } from 'vitest';
import {
  LOCAL_FILES_PLAYLIST_ID,
  RECENTLY_DOWNLOADED_PLAYLIST_ID,
  RECENT_PLAYS_PLAYLIST_ID,
  addRecentSearch,
  clearRecentSearches,
  defaultHistoryState,
  ensureHistoryPlaylists,
  recordTrackDownload,
  recordTrackPlay,
  removeRecentSearch,
  sanitizeHistoryState
} from '../src/shared/history';
import { makeLibrary, makePlaylist, makePlaylists, makeTrack, trackIdFor } from './helpers';

describe('history state', () => {
  it('records plays most-recent first, deduped, counted and bounded', () => {
    let state = defaultHistoryState();
    state = recordTrackPlay(state, trackIdFor(1), 100);
    state = recordTrackPlay(state, trackIdFor(2), 200);
    state = recordTrackPlay(state, trackIdFor(1), 300);
    expect(state.recentTrackIds).toEqual([trackIdFor(1), trackIdFor(2)]);
    expect(state.playCounts[trackIdFor(1)]).toBe(2);
    expect(state.lastPlayedAt[trackIdFor(1)]).toBe(300);
    expect(recordTrackPlay(state, '', 400)).toBe(state);
    let long = state;
    for (let i = 1; i <= 250; i += 1) long = recordTrackPlay(long, trackIdFor(i + 10), i);
    expect(long.recentTrackIds).toHaveLength(200);
    expect(long.recentTrackIds[0]).toBe(trackIdFor(260));
  });

  it('records downloads most-recent first and bounded', () => {
    let state = defaultHistoryState();
    state = recordTrackDownload(state, trackIdFor(1), 10);
    state = recordTrackDownload(state, trackIdFor(2), 20);
    state = recordTrackDownload(state, trackIdFor(1), 30);
    expect(state.downloadedTrackIds).toEqual([trackIdFor(1), trackIdFor(2)]);
    expect(state.lastDownloadedAt[trackIdFor(1)]).toBe(30);
    for (let i = 1; i <= 220; i += 1) state = recordTrackDownload(state, trackIdFor(100 + i), i);
    expect(state.downloadedTrackIds).toHaveLength(200);
  });

  it('manages recent searches with trimming, dedupe and limits', () => {
    let state = defaultHistoryState();
    state = addRecentSearch(state, '  Anathema  ');
    state = addRecentSearch(state, 'tool');
    state = addRecentSearch(state, 'ANATHEMA');
    expect(state.recentSearches).toEqual(['ANATHEMA', 'tool']);
    expect(addRecentSearch(state, 'a')).toBe(state);
    state = removeRecentSearch(state, 'tool');
    expect(state.recentSearches).toEqual(['ANATHEMA']);
    state = clearRecentSearches(state);
    expect(state.recentSearches).toEqual([]);
    for (let i = 0; i < 20; i += 1) state = addRecentSearch(state, `query ${i}`);
    expect(state.recentSearches).toHaveLength(12);
    expect(state.recentSearches[0]).toBe('query 19');
  });

  it('sanitizes persisted history and rejects corrupt shapes', () => {
    const state = recordTrackPlay(defaultHistoryState(), trackIdFor(1), 50);
    expect(sanitizeHistoryState(state)).toEqual(state);
    expect(sanitizeHistoryState({ version: 2 })).toBeNull();
    expect(sanitizeHistoryState('nope')).toBeNull();
    const dirty = sanitizeHistoryState({
      version: 1,
      recentTrackIds: [trackIdFor(1), 'bad', trackIdFor(1)],
      playCounts: { [trackIdFor(1)]: 3, bad: 2 },
      recentSearches: ['ok', '', 'x'.repeat(300)],
      extra: true
    })!;
    expect(dirty.recentTrackIds).toEqual([trackIdFor(1)]);
    expect(dirty.playCounts).toEqual({ [trackIdFor(1)]: 3 });
    expect(dirty.recentSearches).toEqual(['ok']);
  });
});

describe('system playlists', () => {
  const local1 = makeTrack({ id: trackIdFor(1), title: 'Local One', path: '/music/one.mp3', addedAt: 10 });
  const local2 = makeTrack({ id: trackIdFor(2), title: 'Local Two', path: '/music/two.mp3', addedAt: 20 });
  const cloudOnly = makeTrack({ id: trackIdFor(3), title: 'Cloud Only', path: '', source: 'cloud' });
  const cloudDownloaded = makeTrack({ id: trackIdFor(4), title: 'Cloud Saved', path: '/data/cloud-audio/tr-x.mp3', source: 'cloud', addedAt: 30 });
  const spotifyOnly = makeTrack({ id: trackIdFor(5), title: 'Spotify Only', path: '', source: 'spotify' });
  const library = makeLibrary([local1, local2, cloudOnly, cloudDownloaded, spotifyOnly]);

  it('creates Local Files, Recent Plays and Recently Downloaded playlists with system flags', () => {
    let history = defaultHistoryState();
    history = recordTrackPlay(history, trackIdFor(3), 1);
    history = recordTrackPlay(history, trackIdFor(1), 2);
    history = recordTrackPlay(history, 't_missing000000000', 3);
    history = recordTrackDownload(history, trackIdFor(4), 4);
    const playlists = makePlaylists({ playlists: [makePlaylist({ id: 'pl_user_mix', name: 'My Mix', trackIds: [trackIdFor(5)] })] });
    const next = ensureHistoryPlaylists(playlists, history, library, 1000);
    expect(next.playlists.find((p) => p.id === 'pl_user_mix')).toEqual(playlists.playlists[0]);
    const local = next.playlists.find((p) => p.id === LOCAL_FILES_PLAYLIST_ID)!;
    expect(local).toMatchObject({ name: 'Local Files', system: true, description: expect.any(String) });
    expect(local.trackIds.sort()).toEqual([trackIdFor(1), trackIdFor(2), trackIdFor(4)].sort());
    expect(next.playlists.find((p) => p.id === RECENT_PLAYS_PLAYLIST_ID)).toMatchObject({
      name: 'Recent Plays',
      system: true,
      trackIds: [trackIdFor(1), trackIdFor(3)]
    });
    expect(next.playlists.find((p) => p.id === RECENTLY_DOWNLOADED_PLAYLIST_ID)).toMatchObject({
      name: 'Recently Downloaded',
      system: true,
      trackIds: [trackIdFor(4)]
    });
  });

  it('does not create empty system playlists on a fresh library but keeps existing ones in sync', () => {
    const fresh = ensureHistoryPlaylists(makePlaylists(), defaultHistoryState(), makeLibrary([]), 1000);
    expect(fresh.playlists).toEqual([]);
    const existing = makePlaylists({
      playlists: [
        makePlaylist({ id: LOCAL_FILES_PLAYLIST_ID, name: 'Local Files', trackIds: [trackIdFor(1)], system: true }),
        makePlaylist({ id: RECENT_PLAYS_PLAYLIST_ID, name: 'Recent Plays', trackIds: [trackIdFor(1)], system: true })
      ]
    });
    const next = ensureHistoryPlaylists(existing, defaultHistoryState(), library, 2000);
    expect(next.playlists.find((p) => p.id === LOCAL_FILES_PLAYLIST_ID)?.trackIds.sort()).toEqual(
      [trackIdFor(1), trackIdFor(2), trackIdFor(4)].sort()
    );
    expect(next.playlists.find((p) => p.id === RECENT_PLAYS_PLAYLIST_ID)?.trackIds).toEqual([]);
  });

  it('is idempotent when nothing changed', () => {
    let history = recordTrackPlay(defaultHistoryState(), trackIdFor(1), 1);
    history = recordTrackDownload(history, trackIdFor(4), 2);
    const first = ensureHistoryPlaylists(makePlaylists(), history, library, 1000);
    const second = ensureHistoryPlaylists(first, history, library, 2000);
    expect(second.playlists).toEqual(first.playlists);
  });
});
