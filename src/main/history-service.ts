import {
  addRecentSearch,
  clearRecentSearches,
  ensureHistoryPlaylists,
  recordTrackDownload,
  recordTrackPlay,
  removeRecentSearch
} from '../shared/history';
import type { HistoryState } from '../shared/history';
import type { JsonStore } from './store';
import type { LibraryService } from './library';
import type { PlaylistService } from './playlists';

export interface HistoryServiceDeps {
  store: JsonStore<HistoryState>;
  libraryService: LibraryService;
  playlistService: PlaylistService;
  onState?: (state: HistoryState) => void;
  now?: () => number;
}

/** Persists listening history and recent searches and keeps the derived system playlists fresh. */
export class HistoryService {
  private chain: Promise<void> = Promise.resolve();
  private now: () => number;

  constructor(private readonly deps: HistoryServiceDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  status(): HistoryState {
    return this.deps.store.get();
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const job = this.chain.then(task, task);
    this.chain = job.then(
      () => undefined,
      () => undefined
    );
    return job;
  }

  private async saveState(next: HistoryState): Promise<void> {
    await this.deps.store.save(next);
    this.deps.onState?.(next);
  }

  private async syncPlaylists(): Promise<void> {
    await this.deps.playlistService.mutate((current) =>
      ensureHistoryPlaylists(current, this.deps.store.get(), this.deps.libraryService.getLibrary(), this.now())
    );
  }

  syncSystemPlaylists(): Promise<void> {
    return this.enqueue(() => this.syncPlaylists());
  }

  recordPlay(trackId: string): Promise<HistoryState> {
    return this.enqueue(async () => {
      const current = this.deps.store.get();
      if (!this.deps.libraryService.getLibrary().tracks[trackId]) return current;
      const next = recordTrackPlay(current, trackId, this.now());
      if (next === current) return current;
      await this.saveState(next);
      await this.syncPlaylists();
      return next;
    });
  }

  recordDownload(trackId: string): Promise<HistoryState> {
    return this.enqueue(async () => {
      const current = this.deps.store.get();
      if (!this.deps.libraryService.getLibrary().tracks[trackId]) return current;
      const next = recordTrackDownload(current, trackId, this.now());
      if (next === current) return current;
      await this.saveState(next);
      await this.syncPlaylists();
      return next;
    });
  }

  addRecentSearch(query: string): Promise<HistoryState> {
    return this.enqueue(async () => {
      const current = this.deps.store.get();
      const next = addRecentSearch(current, query);
      if (next === current) return current;
      await this.saveState(next);
      return next;
    });
  }

  removeRecentSearch(query: string): Promise<HistoryState> {
    return this.enqueue(async () => {
      const current = this.deps.store.get();
      const next = removeRecentSearch(current, query);
      if (next === current) return current;
      await this.saveState(next);
      return next;
    });
  }

  clearRecentSearches(): Promise<HistoryState> {
    return this.enqueue(async () => {
      const current = this.deps.store.get();
      const next = clearRecentSearches(current);
      if (next === current) return current;
      await this.saveState(next);
      return next;
    });
  }
}
