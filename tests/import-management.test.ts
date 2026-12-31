import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JsonStore } from '../src/main/store';
import { LibraryService } from '../src/main/library';
import { PlaylistService } from '../src/main/playlists';
import type { PlaylistServiceHooks } from '../src/main/playlists';
import { ImportService } from '../src/main/import-service';
import {
  ImportManagementService,
  ImportManagementError,
  ImportSimulatedCrashError,
  canonicalHash
} from '../src/main/import-management';
import type { ImportTransactionStep } from '../src/main/import-management';
import { readImportSource } from '../src/main/import-service';
import {
  applyImportedBackups,
  parseSpotifyBackupFiles,
  sanitizeImportStatus
} from '../src/shared/spotify-import';
import type { ImportStatus } from '../src/shared/spotify-import';
import {
  IMPORT_BACKUPS_DIR,
  IMPORT_HISTORY_FILE,
  IMPORT_TRANSACTION_FILE,
  emptyImportHistory,
  sanitizeImportHistory
} from '../src/shared/import-management';
import type { ImportHistoryData, ImportManagementState } from '../src/shared/import-management';
import { defaultHistoryState, type HistoryState } from '../src/shared/history';
import { emptyLibrary, emptyPlaylists } from '../src/shared/types';
import type { LibraryData, PersistedPlaybackState, PlaylistsData } from '../src/shared/types';
import { sanitizeLibraryData, sanitizePlaylistsForSave } from '../src/main/validation';
import { makeTempDir, makeTrack } from './helpers';
import { translate } from '../src/renderer/src/i18n/core';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function writeExport(dir: string, options: { liked?: boolean; stream?: boolean; twoPlaylists?: boolean } = {}): string {
  fs.mkdirSync(path.join(dir, 'Spotify Account Data'), { recursive: true });
  const playlists = [
    {
      name: 'Road Trip',
      items: [
        { track: { trackName: 'Song A', artistName: 'Band A', albumName: 'Record A', trackUri: 'spotify:track:ROADTRACKAAAA0001' } },
        { track: { trackName: 'Song B', artistName: 'Band B', albumName: 'Record B', trackUri: 'spotify:track:ROADTRACKBBBB0002' } }
      ]
    }
  ];
  if (options.twoPlaylists) {
    playlists.push({
      name: 'Focus',
      items: [
        { track: { trackName: 'Song F', artistName: 'Band F', albumName: 'Record F', trackUri: 'spotify:track:FOCUSTRACKFF00003' } }
      ]
    });
  }
  fs.writeFileSync(path.join(dir, 'Spotify Account Data', 'Playlist1.json'), JSON.stringify({ playlists }));
  if (options.liked) {
    fs.writeFileSync(
      path.join(dir, 'Spotify Account Data', 'YourLibrary.json'),
      JSON.stringify({
        tracks: [
          { artist: 'Band C', album: 'Record C', track: 'Song C', uri: 'spotify:track:LIKEDTRACKCC00004' },
          { artist: 'Band A', album: 'Record A', track: 'Song A', uri: 'spotify:track:ROADTRACKAAAA0001' }
        ]
      })
    );
  } else {
    fs.writeFileSync(path.join(dir, 'Spotify Account Data', 'YourLibrary.json'), JSON.stringify({ tracks: [] }));
  }
  if (options.stream) {
    fs.writeFileSync(
      path.join(dir, 'Spotify Account Data', 'StreamingHistory_music_0.json'),
      JSON.stringify([
        { endTime: '2025-01-01 00:00', artistName: 'Band D', trackName: 'Song D', msPlayed: 120000 }
      ])
    );
  }
  return dir;
}

function writeBundle(
  dir: string,
  name = 'Native Bundle',
  overrides: { tracks?: unknown[]; playlists?: unknown[]; liked?: unknown[] } = {}
): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `bundle-${name.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify({
      format: 'muify-import-v1',
      name,
      tracks: overrides.tracks ?? [
        {
          id: 'bundle-track-1',
          title: 'Bundle Song',
          artists: ['Bundle Artist'],
          album: 'Bundle Album',
          durationMs: 123000,
          spotifyUri: 'spotify:track:BUNDLETRACK00001',
          spotifyId: 'BUNDLETRACK00001',
          source: 'spotify'
        }
      ],
      playlists: overrides.playlists ?? [
        {
          id: 'pl_bundlemix',
          name: 'Bundle Mix',
          description: 'Native Muify bundle playlist',
          trackIds: ['bundle-track-1', 'missing-track']
        }
      ],
      liked: overrides.liked ?? ['bundle-track-1', 'bundle-track-1', 'missing-track']
    })
  );
  return file;
}

interface Harness {
  root: string;
  profileDir: string;
  libraryStore: JsonStore<LibraryData>;
  playlistStore: JsonStore<PlaylistsData>;
  importStore: JsonStore<ImportStatus>;
  historyStore: JsonStore<ImportHistoryData>;
  libraryService: LibraryService;
  playlistService: PlaylistService;
  management: ImportManagementService;
  importService: ImportService;
  historyState: HistoryState;
  playbackState: PersistedPlaybackState | null;
  failStep: ImportTransactionStep | null;
  failError: Error | null;
  now: number;
  setHistoryState: (state: HistoryState) => void;
  setPlaybackState: (state: PersistedPlaybackState | null) => void;
  stepCalls: ImportTransactionStep[];
  historyStates: unknown[];
  importStates: unknown[];
}

async function createHarness(options: { profileDir?: string; existingProfile?: boolean } = {}): Promise<Harness> {
  const root = makeTempDir('muify-import-management-');
  temps.push(root);
  const profileDir = options.profileDir ?? path.join(root, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  const coversDir = path.join(profileDir, 'covers');
  fs.mkdirSync(coversDir, { recursive: true });
  const libraryStore = new JsonStore<LibraryData>(
    path.join(profileDir, 'library.json'),
    emptyLibrary,
    (raw) => {
      if (typeof raw !== 'object' || raw === null) return null;
      const candidate = raw as Record<string, unknown>;
      if (candidate.version !== 1 || !Array.isArray(candidate.folders) || typeof candidate.tracks !== 'object') return null;
      return sanitizeLibraryData(raw);
    }
  );
  const playlistStore = new JsonStore<PlaylistsData>(
    path.join(profileDir, 'playlists.json'),
    emptyPlaylists,
    (raw) => {
      try {
        return sanitizePlaylistsForSave(raw);
      } catch {
        return null;
      }
    }
  );
  const importStore = new JsonStore<ImportStatus>(
    path.join(profileDir, 'imports.json'),
    () => ({ version: 1, lastImportAt: null, backups: [] }),
    (raw) => sanitizeImportStatus(raw)
  );
  const historyStore = new JsonStore<ImportHistoryData>(
    path.join(profileDir, IMPORT_HISTORY_FILE),
    emptyImportHistory,
    (raw) => sanitizeImportHistory(raw)
  );
  await Promise.all([
    libraryStore.load(),
    playlistStore.load(),
    importStore.load(),
    historyStore.load()
  ]);
  const libraryService = new LibraryService(libraryStore, coversDir);
  const playlistHooks: PlaylistServiceHooks = {};
  const playlistService = new PlaylistService(playlistStore, playlistHooks);
  const h = {
    root,
    profileDir,
    libraryStore,
    playlistStore,
    importStore,
    historyStore,
    libraryService,
    playlistService,
    historyState: defaultHistoryState(),
    playbackState: null,
    failStep: null,
    failError: null,
    now: 1_800_000_000_000,
    stepCalls: [] as ImportTransactionStep[],
    historyStates: [] as ImportManagementState[],
    importStates: [] as ImportStatus[]
  } as Harness;
  let idCounter = 0;
  h.management = new ImportManagementService({
    profileDir,
    libraryService,
    playlistService,
    importStore,
    historyStore,
    getHistoryState: () => h.historyState,
    getPlaybackState: () => h.playbackState,
    onHistoryUpdated: (state: ImportManagementState) => h.historyStates.push(state),
    onImportState: (state: ImportStatus) => h.importStates.push(state),
    now: () => h.now,
    idFactory: () => `id${(++idCounter).toString(36)}`,
    onTransactionStep: async (step: ImportTransactionStep) => {
      h.stepCalls.push(step);
      if (h.failStep === step) throw h.failError ?? new Error(`Injected failure at ${step}`);
    }
  });
  h.setHistoryState = (state) => {
    h.historyState = state;
  };
  h.setPlaybackState = (state) => {
    h.playbackState = state;
  };
  playlistHooks.onExternalMutation = async (before, after) => {
    await h.management.reconcileManualPlaylistSave(before, after);
  };
  await h.management.init();
  h.importService = new ImportService({
    store: importStore,
    libraryService,
    playlistService,
    management: h.management,
    onState: (status) => h.importStates.push(status),
    now: () => h.now
  });
  return h;
}

function profileSnapshot(h: Harness): Record<string, string> {
  const read = (name: string): string => {
    const file = path.join(h.profileDir, name);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '<missing>';
  };
  return {
    library: canonicalHash(JSON.parse(read('library.json'))),
    playlists: canonicalHash(JSON.parse(read('playlists.json'))),
    imports: canonicalHash(JSON.parse(read('imports.json'))),
    history: canonicalHash(JSON.parse(read(IMPORT_HISTORY_FILE)))
  };
}

async function importOne(h: Harness, options: Parameters<typeof writeExport>[1] = {}): Promise<string> {
  const exportDir = writeExport(path.join(h.root, `export-${h.now}`), options);
  h.now += 1000;
  await h.importService.importPaths([exportDir]);
  return h.management.getState().batches[0].id;
}

async function createLegacyHarness(
  exportOptions: Parameters<typeof writeExport>[1] = {},
  options: {
    timestamp?: number;
    mutateExport?: (exportDir: string) => void;
    mutateProfile?: (profile: { library: LibraryData; playlists: PlaylistsData }) => void;
  } = {}
): Promise<{
  root: string;
  profileDir: string;
  exportDir: string;
  timestamp: number;
  backups: ReturnType<typeof parseSpotifyBackupFiles>;
  h: Harness;
  batchId: string;
}> {
  const root = makeTempDir('muify-legacy-cleanup-');
  temps.push(root);
  const profileDir = path.join(root, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  const exportDir = writeExport(path.join(root, 'export'), exportOptions);
  options.mutateExport?.(exportDir);
  const timestamp = options.timestamp ?? 1_700_000_000_000;
  const { inputs } = await readImportSource(exportDir);
  const backups = parseSpotifyBackupFiles(inputs);
  const applied = applyImportedBackups(emptyLibrary(), emptyPlaylists(), backups, timestamp);
  const profile = { library: applied.library, playlists: applied.playlists };
  options.mutateProfile?.(profile);
  fs.writeFileSync(path.join(profileDir, 'library.json'), JSON.stringify(profile.library));
  fs.writeFileSync(path.join(profileDir, 'playlists.json'), JSON.stringify(profile.playlists));
  fs.writeFileSync(
    path.join(profileDir, 'imports.json'),
    JSON.stringify({
      version: 1,
      lastImportAt: timestamp,
      backups: [
        {
          backupName: 'Spotify Account Data',
          kind: 'account-data',
          sourceLabel: 'export',
          tracksAdded: backups[0].tracks.length,
          tracksUpdated: 0,
          playlistsCreated: backups[0].playlists.length,
          playlistsUpdated: 0,
          playlistsSkipped: 0,
          likedAdded: backups[0].likedTrackIds.length,
          totalTracks: backups[0].tracks.length,
          totalPlaylists: backups[0].playlists.length,
          importedAt: timestamp
        }
      ]
    })
  );
  const h = await createHarness({ profileDir });
  const legacy = h.management.getHistory().batches.find((batch) => batch.provenanceVersion === null);
  if (!legacy) throw new Error('Legacy batch was not migrated');
  return { root, profileDir, exportDir, timestamp, backups, h, batchId: legacy.id };
}

describe('ImportManagementService', () => {
  it('records import history, previews removals, and updates UI-visible state immediately', async () => {
    const h = await createHarness();
    const batchId = await importOne(h, { liked: true, stream: true });
    const state = h.management.getState();
    expect(state.batches).toHaveLength(1);
    const batch = state.batches[0];
    expect(batch.id).toBe(batchId);
    expect(batch.provenanceVersion).toBe(1);
    expect(batch.status).toBe('active');
    expect(batch.counts.tracksAdded).toBe(4);
    expect(batch.counts.playlistsCreated).toBe(2);
    expect(batch.counts.likedAdded).toBe(2);
    expect(h.historyStates.length).toBeGreaterThan(0);
    expect(h.importStates.length).toBeGreaterThan(0);
    const rawHistory = JSON.parse(fs.readFileSync(path.join(h.profileDir, IMPORT_HISTORY_FILE), 'utf8')) as ImportHistoryData;
    expect(rawHistory.batches).toHaveLength(1);
    expect(Object.keys(rawHistory.provenance.tracks).length).toBe(4);
    const rawImports = JSON.parse(fs.readFileSync(path.join(h.profileDir, 'imports.json'), 'utf8'));
    expect(Object.keys(rawImports).sort()).toEqual(['backups', 'lastImportAt', 'version']);
    expect(rawImports.backups[0].tracksAdded).toBe(4);

    const preview = await h.management.previewRemoval([batchId]);
    expect(preview.mode).toBe('batch-removal');
    expect(preview.batches).toHaveLength(1);
    expect(preview.playlists.remove).toHaveLength(2);
    expect(preview.tracks.remove).toHaveLength(4);
    expect(preview.likes.remove).toHaveLength(2);
    expect(preview.totals).toEqual({
      playlists: { scope: 2, removed: 2, kept: 0 },
      tracks: { scope: 4, removed: 4, kept: 0 },
      likes: { scope: 2, removed: 2, kept: 0 },
      protected: { unique: 0, reasonTags: 0, overlapping: 0 }
    });

    const result = await h.management.applyRemoval([batchId], preview.planHash);
    expect(result.counts).toMatchObject({ playlistsRemoved: 2, tracksRemoved: 4, likesRemoved: 2 });
    expect(h.libraryService.getLibrary().tracks).toEqual({});
    expect(h.playlistService.get().playlists).toEqual([]);
    expect(h.playlistService.get().likedTrackIds).toEqual([]);
    expect(h.importStore.get().backups).toEqual([]);
    expect(h.management.getState().batches[0].status).toBe('removed');
    expect(h.management.getState().batches[0].restoreBackupId).toBe(result.backupId);
    const backupPath = path.join(h.profileDir, IMPORT_BACKUPS_DIR, `${result.backupId}.json`);
    expect(fs.existsSync(backupPath)).toBe(true);
    expect(fs.statSync(backupPath).mode & 0o777).toBe(0o600);
    const backupJson = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    expect(backupJson.integrity).toMatchObject({ algorithm: 'sha256' });
    expect(backupJson.integrity.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(fs.existsSync(path.join(h.profileDir, IMPORT_TRANSACTION_FILE))).toBe(false);
    expect(h.historyStates.length).toBeGreaterThan(1);
  });

  it('preserves native Muify import bundles while keeping them outside destructive management', async () => {
    const h = await createHarness();
    h.now += 1000;
    const bundlePath = writeBundle(path.join(h.root, 'native-bundle'));
    const result = await h.importService.importPaths([bundlePath]);
    expect(result.backups.map((backup) => backup.kind)).toEqual(['muify-import']);
    expect(Object.values(h.libraryService.getLibrary().tracks).map((track) => track.title)).toEqual(['Bundle Song']);
    expect(h.playlistService.get().playlists.map((playlist) => playlist.name)).toEqual(['Bundle Mix']);
    expect(h.playlistService.get().likedTrackIds).toHaveLength(1);
    expect(h.importStore.get().backups.map((backup) => backup.kind)).toEqual(['muify-import']);
    expect(h.management.getState().batches).toEqual([]);
    expect(h.management.getHistory().provenance).toEqual({ tracks: {}, playlists: {}, likes: {} });

    const forged = {
      version: 1 as const,
      batches: [
        {
          id: 'imp_muify_forged',
          kind: 'muify-import' as const,
          backupName: 'Native Bundle',
          sourceLabel: 'bundle',
          importedAt: 1_800_000_001_000,
          status: 'active' as const,
          removedAt: null,
          restoredAt: null,
          removalGroupId: null,
          restoreBackupId: null,
          provenanceVersion: 1,
          counts: {
            tracksAdded: 1,
            tracksUpdated: 0,
            playlistsCreated: 1,
            playlistsUpdated: 0,
            playlistsSkipped: 0,
            likedAdded: 1,
            totalTracks: 1,
            totalPlaylists: 1
          }
        }
      ],
      provenance: {
        tracks: { [Object.keys(h.libraryService.getLibrary().tracks)[0]]: { createdBy: 'imp_muify_forged', claimedBy: ['imp_muify_forged'] } },
        playlists: { pl_bundlemix: { createdBy: 'imp_muify_forged', claimedBy: ['imp_muify_forged'], memberships: {}, snapshot: null, manualEdited: false, updatedAt: 1 } },
        likes: { [h.playlistService.get().likedTrackIds[0]]: { addedBy: 'imp_muify_forged', claimedBy: ['imp_muify_forged'] } }
      }
    };
    expect(sanitizeImportHistory(forged)?.batches).toEqual([]);
    fs.writeFileSync(path.join(h.profileDir, IMPORT_HISTORY_FILE), JSON.stringify(forged));
    const reopened = await createHarness({ profileDir: h.profileDir });
    expect(reopened.management.getState().batches).toEqual([]);
    await expect(reopened.management.previewRemoval(['imp_muify_forged'])).rejects.toThrow(/no longer exist/i);
    expect(Object.keys(reopened.libraryService.getLibrary().tracks)).toHaveLength(1);
    expect(reopened.playlistService.get().playlists.map((playlist) => playlist.name)).toEqual(['Bundle Mix']);
  });

  it('records only approved Spotify imports in mixed imports and never removes native bundle data', async () => {
    const h = await createHarness();
    const exportDir = writeExport(path.join(h.root, 'mixed-export'), { liked: true });
    const bundlePath = writeBundle(path.join(h.root, 'mixed-bundle'), 'Mixed Native Bundle');
    h.now += 1000;
    await h.importService.importPaths([exportDir, bundlePath]);
    expect(h.importStore.get().backups.map((backup) => backup.kind).sort()).toEqual(['account-data', 'muify-import']);
    const batches = h.management.getState().batches;
    expect(batches).toHaveLength(1);
    expect(batches[0].kind).toBe('account-data');

    const preview = await h.management.previewRemoval([batches[0].id]);
    expect(preview.playlists.remove.map((item) => item.name)).not.toContain('Bundle Mix');
    expect(preview.tracks.remove.map((item) => item.title)).not.toContain('Bundle Song');
    expect(preview.tracks.keep.map((item) => item.title)).not.toContain('Bundle Song');
    expect(preview.likes.remove.map((item) => item.title)).not.toContain('Bundle Song');
    await h.management.applyRemoval([batches[0].id], preview.planHash);
    expect(Object.values(h.libraryService.getLibrary().tracks).map((track) => track.title)).toEqual(['Bundle Song']);
    expect(h.playlistService.get().playlists.map((playlist) => playlist.name)).toEqual(['Bundle Mix']);
    expect(h.playlistService.get().likedTrackIds).toHaveLength(1);
    expect(h.importStore.get().backups.map((backup) => backup.kind)).toEqual(['muify-import']);
  });

  it('does not reconcile native Muify reports from legacy imports.json into removable history', async () => {
    const root = makeTempDir('muify-native-legacy-');
    temps.push(root);
    const profileDir = path.join(root, 'profile');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(
      path.join(profileDir, 'imports.json'),
      JSON.stringify({
        version: 1,
        lastImportAt: 1000,
        backups: [
          {
            backupName: 'Native Bundle',
            kind: 'muify-import',
            sourceLabel: 'bundle.json',
            tracksAdded: 1,
            tracksUpdated: 0,
            playlistsCreated: 1,
            playlistsUpdated: 0,
            playlistsSkipped: 0,
            likedAdded: 1,
            totalTracks: 1,
            totalPlaylists: 1,
            importedAt: 1000
          }
        ]
      })
    );
    const h = await createHarness({ profileDir });
    expect(h.management.getState().batches).toEqual([]);
  });

  it('protects Spotify-imported tracks and likes shared with a later native Muify import', async () => {
    const h = await createHarness();
    const batchId = await importOne(h, { liked: true });
    const songA = Object.values(h.libraryService.getLibrary().tracks).find((track) => track.title === 'Song A')!;
    const bundlePath = writeBundle(path.join(h.root, 'shared-native-after'), 'Shared Native After', {
      tracks: [
        {
          id: 'bundle-shared-a',
          title: songA.title,
          artists: [songA.artist],
          album: songA.album,
          durationMs: songA.durationMs,
          spotifyUri: songA.spotifyUri,
          spotifyId: songA.spotifyId,
          source: 'spotify'
        }
      ],
      playlists: [],
      liked: ['bundle-shared-a']
    });
    h.now += 1000;
    const nativeResult = await h.importService.importPaths([bundlePath]);
    expect(nativeResult.backups.map((backup) => backup.kind)).toEqual(['muify-import']);
    expect(h.management.getHistory().nativeShared).toMatchObject({
      tracks: [songA.id],
      likes: [songA.id]
    });

    const preview = await h.management.previewRemoval([batchId]);
    const keptTrack = preview.tracks.keep.find((item) => item.id === songA.id);
    expect(keptTrack?.reasons).toContain('shared-with-another-import');
    expect(preview.tracks.remove.map((item) => item.title)).not.toContain('Song A');
    expect(preview.tracks.remove.map((item) => item.title).sort()).toEqual(['Song B', 'Song C']);
    expect(preview.likes.keep.find((item) => item.id === songA.id)?.reasons).toContain(
      'shared-with-another-import'
    );
    expect(preview.likes.remove.map((item) => item.title)).toEqual(['Song C']);

    await h.management.applyRemoval([batchId], preview.planHash);
    expect(Object.values(h.libraryService.getLibrary().tracks).map((track) => track.title)).toEqual(['Song A']);
    expect(h.playlistService.get().playlists.map((playlist) => playlist.name)).toEqual([]);
    expect(h.playlistService.get().likedTrackIds).toEqual([songA.id]);
  });

  it('protects a track imported first by native Muify when a later Spotify import claims it', async () => {
    const h = await createHarness();
    const bundlePath = writeBundle(path.join(h.root, 'shared-native-before'), 'Shared Native Before', {
      tracks: [
        {
          id: 'bundle-shared-a',
          title: 'Song A',
          artists: ['Band A'],
          album: 'Record A',
          durationMs: 0,
          spotifyUri: 'spotify:track:ROADTRACKAAAA0001',
          spotifyId: 'ROADTRACKAAAA0001',
          source: 'spotify'
        }
      ],
      playlists: [],
      liked: []
    });
    h.now += 1000;
    await h.importService.importPaths([bundlePath]);
    const nativeTrack = Object.values(h.libraryService.getLibrary().tracks)[0];
    expect(nativeTrack.title).toBe('Song A');

    const exportDir = writeExport(path.join(h.root, 'shared-native-before-export'), { liked: true });
    h.now += 1000;
    await h.importService.importPaths([exportDir]);
    const batchId = h.management.getState().batches[0].id;
    expect(h.management.getHistory().nativeShared?.tracks).toContain(nativeTrack.id);
    expect(h.libraryService.getLibrary().tracks[nativeTrack.id]).toBeDefined();

    const preview = await h.management.previewRemoval([batchId]);
    expect(preview.tracks.keep.find((item) => item.id === nativeTrack.id)?.reasons).toEqual(
      expect.arrayContaining(['not-import-created', 'shared-with-another-import'])
    );
    expect(preview.tracks.remove.map((item) => item.title).sort()).toEqual(['Song B', 'Song C']);
    await h.management.applyRemoval([batchId], preview.planHash);
    expect(Object.values(h.libraryService.getLibrary().tracks).map((track) => track.title)).toEqual(['Song A']);
  });

  it('protects Spotify-imported tracks linked to cloud, download, or non-Spotify sources', async () => {
    const h = await createHarness();
    const batchId = await importOne(h, { liked: true });
    const byTitle = new Map(
      Object.values(h.libraryService.getLibrary().tracks).map((track) => [track.title, track])
    );
    const songA = byTitle.get('Song A')!;
    const songB = byTitle.get('Song B')!;
    const songC = byTitle.get('Song C')!;
    await h.libraryService.mutateLibrary((library) => ({
      ...library,
      tracks: {
        ...library.tracks,
        [songA.id]: {
          ...library.tracks[songA.id],
          cloud: {
            trackId: 'tr-cloud-a',
            artistId: null,
            albumId: null,
            streamPath: null,
            audioAvailable: true,
            audioStatus: 'ready',
            sha256: null,
            sizeBytes: 0,
            downloadedAt: null,
            contentType: null,
            provider: 'test-cloud',
            license: null,
            sourceUrl: null,
            updatedAt: h.now
          }
        },
        [songB.id]: { ...library.tracks[songB.id], source: 'telegram' },
        [songC.id]: { ...library.tracks[songC.id], downloadUrl: 'https://example.invalid/song-c.mp3' }
      }
    }));

    const preview = await h.management.previewRemoval([batchId]);
    expect(preview.tracks.remove).toEqual([]);
    expect(preview.tracks.keep.find((item) => item.id === songA.id)?.reasons).toContain(
      'local-or-downloaded-file'
    );
    expect(preview.tracks.keep.find((item) => item.id === songB.id)?.reasons).toContain(
      'non-spotify-source'
    );
    expect(preview.tracks.keep.find((item) => item.id === songC.id)?.reasons).toContain(
      'local-or-downloaded-file'
    );
    await h.management.applyRemoval([batchId], preview.planHash);
    expect(Object.values(h.libraryService.getLibrary().tracks).map((track) => track.title).sort()).toEqual([
      'Song A',
      'Song B',
      'Song C'
    ]);
  });

  it('protects legacy Spotify tracks and likes shared with a native Muify import', async () => {
    const fixture = await createLegacyHarness({ liked: true });
    const songA = Object.values(fixture.h.libraryService.getLibrary().tracks).find(
      (track) => track.title === 'Song A'
    )!;
    const bundlePath = writeBundle(path.join(fixture.root, 'legacy-shared-native'), 'Legacy Shared Native', {
      tracks: [
        {
          id: 'bundle-legacy-a',
          title: songA.title,
          artists: [songA.artist],
          album: songA.album,
          durationMs: songA.durationMs,
          spotifyUri: songA.spotifyUri,
          spotifyId: songA.spotifyId,
          source: 'spotify'
        }
      ],
      playlists: [],
      liked: ['bundle-legacy-a']
    });
    await fixture.h.importService.importPaths([bundlePath]);
    expect(fixture.h.management.getHistory().nativeShared).toMatchObject({
      tracks: [songA.id],
      likes: [songA.id]
    });

    const preview = await fixture.h.management.previewLegacyCleanup(fixture.batchId, [fixture.exportDir], {
      includeAmbiguousTracks: true
    });
    expect(preview.tracks.remove.map((item) => item.title)).not.toContain('Song A');
    expect(preview.tracks.keep.find((item) => item.id === songA.id)?.reasons).toContain(
      'shared-with-another-import'
    );
    expect(preview.likes.keep.find((item) => item.id === songA.id)?.reasons).toContain(
      'shared-with-another-import'
    );
    await fixture.h.management.applyLegacyCleanup(
      fixture.batchId,
      [fixture.exportDir],
      preview.planHash,
      { includeAmbiguousTracks: true, confirmSelectedScope: true }
    );
    expect(fixture.h.libraryService.getLibrary().tracks[songA.id]).toBeDefined();
    expect(fixture.h.playlistService.get().likedTrackIds).toEqual([songA.id]);
  });

  it('rolls back failed imports at every transaction step without partial state or provenance', async () => {
    const steps: ImportTransactionStep[] = [
      'journal-prepared',
      'library-written',
      'playlists-written',
      'imports-written',
      'history-written',
      'stores-written',
      'journal-committed'
    ];
    for (const failStep of steps) {
      const h = await createHarness();
      const baselineId = await importOne(h);
      const baselineProvenanceTracks = Object.keys(h.management.getHistory().provenance.tracks).length;
      const before = profileSnapshot(h);
      const exportDir = writeExport(path.join(h.root, `export-fail-${failStep.replace(/-/g, '_')}`), {
        liked: true,
        twoPlaylists: true,
        stream: true
      });
      h.now += 1000;
      h.failStep = failStep;
      h.failError = new Error(`import boom ${failStep}`);
      await expect(h.importService.importPaths([exportDir]), failStep).rejects.toThrow(`import boom ${failStep}`);
      expect(profileSnapshot(h), failStep).toEqual(before);
      expect(fs.existsSync(path.join(h.profileDir, IMPORT_TRANSACTION_FILE)), failStep).toBe(false);
      expect(h.management.getState().batches.map((batch) => batch.id), failStep).toEqual([baselineId]);
      expect(Object.keys(h.management.getHistory().provenance.tracks).length, failStep).toBe(
        baselineProvenanceTracks
      );
      expect(h.management.getHistory().batches.find((batch) => batch.id === baselineId)?.status, failStep).toBe(
        'active'
      );
    }
  });

  it('rolls back library, playlist and import writes when history persistence fails', async () => {
    const h = await createHarness();
    await importOne(h, { liked: true });
    const before = profileSnapshot(h);
    const exportDir = writeExport(path.join(h.root, 'export-history-disk-failure'), { liked: true, stream: true });
    h.now += 1000;
    const saveSpy = vi.spyOn(h.historyStore, 'save');
    saveSpy.mockRejectedValueOnce(new Error('history disk failure'));
    await expect(h.importService.importPaths([exportDir])).rejects.toThrow('history disk failure');
    expect(saveSpy).toHaveBeenCalledTimes(1);
    saveSpy.mockRestore();
    expect(profileSnapshot(h)).toEqual(before);
    expect(fs.existsSync(path.join(h.profileDir, IMPORT_TRANSACTION_FILE))).toBe(false);
    expect(h.management.getState().batches).toHaveLength(1);
  });

  it('keeps import state exact under persistent history failure without leaving a partial transaction', async () => {
    const h = await createHarness();
    await importOne(h);
    const before = profileSnapshot(h);
    const exportDir = writeExport(path.join(h.root, 'export-persistent-history-failure'), { liked: true });
    h.now += 1000;
    const saveSpy = vi.spyOn(h.historyStore, 'save').mockRejectedValue(new Error('persistent history failure'));
    await expect(h.importService.importPaths([exportDir])).rejects.toThrow('persistent history failure');
    saveSpy.mockRestore();
    expect(profileSnapshot(h)).toEqual(before);
    expect(Object.keys(h.libraryService.getLibrary().tracks)).toHaveLength(2);
    expect(h.playlistService.get().playlists.map((playlist) => playlist.name)).toEqual(['Road Trip']);
    expect(h.importStore.get().backups).toHaveLength(1);
    expect(fs.existsSync(path.join(h.profileDir, IMPORT_TRANSACTION_FILE))).toBe(false);
    const reopened = await createHarness({ profileDir: h.profileDir });
    expect(profileSnapshot(reopened)).toEqual(before);
    expect(reopened.management.getState().batches).toHaveLength(1);
  });

  it('recovers interrupted imports from prepared journals and preserves committed imports', async () => {
    const crashSteps: ImportTransactionStep[] = [
      'journal-prepared',
      'library-written',
      'playlists-written',
      'imports-written',
      'history-written',
      'stores-written'
    ];
    for (const crashStep of crashSteps) {
      const h = await createHarness();
      await importOne(h);
      const before = profileSnapshot(h);
      const exportDir = writeExport(path.join(h.root, `export-crash-${crashStep.replace(/-/g, '_')}`), {
        liked: true,
        stream: true
      });
      h.now += 1000;
      h.failStep = crashStep;
      h.failError = new ImportSimulatedCrashError(`import crash ${crashStep}`);
      await expect(h.importService.importPaths([exportDir])).rejects.toBeInstanceOf(ImportSimulatedCrashError);
      expect(fs.existsSync(path.join(h.profileDir, IMPORT_TRANSACTION_FILE)), crashStep).toBe(true);
      const reopened = await createHarness({ profileDir: h.profileDir });
      expect(profileSnapshot(reopened), crashStep).toEqual(before);
      expect(fs.existsSync(path.join(h.profileDir, IMPORT_TRANSACTION_FILE)), crashStep).toBe(false);
      expect(reopened.management.getState().batches).toHaveLength(1);
    }

    const h = await createHarness();
    await importOne(h);
    const exportDir = writeExport(path.join(h.root, 'export-committed-crash'), { liked: true });
    h.now += 1000;
    h.failStep = 'journal-committed';
    h.failError = new ImportSimulatedCrashError('import crash committed');
    await expect(h.importService.importPaths([exportDir])).rejects.toBeInstanceOf(ImportSimulatedCrashError);
    const committed = profileSnapshot(h);
    expect(fs.existsSync(path.join(h.profileDir, IMPORT_TRANSACTION_FILE))).toBe(true);
    const reopened = await createHarness({ profileDir: h.profileDir });
    expect(profileSnapshot(reopened)).toEqual(committed);
    expect(fs.existsSync(path.join(h.profileDir, IMPORT_TRANSACTION_FILE))).toBe(false);
    expect(reopened.management.getState().batches).toHaveLength(2);
    expect(Object.keys(reopened.libraryService.getLibrary().tracks).length).toBeGreaterThan(0);
    expect(Object.keys(reopened.management.getHistory().provenance.tracks).length).toBeGreaterThan(0);
  });

  it('reconciles non-renderer playlist and like mutations before removal decisions', async () => {
    const h = await createHarness();
    const batchId = await importOne(h, { liked: true });
    const importedPlaylist = h.playlistService.get().playlists[0];
    const tracks = Object.values(h.libraryService.getLibrary().tracks);
    const songA = tracks.find((track) => track.title === 'Song A')!;
    const songC = tracks.find((track) => track.title === 'Song C')!;

    await h.playlistService.mutate((playlists) => ({
      ...playlists,
      playlists: playlists.playlists.map((playlist) =>
        playlist.id === importedPlaylist.id
          ? { ...playlist, trackIds: playlist.trackIds.filter((id) => id !== songA.id) }
          : playlist
      )
    }));
    expect(h.management.getHistory().provenance.playlists[importedPlaylist.id]?.manualEdited).toBe(true);
    expect(h.management.getHistory().provenance.playlists[importedPlaylist.id]?.memberships[songA.id]).toBeUndefined();

    await h.playlistService.mutate((playlists) => ({
      ...playlists,
      likedTrackIds: playlists.likedTrackIds.filter((id) => id !== songC.id)
    }));
    await h.playlistService.mutate((playlists) => ({
      ...playlists,
      likedTrackIds: [...playlists.likedTrackIds, songC.id]
    }));
    expect(h.management.getHistory().provenance.likes[songC.id]?.manual).toBe(true);

    const preview = await h.management.previewRemoval([batchId]);
    expect(preview.playlists.keep.find((item) => item.id === importedPlaylist.id)?.reasons).toContain(
      'edited-after-import'
    );
    expect(preview.likes.keep.find((item) => item.id === songC.id)?.reasons).toContain('manual-like');
    expect(preview.tracks.keep.find((item) => item.id === songC.id)?.reasons).toContain('in-liked-songs');
  });

  it('restores removed imports additively and keeps backups for repeated restore', async () => {
    const h = await createHarness();
    const batchId = await importOne(h, { liked: true });
    const preview = await h.management.previewRemoval([batchId]);
    const removal = await h.management.applyRemoval([batchId], preview.planHash);

    const restorePreview = await h.management.previewRestore(removal.backupId);
    expect(restorePreview.playlistsToRestore).toBe(1);
    expect(restorePreview.tracksToRestore).toBe(3);
    expect(restorePreview.likesToRestore).toBe(2);
    expect(restorePreview.alreadyPresent).toEqual({ tracks: 0, playlists: 0, likes: 0 });
    // Preview must remain read-only.
    expect(h.libraryService.getLibrary().tracks).toEqual({});

    const restored = await h.management.applyRestore(removal.backupId, restorePreview.planHash);
    expect(restored).toMatchObject({ playlistsRestored: 1, tracksRestored: 3, likesRestored: 2 });
    expect(Object.keys(h.libraryService.getLibrary().tracks)).toHaveLength(3);
    expect(h.playlistService.get().playlists.map((playlist) => playlist.name)).toEqual(['Road Trip']);
    expect(h.playlistService.get().likedTrackIds).toHaveLength(2);
    expect(h.importStore.get().backups).toHaveLength(1);
    expect(h.management.getState().batches[0]).toMatchObject({ status: 'active' });
    expect(h.management.getState().batches[0].restoredAt).toBeTruthy();
    expect(fs.existsSync(path.join(h.profileDir, IMPORT_BACKUPS_DIR, `${removal.backupId}.json`))).toBe(true);

    const secondPreview = await h.management.previewRestore(removal.backupId);
    expect(secondPreview.alreadyPresent).toEqual({ tracks: 3, playlists: 1, likes: 2 });
    const secondRestore = await h.management.applyRestore(removal.backupId, secondPreview.planHash);
    expect(secondRestore).toMatchObject({ tracksRestored: 0, playlistsRestored: 0, likesRestored: 0 });
  });

  it('restores a large liked library quickly and in its original order', async () => {
    const h = await createHarness();
    const dir = path.join(h.root, 'export-large-likes');
    const accountDir = path.join(dir, 'Spotify Account Data');
    fs.mkdirSync(accountDir, { recursive: true });
    fs.writeFileSync(path.join(accountDir, 'Playlist1.json'), JSON.stringify({ playlists: [] }));
    const likedTracks = Array.from({ length: 2000 }, (_, index) => ({
      artist: `Artist ${index}`,
      album: `Album ${index}`,
      track: `Track ${index}`,
      uri: `spotify:track:L${index.toString(36).toUpperCase().padStart(21, '0')}`
    }));
    fs.writeFileSync(path.join(accountDir, 'YourLibrary.json'), JSON.stringify({ tracks: likedTracks }));

    h.now += 1000;
    const imported = await h.importService.importPaths([dir]);
    expect(imported.backups[0]).toMatchObject({ kind: 'account-data', tracksAdded: 2000, likedAdded: 2000 });
    const beforeLiked = h.playlistService.get().likedTrackIds.slice();
    const beforeTrackOrder = Object.keys(h.libraryService.getLibrary().tracks);
    expect(beforeLiked).toHaveLength(2000);

    const batchId = h.management.getState().batches[0].id;
    const removalPreview = await h.management.previewRemoval([batchId]);
    expect(removalPreview.likes.remove).toHaveLength(2000);
    const removed = await h.management.applyRemoval([batchId], removalPreview.planHash);
    expect(h.playlistService.get().likedTrackIds).toEqual([]);

    const started = Date.now();
    const restorePreview = await h.management.previewRestore(removed.backupId);
    expect(restorePreview.likesToRestore).toBe(2000);
    const restored = await h.management.applyRestore(removed.backupId, restorePreview.planHash);
    const elapsed = Date.now() - started;
    expect(restored).toMatchObject({ tracksRestored: 2000, likesRestored: 2000 });
    expect(h.playlistService.get().likedTrackIds).toEqual(beforeLiked);
    expect(Object.keys(h.libraryService.getLibrary().tracks)).toEqual(beforeTrackOrder);
    expect(elapsed).toBeLessThan(2000);
  });

  it('handles repeated imports with last-active-claimant semantics', async () => {
    const h = await createHarness();
    const exportDir = writeExport(path.join(h.root, 'export-repeat'), { liked: true });
    h.now += 1000;
    await h.importService.importPaths([exportDir]);
    const firstId = h.management.getState().batches[0].id;
    h.now += 1000;
    await h.importService.importPaths([exportDir]);
    const batches = h.management.getState().batches;
    expect(batches).toHaveLength(2);
    const secondId = batches.find((batch) => batch.id !== firstId)!.id;

    const firstPreview = await h.management.previewRemoval([firstId]);
    expect(firstPreview.totals.playlists.removed).toBe(0);
    expect(firstPreview.totals.tracks.removed).toBe(0);
    expect(firstPreview.totals.likes.removed).toBe(0);
    expect(firstPreview.playlists.keep[0].reasons).toContain('shared-with-another-import');
    expect(firstPreview.tracks.keep.every((item) => item.reasons.includes('shared-with-another-import'))).toBe(true);
    await h.management.applyRemoval([firstId], firstPreview.planHash);
    expect(Object.keys(h.libraryService.getLibrary().tracks)).toHaveLength(3);
    expect(h.playlistService.get().playlists).toHaveLength(1);
    expect(h.importStore.get().backups).toHaveLength(1);

    const secondPreview = await h.management.previewRemoval([secondId]);
    expect(secondPreview.totals.playlists.removed).toBe(1);
    expect(secondPreview.totals.tracks.removed).toBe(3);
    expect(secondPreview.totals.likes.removed).toBe(2);
    await h.management.applyRemoval([secondId], secondPreview.planHash);
    expect(h.libraryService.getLibrary().tracks).toEqual({});
    expect(h.importStore.get().backups).toEqual([]);
  });

  it('protects local files, manual playlists, likes and playback history while still removing exclusive items', async () => {
    const h = await createHarness();
    const batchId = await importOne(h, { liked: true });
    const tracks = Object.values(h.libraryService.getLibrary().tracks);
    const byTitle = new Map(tracks.map((track) => [track.title, track]));
    const songA = byTitle.get('Song A')!;
    const songB = byTitle.get('Song B')!;
    const songC = byTitle.get('Song C')!;
    // Manual playlist referencing Song A.
    await h.playlistService.mutate((playlists) => ({
      ...playlists,
      playlists: [
        ...playlists.playlists,
        {
          id: 'pl_manual_mix',
          name: 'My Manual Mix',
          description: '',
          trackIds: [songA.id],
          createdAt: h.now,
          updatedAt: h.now
        }
      ]
    }));
    // Song B has local audio path.
    await h.libraryService.mutateLibrary((library) => ({
      ...library,
      tracks: {
        ...library.tracks,
        [songB.id]: { ...library.tracks[songB.id], path: '/music/band-b/song-b.mp3', source: undefined }
      }
    }));
    // Song C appears in playback history and queue.
    h.setHistoryState({ ...defaultHistoryState(), recentTrackIds: [songC.id], playCounts: { [songC.id]: 1 } });
    h.setPlaybackState({
      version: 1,
      queue: [{ uid: 'q1', trackId: songC.id }],
      currentIndex: 0,
      shuffle: false,
      repeat: 'off',
      volume: 1,
      muted: false,
      positionMs: 0,
      recentlyPlayed: []
    });

    const preview = await h.management.previewRemoval([batchId]);
    expect(preview.playlists.remove.map((item) => item.name)).toEqual(['Road Trip']);
    expect(preview.playlists.keep).toEqual([]);
    expect(h.management.getState().batches).toHaveLength(1);
    expect(h.playlistService.get().playlists.map((playlist) => playlist.name)).toContain('My Manual Mix');
    expect(preview.tracks.remove).toHaveLength(0);
    expect(preview.tracks.keep).toHaveLength(3);
    expect(preview.tracks.keep.find((item) => item.id === songA.id)!.reasons).toContain('used-in-manual-playlist');
    expect(preview.tracks.keep.find((item) => item.id === songB.id)!.reasons).toEqual(
      expect.arrayContaining(['local-or-downloaded-file'])
    );
    expect(preview.tracks.keep.find((item) => item.id === songC.id)!.reasons).toEqual(
      expect.arrayContaining(['in-playback-history', 'in-queue'])
    );
    // Likes for Song A and Song C are removed; Song C remains protected by history,
    // and Song A by the manual playlist.
    expect(preview.likes.remove.map((item) => item.title).sort()).toEqual(['Song A', 'Song C']);
    expect(preview.totals.protected.overlapping).toBeGreaterThan(0);
    expect(
      preview.totals.protected.reasonTags - preview.totals.protected.overlapping
    ).toBe(preview.totals.protected.unique);

    await h.management.applyRemoval([batchId], preview.planHash);
    expect(h.libraryService.getLibrary().tracks[songA.id]).toBeDefined();
    expect(h.libraryService.getLibrary().tracks[songB.id]).toBeDefined();
    expect(h.libraryService.getLibrary().tracks[songC.id]).toBeDefined();
    expect(h.playlistService.get().playlists.map((playlist) => playlist.name)).toEqual(['My Manual Mix']);
    expect(h.playlistService.get().likedTrackIds).toEqual([]);
  });

  it('protects edited imported playlists and treats manual saves/re-likes as protected', async () => {
    const h = await createHarness();
    const batchId = await importOne(h, { liked: true });
    const edited = await h.playlistService.mutate((playlists) => ({
      ...playlists,
      playlists: playlists.playlists.map((playlist) =>
        playlist.name === 'Road Trip' ? { ...playlist, name: 'Road Trip Edited', updatedAt: h.now + 50 } : playlist
      )
    }));
    expect(edited.playlists.find((playlist) => playlist.id === edited.playlists[0].id)?.name).toBe('Road Trip Edited');

    // Simulate renderer manual unlike then manual re-like for Song C.
    const songC = Object.values(h.libraryService.getLibrary().tracks).find((track) => track.title === 'Song C')!;
    const beforeUnlike = h.playlistService.get();
    const afterUnlike = await h.playlistService.saveFromRenderer({
      ...beforeUnlike,
      likedTrackIds: beforeUnlike.likedTrackIds.filter((id) => id !== songC.id)
    });
    await h.management.reconcileManualPlaylistSave(beforeUnlike, afterUnlike);
    const beforeRelike = h.playlistService.get();
    const afterRelike = await h.playlistService.saveFromRenderer({
      ...beforeRelike,
      likedTrackIds: [...beforeRelike.likedTrackIds, songC.id]
    });
    await h.management.reconcileManualPlaylistSave(beforeRelike, afterRelike);

    const preview = await h.management.previewRemoval([batchId]);
    const editedPreview = preview.playlists.keep.find((item) => item.id === edited.playlists[0].id);
    expect(editedPreview?.reasons).toContain('edited-after-import');
    const manualLike = preview.likes.keep.find((item) => item.id === songC.id);
    expect(manualLike?.reasons).toContain('manual-like');
    expect(preview.tracks.keep.find((item) => item.id === songC.id)?.reasons).toContain('in-liked-songs');
  });

  it('serializes renderer playlist saves through savePlaylistsWithReconcile without deadlocking', async () => {
    const h = await createHarness();
    const batchId = await importOne(h, { liked: true });
    const before = h.playlistService.get();
    const saved = await h.management.savePlaylistsWithReconcile(() =>
      h.playlistService.saveFromRenderer(
        {
          ...before,
          playlists: before.playlists.map((playlist) => ({
            ...playlist,
            name: 'Road Trip Edited in Renderer'
          }))
        },
        { internal: true }
      )
    );
    expect(saved.playlists[0].name).toBe('Road Trip Edited in Renderer');
    const preview = await h.management.previewRemoval([batchId]);
    expect(preview.playlists.keep.find((item) => item.id === saved.playlists[0].id)?.reasons).toContain(
      'edited-after-import'
    );
  });

  it('rejects stale previews and tampered backups without mutating stores', async () => {
    const h = await createHarness();
    const batchId = await importOne(h, { liked: true });
    const preview = await h.management.previewRemoval([batchId]);
    // Change the playlist after preview in a way that changes the removal plan.
    await h.playlistService.mutate((playlists) => ({
      ...playlists,
      playlists: playlists.playlists.map((playlist, index) =>
        index === 0 ? { ...playlist, name: 'Edited After Preview', updatedAt: playlist.updatedAt + 10 } : playlist
      )
    }));
    const before = profileSnapshot(h);
    await expect(h.management.applyRemoval([batchId], preview.planHash)).rejects.toThrow(/changed after the preview/);
    expect(profileSnapshot(h)).toEqual(before);

    const freshPreview = await h.management.previewRemoval([batchId]);
    const result = await h.management.applyRemoval([batchId], freshPreview.planHash);
    const backupPath = path.join(h.profileDir, IMPORT_BACKUPS_DIR, `${result.backupId}.json`);
    const file = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    file.payload.removedTracks[0].track.title = 'Tampered';
    fs.writeFileSync(backupPath, JSON.stringify(file));
    await expect(h.management.previewRestore(result.backupId)).rejects.toThrow(/integrity|checksum/i);
  });

  it('reconciles legacy imports.json entries into legacy batches without claiming existing items', async () => {
    const root = makeTempDir('muify-legacy-migration-');
    temps.push(root);
    const profileDir = path.join(root, 'profile');
    fs.mkdirSync(profileDir, { recursive: true });
    const exportDir = writeExport(path.join(root, 'export'), { liked: true });
    const { inputs } = await readImportSource(exportDir);
    const backups = parseSpotifyBackupFiles(inputs);
    const timestamp = 1_700_000_000_000;
    const applied = applyImportedBackups(emptyLibrary(), emptyPlaylists(), backups, timestamp);
    fs.writeFileSync(path.join(profileDir, 'library.json'), JSON.stringify(applied.library));
    fs.writeFileSync(path.join(profileDir, 'playlists.json'), JSON.stringify(applied.playlists));
    fs.writeFileSync(
      path.join(profileDir, 'imports.json'),
      JSON.stringify({
        version: 1,
        lastImportAt: timestamp,
        backups: [
          {
            backupName: 'Spotify Account Data',
            kind: 'account-data',
            sourceLabel: 'export',
            tracksAdded: backups[0].tracks.length,
            tracksUpdated: 0,
            playlistsCreated: backups[0].playlists.length,
            playlistsUpdated: 0,
            playlistsSkipped: 0,
            likedAdded: backups[0].likedTrackIds.length,
            totalTracks: backups[0].tracks.length,
            totalPlaylists: backups[0].playlists.length,
            importedAt: timestamp
          }
        ]
      })
    );
    const h = await createHarness({ profileDir });
    const state = h.management.getState();
    expect(state.batches).toHaveLength(1);
    expect(state.batches[0].provenanceVersion).toBeNull();
    expect(state.batches[0].id).toMatch(/^imp_legacy_/);
    const history = h.management.getHistory();
    expect(history.provenance.tracks).toEqual({});
    expect(history.provenance.playlists).toEqual({});
    expect(history.provenance.likes).toEqual({});
    await expect(h.management.previewRemoval([state.batches[0].id])).rejects.toThrow(/Legacy imports require cleanup/);
  });

  it('removes verified legacy playlists, explicit-URI tracks and likes while protecting edited playlists, and restores them', async () => {
    const timestamp = 1_700_000_000_000;
    const { h, exportDir, batchId } = await createLegacyHarness(
      { twoPlaylists: true },
      {
        timestamp,
        mutateProfile(profile) {
          profile.playlists = {
            ...profile.playlists,
            playlists: profile.playlists.playlists.map((playlist) =>
              playlist.name === 'Focus'
                ? { ...playlist, name: 'Focus Edited', updatedAt: timestamp + 50 }
                : playlist
            )
          };
        }
      }
    );
    const libraryBefore = JSON.parse(JSON.stringify(h.libraryService.getLibrary())) as LibraryData;
    const likedBefore = h.playlistService.get().likedTrackIds.slice();
    const preview = await h.management.previewLegacyCleanup(batchId, [exportDir]);
    expect(preview.mode).toBe('legacy-cleanup');
    expect(preview.options).toEqual({ includeAmbiguousTracks: false });
    expect(preview.playlists.remove.map((item) => item.name)).toEqual(['Road Trip']);
    expect(preview.playlists.keep.find((item) => item.name === 'Focus Edited')?.reasons).toEqual(
      expect.arrayContaining(['modified', 'edited-after-import'])
    );
    expect(preview.tracks.remove.map((item) => item.title).sort()).toEqual(['Song A', 'Song B']);
    expect(preview.tracks.remove.every((item) => item.reasons.includes('verified'))).toBe(true);
    expect(preview.tracks.keep).toEqual([
      expect.objectContaining({ title: 'Song F', reasons: ['used-in-playlist'] })
    ]);
    expect(preview.likes.remove).toEqual([]);
    expect(preview.ambiguous).toMatchObject({ total: 0, selectedCount: 0, tracks: [] });
    expect(preview.totals.tracks).toEqual({
      scope: 3,
      removed: 2,
      kept: 1,
      ambiguous: 0,
      ambiguousSelected: 0
    });
    await expect(h.management.applyLegacyCleanup(batchId, [exportDir], preview.planHash)).rejects.toThrow(
      /Confirm the selected removal scope/
    );
    await expect(h.management.previewRestore('missing-backup')).rejects.toThrow();

    const result = await h.management.applyLegacyCleanup(batchId, [exportDir], preview.planHash, {
      includeAmbiguousTracks: false,
      confirmSelectedScope: true
    });
    expect(result.counts).toMatchObject({
      playlistsRemoved: 1,
      tracksRemoved: 2,
      likesRemoved: 0,
      ambiguousTracksRemoved: 0,
      ambiguousTracksKept: 0
    });
    expect(h.playlistService.get().playlists.map((playlist) => playlist.name)).toEqual(['Focus Edited']);
    expect(Object.values(h.libraryService.getLibrary().tracks).map((track) => track.title)).toEqual(['Song F']);
    expect(h.playlistService.get().likedTrackIds).toEqual(likedBefore);
    expect(h.importStore.get().backups).toEqual([]);
    expect(h.management.getState().batches[0].status).toBe('removed');

    const restorePreview = await h.management.previewRestore(result.backupId);
    expect(restorePreview.playlistsToRestore).toBe(1);
    expect(restorePreview.tracksToRestore).toBe(2);
    await h.management.applyRestore(result.backupId, restorePreview.planHash);
    expect(h.playlistService.get().playlists.map((playlist) => playlist.name).sort()).toEqual([
      'Focus Edited',
      'Road Trip'
    ]);
    expect(canonicalHash(h.libraryService.getLibrary())).toBe(canonicalHash(libraryBefore));
    expect(h.playlistService.get().likedTrackIds).toEqual(likedBefore);
    expect(h.management.getState().batches[0].status).toBe('active');
  });

  it('keeps legacy file selection and preview read-only without backups, journal, or state changes', async () => {
    const { h, exportDir, batchId } = await createLegacyHarness({
      twoPlaylists: true,
      liked: true,
      stream: true
    });
    const before = profileSnapshot(h);
    const preview = await h.management.previewLegacyCleanup(batchId, [exportDir]);
    expect(preview.mode).toBe('legacy-cleanup');
    expect(preview.planHash).toMatch(/^[a-f0-9]{64}$/);
    expect(profileSnapshot(h)).toEqual(before);
    const backupsDir = path.join(h.profileDir, IMPORT_BACKUPS_DIR);
    expect(fs.existsSync(backupsDir) ? fs.readdirSync(backupsDir) : []).toEqual([]);
    expect(fs.existsSync(path.join(h.profileDir, IMPORT_TRANSACTION_FILE))).toBe(false);
  });

  it('rolls back every failed transaction step to the exact pre-state and removes the journal', async () => {
    const steps: ImportTransactionStep[] = [
      'journal-prepared',
      'library-written',
      'playlists-written',
      'imports-written',
      'history-written',
      'stores-written',
      'journal-committed'
    ];
    for (const failStep of steps) {
      const h = await createHarness();
      const batchId = await importOne(h, { liked: true });
      const preview = await h.management.previewRemoval([batchId]);
      const before = profileSnapshot(h);
      h.failStep = failStep;
      h.failError = new Error(`boom ${failStep}`);
      await expect(h.management.applyRemoval([batchId], preview.planHash)).rejects.toThrow(`boom ${failStep}`);
      expect(profileSnapshot(h), failStep).toEqual(before);
      expect(fs.existsSync(path.join(h.profileDir, IMPORT_TRANSACTION_FILE)), failStep).toBe(false);
      expect(h.management.getState().batches[0].status).toBe('active');
    }
  });

  it('recovers a simulated crash before commit to the exact pre-state and keeps committed state', async () => {
    const crashSteps: ImportTransactionStep[] = [
      'journal-prepared',
      'library-written',
      'playlists-written',
      'imports-written',
      'history-written'
    ];
    for (const crashStep of crashSteps) {
      const h = await createHarness();
      const batchId = await importOne(h, { liked: true });
      const preview = await h.management.previewRemoval([batchId]);
      const before = profileSnapshot(h);
      h.failStep = crashStep;
      h.failError = new ImportSimulatedCrashError(`crash ${crashStep}`);
      await expect(h.management.applyRemoval([batchId], preview.planHash)).rejects.toBeInstanceOf(
        ImportSimulatedCrashError
      );
      expect(fs.existsSync(path.join(h.profileDir, IMPORT_TRANSACTION_FILE)), crashStep).toBe(true);
      const reopened = await createHarness({ profileDir: h.profileDir });
      expect(profileSnapshot(reopened), crashStep).toEqual(before);
      expect(fs.existsSync(path.join(h.profileDir, IMPORT_TRANSACTION_FILE)), crashStep).toBe(false);
      expect(reopened.management.getState().batches[0].status).toBe('active');
    }

    // Crash after commit: startup keeps the committed removal state.
    const h = await createHarness();
    const batchId = await importOne(h, { liked: true });
    const preview = await h.management.previewRemoval([batchId]);
    h.failStep = 'journal-committed';
    h.failError = new ImportSimulatedCrashError('crash committed');
    await expect(h.management.applyRemoval([batchId], preview.planHash)).rejects.toBeInstanceOf(
      ImportSimulatedCrashError
    );
    const committedSnapshot = profileSnapshot(h);
    const reopened = await createHarness({ profileDir: h.profileDir });
    expect(profileSnapshot(reopened)).toEqual(committedSnapshot);
    expect(fs.existsSync(path.join(h.profileDir, IMPORT_TRANSACTION_FILE))).toBe(false);
    expect(reopened.libraryService.getLibrary().tracks).toEqual({});
    expect(reopened.management.getState().batches[0].status).toBe('removed');
  });

  it('rolls back a failed restore to the post-removal state', async () => {
    const h = await createHarness();
    const batchId = await importOne(h, { liked: true });
    const removalPreview = await h.management.previewRemoval([batchId]);
    const removal = await h.management.applyRemoval([batchId], removalPreview.planHash);
    const restorePreview = await h.management.previewRestore(removal.backupId);
    const before = profileSnapshot(h);
    h.failStep = 'playlists-written';
    h.failError = new Error('restore failed');
    await expect(h.management.applyRestore(removal.backupId, restorePreview.planHash)).rejects.toThrow(
      'restore failed'
    );
    expect(profileSnapshot(h)).toEqual(before);
    expect(fs.existsSync(path.join(h.profileDir, IMPORT_TRANSACTION_FILE))).toBe(false);
    expect(h.libraryService.getLibrary().tracks).toEqual({});
  });

  it('preserves later edits and additions when restoring an earlier removal', async () => {
    const h = await createHarness();
    const batchId = await importOne(h, { liked: true });
    const preview = await h.management.previewRemoval([batchId]);
    const removal = await h.management.applyRemoval([batchId], preview.planHash);
    // User creates a manual playlist and later re-imports the same export.
    const exportDir = writeExport(path.join(h.root, 'export-reimport'), { liked: true });
    h.now += 1000;
    await h.importService.importPaths([writeExport(path.join(h.root, 'export-reimport-2'), { liked: true })]);
    const reimportedAt = h.now;
    await h.playlistService.mutate((playlists) => ({
      ...playlists,
      playlists: [
        ...playlists.playlists,
        {
          id: 'pl_after_removal',
          name: 'Added After Removal',
          description: 'Keep me',
          trackIds: [],
          createdAt: h.now + 10,
          updatedAt: h.now + 10
        }
      ]
    }));
    const restorePreview = await h.management.previewRestore(removal.backupId);
    expect(restorePreview.alreadyPresent.tracks).toBe(3);
    expect(restorePreview.alreadyPresent.playlists).toBe(1);
    expect(restorePreview.alreadyPresent.likes).toBe(2);
    await h.management.applyRestore(removal.backupId, restorePreview.planHash);
    expect(h.playlistService.get().playlists.map((playlist) => playlist.name)).toEqual(
      expect.arrayContaining(['Road Trip', 'Added After Removal'])
    );
    expect(h.playlistService.get().playlists.find((playlist) => playlist.id === 'pl_after_removal')?.name).toBe(
      'Added After Removal'
    );
    expect(h.management.getState().batches.filter((batch) => batch.status === 'active')).toHaveLength(2);
    expect(h.management.getState().batches.find((batch) => batch.id === batchId)?.restoredAt).toBeTruthy();
    expect(h.importStore.get().backups[0].importedAt).toBe(reimportedAt);

    // Remove the re-imported batch: the restored old batch still claims items so they stay.
    const laterBatch = h.management
      .getState()
      .batches.find((batch) => batch.id !== batchId && batch.status === 'active' && batch.provenanceVersion === 1)!;
    const laterPreview = await h.management.previewRemoval([laterBatch.id]);
    expect(laterPreview.totals.tracks.removed).toBe(0);
    expect(laterPreview.tracks.keep.every((item) => item.reasons.includes('shared-with-another-import'))).toBe(true);
  });


  it('previews and removes a combined group once, then restores the group', async () => {
    const h = await createHarness();
    const exportDir = writeExport(path.join(h.root, 'export-combined'), { liked: true });
    h.now += 1000;
    await h.importService.importPaths([exportDir]);
    h.now += 1000;
    await h.importService.importPaths([exportDir]);
    const batchIds = h.management.getState().batches.map((batch) => batch.id);
    expect(batchIds).toHaveLength(2);

    const preview = await h.management.previewRemoval(batchIds);
    expect(preview.totals).toEqual({
      playlists: { scope: 1, removed: 1, kept: 0 },
      tracks: { scope: 3, removed: 3, kept: 0 },
      likes: { scope: 2, removed: 2, kept: 0 },
      protected: { unique: 0, reasonTags: 0, overlapping: 0 }
    });
    const result = await h.management.applyRemoval(batchIds, preview.planHash);
    expect(result.batchIds.sort()).toEqual(batchIds.slice().sort());
    expect(h.libraryService.getLibrary().tracks).toEqual({});
    const removed = h.management.getState().batches;
    expect(removed.every((batch) => batch.status === 'removed')).toBe(true);
    expect(new Set(removed.map((batch) => batch.removalGroupId)).size).toBe(1);

    const restorePreview = await h.management.previewRestore(result.backupId);
    expect(restorePreview.batches).toHaveLength(2);
    const restored = await h.management.applyRestore(result.backupId, restorePreview.planHash);
    expect(restored.batchIds.sort()).toEqual(batchIds.slice().sort());
    expect(h.management.getState().batches.every((batch) => batch.status === 'active')).toBe(true);
    expect(Object.keys(h.libraryService.getLibrary().tracks)).toHaveLength(3);
    expect(h.playlistService.get().playlists).toHaveLength(1);
    expect(h.playlistService.get().likedTrackIds).toHaveLength(2);
  });

  it('removes only imported memberships from an unmodified existing playlist and preserves manual members', async () => {
    const h = await createHarness();
    const exportDir = writeExport(path.join(h.root, 'export-existing-playlist'));
    const { inputs } = await readImportSource(exportDir);
    const parsed = parseSpotifyBackupFiles(inputs)[0];
    const expectedPlaylist = parsed.playlists[0];
    const manualTrack = makeTrack({
      id: 't_aaaaaaaaaaaaaaaa',
      title: 'Manual Local Song',
      path: '/music/manual.mp3',
      source: undefined
    });
    await h.libraryService.mutateLibrary((library) => ({
      ...library,
      tracks: { ...library.tracks, [manualTrack.id]: manualTrack }
    }));
    await h.playlistService.mutate((playlists) => ({
      ...playlists,
      playlists: [
        ...playlists.playlists,
        {
          id: expectedPlaylist.id,
          name: 'Existing Mix',
          description: 'manual playlist',
          trackIds: [manualTrack.id],
          createdAt: 1000,
          updatedAt: 1000
        }
      ]
    }));
    h.now += 1000;
    await h.importService.importPaths([exportDir]);
    const batchId = h.management.getState().batches[0].id;
    expect(h.playlistService.get().playlists[0].trackIds.length).toBe(3);

    const preview = await h.management.previewRemoval([batchId]);
    expect(preview.playlists.remove).toEqual([]);
    expect(preview.playlists.keep).toHaveLength(1);
    expect(preview.playlists.keep[0].reasons).toContain('not-import-created');
    expect(preview.tracks.remove).toHaveLength(2);
    await h.management.applyRemoval([batchId], preview.planHash);

    const remaining = h.playlistService.get().playlists;
    expect(remaining).toHaveLength(1);
    expect(remaining[0].name).toBe('Existing Mix');
    expect(remaining[0].description).toBeTruthy();
    expect(remaining[0].trackIds).toEqual([manualTrack.id]);
    expect(h.libraryService.getLibrary().tracks[manualTrack.id]).toBeDefined();
    expect(Object.keys(h.libraryService.getLibrary().tracks)).toHaveLength(1);
  });

  it('recovers a simulated crash during restore to the exact post-removal state', async () => {
    const h = await createHarness();
    const batchId = await importOne(h, { liked: true });
    const preview = await h.management.previewRemoval([batchId]);
    const removal = await h.management.applyRemoval([batchId], preview.planHash);
    const restorePreview = await h.management.previewRestore(removal.backupId);
    const before = profileSnapshot(h);
    h.failStep = 'history-written';
    h.failError = new ImportSimulatedCrashError('restore crash');
    await expect(h.management.applyRestore(removal.backupId, restorePreview.planHash)).rejects.toBeInstanceOf(
      ImportSimulatedCrashError
    );
    expect(fs.existsSync(path.join(h.profileDir, IMPORT_TRANSACTION_FILE))).toBe(true);
    const reopened = await createHarness({ profileDir: h.profileDir });
    expect(profileSnapshot(reopened)).toEqual(before);
    expect(fs.existsSync(path.join(h.profileDir, IMPORT_TRANSACTION_FILE))).toBe(false);
    expect(reopened.libraryService.getLibrary().tracks).toEqual({});
    expect(reopened.management.getState().batches[0].status).toBe('removed');
  });

  it('shows imports made by a downgraded build as legacy rows after re-upgrade', async () => {
    const h = await createHarness();
    const batchId = await importOne(h);
    const imports = JSON.parse(fs.readFileSync(path.join(h.profileDir, 'imports.json'), 'utf8')) as ImportStatus;
    const downgradedImport = {
      ...imports.backups[0],
      tracksAdded: 1,
      playlistsCreated: 0,
      importedAt: h.now + 50_000
    };
    fs.writeFileSync(
      path.join(h.profileDir, 'imports.json'),
      JSON.stringify({ ...imports, lastImportAt: downgradedImport.importedAt, backups: [downgradedImport] })
    );
    const reopened = await createHarness({ profileDir: h.profileDir });
    const batches = reopened.management.getState().batches;
    expect(batches.find((batch) => batch.id === batchId)?.provenanceVersion).toBe(1);
    expect(batches.some((batch) => batch.provenanceVersion === null && batch.importedAt === downgradedImport.importedAt)).toBe(
      true
    );
  });

  it('uses natural Persian import terminology consistently in Spotify import strings', () => {
    expect(translate('fa', 'sources.spotify.title')).toContain('وارد کردن');
    expect(translate('fa', 'sources.spotify.title')).not.toContain('درون‌ریزی');
    expect(translate('fa', 'sources.spotify.importFiles')).toContain('وارد کردن');
    expect(translate('fa', 'sources.spotify.importFolder')).toContain('وارد کردن');
    expect(translate('fa', 'sources.spotify.importedAria')).toContain('واردشده');
    expect(translate('fa', 'imports.history.title')).toContain('اطلاعات واردشده');
    expect(translate('fa', 'settings.library.manageImports')).toBe('مدیریت اطلاعات واردشده');
    expect(translate('fa', 'imports.undoRemoval')).toBe('بازگردانی اطلاعات');
    expect(translate('fa', 'imports.confirmScope')).toContain('بررسی کردم');
  });


  it('prunes stale claims on load and never claims existing orphan objects', async () => {
    const h = await createHarness();
    const batchId = await importOne(h, { liked: true });
    const history = JSON.parse(fs.readFileSync(path.join(h.profileDir, IMPORT_HISTORY_FILE), 'utf8')) as ImportHistoryData;
    const existingTrackId = Object.keys(history.provenance.tracks)[0];
    history.provenance.tracks[existingTrackId].claimedBy.push('imp_removed_unknown');
    history.provenance.tracks['t_bbbbbbbbbbbbbbbb'] = {
      createdBy: 'imp_removed_unknown',
      claimedBy: [batchId]
    };
    history.batches.push({
      id: 'imp_removed_unknown',
      kind: 'account-data',
      backupName: 'Removed Batch',
      sourceLabel: 'old-export',
      importedAt: h.now - 5000,
      status: 'removed',
      removedAt: h.now - 4000,
      restoredAt: null,
      removalGroupId: 'grp_old',
      restoreBackupId: null,
      provenanceVersion: 1,
      counts: {
        tracksAdded: 0,
        tracksUpdated: 0,
        playlistsCreated: 0,
        playlistsUpdated: 0,
        playlistsSkipped: 0,
        likedAdded: 0,
        totalTracks: 0,
        totalPlaylists: 0
      }
    });
    fs.writeFileSync(path.join(h.profileDir, IMPORT_HISTORY_FILE), JSON.stringify(history));
    const reopened = await createHarness({ profileDir: h.profileDir });
    const pruned = reopened.management.getHistory();
    expect(pruned.provenance.tracks[existingTrackId].claimedBy).not.toContain('imp_removed_unknown');
    expect(pruned.provenance.tracks['t_bbbbbbbbbbbbbbbb']).toBeUndefined();
    expect(Object.keys(pruned.provenance.tracks)).toHaveLength(3);
    // Existing objects without provenance (e.g. Local Files or manual data) are not claimed on load.
    expect(Object.keys(pruned.provenance.playlists)).toHaveLength(1);
  });


  it('offers conservative and explicitly opted-in legacy ambiguous removal with evidence and fresh reimport', async () => {
    const { h, exportDir, batchId } = await createLegacyHarness({
      twoPlaylists: true,
      liked: true,
      stream: true
    });
    const beforeLibrary = JSON.parse(JSON.stringify(h.libraryService.getLibrary())) as LibraryData;
    const beforePlaylists = JSON.parse(JSON.stringify(h.playlistService.get())) as PlaylistsData;
    const conservative = await h.management.previewLegacyCleanup(batchId, [exportDir]);
    expect(conservative.options).toEqual({ includeAmbiguousTracks: false });
    expect(conservative.playlists.remove).toHaveLength(3);
    expect(conservative.tracks.remove.map((item) => item.title).sort()).toEqual(
      ['Song A', 'Song B', 'Song C', 'Song F']
    );
    expect(conservative.tracks.remove.every((item) => item.reasons.includes('verified'))).toBe(true);
    expect(conservative.tracks.remove.some((item) => item.ambiguous)).toBe(false);
    expect(conservative.likes.remove).toHaveLength(2);
    expect(conservative.ambiguous).toMatchObject({ total: 1, selectedCount: 0 });
    expect(conservative.ambiguous?.tracks).toHaveLength(1);
    const ambiguous = conservative.ambiguous!.tracks[0];
    expect(ambiguous).toMatchObject({
      title: 'Song D',
      reasons: ['ambiguous-ownership'],
      ambiguous: true
    });
    expect(ambiguous.evidence).toEqual(
      expect.arrayContaining([
        'spotify-source',
        'metadata-only',
        'no-spotify-uri',
        'deterministic-export-id',
        'export-metadata',
        'initial-import-timestamp',
        'protected-reference-clear'
      ])
    );
    expect(ambiguous.reasons).not.toContain('verified');
    expect(conservative.totals.tracks).toEqual({
      scope: 5,
      removed: 4,
      kept: 0,
      ambiguous: 1,
      ambiguousSelected: 0
    });

    const optIn = await h.management.previewLegacyCleanup(batchId, [exportDir], {
      includeAmbiguousTracks: true
    });
    expect(optIn.planHash).not.toBe(conservative.planHash);
    expect(optIn.options).toEqual({ includeAmbiguousTracks: true });
    expect(optIn.tracks.remove).toHaveLength(5);
    const optedAmbiguous = optIn.tracks.remove.find((item) => item.ambiguous);
    expect(optedAmbiguous).toMatchObject({
      title: 'Song D',
      reasons: ['ambiguous-ownership'],
      ambiguous: true
    });
    expect(optedAmbiguous?.reasons).not.toContain('verified');
    expect(optIn.ambiguous).toMatchObject({ total: 1, selectedCount: 1 });
    expect(optIn.totals.tracks).toEqual({
      scope: 5,
      removed: 5,
      kept: 0,
      ambiguous: 1,
      ambiguousSelected: 1
    });

    // Consent and stale-option checks: the opt-in must be explicit and match the preview.
    await expect(h.management.applyLegacyCleanup(batchId, [exportDir], conservative.planHash)).rejects.toThrow(
      /Confirm the selected removal scope/
    );
    await expect(
      h.management.applyLegacyCleanup(batchId, [exportDir], optIn.planHash, {
        includeAmbiguousTracks: false,
        confirmSelectedScope: true
      })
    ).rejects.toThrow(/changed after the preview/);
    await expect(
      h.management.applyLegacyCleanup(batchId, [exportDir], conservative.planHash, {
        includeAmbiguousTracks: true,
        confirmSelectedScope: true
      })
    ).rejects.toThrow(/changed after the preview/);

    // Conservative removal leaves the ambiguous metadata-only track untouched.
    const conservativeResult = await h.management.applyLegacyCleanup(batchId, [exportDir], conservative.planHash, {
      includeAmbiguousTracks: false,
      confirmSelectedScope: true
    });
    expect(conservativeResult.counts).toMatchObject({
      playlistsRemoved: 3,
      tracksRemoved: 4,
      likesRemoved: 2,
      ambiguousTracksRemoved: 0,
      ambiguousTracksKept: 1
    });
    expect(Object.values(h.libraryService.getLibrary().tracks).map((track) => track.title)).toEqual(['Song D']);
    expect(h.playlistService.get().playlists).toEqual([]);
    expect(h.playlistService.get().likedTrackIds).toEqual([]);
    expect(h.importStore.get().backups).toEqual([]);
    expect(h.management.getState().batches[0].lastRemoval?.ambiguousTracksKept).toBe(1);

    // Restore brings back every removed playlist, track and like exactly.
    const restorePreview = await h.management.previewRestore(conservativeResult.backupId);
    expect(restorePreview).toMatchObject({
      playlistsToRestore: 3,
      tracksToRestore: 4,
      likesToRestore: 2
    });
    await h.management.applyRestore(conservativeResult.backupId, restorePreview.planHash);
    expect(canonicalHash(h.libraryService.getLibrary())).toBe(canonicalHash(beforeLibrary));
    expect(canonicalHash(h.playlistService.get())).toBe(canonicalHash(beforePlaylists));
    expect(h.management.getState().batches[0].status).toBe('active');

    // Full opt-in removal, then fresh reimport of the export.
    const fullPreview = await h.management.previewLegacyCleanup(batchId, [exportDir], {
      includeAmbiguousTracks: true
    });
    const fullResult = await h.management.applyLegacyCleanup(batchId, [exportDir], fullPreview.planHash, {
      includeAmbiguousTracks: true,
      confirmSelectedScope: true
    });
    expect(fullResult.counts).toMatchObject({
      playlistsRemoved: 3,
      tracksRemoved: 5,
      likesRemoved: 2,
      ambiguousTracksRemoved: 1,
      ambiguousTracksKept: 0
    });
    expect(h.libraryService.getLibrary().tracks).toEqual({});
    expect(h.playlistService.get().playlists).toEqual([]);
    expect(h.playlistService.get().likedTrackIds).toEqual([]);
    expect(h.management.getState().batches[0].lastRemoval?.ambiguousTracksRemoved).toBe(1);

    await h.importService.importPaths([exportDir]);
    expect(Object.keys(h.libraryService.getLibrary().tracks)).toHaveLength(5);
    expect(h.playlistService.get().playlists.map((playlist) => playlist.name).sort()).toEqual([
      'Focus',
      'Road Trip',
      'Spotify Account Data History'
    ]);
    expect(h.playlistService.get().likedTrackIds).toHaveLength(2);
    expect(h.management.getState().batches.filter((batch) => batch.status === 'active')).toHaveLength(1);
    expect(h.management.getState().batches.find((batch) => batch.status === 'active')?.provenanceVersion).toBe(1);
  });

  it('never offers protected or insufficiently supported legacy items for ambiguous opt-in', async () => {
    const timestamp = 1_700_000_000_000;
    const { h, exportDir, batchId } = await createLegacyHarness(
      { twoPlaylists: true, liked: true, stream: true },
      {
        timestamp,
        mutateExport(exportDir) {
          fs.writeFileSync(
            path.join(exportDir, 'Spotify Account Data', 'StreamingHistory_music_0.json'),
            JSON.stringify([
              { endTime: '2025-01-01 00:00', artistName: 'Band D', trackName: 'Song D', msPlayed: 120000 },
              { endTime: '2025-01-02 00:00', artistName: 'Band E', trackName: 'Song E', msPlayed: 90000 }
            ])
          );
        },
        mutateProfile(profile) {
          const tracks = Object.values(profile.library.tracks);
          const byTitle = new Map(tracks.map((track) => [track.title, track]));
          // Manual metadata modification on an ambiguous track.
          byTitle.get('Song D')!.updatedAt = timestamp + 500;
          // Local audio path on an explicit-URI track.
          byTitle.get('Song F')!.path = '/music/song-f.mp3';
          // Ambiguous track referenced by a manual playlist.
          const songE = byTitle.get('Song E')!;
          profile.playlists = {
            ...profile.playlists,
            playlists: [
              ...profile.playlists.playlists,
              {
                id: 'pl_manual_legacy',
                name: 'Manual Legacy Keep',
                description: '',
                trackIds: [songE.id],
                createdAt: timestamp + 10,
                updatedAt: timestamp + 10
              }
            ]
          };
        }
      }
    );
    const byTitle = new Map(Object.values(h.libraryService.getLibrary().tracks).map((track) => [track.title, track]));
    const songB = byTitle.get('Song B')!;
    const songC = byTitle.get('Song C')!;
    h.setHistoryState({
      ...defaultHistoryState(),
      recentTrackIds: [songC.id],
      playCounts: { [songC.id]: 1 }
    });
    // Another active tracked import shares Song B.
    const history = JSON.parse(JSON.stringify(h.management.getHistory())) as ImportHistoryData;
    history.batches.push({
      id: 'imp_other_tracked',
      kind: 'account-data',
      backupName: 'Spotify Account Data',
      sourceLabel: 'other',
      importedAt: timestamp + 1000,
      status: 'active',
      removedAt: null,
      restoredAt: null,
      removalGroupId: null,
      restoreBackupId: null,
      provenanceVersion: 1,
      counts: {
        tracksAdded: 0,
        tracksUpdated: 0,
        playlistsCreated: 0,
        playlistsUpdated: 0,
        playlistsSkipped: 0,
        likedAdded: 0,
        totalTracks: 0,
        totalPlaylists: 0
      }
    });
    history.provenance.tracks[songB.id] = {
      createdBy: 'imp_other_tracked',
      claimedBy: ['imp_other_tracked']
    };
    await h.historyStore.save(history);

    const preview = await h.management.previewLegacyCleanup(batchId, [exportDir], {
      includeAmbiguousTracks: true
    });
    expect(preview.ambiguous).toMatchObject({ total: 0, selectedCount: 0, tracks: [] });
    expect(preview.tracks.remove.map((item) => item.title)).toEqual(['Song A']);
    expect(preview.likes.remove.map((item) => item.title)).toEqual(['Song A']);
    const keepByTitle = new Map(preview.tracks.keep.map((item) => [item.title, item]));
    expect(keepByTitle.get('Song B')?.reasons).toContain('shared-with-another-import');
    expect(keepByTitle.get('Song C')?.reasons).toEqual(
      expect.arrayContaining(['in-playback-history', 'in-liked-songs'])
    );
    expect(keepByTitle.get('Song D')?.reasons).toContain('edited-after-import');
    expect(keepByTitle.get('Song E')?.reasons).toContain('used-in-manual-playlist');
    expect(keepByTitle.get('Song F')?.reasons).toContain('local-or-downloaded-file');
    expect(preview.tracks.remove.some((item) => item.ambiguous)).toBe(false);
    expect(preview.likes.keep.find((item) => item.id === songC.id)?.reasons).toEqual(
      expect.arrayContaining(['in-playback-history'])
    );
    expect(keepByTitle.get('Song C')?.reasons).toContain('in-liked-songs');
  });

  it('rejects stale legacy previews when profile state or the original export changes', async () => {
    const a = await createLegacyHarness({ twoPlaylists: true, liked: true, stream: true });
    const previewA = await a.h.management.previewLegacyCleanup(a.batchId, [a.exportDir], {
      includeAmbiguousTracks: true
    });
    const songA = Object.values(a.h.libraryService.getLibrary().tracks).find((track) => track.title === 'Song A')!;
    await a.h.playlistService.mutate((playlists) => ({
      ...playlists,
      playlists: [
        ...playlists.playlists,
        {
          id: 'pl_manual_stale',
          name: 'Manual After Preview',
          description: '',
          trackIds: [songA.id],
          createdAt: a.timestamp + 1,
          updatedAt: a.timestamp + 1
        }
      ]
    }));
    // The manual playlist changes the removal plan (playback/refs and totals).
    const beforeApply = profileSnapshot(a.h);
    await expect(
      a.h.management.applyLegacyCleanup(a.batchId, [a.exportDir], previewA.planHash, {
        includeAmbiguousTracks: true,
        confirmSelectedScope: true
      })
    ).rejects.toThrow(/changed after the preview/);
    expect(profileSnapshot(a.h)).toEqual(beforeApply);

    const b = await createLegacyHarness({ twoPlaylists: true, liked: true, stream: true });
    const previewB = await b.h.management.previewLegacyCleanup(b.batchId, [b.exportDir]);
    // Export content changes after preview.
    fs.writeFileSync(
      path.join(b.exportDir, 'Spotify Account Data', 'StreamingHistory_music_0.json'),
      JSON.stringify([
        { endTime: '2025-01-01 00:00', artistName: 'Band D', trackName: 'Song D', msPlayed: 120000 },
        { endTime: '2025-01-02 00:00', artistName: 'Band Z', trackName: 'Song Z', msPlayed: 50000 }
      ])
    );
    const beforeB = profileSnapshot(b.h);
    await expect(
      b.h.management.applyLegacyCleanup(b.batchId, [b.exportDir], previewB.planHash, {
        includeAmbiguousTracks: false,
        confirmSelectedScope: true
      })
    ).rejects.toThrow(/changed after the preview/);
    expect(profileSnapshot(b.h)).toEqual(beforeB);
  });

  it('rolls back failed legacy full removal and restore transactions and recovers simulated crashes', async () => {
    const a = await createLegacyHarness({ twoPlaylists: true, liked: true, stream: true });
    const previewA = await a.h.management.previewLegacyCleanup(a.batchId, [a.exportDir], {
      includeAmbiguousTracks: true
    });
    const beforeA = profileSnapshot(a.h);
    a.h.failStep = 'playlists-written';
    a.h.failError = new Error('legacy removal failed');
    await expect(
      a.h.management.applyLegacyCleanup(a.batchId, [a.exportDir], previewA.planHash, {
        includeAmbiguousTracks: true,
        confirmSelectedScope: true
      })
    ).rejects.toThrow('legacy removal failed');
    expect(profileSnapshot(a.h)).toEqual(beforeA);
    expect(fs.existsSync(path.join(a.h.profileDir, IMPORT_TRANSACTION_FILE))).toBe(false);
    expect(a.h.management.getState().batches[0].status).toBe('active');

    const b = await createLegacyHarness({ twoPlaylists: true, liked: true, stream: true });
    const previewB = await b.h.management.previewLegacyCleanup(b.batchId, [b.exportDir], {
      includeAmbiguousTracks: true
    });
    const beforeB = profileSnapshot(b.h);
    b.h.failStep = 'history-written';
    b.h.failError = new ImportSimulatedCrashError('legacy imperfect crash');
    await expect(
      b.h.management.applyLegacyCleanup(b.batchId, [b.exportDir], previewB.planHash, {
        includeAmbiguousTracks: true,
        confirmSelectedScope: true
      })
    ).rejects.toBeInstanceOf(ImportSimulatedCrashError);
    expect(fs.existsSync(path.join(b.h.profileDir, IMPORT_TRANSACTION_FILE))).toBe(true);
    const reopened = await createHarness({ profileDir: b.h.profileDir });
    expect(profileSnapshot(reopened)).toEqual(beforeB);
    expect(fs.existsSync(path.join(b.h.profileDir, IMPORT_TRANSACTION_FILE))).toBe(false);
    expect(reopened.management.getState().batches[0].status).toBe('active');

    const c = await createLegacyHarness({ twoPlaylists: true, liked: true, stream: true });
    const previewC = await c.h.management.previewLegacyCleanup(c.batchId, [c.exportDir], {
      includeAmbiguousTracks: true
    });
    const removed = await c.h.management.applyLegacyCleanup(c.batchId, [c.exportDir], previewC.planHash, {
      includeAmbiguousTracks: true,
      confirmSelectedScope: true
    });
    const restorePreview = await c.h.management.previewRestore(removed.backupId);
    const beforeRestore = profileSnapshot(c.h);
    c.h.failStep = 'restore-test' as ImportTransactionStep;
    c.h.failStep = 'playlists-written';
    c.h.failError = new Error('legacy restore failed');
    await expect(c.h.management.applyRestore(removed.backupId, restorePreview.planHash)).rejects.toThrow(
      'legacy restore failed'
    );
    expect(profileSnapshot(c.h)).toEqual(beforeRestore);
    expect(fs.existsSync(path.join(c.h.profileDir, IMPORT_TRANSACTION_FILE))).toBe(false);
    expect(c.h.management.getState().batches[0].status).toBe('removed');
  });

});
