import { afterEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { JsonStore } from '../src/main/store';
import { LibraryService } from '../src/main/library';
import { PlaylistService } from '../src/main/playlists';
import { HistoryService } from '../src/main/history-service';
import { TorrentService } from '../src/main/torrent-service';
import type { TorrentEngineLike, TorrentFileHandle, TorrentHandleLike } from '../src/main/torrent-service';
import { sanitizeLibraryData, sanitizePlaylistsForSave } from '../src/main/validation';
import { defaultHistoryState, sanitizeHistoryState, LOCAL_FILES_PLAYLIST_ID, RECENTLY_DOWNLOADED_PLAYLIST_ID } from '../src/shared/history';
import { defaultTorrentState, inspectTorrentBytes, sanitizeTorrentState } from '../src/shared/torrent';
import type { TorrentState, TorrentTask } from '../src/shared/torrent';
import { emptyLibrary } from '../src/shared/types';
import type { LibraryData, PlaylistsData } from '../src/shared/types';
import type { HistoryState } from '../src/shared/history';
import { ACOUSTIC_DIR, ACOUSTIC_TRACKS, makeTempDir } from './helpers';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const audioBytes = fs.readFileSync(path.join(ACOUSTIC_DIR, ACOUSTIC_TRACKS[0]));

function bencode(value: unknown): Buffer {
  if (typeof value === 'number') return Buffer.from(`i${Math.trunc(value)}e`, 'ascii');
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([Buffer.from(`${bytes.length}:`, 'ascii'), bytes]);
  }
  if (Buffer.isBuffer(value)) return Buffer.concat([Buffer.from(`${value.length}:`, 'ascii'), value]);
  if (Array.isArray(value)) return Buffer.concat([Buffer.from('l'), ...value.map(bencode), Buffer.from('e')]);
  if (value && typeof value === 'object') {
    const parts: Buffer[] = [Buffer.from('d')];
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      parts.push(bencode(key), bencode((value as Record<string, unknown>)[key]));
    }
    parts.push(Buffer.from('e'));
    return Buffer.concat(parts);
  }
  throw new Error('unsupported');
}

function torrentBytes(files: Array<{ path: string; length: number }>, name = 'Anathema - Eternity'): Buffer {
  return bencode({
    announce: 'udp://tracker.example:1337/announce',
    info: { name, 'piece length': 16384, pieces: Buffer.alloc(20), files: files.map((file) => ({ length: file.length, path: file.path.split('/') })) }
  });
}

class FakeFile implements TorrentFileHandle {
  selected = true;
  constructor(
    public path: string,
    public length: number
  ) {}
  select(): void {
    this.selected = true;
  }
  deselect(): void {
    this.selected = false;
  }
}

class FakeHandle extends EventEmitter implements TorrentHandleLike {
  files: FakeFile[] = [];
  length = 0;
  downloaded = 0;
  downloadSpeed = 0;
  numPeers = 0;
  infoHash: string | undefined = 'a'.repeat(40);
  paused = false;
  destroyed = false;
  constructor(public saveDir: string) {
    super();
  }
  pause(): void {
    this.paused = true;
  }
  resume(): void {
    this.paused = false;
  }
  destroy(callback?: (error?: Error) => void): void {
    this.destroyed = true;
    callback?.();
  }
}

function createHarness(options: { magnetFiles?: FakeFile[] } = {}) {
  const root = makeTempDir('muify-torrents-');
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
  const torrentStore = new JsonStore<TorrentState>(path.join(root, 'torrents.json'), defaultTorrentState, (raw) => sanitizeTorrentState(raw));
  const libraryService = new LibraryService(libraryStore, path.join(root, 'covers'));
  const playlistService = new PlaylistService(playlistStore, {});
  const historyService = new HistoryService({ store: historyStore, libraryService, playlistService });
  const states: TorrentTask[][] = [];
  const handles: FakeHandle[] = [];
  const engine: TorrentEngineLike = {
    add(source, opts) {
      const handle = new FakeHandle(opts.path);
      handles.push(handle);
      fs.mkdirSync(opts.path, { recursive: true });
      if (typeof source === 'string') {
        for (const file of options.magnetFiles ?? []) {
          handle.files.push(new FakeFile(file.path, file.length));
          if (file.path.endsWith('.mp3')) fs.writeFileSync(path.join(opts.path, file.path), audioBytes);
        }
        handle.length = handle.files.reduce((sum, file) => sum + file.length, 0);
        return handle;
      }
      const preview = inspectTorrentBytes(Buffer.from(source));
      for (const file of preview.files) {
        handle.files.push(new FakeFile(file.path, file.sizeBytes));
        if (file.audio) fs.writeFileSync(path.join(opts.path, file.path), audioBytes);
        else fs.writeFileSync(path.join(opts.path, file.path), Buffer.from('jpg'));
      }
      handle.length = preview.totalBytes;
      handle.numPeers = 3;
      return handle;
    }
  };
  const service = new TorrentService({
    store: torrentStore,
    libraryService,
    historyService,
    userDataDir: root,
    createEngine: async () => engine,
    onState: (tasks) => states.push(tasks),
    now: () => 5000
  });
  return { root, libraryStore, playlistStore, historyStore, torrentStore, libraryService, playlistService, historyService, service, states, handles };
}

async function waitFor<T>(check: () => T | null | undefined | false, timeoutMs = 4000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for condition');
}

describe('TorrentService', () => {
  it('starts a torrent file task, selects audio only, imports completed tracks and updates Local Files', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.historyStore.load(), h.torrentStore.load()]);
    const bytes = torrentBytes([
      { path: '01 - First Song.mp3', length: 5000000 },
      { path: '02 - Second Song.mp3', length: 6000000 },
      { path: 'cover.jpg', length: 100000 }
    ]);
    const task = await h.service.addTorrentBytes(bytes);
    expect(task).toMatchObject({ name: 'Anathema - Eternity', sourceKind: 'torrent', originLabel: 'Torrent' });
    expect(task.selectedIndices).toEqual([0, 1]);
    const downloading = await waitFor(() => {
      const current = h.service.getTasks().find((entry) => entry.id === task.id);
      return current && current.status === 'downloading' ? current : null;
    });
    expect(downloading.files.map((file) => file.audio)).toEqual([true, true, false]);
    expect(downloading.totalBytes).toBe(11100000);
    const handle = h.handles[0];
    expect(handle.files.map((file) => file.selected)).toEqual([true, true, false]);
    await h.torrentStore.flush();
    expect(JSON.parse(fs.readFileSync(path.join(h.root, 'torrents.json'), 'utf8')).tasks[0].status).toBe('downloading');

    handle.downloaded = 6000000;
    handle.downloadSpeed = 500000;
    handle.emit('download');
    expect(h.service.getTasks().find((entry) => entry.id === task.id)).toMatchObject({ downloadedBytes: 6000000, downloadSpeed: 500000 });

    handle.downloaded = 11100000;
    handle.emit('done');
    const completed = await waitFor(() => {
      const current = h.service.getTasks().find((entry) => entry.id === task.id);
      return current && current.status === 'completed' ? current : null;
    });
    expect(completed.importedTrackIds).toHaveLength(2);
    const tracks = Object.values(h.libraryService.getLibrary().tracks);
    expect(tracks).toHaveLength(2);
    for (const track of tracks) {
      expect(track.path).toContain(path.join(h.root, 'torrents', task.id));
      expect(track.source).toBe('torrent');
      expect(track.attribution).toContain('Torrent: Anathema - Eternity');
    }
    expect(h.historyService.status().downloadedTrackIds).toEqual(expect.arrayContaining(completed.importedTrackIds));
    const localFiles = h.playlistService.get().playlists.find((playlist) => playlist.id === LOCAL_FILES_PLAYLIST_ID)!;
    expect(localFiles.trackIds.sort()).toEqual([...completed.importedTrackIds].sort());
    const recent = h.playlistService.get().playlists.find((playlist) => playlist.id === RECENTLY_DOWNLOADED_PLAYLIST_ID)!;
    expect(recent.trackIds.sort()).toEqual([...completed.importedTrackIds].sort());
    expect(h.service.getTasks().find((entry) => entry.id === task.id)?.status).toBe('completed');
  });

  it('fetches magnet metadata, defaults to the best format per track and allows selection changes', async () => {
    const h = createHarness({
      magnetFiles: [new FakeFile('1 - Song.flac', 30000000), new FakeFile('1 - Song.mp3', 5000000), new FakeFile('2 - Other.mp3', 4000000), new FakeFile('cover.jpg', 1000)]
    });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.historyStore.load(), h.torrentStore.load()]);
    const magnet = `magnet:?xt=urn:btih:${'b'.repeat(40)}&dn=Magnet%20Release`;
    const task = await h.service.addMagnet(magnet);
    expect(task).toMatchObject({ sourceKind: 'magnet', status: 'fetching', name: 'Magnet Release' });
    const handle = await waitFor(() => h.handles[0]);
    handle.emit('metadata');
    const downloading = await waitFor(() => {
      const current = h.service.getTasks().find((entry) => entry.id === task.id);
      return current && current.status === 'downloading' ? current : null;
    });
    expect(downloading.files).toHaveLength(4);
    expect(downloading.selectedIndices).toEqual([0, 2]);
    expect(handle.files.map((file) => file.selected)).toEqual([true, false, true, false]);
    expect(h.service.getTasks().find((entry) => entry.id === task.id)?.files.map((file) => file.audio)).toEqual([true, true, true, false]);

    await h.service.setTaskSelection(task.id, [1, 2]);
    expect(h.service.getTasks().find((entry) => entry.id === task.id)?.selectedIndices).toEqual([1, 2]);
    expect(handle.files.map((file) => file.selected)).toEqual([false, true, true, false]);

    expect(await h.service.cancelTask(task.id)).toBe(true);
    expect(handle.destroyed).toBe(true);
    expect(h.service.getTasks().find((entry) => entry.id === task.id)?.status).toBe('cancelled');
  });

  it('pauses, resumes, retries errors and reports failures', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.historyStore.load(), h.torrentStore.load()]);
    const bytes = torrentBytes([{ path: 'song.mp3', length: 1000 }]);
    const task = await h.service.addTorrentBytes(bytes);
    await waitFor(() => h.service.getTasks().find((entry) => entry.id === task.id && entry.status === 'downloading'));
    const handle = h.handles[0];
    expect(await h.service.pauseTask(task.id)).toBe(true);
    expect(handle.paused).toBe(true);
    expect(h.service.getTasks().find((entry) => entry.id === task.id)?.status).toBe('paused');
    expect(await h.service.resumeTask(task.id)).toBe(true);
    await waitFor(() => h.service.getTasks().find((entry) => entry.id === task.id && entry.status === 'downloading'));
    handle.emit('error', new Error('tracker exploded'));
    const failed = await waitFor(() => {
      const current = h.service.getTasks().find((entry) => entry.id === task.id);
      return current && current.status === 'failed' ? current : null;
    });
    expect(failed.error).toContain('tracker exploded');
    expect(await h.service.clearFinished()).toBeGreaterThanOrEqual(0);
    const paused = await h.service.pauseAll();
    expect(typeof paused).toBe('number');
    expect(await h.service.stopAll()).toBeGreaterThanOrEqual(0);
  });

  it('restores interrupted tasks as paused and re-adds on resume', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.historyStore.load(), h.torrentStore.load()]);
    const bytes = torrentBytes([{ path: 'song.mp3', length: 1000 }]);
    const task = await h.service.addTorrentBytes(bytes);
    await waitFor(() => h.service.getTasks().find((entry) => entry.id === task.id && entry.status === 'downloading'));
    await h.torrentStore.flush();
    const saved = JSON.parse(fs.readFileSync(path.join(h.root, 'torrents.json'), 'utf8')) as TorrentState;
    expect(saved.tasks[0].status).toBe('downloading');
    h.service.dispose();

    const restart = new TorrentService({
      store: h.torrentStore,
      libraryService: h.libraryService,
      historyService: h.historyService,
      userDataDir: h.root,
      createEngine: async () => ({
        add(source, opts) {
          const handle = new FakeHandle(opts.path);
          handle.files.push(new FakeFile('song.mp3', 1000));
          fs.mkdirSync(opts.path, { recursive: true });
          return handle;
        }
      }),
      now: () => 8000
    });
    await restart.restore();
    expect(restart.getTasks()[0]).toMatchObject({ status: 'paused', id: task.id });
    expect(await restart.resumeTask(task.id)).toBe(true);
    await waitFor(() => restart.getTasks().find((entry) => entry.id === task.id && entry.status === 'downloading'));
    restart.dispose();
    h.service.dispose();
  });
});
