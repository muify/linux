import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { JsonStore } from '../src/main/store';
import { LibraryService, trackIdForPath } from '../src/main/library';
import { emptyLibrary } from '../src/shared/types';
import type { LibraryData, Track } from '../src/shared/types';
import { sanitizeLibraryData } from '../src/main/validation';
import { ACOUSTIC_DIR, ACOUSTIC_TRACKS, RUN_DIR, RUN_TRACKS, copyFileInto, makeTempDir, makeTrack, trackIdFor } from './helpers';

const temps: string[] = [];
function tempDir(): string {
  const dir = makeTempDir('muify-external-');
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function createService(root: string) {
  const store = new JsonStore<LibraryData>(path.join(root, 'library.json'), emptyLibrary, (raw) => sanitizeLibraryData(raw));
  const updates: LibraryData[] = [];
  const service = new LibraryService(store, path.join(root, 'covers'), {
    onLibraryUpdated: (library) => updates.push(library)
  });
  return { store, service, updates };
}

describe('external library tracks', () => {
  it('keeps cloud, Spotify and Telegram tracks across folder rescans and folder removal', async () => {
    const root = tempDir();
    const music = path.join(root, 'music');
    const telegramDir = path.join(root, 'telegram');
    copyFileInto(RUN_TRACKS[0], RUN_DIR, music);
    const telegramFile = copyFileInto(ACOUSTIC_TRACKS[0], ACOUSTIC_DIR, telegramDir, 'from-telegram.mp3');
    const { store, service } = createService(root);
    await store.load();
    await service.addFolders([music]);
    await service.requestScan();
    expect(Object.keys(service.getLibrary().tracks)).toHaveLength(1);

    const cloudTrack = makeTrack({ id: trackIdFor(100), title: 'Cloud Song', path: '', source: 'cloud' });
    const spotifyTrack = makeTrack({ id: trackIdFor(101), title: 'Spotify Song', path: '', source: 'spotify' });
    const telegramTrack = await service.analyzeAudioFile(telegramFile, {
      source: 'telegram',
      sourceUrl: 'https://t.me/music/42',
      attribution: 'Synced from Telegram “Music Room”',
      fallbackAlbum: 'Telegram'
    });
    expect(telegramTrack).toMatchObject({
      path: telegramFile,
      source: 'telegram',
      album: 'Audionautix: Acoustic',
      sourceUrl: 'https://t.me/music/42',
      attribution: 'Synced from Telegram “Music Room”'
    });
    expect(telegramTrack.title.length).toBeGreaterThan(0);

    const mutated = await service.mutateLibrary((library) => ({
      ...library,
      tracks: { ...library.tracks, [cloudTrack.id]: cloudTrack, [spotifyTrack.id]: spotifyTrack, [telegramTrack.id]: telegramTrack }
    }));
    expect(Object.keys(mutated.tracks)).toHaveLength(4);
    expect(JSON.parse(fs.readFileSync(path.join(root, 'library.json'), 'utf8')).tracks[telegramTrack.id]).toMatchObject({
      source: 'telegram',
      path: telegramFile
    });

    // Rescan does not drop external tracks.
    const localId = trackIdForPath(path.join(music, RUN_TRACKS[0]));
    await service.requestScan();
    let ids = Object.keys(service.getLibrary().tracks).sort();
    expect(ids).toEqual([cloudTrack.id, spotifyTrack.id, telegramTrack.id, localId].sort());

    // Removing the music folder only drops the folder-sourced local file.
    await service.removeFolder(music);
    await service.requestScan();
    ids = Object.keys(service.getLibrary().tracks).sort();
    expect(ids).toEqual([cloudTrack.id, spotifyTrack.id, telegramTrack.id].sort());
    expect(fs.existsSync(telegramFile)).toBe(true);
  });

  it('serializes mutations and ignores no-op updates', async () => {
    const root = tempDir();
    const { store, service, updates } = createService(root);
    await store.load();
    const first = makeTrack({ id: trackIdFor(1), title: 'First', path: '', source: 'cloud' });
    const second = makeTrack({ id: trackIdFor(2), title: 'Second', path: '', source: 'cloud' });
    await Promise.all([
      service.mutateLibrary((library) => ({ ...library, tracks: { ...library.tracks, [first.id]: first } })),
      service.mutateLibrary((library) => ({ ...library, tracks: { ...library.tracks, [second.id]: second } }))
    ]);
    expect(Object.keys(service.getLibrary().tracks).sort()).toEqual([first.id, second.id].sort());
    expect(updates.length).toBe(2);
    const before = updates.length;
    const same = await service.mutateLibrary((library) => library);
    expect(same).toBe(service.getLibrary());
    expect(updates.length).toBe(before);
  });

  it('returns metadata-only audio tracks via analyzeAudioFile for cloud downloads', async () => {
    const root = tempDir();
    const { store, service } = createService(root);
    await store.load();
    const file = copyFileInto(RUN_TRACKS[1], RUN_DIR, path.join(root, 'cloud-audio'), 'track.mp3');
    const track = await service.analyzeAudioFile(file, { source: 'cloud', fallbackAlbum: 'Cloud' });
    expect(track).toMatchObject({ path: file, source: 'cloud', format: 'MP3' });
    expect((track as Track).durationMs).toBeGreaterThan(1000);

    // Untagged audio uses the fallback album.
    const wav = path.join(root, 'untagged.wav');
    const samples = 8000;
    const buf = Buffer.alloc(44 + samples, 128);
    buf.write('RIFF', 0, 'ascii');
    buf.writeUInt32LE(36 + samples, 4);
    buf.write('WAVE', 8, 'ascii');
    buf.write('fmt ', 12, 'ascii');
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(8000, 24);
    buf.writeUInt32LE(8000, 28);
    buf.writeUInt16LE(1, 32);
    buf.writeUInt16LE(8, 34);
    buf.write('data', 36, 'ascii');
    buf.writeUInt32LE(samples, 40);
    fs.writeFileSync(wav, buf);
    const untagged = await service.analyzeAudioFile(wav, { source: 'telegram', fallbackAlbum: 'Telegram' });
    expect(untagged.album).toBe('Telegram');
  });
});
