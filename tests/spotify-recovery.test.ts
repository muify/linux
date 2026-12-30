import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseSpotifyBackupFiles, applyImportedBackups } from '../src/shared/spotify-import';
import { readImportSource } from '../src/main/import-service';
import {
  applySpotifyPlaylistCleanup,
  applySpotifyPlaylistRestore,
  previewSpotifyPlaylistCleanup,
  previewSpotifyPlaylistRestore,
  RECOVERY_BACKUP_KIND
} from '../src/main/spotify-recovery';
import { makeLibrary, makePlaylists, makeTempDir, snapshotFiles } from './helpers';
import type { Playlist, PlaylistsData } from '../src/shared/types';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function trackFor(n: number) {
  return {
    track: {
      trackName: `Song ${n}`,
      artistName: `Band ${n}`,
      albumName: `Record ${n}`,
      trackUri: `spotify:track:RECOVERYTRACK${String(n).padStart(4, '0')}`
    }
  };
}

async function createSyntheticProfile(options: { importTimestampOffset?: number; exportDirName?: string } = {}) {
  const root = makeTempDir('muify-spotify-recovery-');
  temps.push(root);
  const profileDir = path.join(root, 'profile');
  const exportRoot = path.join(root, 'export');
  const exportDir = path.join(exportRoot, options.exportDirName ?? 'my_spotify_data');
  const dataDir = path.join(exportDir, 'Spotify Account Data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });

  fs.writeFileSync(
    path.join(dataDir, 'Playlist1.json'),
    JSON.stringify({
      playlists: [
        { name: 'Road Trip', items: [trackFor(1), trackFor(2)] },
        { name: '', items: [trackFor(10), trackFor(11)] },
        { name: 'Night Drive', items: [trackFor(3)] },
        { name: '   ', items: [trackFor(12), trackFor(13), trackFor(12)] },
        { name: '', items: [trackFor(14)] },
        { name: '', items: [trackFor(20), trackFor(21)] }
      ]
    })
  );
  fs.writeFileSync(
    path.join(dataDir, 'YourLibrary.json'),
    JSON.stringify({
      tracks: [
        { artist: 'Band 30', album: 'Record 30', track: 'Song 30', uri: 'spotify:track:RECOVERYTRACK0030' },
        { artist: 'Band 31', album: 'Record 31', track: 'Song 31', uri: 'spotify:track:RECOVERYTRACK0031' }
      ]
    })
  );
  fs.writeFileSync(
    path.join(dataDir, 'StreamingHistory_music_0.json'),
    JSON.stringify([{ endTime: '2026-01-01 00:00', artistName: 'Band 1', trackName: 'Song 1', msPlayed: 120000 }])
  );

  const { inputs } = await readImportSource(exportDir);
  const backups = parseSpotifyBackupFiles(inputs, { includeUnnamedAccountPlaylists: true });
  const backup = backups[0];
  const importTime = 1_798_564_351_804;
  const applied = applyImportedBackups(makeLibrary([]), makePlaylists(), backups, importTime);
  const unnamed = backup.playlists.filter((playlist) => playlist.originalNameMissing);
  expect(unnamed).toHaveLength(4);

  const modifiedId = unnamed[3].id;
  const candidateIds = unnamed.slice(0, 3).map((playlist) => playlist.id);
  const modifiedPlaylist = applied.playlists.playlists.find((playlist) => playlist.id === modifiedId)!;
  const manualTrackId = Object.keys(applied.library.tracks)[0];
  const manualUntitled: Playlist = {
    id: 'pl_manual_untitled',
    name: 'Untitled Playlist',
    description: '',
    trackIds: [manualTrackId],
    createdAt: importTime + 500,
    updatedAt: importTime + 500
  };
  const manualMix: Playlist = {
    id: 'pl_manual_mix',
    name: 'My Mix',
    description: 'Hand made',
    trackIds: [manualTrackId],
    createdAt: importTime + 600,
    updatedAt: importTime + 600
  };
  const playlistsData: PlaylistsData = {
    ...applied.playlists,
    playlists: [
      ...applied.playlists.playlists.map((playlist) =>
        playlist.id === modifiedId
          ? { ...playlist, trackIds: playlist.trackIds.slice().reverse(), updatedAt: importTime + 700 }
          : playlist
      ),
      manualUntitled,
      manualMix
    ]
  };
  fs.writeFileSync(path.join(profileDir, 'playlists.json'), JSON.stringify(playlistsData));
  fs.writeFileSync(path.join(profileDir, 'library.json'), JSON.stringify(applied.library));
  fs.writeFileSync(
    path.join(profileDir, 'state.json'),
    JSON.stringify({ version: 1, queue: [], currentIndex: 0, shuffle: false, repeat: 'off', volume: 1, muted: false, positionMs: 0, recentlyPlayed: [] })
  );
  fs.writeFileSync(
    path.join(profileDir, 'history.json'),
    JSON.stringify({ version: 1, recentTrackIds: [], playCounts: {}, lastPlayedAt: 0, downloadedTrackIds: [], lastDownloadedAt: 0, recentSearches: [] })
  );
  fs.writeFileSync(
    path.join(profileDir, 'imports.json'),
    JSON.stringify({
      version: 1,
      lastImportAt: importTime,
      backups: [
        {
          backupName: 'Spotify Account Data',
          kind: 'account-data',
          sourceLabel: 'my_spotify_data',
          tracksAdded: backup.tracks.length,
          tracksUpdated: 0,
          playlistsCreated: backup.playlists.length,
          playlistsUpdated: 0,
          playlistsSkipped: 0,
          likedAdded: backup.likedTrackIds.length,
          totalTracks: backup.tracks.length,
          totalPlaylists: backup.playlists.length,
          importedAt: importTime + (options.importTimestampOffset ?? 0)
        }
      ]
    })
  );
  return {
    root,
    profileDir,
    exportDir,
    importTime,
    modifiedId,
    modifiedPlaylist,
    candidateIds,
    manualIds: [manualUntitled.id, manualMix.id],
    originalIds: playlistsData.playlists.map((playlist) => playlist.id),
    originalPlaylistsText: JSON.stringify(playlistsData)
  };
}

describe('Spotify playlist recovery', () => {
  it('previews verified candidates without touching files and excludes modified or manual playlists', async () => {
    const h = await createSyntheticProfile();
    const before = snapshotFiles(h.profileDir, ['playlists.json', 'imports.json', 'library.json', 'history.json', 'state.json']);
    const preview = await previewSpotifyPlaylistCleanup({ profileDir: h.profileDir, exportPaths: [h.exportDir] });
    expect(preview.candidates.map((item) => item.id)).toEqual(h.candidateIds);
    expect(preview.candidates.every((item) => item.name === 'Untitled Playlist')).toBe(true);
    expect(preview.excluded).toHaveLength(1);
    expect(preview.excluded[0]).toMatchObject({ id: h.modifiedId, name: 'Untitled Playlist' });
    expect(preview.excluded[0].reasons).toEqual(expect.arrayContaining(['tracks-changed', 'modified-after-import']));
    expect([...preview.candidates.map((item) => item.id), ...preview.excluded.map((item) => item.id)]).not.toContain(
      'pl_manual_untitled'
    );
    expect(preview.totalPlaylists).toBe(h.originalIds.length);
    expect(preview.remainingPlaylists).toBe(h.originalIds.length - h.candidateIds.length);
    expect(preview.missingExpected).toBe(0);
    expect(preview.exportLabels).toEqual(['my_spotify_data']);
    expect(preview.likedTracks).toBe(2);
    expect(fs.existsSync(preview.backupDir)).toBe(false);
    expect(snapshotFiles(h.profileDir, ['playlists.json', 'imports.json', 'library.json', 'history.json', 'state.json'])).toEqual(before);
  });

  it('requires matching account-data import provenance', async () => {
    const h = await createSyntheticProfile({ importTimestampOffset: 99 });
    const preview = await previewSpotifyPlaylistCleanup({ profileDir: h.profileDir, exportPaths: [h.exportDir] });
    expect(preview.candidates).toHaveLength(0);
    expect(preview.excluded).toHaveLength(4);
    for (const item of preview.excluded) {
      expect(item.reasons).toContain('import-provenance-mismatch');
    }
    await expect(
      applySpotifyPlaylistCleanup({ profileDir: h.profileDir, exportPaths: [h.exportDir] })
    ).rejects.toThrow(/No verified unmodified unnamed Spotify playlists/);
  });

  it('re-evaluates modified candidates after a dry-run preview before applying', async () => {
    const h = await createSyntheticProfile();
    const preview = await previewSpotifyPlaylistCleanup({ profileDir: h.profileDir, exportPaths: [h.exportDir] });
    expect(preview.candidates.map((item) => item.id)).toEqual(h.candidateIds);

    const playlistFile = path.join(h.profileDir, 'playlists.json');
    const edited = JSON.parse(fs.readFileSync(playlistFile, 'utf8')) as PlaylistsData;
    const changedId = h.candidateIds[0];
    edited.playlists = edited.playlists.map((playlist) =>
      playlist.id === changedId
        ? { ...playlist, trackIds: playlist.trackIds.slice().reverse(), updatedAt: playlist.updatedAt + 123 }
        : playlist
    );
    fs.writeFileSync(playlistFile, JSON.stringify(edited));

    const applied = await applySpotifyPlaylistCleanup({ profileDir: h.profileDir, exportPaths: [h.exportDir] });
    expect(applied.removedCount).toBe(h.candidateIds.length - 1);
    expect(applied.candidates.map((item) => item.id)).not.toContain(changedId);
    expect(applied.excluded.map((item) => item.id)).toEqual(expect.arrayContaining([changedId, h.modifiedId]));
    const after = JSON.parse(fs.readFileSync(playlistFile, 'utf8')) as PlaylistsData;
    expect(after.playlists.find((playlist) => playlist.id === changedId)).toBeDefined();
  });

  it('refuses cleanup and restore while a live Muify instance holds the profile lock', async () => {
    const h = await createSyntheticProfile();
    const lockPath = path.join(h.profileDir, 'SingletonLock');
    fs.symlinkSync(`${os.hostname()}-${process.pid}`, lockPath);

    const preview = await previewSpotifyPlaylistCleanup({ profileDir: h.profileDir, exportPaths: [h.exportDir] });
    expect(preview.candidates).toHaveLength(h.candidateIds.length);
    await expect(
      applySpotifyPlaylistCleanup({ profileDir: h.profileDir, exportPaths: [h.exportDir] })
    ).rejects.toThrow(/Close Muify/);

    fs.unlinkSync(lockPath);
    const applied = await applySpotifyPlaylistCleanup({ profileDir: h.profileDir, exportPaths: [h.exportDir] });

    fs.symlinkSync(`${os.hostname()}-${process.pid}`, lockPath);
    await expect(applySpotifyPlaylistRestore({ profileDir: h.profileDir })).rejects.toThrow(/Close Muify/);
    const previewRestore = await previewSpotifyPlaylistRestore({ profileDir: h.profileDir });
    expect(previewRestore.restoreCandidates).toHaveLength(applied.removedCount);

    // A stale lock for a dead process must not block recovery.
    fs.unlinkSync(lockPath);
    fs.symlinkSync(`${os.hostname()}-999999999`, lockPath);
    const restored = await applySpotifyPlaylistRestore({ profileDir: h.profileDir });
    expect(restored.restoredCount).toBe(applied.removedCount);
  });

  it('applies cleanup with a backup, preserves other data, and restores the removed playlists in order', async () => {
    const h = await createSyntheticProfile();
    const before = snapshotFiles(h.profileDir, ['imports.json', 'library.json', 'history.json', 'state.json']);
    const beforePlaylists = JSON.parse(fs.readFileSync(path.join(h.profileDir, 'playlists.json'), 'utf8')) as PlaylistsData;
    const result = await applySpotifyPlaylistCleanup({
      profileDir: h.profileDir,
      exportPaths: [h.exportDir],
      now: 1_900_000_000_000
    });
    expect(result.removedCount).toBe(h.candidateIds.length);
    expect(result.remainingPlaylists).toBe(h.originalIds.length - h.candidateIds.length);
    expect(result.excluded).toHaveLength(1);
    expect(result.backupPath).toContain('spotify-playlist-recovery-1900000000000.json');
    const backup = JSON.parse(fs.readFileSync(result.backupPath, 'utf8'));
    expect(backup.kind).toBe(RECOVERY_BACKUP_KIND);
    expect(backup.removedPlaylists.map((playlist: Playlist) => playlist.id)).toEqual(h.candidateIds);
    expect(backup.playlistIdsBefore).toEqual(h.originalIds);

    const cleaned = JSON.parse(fs.readFileSync(path.join(h.profileDir, 'playlists.json'), 'utf8')) as PlaylistsData;
    expect(cleaned.playlists.map((playlist) => playlist.id)).toEqual(
      h.originalIds.filter((id) => !h.candidateIds.includes(id))
    );
    expect(cleaned.playlists.find((playlist) => playlist.id === h.modifiedId)).toBeDefined();
    expect(cleaned.playlists.find((playlist) => playlist.id === 'pl_manual_untitled')).toBeDefined();
    expect(cleaned.playlists.find((playlist) => playlist.id === 'pl_manual_mix')).toBeDefined();
    expect(cleaned.likedTrackIds).toEqual(beforePlaylists.likedTrackIds);
    expect(cleaned.likedTrackIds).toHaveLength(2);
    expect(snapshotFiles(h.profileDir, ['imports.json', 'library.json', 'history.json', 'state.json'])).toEqual(before);

    await expect(
      applySpotifyPlaylistCleanup({ profileDir: h.profileDir, exportPaths: [h.exportDir] })
    ).rejects.toThrow(/No verified unmodified unnamed Spotify playlists/);

    // A playlist added after cleanup must survive restore and remain after the restored originals.
    const newPlaylist: Playlist = {
      id: 'pl_after_cleanup',
      name: 'Added Later',
      description: '',
      trackIds: [],
      createdAt: 1_900_000_000_500,
      updatedAt: 1_900_000_000_500
    };
    const withNew: PlaylistsData = { ...cleaned, playlists: [...cleaned.playlists, newPlaylist] };
    fs.writeFileSync(path.join(h.profileDir, 'playlists.json'), JSON.stringify(withNew));

    const restorePreview = await previewSpotifyPlaylistRestore({ profileDir: h.profileDir });
    expect(restorePreview.backupPath).toBe(result.backupPath);
    expect(restorePreview.restoreCandidates.map((item) => item.id)).toEqual(h.candidateIds);
    expect(restorePreview.alreadyPresent).toBe(0);
    expect(restorePreview.totalPlaylistsAfter).toBe(h.originalIds.length + 1);
    expect(JSON.parse(fs.readFileSync(path.join(h.profileDir, 'playlists.json'), 'utf8'))).toEqual(withNew);

    const restored = await applySpotifyPlaylistRestore({ profileDir: h.profileDir });
    expect(restored.restoredCount).toBe(h.candidateIds.length);
    expect(restored.totalPlaylistsAfter).toBe(h.originalIds.length + 1);
    const restoredData = JSON.parse(fs.readFileSync(path.join(h.profileDir, 'playlists.json'), 'utf8')) as PlaylistsData;
    expect(restoredData.playlists.map((playlist) => playlist.id)).toEqual([...h.originalIds, 'pl_after_cleanup']);
    expect(restoredData.likedTrackIds).toEqual(beforePlaylists.likedTrackIds);
    expect(snapshotFiles(h.profileDir, ['imports.json', 'library.json', 'history.json', 'state.json'])).toEqual(before);

    const secondRestore = await applySpotifyPlaylistRestore({ profileDir: h.profileDir });
    expect(secondRestore.restoredCount).toBe(0);
    expect(secondRestore.alreadyPresent).toBe(h.candidateIds.length);
  });
});
