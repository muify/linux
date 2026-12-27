import type { PlaylistsData } from '../shared/types';
import type { JsonStore } from './store';
import { sanitizePlaylistsForSave } from './validation';

export interface PlaylistServiceHooks {
  onUpdated?: (data: PlaylistsData) => void;
}

/**
 * Serializes playlist writes from both the renderer (full snapshots) and main-process
 * features (cloud archive, Telegram Files, imports) so a stray overwrite cannot drop
 * system-playlist updates.
 */
export class PlaylistService {
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: JsonStore<PlaylistsData>,
    private readonly hooks: PlaylistServiceHooks = {}
  ) {}

  get(): PlaylistsData {
    return this.store.get();
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const job = this.chain.then(task, task);
    this.chain = job.then(
      () => undefined,
      () => undefined
    );
    return job;
  }

  async saveFromRenderer(raw: unknown): Promise<PlaylistsData> {
    const clean = sanitizePlaylistsForSave(raw);
    return this.enqueue(async () => {
      await this.store.save(clean);
      return clean;
    });
  }

  async mutate(transform: (current: PlaylistsData) => PlaylistsData): Promise<PlaylistsData> {
    return this.enqueue(async () => {
      const current = this.store.get();
      const next = transform(current);
      if (next === current) return current;
      const clean = sanitizePlaylistsForSave(next);
      await this.store.save(clean);
      this.hooks.onUpdated?.(clean);
      return clean;
    });
  }
}
