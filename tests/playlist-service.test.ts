import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { JsonStore } from '../src/main/store';
import { PlaylistService } from '../src/main/playlists';
import type { PlaylistServiceHooks } from '../src/main/playlists';
import { sanitizePlaylistsForSave } from '../src/main/validation';
import { makePlaylist, makePlaylists, makeTempDir, trackIdFor } from './helpers';
import type { PlaylistsData } from '../src/shared/types';
import { emptyPlaylists } from '../src/shared/types';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function createService(hooks: PlaylistServiceHooks = {}) {
  const root = makeTempDir('muify-playlists-');
  temps.push(root);
  const file = path.join(root, 'playlists.json');
  const store = new JsonStore<PlaylistsData>(file, emptyPlaylists, (raw) => {
    try {
      return sanitizePlaylistsForSave(raw);
    } catch {
      return null;
    }
  });
  const emitted: PlaylistsData[] = [];
  const service = new PlaylistService(store, {
    onUpdated: (data) => emitted.push(data),
    ...hooks
  });
  return { root, file, store, service, emitted };
}

describe('PlaylistService', () => {
  it('mutates playlists atomically, persists them and emits updates', async () => {
    const { file, store, service, emitted } = createService();
    await store.load();
    const updated = await service.mutate((current) => ({
      ...current,
      playlists: [...current.playlists, makePlaylist({ id: 'pl_cloud_archive', name: 'Cloud Archive', trackIds: [trackIdFor(1)] })]
    }));
    expect(updated.playlists[0].name).toBe('Cloud Archive');
    expect(service.get().playlists).toHaveLength(1);
    expect(emitted).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).playlists[0].id).toBe('pl_cloud_archive');
  });

  it('returns the same data for no-op mutations without writing or emitting', async () => {
    const { store, service, emitted } = createService();
    await store.load();
    const result = await service.mutate((current) => current);
    expect(result).toBe(service.get());
    expect(emitted).toHaveLength(0);
  });

  it('serializes concurrent main-process and renderer mutations in call order', async () => {
    const { file, store, service } = createService();
    await store.load();
    const results = await Promise.all([
      service.mutate((current) => ({
        ...current,
        playlists: [...current.playlists, makePlaylist({ id: 'pl_first_one', name: 'First' })]
      })),
      service.mutate((current) => ({
        ...current,
        playlists: [...current.playlists, makePlaylist({ id: 'pl_second_one', name: 'Second' })]
      })),
      service.saveFromRenderer(
        makePlaylists({ playlists: [makePlaylist({ id: 'pl_renderer_one', name: 'Renderer', trackIds: [trackIdFor(2)] })] })
      )
    ]);
    expect(results).toHaveLength(3);
    const persisted = JSON.parse(fs.readFileSync(file, 'utf8')) as PlaylistsData;
    expect(persisted.playlists.map((playlist) => playlist.id)).toEqual(['pl_renderer_one']);
  });

  it('rejects invalid renderer payloads', async () => {
    const { store, service } = createService();
    await store.load();
    await expect(service.saveFromRenderer({ version: 1, playlists: [], likedTrackIds: ['bad'] })).rejects.toThrow();
  });

  it('reconciles external mutations outside the playlist queue and restores state if reconciliation fails', async () => {
    const calls: Array<{ before: number; after: number }> = [];
    let service!: PlaylistService;
    const created = createService({
      onExternalMutation: async (before, after) => {
        calls.push({ before: before.playlists.length, after: after.playlists.length });
        // Must be outside the playlist queue, so an internal write can run while the hook awaits.
        await service.mutate(
          (current) => ({
            ...current,
            playlists: [...current.playlists, makePlaylist({ id: 'pl_nested_internal', name: 'Nested' })]
          }),
          { internal: true }
        );
      }
    });
    const { file, store, emitted } = created;
    service = created.service;
    await store.load();
    await service.mutate((current) => ({
      ...current,
      playlists: [...current.playlists, makePlaylist({ id: 'pl_external_one', name: 'External' })]
    }));
    expect(calls).toHaveLength(1);
    expect(service.get().playlists.map((playlist) => playlist.id)).toEqual(['pl_external_one', 'pl_nested_internal']);

    const before = service.get();
    const failing = new PlaylistService(store, {
      onUpdated: (data) => emitted.push(data),
      onExternalMutation: async () => {
        throw new Error('reconcile failed');
      }
    });
    await expect(
      failing.mutate((current) => ({
        ...current,
        playlists: [...current.playlists, makePlaylist({ id: 'pl_should_rollback', name: 'Rollback' })]
      }))
    ).rejects.toThrow('reconcile failed');
    expect(failing.get()).toEqual(before);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).playlists.map((playlist: { id: string }) => playlist.id)).toEqual([
      'pl_external_one',
      'pl_nested_internal'
    ]);
  });
});
