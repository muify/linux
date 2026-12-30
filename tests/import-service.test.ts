import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { JsonStore } from '../src/main/store';
import { LibraryService } from '../src/main/library';
import { PlaylistService } from '../src/main/playlists';
import { ImportService, ImportServiceError } from '../src/main/import-service';
import { sanitizeLibraryData, sanitizePlaylistsForSave } from '../src/main/validation';
import { sanitizeImportStatus } from '../src/shared/spotify-import';
import type { ImportStatus } from '../src/shared/spotify-import';
import { emptyLibrary } from '../src/shared/types';
import type { LibraryData, PlaylistsData } from '../src/shared/types';
import { makeTempDir } from './helpers';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeZip(entries: Array<{ name: string; text: string }>): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.from(entry.text, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, data);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x800, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += local.length + name.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}

function extendedJson(): string {
  return JSON.stringify([
    {
      ts: '2025-01-01T10:00:00Z',
      ms_played: 200000,
      ip_addr: '203.0.113.7',
      master_metadata_track_name: 'Song A',
      master_metadata_album_artist_name: 'Band A',
      master_metadata_album_album_name: 'Record A',
      spotify_track_uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT'
    },
    {
      ts: '2025-01-02T10:00:00Z',
      ms_played: 90000,
      master_metadata_track_name: 'Song B',
      master_metadata_album_artist_name: 'Band B',
      master_metadata_album_album_name: 'Record B',
      spotify_track_uri: 'spotify:track:2TpxZ7JUBn3uw46aR7qd6V'
    }
  ]);
}

function accountFiles() {
  return {
    'Spotify Account Data/Playlist1.json': JSON.stringify({
      playlists: [
        {
          name: 'Road Trip',
          items: [{ track: { trackName: 'Song A', artistName: 'Band A', albumName: 'Record A', trackUri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT' } }]
        }
      ]
    }),
    'Spotify Account Data/YourLibrary.json': JSON.stringify({
      tracks: [{ artist: 'Band C', album: 'Record C', track: 'Song C', uri: 'spotify:track:7dt6x5M1jzdTEt8oCbisTK' }],
      albums: []
    }),
    'Spotify Account Data/StreamingHistory_music_0.json': JSON.stringify([
      { endTime: '2025-12-18 00:17', artistName: 'Band D', trackName: 'Song D', msPlayed: 220000 }
    ]),
    'Spotify Account Data/Identity.json': JSON.stringify({ displayName: 'Private Person', email: 'private@example.com' })
  };
}

function createHarness() {
  const root = makeTempDir('muify-import-service-');
  temps.push(root);
  const libraryStore = new JsonStore<LibraryData>(path.join(root, 'library.json'), emptyLibrary, (raw) => sanitizeLibraryData(raw));
  const playlistStore = new JsonStore<PlaylistsData>(path.join(root, 'playlists.json'), () => ({ version: 1, likedTrackIds: [], likedUpdatedAt: 0, playlists: [] }), (raw) => {
    try {
      return sanitizePlaylistsForSave(raw);
    } catch {
      return null;
    }
  });
  const importStore = new JsonStore<ImportStatus>(path.join(root, 'imports.json'), () => ({ version: 1, lastImportAt: null, backups: [] }), (raw) => sanitizeImportStatus(raw));
  const libraryService = new LibraryService(libraryStore, path.join(root, 'covers'));
  const playlistService = new PlaylistService(playlistStore, {});
  const states: ImportStatus[] = [];
  const service = new ImportService({
    store: importStore,
    libraryService,
    playlistService,
    onState: (status) => states.push(status),
    now: () => 123456
  });
  return { root, libraryStore, playlistStore, importStore, libraryService, playlistService, service, states };
}

describe('ImportService', () => {
  it('imports both Spotify backup zips in one go, naming each backup distinctly', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.importStore.load()]);
    const zipA = path.join(h.root, 'my_spotify_data.zip');
    const zipB = path.join(h.root, 'my_spotify_data (2).zip');
    fs.writeFileSync(zipA, makeZip([{ name: 'Spotify Extended Streaming History/Streaming_History_Audio_2025.json', text: extendedJson() }]));
    fs.writeFileSync(
      zipB,
      makeZip(Object.entries(accountFiles()).map(([name, text]) => ({ name, text })))
    );
    const result = await h.service.importPaths([zipA, zipB]);
    expect(result.backups.map((backup) => backup.backupName).sort()).toEqual([
      'Spotify Account Data',
      'Spotify Extended Streaming History'
    ]);
    expect(result.backups.find((b) => b.kind === 'extended-history')).toMatchObject({
      sourceLabel: 'my_spotify_data.zip',
      tracksAdded: 2,
      playlistsCreated: 1
    });
    expect(result.backups.find((b) => b.kind === 'account-data')).toMatchObject({
      sourceLabel: 'my_spotify_data (2).zip',
      tracksAdded: 2
    });
    const tracks = Object.values(h.libraryService.getLibrary().tracks);
    expect(tracks.filter((track) => track.source === 'spotify')).toHaveLength(4);
    expect(tracks.every((track) => track.source === 'spotify' ? track.path === '' : true)).toBe(true);
    const playlistNames = h.playlistService.get().playlists.map((playlist) => playlist.name);
    expect(playlistNames).toContain('Spotify Extended Streaming History');
    expect(playlistNames).toContain('Spotify Account Data History');
    expect(playlistNames).toContain('Road Trip');
    expect(h.playlistService.get().likedTrackIds.length).toBeGreaterThan(0);

    const status = h.importStore.get();
    expect(status.lastImportAt).toBe(123456);
    expect(status.backups).toHaveLength(2);
    expect(h.states.length).toBeGreaterThan(0);
    const persisted = fs.readFileSync(path.join(h.root, 'imports.json'), 'utf8');
    expect(persisted).not.toContain('private@example.com');
    expect(persisted).not.toContain('203.0.113.7');
    expect(persisted).not.toContain('Spotify Extended Streaming History/');
  });

  it('imports from a folder of extracted JSON files and single JSON files', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.importStore.load()]);
    const dir = path.join(h.root, 'spotify_backup');
    for (const [name, text] of Object.entries(accountFiles())) {
      const target = path.join(dir, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
    }
    const fromFolder = await h.service.importPaths([dir]);
    expect(fromFolder.backups[0]).toMatchObject({ backupName: 'Spotify Account Data', sourceLabel: 'spotify_backup' });
    const single = path.join(h.root, 'Streaming_History_Audio_2024.json');
    fs.writeFileSync(single, extendedJson());
    const fromFile = await h.service.importPaths([single]);
    expect(fromFile.backups[0]).toMatchObject({ backupName: 'Spotify Extended Streaming History', sourceLabel: 'Streaming_History_Audio_2024.json' });
    expect(h.importStore.get().backups.map((b) => b.backupName).sort()).toEqual([
      'Spotify Account Data',
      'Spotify Extended Streaming History'
    ]);
  });

  it('skips unnamed Account Data playlists, reports the count, and keeps their tracks', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.importStore.load()]);
    const dir = path.join(h.root, 'spotify_backup');
    fs.mkdirSync(path.join(dir, 'Spotify Account Data'), { recursive: true });
    const unnamed = {
      playlists: [
        {
          name: 'Road Trip',
          items: [{ track: { trackName: 'Song A', artistName: 'Band A', albumName: 'Record A', trackUri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT' } }]
        },
        {
          name: '',
          items: [{ track: { trackName: 'Skipped Only', artistName: 'Band S', albumName: 'Record S', trackUri: 'spotify:track:SKIPPEDONLY1' } }]
        },
        {
          name: '\t ',
          items: [{ track: { trackName: 'Whitespace Only', artistName: 'Band W', albumName: 'Record W', trackUri: 'spotify:track:SPACEONLY1' } }]
        }
      ]
    };
    fs.writeFileSync(path.join(dir, 'Spotify Account Data', 'Playlist1.json'), JSON.stringify(unnamed));
    fs.writeFileSync(
      path.join(dir, 'Spotify Account Data', 'YourLibrary.json'),
      JSON.stringify({ tracks: [{ artist: 'Band C', album: 'Record C', track: 'Song C', uri: 'spotify:track:7dt6x5M1jzdTEt8oCbisTK' }] })
    );

    const result = await h.service.importPaths([dir]);
    expect(result.playlistsSkipped).toBe(2);
    expect(result.backups[0]).toMatchObject({
      backupName: 'Spotify Account Data',
      playlistsCreated: 1,
      playlistsSkipped: 2,
      tracksAdded: 4,
      likedAdded: 1
    });
    const savedStatus = JSON.parse(fs.readFileSync(path.join(h.root, 'imports.json'), 'utf8'));
    expect(savedStatus.backups[0].playlistsSkipped).toBe(2);
    const plan = h.playlistService.get().playlists;
    expect(plan.map((playlist) => playlist.name)).toEqual(['Road Trip']);
    const titles = Object.values(h.libraryService.getLibrary().tracks).map((track) => track.title).sort();
    expect(titles).toEqual(['Skipped Only', 'Song A', 'Song C', 'Whitespace Only'].sort());

    const second = await h.service.importPaths([dir]);
    expect(second.playlistsCreated).toBe(0);
    expect(second.playlistsSkipped).toBe(2);
    expect(h.playlistService.get().playlists).toHaveLength(1);
    expect(Object.keys(h.libraryService.getLibrary().tracks)).toHaveLength(4);
  });

  it('is idempotent on re-import and replaces the report for the same backup', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.importStore.load()]);
    const zip = path.join(h.root, 'my_spotify_data.zip');
    fs.writeFileSync(zip, makeZip([{ name: 'Streaming_History_Audio_2025.json', text: extendedJson() }]));
    await h.service.importPaths([zip]);
    const tracksAfterFirst = Object.keys(h.libraryService.getLibrary().tracks).length;
    const playlistsAfterFirst = h.playlistService.get().playlists.length;
    const second = await h.service.importPaths([zip]);
    expect(second.backups[0]).toMatchObject({ tracksAdded: 0, tracksUpdated: 0, playlistsCreated: 0, playlistsUpdated: 0 });
    expect(Object.keys(h.libraryService.getLibrary().tracks)).toHaveLength(tracksAfterFirst);
    expect(h.playlistService.get().playlists).toHaveLength(playlistsAfterFirst);
    expect(h.importStore.get().backups).toHaveLength(1);
  });

  it('reports friendly errors for unsupported or empty inputs without changing state', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.importStore.load()]);
    await expect(h.service.importPaths([])).rejects.toBeInstanceOf(ImportServiceError);
    const junk = path.join(h.root, 'notes.txt');
    fs.writeFileSync(junk, 'hello');
    await expect(h.service.importPaths([junk])).rejects.toThrow(/backup/i);
    const emptyZip = path.join(h.root, 'empty.zip');
    fs.writeFileSync(emptyZip, makeZip([{ name: 'readme.txt', text: 'no json here' }]));
    await expect(h.service.importPaths([emptyZip])).rejects.toThrow(/No Spotify backup data/i);
    const badZip = path.join(h.root, 'bad.zip');
    fs.writeFileSync(badZip, 'not a zip');
    await expect(h.service.importPaths([badZip])).rejects.toThrow(/ZIP/i);
    const missing = path.join(h.root, 'missing.zip');
    await expect(h.service.importPaths([missing])).rejects.toThrow(/does not exist|could not/i);
    expect(h.importStore.get()).toEqual({ version: 1, lastImportAt: null, backups: [] });
  });
});
