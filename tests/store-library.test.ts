import { afterEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { JsonStore, atomicWriteFile } from '../src/main/store';
import { LibraryService, cacheCover, isAudioFilePath, pruneCovers, trackIdForPath } from '../src/main/library';
import { emptyLibrary } from '../src/shared/types';
import type { LibraryData, ScanProgress } from '../src/shared/types';
import { sanitizeLibraryData } from '../src/main/validation';
import { ACOUSTIC_DIR, RUN_DIR, RUN_TRACKS, copyFileInto, makeTempDir, makeTinyPng, sha256 } from './helpers';

const temps: string[] = [];
function tempDir(): string {
  const dir = makeTempDir();
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('atomic JSON store', () => {
  it('writes atomically, leaves no temp files and reloads from disk', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'data.json');
    const store = new JsonStore(file, () => ({ n: 0 }), (raw) =>
      raw && typeof raw === 'object' && typeof (raw as { n?: unknown }).n === 'number' ? (raw as { n: number }) : null
    );
    expect(await store.load()).toEqual({ n: 0 });
    await Promise.all(Array.from({ length: 12 }, (_, i) => store.save({ n: i + 1 })));
    await store.flush();
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ n: 12 });
    expect(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    const reloaded = new JsonStore(file, () => ({ n: 0 }), (raw) => raw as { n: number });
    expect(await reloaded.load()).toEqual({ n: 12 });
  });

  it('preserves a corrupt file aside and falls back to defaults', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'bad.json');
    fs.writeFileSync(file, '{not valid json');
    const store = new JsonStore(file, () => ({ ok: true }), (raw) =>
      raw && (raw as { ok?: unknown }).ok === true ? { ok: true } : null
    );
    expect(await store.load()).toEqual({ ok: true });
    const files = fs.readdirSync(dir);
    expect(files.some((name) => name.startsWith('bad.json.corrupt-'))).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ ok: true });
  });

  it('supports null-valued stores (initial playback state)', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'state.json');
    const store = new JsonStore<{ v: number } | null>(file, () => null, (raw) => raw as { v: number } | null);
    expect(await store.load()).toBeNull();
    expect(store.get()).toBeNull();
    await store.save({ v: 3 });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ v: 3 });
  });

  it('atomicWriteFile writes content with no leftover temp file', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'nested', 'hello.txt');
    await atomicWriteFile(file, 'hello');
    await atomicWriteFile(file, 'world');
    expect(fs.readFileSync(file, 'utf8')).toBe('world');
    expect(fs.readdirSync(path.dirname(file))).toEqual(['hello.txt']);
  });
});

function firstWav(destDir: string, name = 'field recording.wav'): string {
  fs.mkdirSync(destDir, { recursive: true });
  const file = path.join(destDir, name);
  const sampleRate = 8000;
  const samples = sampleRate; // 1 second of 8-bit mono silence
  const buffer = Buffer.alloc(44 + samples, 128);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + samples, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate, 28);
  buffer.writeUInt16LE(1, 32);
  buffer.writeUInt16LE(8, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(samples, 40);
  fs.writeFileSync(file, buffer);
  return file;
}

function createService(root: string, extraHooks: { onProgress?: (p: ScanProgress) => void; now?: () => number } = {}) {
  const coversDir = path.join(root, 'covers');
  const libraryFile = path.join(root, 'library.json');
  const store = new JsonStore<LibraryData>(libraryFile, emptyLibrary, (raw) => {
    if (typeof raw !== 'object' || raw === null) return null;
    const record = raw as Record<string, unknown>;
    if (record.version !== 1 || !Array.isArray(record.folders) || typeof record.tracks !== 'object') return null;
    return sanitizeLibraryData(raw);
  });
  const progress: ScanProgress[] = [];
  const updates: LibraryData[] = [];
  const service = new LibraryService(store, coversDir, {
    onProgress: (p) => {
      progress.push(p);
      extraHooks.onProgress?.(p);
    },
    onLibraryUpdated: (lib) => updates.push(lib),
    now: extraHooks.now
  });
  return { store, service, coversDir, libraryFile, progress, updates };
}

describe('LibraryService scanning', () => {
  it('identifies supported audio extensions and derives deterministic track ids', () => {
    for (const ext of ['mp3', 'flac', 'm4a', 'ogg', 'oga', 'opus', 'wav', 'webm', 'MP3']) {
      expect(isAudioFilePath(`/music/song.${ext}`)).toBe(true);
    }
    expect(isAudioFilePath('/music/cover.jpg')).toBe(false);
    expect(trackIdForPath('/music/a.mp3')).toMatch(/^t_[a-f0-9]{16}$/);
    expect(trackIdForPath('/music/a.mp3')).toBe(trackIdForPath('/music/./a.mp3'));
    expect(trackIdForPath('/music/a.mp3')).not.toBe(trackIdForPath('/music/b.mp3'));
  });

  it('caches covers by content hash and prunes unreferenced files', async () => {
    const covers = path.join(tempDir(), 'covers');
    const png = makeTinyPng();
    const id = await cacheCover(covers, png, 'image/png');
    expect(id).toBe(`${crypto.createHash('sha1').update(png).digest('hex')}.png`);
    expect(await cacheCover(covers, png, 'image/png')).toBe(id);
    fs.writeFileSync(path.join(covers, 'ffffffffffffffffffffffffffffffffffffffff.png'), png);
    fs.writeFileSync(path.join(covers, 'notes.txt'), 'keep me');
    expect(await pruneCovers(covers, new Set([id!]))).toBe(1);
    expect(fs.existsSync(path.join(covers, id!))).toBe(true);
    expect(fs.existsSync(path.join(covers, 'notes.txt'))).toBe(true);
    expect(await cacheCover(covers, Buffer.alloc(0), 'image/png')).toBeNull();
  });

  it('imports audio metadata and cover art, then rescans incrementally without losing ids', async () => {
    const root = tempDir();
    const music = path.join(root, 'music');
    const added = copyFileInto(RUN_TRACKS[0], RUN_DIR, music, 'seeker.mp3');
    copyFileInto(RUN_TRACKS[1], RUN_DIR, music, 'harbor.mp3');
    const { store, service, coversDir, libraryFile, progress } = createService(root);
    await store.load();

    const withFolder = await service.addFolders([music]);
    expect(withFolder.folders.map((f) => f.path)).toEqual([music]);
    expect(service.getLibrary().tracks).toEqual({});
    await service.requestScan();

    let lib = service.getLibrary();
    const tracks = Object.values(lib.tracks);
    expect(tracks).toHaveLength(2);
    const seeker = tracks.find((t) => t.title === 'Seeker')!;
    expect(seeker).toMatchObject({ artist: 'Kai Engel', album: 'The Run', albumArtist: 'Kai Engel', genre: 'Ambient', year: 2017, trackNumber: 1, format: 'MP3', bitrate: 128000 });
    expect(seeker.durationMs).toBeGreaterThan(270000);
    expect(seeker.durationMs).toBeLessThan(280000);
    expect(seeker.coverId).toMatch(/^[a-f0-9]{40}\.(png|jpg)$/);
    expect(fs.existsSync(path.join(coversDir, seeker.coverId!))).toBe(true);
    expect(seeker.id).toBe(trackIdForPath(added));
    expect(lib.folders[0].lastScanAt).not.toBeNull();
    expect(JSON.parse(fs.readFileSync(libraryFile, 'utf8')).tracks[seeker.id].title).toBe('Seeker');
    const phases = progress.map((p) => p.phase);
    expect(phases).toContain('discovering');
    expect(phases).toContain('reading');
    expect(phases).toContain('saving');
    expect(phases[phases.length - 1]).toBe('done');
    const originalAddedAt = seeker.addedAt;

    // Rescan with no changes: nothing added/updated/removed.
    progress.length = 0;
    await service.requestScan();
    expect(progress[progress.length - 1]).toMatchObject({ phase: 'done', added: 0, updated: 0, removed: 0 });
    lib = service.getLibrary();
    expect(Object.keys(lib.tracks).sort()).toEqual(tracks.map((t) => t.id).sort());
    expect(lib.tracks[seeker.id].addedAt).toBe(originalAddedAt);

    // New file is added and existing files stay untouched.
    copyFileInto(RUN_TRACKS[2], RUN_DIR, music, 'imminence.mp3');
    progress.length = 0;
    await service.requestScan();
    expect(progress[progress.length - 1]).toMatchObject({ added: 1, updated: 0, removed: 0 });
    expect(Object.keys(service.getLibrary().tracks)).toHaveLength(3);

    // A changed file is updated (addedAt preserved) without touching the others.
    fs.utimesSync(added, new Date(), new Date(Date.now() + 5000));
    progress.length = 0;
    await service.requestScan();
    expect(progress[progress.length - 1]).toMatchObject({ added: 0, updated: 1, removed: 0 });
    expect(service.getLibrary().tracks[seeker.id].addedAt).toBe(originalAddedAt);

    // Removed file disappears; other tracks keep their stable ids.
    fs.rmSync(added);
    progress.length = 0;
    await service.requestScan();
    expect(progress[progress.length - 1]).toMatchObject({ added: 0, updated: 0, removed: 1 });
    expect(service.getLibrary().tracks[seeker.id]).toBeUndefined();
    expect(Object.keys(service.getLibrary().tracks)).toHaveLength(2);
  });

  it('keeps tracks from an unavailable folder instead of wiping them', async () => {
    const root = tempDir();
    const music = path.join(root, 'music');
    copyFileInto(RUN_TRACKS[0], RUN_DIR, music);
    copyFileInto(RUN_TRACKS[1], RUN_DIR, music);
    const { store, service, progress } = createService(root);
    await store.load();
    await service.addFolders([music]);
    await service.requestScan();
    const before = Object.keys(service.getLibrary().tracks).sort();
    expect(before).toHaveLength(2);

    fs.renameSync(music, path.join(root, 'music-unplugged'));
    progress.length = 0;
    await service.requestScan();
    const done = progress[progress.length - 1];
    expect(done.phase).toBe('done');
    expect(done.removed).toBe(0);
    expect(done.warnings.join(' ')).toMatch(/unavailable/i);
    expect(Object.keys(service.getLibrary().tracks).sort()).toEqual(before);
    // The folder's lastScanAt is not advanced while it is unavailable.
    expect(service.getLibrary().folders[0].lastScanAt).toBeLessThanOrEqual(done.startedAt);
  });

  it('removes tracks and pruned covers when a folder is removed from Muify', async () => {
    const root = tempDir();
    const music = path.join(root, 'music');
    copyFileInto(RUN_TRACKS[0], RUN_DIR, music);
    const { store, service, coversDir, progress } = createService(root);
    await store.load();
    await service.addFolders([music]);
    await service.requestScan();
    expect(fs.readdirSync(coversDir)).toHaveLength(1);

    await service.removeFolder(music);
    progress.length = 0;
    await service.requestScan();
    expect(progress[progress.length - 1]).toMatchObject({ phase: 'done', removed: 1 });
    expect(service.getLibrary().tracks).toEqual({});
    expect(service.getLibrary().folders).toEqual([]);
    expect(fs.readdirSync(coversDir)).toEqual([]);
    // Audio files themselves are never touched.
    expect(fs.existsSync(path.join(music, RUN_TRACKS[0]))).toBe(true);
  });

  it('uses external folder art and filename metadata for untagged audio', async () => {
    const root = tempDir();
    const music = path.join(root, 'music');
    const wavDir = path.join(music, 'Field Notes');
    firstWav(wavDir, 'Morning Rain.wav');
    const { store, service, coversDir } = createService(root);
    await store.load();
    await service.addFolders([music]);
    await service.requestScan();
    const track = Object.values(service.getLibrary().tracks)[0];
    expect(track).toMatchObject({ title: 'Morning Rain', artist: 'Unknown Artist', album: 'Unknown Album', format: 'WAV', genre: null, trackNumber: null });
    expect(track.durationMs).toBeGreaterThan(800);
    expect(track.durationMs).toBeLessThan(1300);
    expect(track.coverId).toBeNull();

    // Adding cover.jpg next to the audio file is picked up on the next scan.
    fs.copyFileSync(path.join(RUN_DIR, 'cover.jpg'), path.join(wavDir, 'cover.jpg'));
    await fs.promises.utimes(path.join(wavDir, 'Morning Rain.wav'), new Date(), new Date(Date.now() + 5000));
    await service.requestScan();
    const updated = Object.values(service.getLibrary().tracks)[0];
    expect(updated.coverId).toMatch(/\.(jpg|png)$/);
    expect(fs.existsSync(path.join(coversDir, updated.coverId!))).toBe(true);
  });

  it('validates folder input and rejects root or missing directories', async () => {
    const root = tempDir();
    const music = path.join(root, 'music');
    fs.mkdirSync(music);
    const { store, service } = createService(root);
    await store.load();
    await expect(service.addFolders(['relative/path'])).rejects.toThrow(/absolute/i);
    await expect(service.addFolders(['/'])).rejects.toThrow(/root/i);
    await expect(service.addFolders([path.join(root, 'missing')])).rejects.toThrow(/does not exist/i);
    const accepted = await service.addFolders([path.join(music, '..' + path.sep + 'music')]);
    expect(accepted.folders).toHaveLength(1);
    const again = await service.addFolders([music]);
    expect(again.folders).toHaveLength(1);
    await expect(service.removeFolder('')).rejects.toThrow(/Invalid folder/);
  });

  it('keeps tracks when a non-root subfolder becomes unreadable during rescan', async () => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) return; // root bypasses chmod 000
    const root = tempDir();
    const music = path.join(root, 'music');
    const subA = path.join(music, 'A');
    const subB = path.join(music, 'B');
    copyFileInto(RUN_TRACKS[0], RUN_DIR, subA);
    copyFileInto(RUN_TRACKS[1], RUN_DIR, subB);
    const { store, service, progress } = createService(root);
    await store.load();
    await service.addFolders([music]);
    await service.requestScan();
    expect(Object.keys(service.getLibrary().tracks)).toHaveLength(2);
    const fileB = path.join(subB, RUN_TRACKS[1]);
    const idB = trackIdForPath(fileB);
    const before = service.getLibrary().tracks[idB];
    fs.chmodSync(subB, 0o000);
    try {
      await service.requestScan();
      const library = service.getLibrary();
      expect(Object.keys(library.tracks)).toHaveLength(2);
      expect(library.tracks[idB]).toEqual(before);
      expect(progress[progress.length - 1].removed).toBe(0);
      expect(progress[progress.length - 1].warnings.join(' ')).toMatch(/could not be read/i);
    } finally {
      fs.chmodSync(subB, 0o755);
    }
  });

  it('reloads a persisted library and preserves playlist files when scanning', async () => {
    const root = tempDir();
    const music = path.join(root, 'music');
    copyFileInto(RUN_TRACKS[0], RUN_DIR, music);
    const { store, service } = createService(root);
    await store.load();
    const playlistsFile = path.join(root, 'playlists.json');
    fs.writeFileSync(playlistsFile, JSON.stringify({ version: 1, likedTrackIds: [], likedUpdatedAt: 0, playlists: [{ id: 'pl_keepme', name: 'Keep Me', description: '', trackIds: [], createdAt: 1, updatedAt: 1 }] }));
    const before = sha256(fs.readFileSync(playlistsFile));
    await service.addFolders([music]);
    await service.requestScan();

    const reloadedStore = new JsonStore<LibraryData>(path.join(root, 'library.json'), emptyLibrary, (raw) => sanitizeLibraryData(raw));
    const reloaded = await reloadedStore.load();
    expect(Object.keys(reloaded.tracks)).toHaveLength(1);
    expect(reloaded.folders[0].path).toBe(music);
    await service.removeFolder(music);
    await service.requestScan();
    expect(sha256(fs.readFileSync(playlistsFile))).toBe(before);
  });
});
