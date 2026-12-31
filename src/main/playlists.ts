import type { PlaylistsData } from '../shared/types';
import type { JsonStore } from './store';
import { sanitizePlaylistsForSave } from './validation';

export interface PlaylistServiceHooks {
  onUpdated?: (data: PlaylistsData) => void;
  onExternalMutation?: (before: PlaylistsData, after: PlaylistsData) => Promise<void> | void;
}

export interface PlaylistWriteOptions {
  /** Internal import/removal/restore writes already reconcile provenance in their own transaction. */
  internal?: boolean;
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

  private async notifyExternalMutation(
    before: PlaylistsData,
    after: PlaylistsData
  ): Promise<void> {
    const handler = this.hooks.onExternalMutation;
    if (!handler) return;
    try {
      await handler(before, after);
    } catch (error) {
      // If provenance reconciliation fails, restore the previous playlist state when it
      // is still the current state so a manual edit cannot stick without provenance.
      try {
        await this.enqueue(async () => {
          if (this.store.get() === after) {
            await this.store.save(before);
            this.hooks.onUpdated?.(before);
          }
        });
      } catch {
        // Keep the original reconciliation error as the actionable failure.
      }
      throw error;
    }
  }

  async saveFromRenderer(raw: unknown, options: PlaylistWriteOptions = {}): Promise<PlaylistsData> {
    const clean = sanitizePlaylistsForSave(raw);
    const result = await this.enqueue(async () => {
      const before = this.store.get();
      await this.store.save(clean);
      return { before, after: clean };
    });
    if (!options.internal) await this.notifyExternalMutation(result.before, result.after);
    return result.after;
  }

  async mutate(
    transform: (current: PlaylistsData) => PlaylistsData,
    options: PlaylistWriteOptions = {}
  ): Promise<PlaylistsData> {
    const result = await this.enqueue(async () => {
      const current = this.store.get();
      const next = transform(current);
      if (next === current) return { before: current, after: current, changed: false };
      const clean = sanitizePlaylistsForSave(next);
      await this.store.save(clean);
      return { before: current, after: clean, changed: true };
    });
    if (!result.changed) return result.after;
    if (!options.internal) await this.notifyExternalMutation(result.before, result.after);
    this.hooks.onUpdated?.(result.after);
    return result.after;
  }
}
