import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LibraryData, Playlist, PlaylistsData, Track } from '../src/shared/types';

export const REPO_ROOT = path.resolve(__dirname, '..');
export const SAMPLES_DIR = path.join(REPO_ROOT, 'samples');
export const RUN_DIR = path.join(SAMPLES_DIR, 'Kai Engel', 'The Run');
export const ACOUSTIC_DIR = path.join(SAMPLES_DIR, 'Jason Shaw', 'Audionautix - Acoustic');
export const RUN_TRACKS = ['kai_engel_seeker.mp3', 'kai_engel_harbor.mp3', 'kai_engel_imminence.mp3', 'kai_engel_scenery.mp3'];
export const ACOUSTIC_TRACKS = ['jason_shaw_lazy_day.mp3', 'jason_shaw_mountain_sun.mp3', 'jason_shaw_one_fine_day.mp3'];

export function makeTempDir(prefix = 'muify-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function copyFileInto(fileName: string, sourceDir: string, destDir: string, destName = fileName): string {
  fs.mkdirSync(destDir, { recursive: true });
  const target = path.join(destDir, destName);
  fs.copyFileSync(path.join(sourceDir, fileName), target);
  return target;
}

export function trackIdFor(n: number): string {
  return `t_${n.toString(16).padStart(16, '0')}`;
}

export function makeTrack(overrides: Partial<Track> & { id?: string; title: string }): Track {
  const { title, ...rest } = overrides;
  const id = rest.id ?? trackIdFor(1);
  return {
    id,
    path: `/music/${rest.artist ?? 'Artist'}/${title}.mp3`,
    title,
    artist: 'Kai Engel',
    album: 'The Run',
    albumArtist: 'Kai Engel',
    trackNumber: 1,
    discNumber: 1,
    year: 2017,
    genre: 'Ambient',
    durationMs: 180000,
    coverId: null,
    format: 'MP3',
    bitrate: 320000,
    sampleRate: 44100,
    lyrics: null,
    size: 1000,
    mtimeMs: 1000,
    addedAt: 1700000000000,
    updatedAt: 1700000000000,
    ...rest
  };
}

export function makeLibrary(tracks: Track[]): LibraryData {
  const map: Record<string, Track> = {};
  for (const track of tracks) map[track.id] = track;
  return { version: 1, folders: [{ path: '/music', addedAt: 1, lastScanAt: null }], tracks: map, lastScanAt: null };
}

export function makePlaylist(overrides: Partial<Playlist> & { id: string; name: string }): Playlist {
  return {
    description: '',
    trackIds: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  };
}

export function makePlaylists(overrides: Partial<PlaylistsData> = {}): PlaylistsData {
  return { version: 1, likedTrackIds: [], likedUpdatedAt: 0, playlists: [], ...overrides };
}

export function sha256(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

export function snapshotFiles(dir: string, names: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names) {
    const file = path.join(dir, name);
    out[name] = fs.existsSync(file) ? sha256(fs.readFileSync(file)) : '<missing>';
  }
  return out;
}

export function makeTinyPng(): Buffer {
  // 1x1 transparent PNG
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    'base64'
  );
}
