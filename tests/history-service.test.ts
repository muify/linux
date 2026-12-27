import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { JsonStore } from '../src/main/store';
import { LibraryService } from '../src/main/library';
import { PlaylistService } from '../src/main/playlists';
import { HistoryService } from '../src/main/history-service';
import { sanitizeLibraryData, sanitizePlaylistsForSave } from '../src/main/validation';
import {
  LOCAL_FILES_PLAYLIST_ID,
  RECENTLY_DOWNLOADED_PLAYLIST_ID,
  RECENT_PLAYS_PLAYLIST_ID,
  defaultHistoryState,
  sanitizeHistoryState
} from '../src/shared/history';
import { emptyLibrary } from '../src/shared/types';
import type { LibraryData, PlaylistsData } from '../src/shared/types';
import type { HistoryState } from '../src/shared/history';
import { makeTempDir, makeTrack, trackIdFor } from './helpers';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function createHarness() {
  const root = makeTempDir('muify-history-');
  temps.push(root);
  const libraryStore = new JsonStore<LibraryData>(path.join(root, 'library.json'), emptyLibrary, (raw) => sanitizeLibraryData(raw));
  const playlistStore = new JsonStore<PlaylistsData>(
    path.join(root, 'playlists.json'),
    () => ({ version: 1, likedTrackIds: [], likedUpdatedAt: 0, playlists: [] }),
    (raw) => {
      try {
        return sanitizePlaylistsForSave(raw);
      } catch {
        return null;
      }
    }
  );
  const historyStore = new JsonStore<HistoryState>(path.join(root, 'history.json'), defaultHistoryState, (raw) => sanitizeHistoryState(raw));
  const libraryService = new LibraryService(libraryStore, path.join(root, 'covers'));
  const playlistService = new PlaylistService(playlistStore, {});
  const states: HistoryState[] = [];
  const service = new HistoryService({
    store: historyStore,
    libraryService,
    playlistService,
    onState: (state) => states.push(state),
    now: () => 1000
  });
  await Promise.all([libraryStore.load(), playlistStore.load(), historyStore.load()]);
  const local = makeTrack({ id: trackIdFor(1), title: 'Local', path: '/music/local.mp3' });
  const metadataOnly = makeTrack({ id: trackIdFor(2), title: 'Metadata Only', path: '', source: 'spotify' });
  await libraryService.mutateLibrary((lib) => ({
    ...lib,
    tracks: { ...lib.tracks, [local.id]: local, [metadataOnly.id]: metadataOnly }
  }));
  return { root, libraryStore, playlistStore, historyStore, libraryService, playlistService, service, states, local, metadataOnly };
}

describe('HistoryService', () => {
  it('records plays, persists history and maintains the Recent Plays system playlist', async () => {
    const h = await createHarness();
    await h.service.syncSystemPlaylists();
    expect(h.playlistService.get().playlists.map((p) => p.id)).toEqual([LOCAL_FILES_PLAYLIST_ID]);
    await h.service.recordPlay(h.local.id);
    await h.service.recordPlay(h.metadataOnly.id);
    await h.service.recordPlay(h.local.id);
    expect(h.service.status()).toMatchObject({
      recentTrackIds: [h.local.id, h.metadataOnly.id],
      playCounts: { [h.local.id]: 2, [h.metadataOnly.id]: 1 }
    });
    const state = h.historyStore.get();
    expect(state.recentTrackIds).toEqual([h.local.id, h.metadataOnly.id]);
    expect(state.playCounts[h.local.id]).toBe(2);
    expect(h.states.length).toBeGreaterThanOrEqual(3);
    const recent = h.playlistService.get().playlists.find((p) => p.id === RECENT_PLAYS_PLAYLIST_ID)!;
    expect(recent).toMatchObject({ name: 'Recent Plays', system: true, trackIds: [h.local.id, h.metadataOnly.id] });
    const persisted = JSON.parse(fs.readFileSync(path.join(h.root, 'history.json'), 'utf8'));
    expect(persisted.recentTrackIds).toEqual([h.local.id, h.metadataOnly.id]);
  });

  it('ignores plays for unknown tracks', async () => {
    const h = await createHarness();
    await h.service.recordPlay('t_ffffffffffffffff');
    expect(h.service.status().recentTrackIds).toEqual([]);
    expect(h.playlistService.get().playlists).toEqual([]);
  });

  it('records downloads in the Recently Downloaded playlist', async () => {
    const h = await createHarness();
    await h.service.recordDownload(h.local.id);
    expect(h.service.status().downloadedTrackIds).toEqual([h.local.id]);
    const playlist = h.playlistService.get().playlists.find((p) => p.id === RECENTLY_DOWNLOADED_PLAYLIST_ID)!;
    expect(playlist).toMatchObject({ name: 'Recently Downloaded', system: true, trackIds: [h.local.id] });
  });

  it('adds, removes and clears recent searches with persistence', async () => {
    const h = await createHarness();
    await h.service.addRecentSearch('  anathema ');
    await h.service.addRecentSearch('tool');
    expect(h.service.status().recentSearches).toEqual(['tool', 'anathema']);
    await h.service.removeRecentSearch('TOOL');
    expect(h.service.status().recentSearches).toEqual(['anathema']);
    await h.service.clearRecentSearches();
    expect(h.service.status().recentSearches).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(h.root, 'history.json'), 'utf8')).recentSearches).toEqual([]);
  });

  it('keeps Local Files updated and skips redundant playlist writes', async () => {
    const h = await createHarness();
    await h.service.syncSystemPlaylists();
    const firstUpdatedAt = h.playlistService.get().playlists.find((p) => p.id === LOCAL_FILES_PLAYLIST_ID)!.updatedAt;
    const afterFirst = h.playlistService.get();
    await h.service.syncSystemPlaylists();
    expect(h.playlistService.get()).toBe(afterFirst);
    expect(h.playlistService.get().playlists.find((p) => p.id === LOCAL_FILES_PLAYLIST_ID)!.updatedAt).toBe(firstUpdatedAt);
    expect(h.playlistService.get().playlists.find((p) => p.id === LOCAL_FILES_PLAYLIST_ID)!.trackIds).toEqual([h.local.id]);
  });
});
