import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseSpotifyBackupFiles, sanitizeImportStatus } from '../shared/spotify-import';
import type { ImportedBackupPlaylist } from '../shared/spotify-import';
import type { Playlist, PlaylistsData } from '../shared/types';
import { readImportSource } from './import-service';
import { atomicWriteFile } from './store';
import { sanitizePlaylistsForSave } from './validation';

export const RECOVERY_BACKUP_KIND = 'muify-spotify-playlist-recovery';
export const RECOVERY_BACKUP_DIR = 'spotify-recovery-backups';

const MAX_EXPORT_PATHS = 32;

export class SpotifyRecoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpotifyRecoveryError';
  }
}

export interface SpotifyRecoveryCandidate {
  id: string;
  name: string;
  trackCount: number;
  createdAt: number;
}

export interface SpotifyRecoveryExcluded {
  id: string;
  name: string;
  trackCount: number;
  reasons: string[];
}

export interface SpotifyPlaylistCleanupPreview {
  profileDir: string;
  exportLabels: string[];
  importTimestamps: number[];
  candidates: SpotifyRecoveryCandidate[];
  excluded: SpotifyRecoveryExcluded[];
  missingExpected: number;
  totalPlaylists: number;
  remainingPlaylists: number;
  likedTracks: number;
  backupDir: string;
  latestBackup: string | null;
}

export interface SpotifyPlaylistCleanupApplyResult extends SpotifyPlaylistCleanupPreview {
  backupPath: string;
  backupCreatedAt: number;
  removedCount: number;
  removedTrackMemberships: number;
}

export interface SpotifyPlaylistRestorePreview {
  profileDir: string;
  backupPath: string;
  backupCreatedAt: number;
  restoreCandidates: Array<{ id: string; name: string; trackCount: number }>;
  alreadyPresent: number;
  totalPlaylistsBefore: number;
  totalPlaylistsAfter: number;
  likedTracks: number;
}

export interface SpotifyPlaylistRestoreApplyResult extends SpotifyPlaylistRestorePreview {
  restoredCount: number;
}

interface RecoveryBackup {
  version: 1;
  kind: typeof RECOVERY_BACKUP_KIND;
  createdAt: number;
  exportLabels: string[];
  candidateIds: string[];
  playlistIdsBefore: string[];
  removedPlaylists: Playlist[];
}

interface ExpectedUnnamedPlaylist extends ImportedBackupPlaylist {
  sourceLabel: string;
}

function playlistsPath(profileDir: string): string {
  return path.join(profileDir, 'playlists.json');
}

function backupDirFor(profileDir: string): string {
  return path.join(profileDir, RECOVERY_BACKUP_DIR);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface PlaylistsSnapshot {
  data: PlaylistsData;
  raw: string;
}

async function readProfilePlaylists(profileDir: string): Promise<PlaylistsSnapshot> {
  const file = playlistsPath(profileDir);
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch {
    throw new SpotifyRecoveryError(`Could not read ${file}.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SpotifyRecoveryError(`${file} is not valid JSON.`);
  }
  try {
    return { data: sanitizePlaylistsForSave(raw), raw: text };
  } catch (error) {
    throw new SpotifyRecoveryError(
      `${file} is not a valid Muify playlists file: ${error instanceof Error ? error.message : 'invalid data'}`
    );
  }
}

/** Refuse mutating recovery operations while a live Muify instance owns this profile. */
async function assertProfileNotInUse(profileDir: string): Promise<void> {
  const lockPath = path.join(profileDir, 'SingletonLock');
  let target: string;
  try {
    target = await fs.readlink(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new SpotifyRecoveryError(`Could not verify the profile lock at ${lockPath}.`);
  }
  const match = /^(.*)-(\d+)$/.exec(target);
  if (!match) {
    throw new SpotifyRecoveryError('The profile lock could not be verified. Close Muify before applying recovery changes.');
  }
  const host = match[1];
  const pid = Number(match[2]);
  if (host !== os.hostname()) {
    throw new SpotifyRecoveryError('The profile is locked by Muify on another host. Close Muify before applying recovery changes.');
  }
  let alive = false;
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0);
      alive = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      alive = code !== 'ESRCH';
    }
  }
  if (alive) {
    throw new SpotifyRecoveryError('Close Muify before applying Spotify playlist recovery changes.');
  }
}

async function assertProfileUnchanged(profileDir: string, expectedRaw: string): Promise<void> {
  let currentRaw: string;
  try {
    currentRaw = await fs.readFile(playlistsPath(profileDir), 'utf8');
  } catch {
    throw new SpotifyRecoveryError('The profile playlists file changed while planning recovery; re-run the command.');
  }
  if (currentRaw !== expectedRaw) {
    throw new SpotifyRecoveryError('The profile playlists file changed while planning recovery; re-run the command.');
  }
}

async function loadAccountDataImportTimestamps(profileDir: string): Promise<number[]> {
  const file = path.join(profileDir, 'imports.json');
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch {
    throw new SpotifyRecoveryError(`Could not read ${file}; import provenance cannot be verified.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SpotifyRecoveryError(`${file} is not valid JSON; import provenance cannot be verified.`);
  }
  const status = sanitizeImportStatus(raw);
  if (!status) throw new SpotifyRecoveryError(`${file} is not a valid Muify import status file.`);
  const timestamps = status.backups
    .filter((backup) => backup.kind === 'account-data' && backup.importedAt > 0)
    .map((backup) => backup.importedAt);
  if (timestamps.length === 0) {
    throw new SpotifyRecoveryError(`${file} has no Spotify Account Data import record; import provenance cannot be verified.`);
  }
  return [...new Set(timestamps)].sort((a, b) => a - b);
}

async function loadExpectedUnnamedPlaylists(
  exportPaths: string[]
): Promise<{ records: ExpectedUnnamedPlaylist[]; labels: string[] }> {
  if (!Array.isArray(exportPaths) || exportPaths.length === 0 || exportPaths.length > MAX_EXPORT_PATHS) {
    throw new SpotifyRecoveryError(`Provide between 1 and ${MAX_EXPORT_PATHS} original Spotify export paths.`);
  }
  const records: ExpectedUnnamedPlaylist[] = [];
  const labels: string[] = [];
  for (const exportPath of exportPaths) {
    if (typeof exportPath !== 'string' || exportPath.length === 0 || exportPath.length > 4096) {
      throw new SpotifyRecoveryError('Invalid Spotify export path.');
    }
    const { label, inputs } = await readImportSource(exportPath);
    labels.push(label);
    const backups = parseSpotifyBackupFiles(inputs, { includeUnnamedAccountPlaylists: true });
    const accountBackups = backups.filter((backup) => backup.kind === 'account-data');
    if (accountBackups.length === 0) {
      throw new SpotifyRecoveryError(`No Spotify Account Data playlists were found in “${label}”.`);
    }
    for (const backup of accountBackups) {
      for (const playlist of backup.playlists) {
        if (playlist.originalNameMissing) {
          records.push({ ...playlist, sourceLabel: label });
        }
      }
    }
  }
  return { records, labels };
}

function sameOrderedIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function evaluateCandidate(
  playlist: Playlist,
  expected: ImportedBackupPlaylist,
  importTimestamps: Set<number>
): string[] {
  const reasons: string[] = [];
  if (playlist.name !== expected.name) reasons.push('renamed');
  if (playlist.description !== expected.description) reasons.push('description-changed');
  if (!sameOrderedIds(playlist.trackIds, expected.trackIds)) reasons.push('tracks-changed');
  if (playlist.pinned) reasons.push('pinned');
  if (playlist.system) reasons.push('system-playlist');
  if (playlist.updatedAt !== playlist.createdAt) reasons.push('modified-after-import');
  if (!importTimestamps.has(playlist.createdAt)) reasons.push('import-provenance-mismatch');
  return reasons;
}

export async function latestRecoveryBackupPath(profileDir: string): Promise<string | null> {
  const dir = backupDirFor(profileDir);
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return null;
  }
  const files = entries.filter((name) => name.endsWith('.json')).sort();
  if (files.length === 0) return null;
  return path.join(dir, files[files.length - 1]);
}

async function collectCleanupPlan(
  profileDir: string,
  exportPaths: string[]
): Promise<{ preview: SpotifyPlaylistCleanupPreview; snapshot: PlaylistsSnapshot }> {
  const snapshot = await readProfilePlaylists(profileDir);
  const playlists = snapshot.data;
  const importTimestamps = await loadAccountDataImportTimestamps(profileDir);
  const timestampSet = new Set(importTimestamps);
  const { records, labels } = await loadExpectedUnnamedPlaylists(exportPaths);
  const expectedById = new Map(records.map((record) => [record.id, record]));

  const candidates: SpotifyRecoveryCandidate[] = [];
  const excluded: SpotifyRecoveryExcluded[] = [];
  const currentIds = new Set(playlists.playlists.map((playlist) => playlist.id));
  for (const playlist of playlists.playlists) {
    const expected = expectedById.get(playlist.id);
    if (!expected) continue;
    const reasons = evaluateCandidate(playlist, expected, timestampSet);
    if (reasons.length === 0) {
      candidates.push({
        id: playlist.id,
        name: playlist.name,
        trackCount: playlist.trackIds.length,
        createdAt: playlist.createdAt
      });
    } else {
      excluded.push({
        id: playlist.id,
        name: playlist.name,
        trackCount: playlist.trackIds.length,
        reasons
      });
    }
  }
  const missingExpected = records.filter((record) => !currentIds.has(record.id)).length;
  const latestBackup = await latestRecoveryBackupPath(profileDir);

  return {
    snapshot,
    preview: {
      profileDir,
      exportLabels: labels,
      importTimestamps,
      candidates,
      excluded,
      missingExpected,
      totalPlaylists: playlists.playlists.length,
      remainingPlaylists: playlists.playlists.length - candidates.length,
      likedTracks: playlists.likedTrackIds.length,
      backupDir: backupDirFor(profileDir),
      latestBackup
    }
  };
}

export async function previewSpotifyPlaylistCleanup(options: {
  profileDir: string;
  exportPaths: string[];
}): Promise<SpotifyPlaylistCleanupPreview> {
  const profileDir = path.resolve(options.profileDir);
  const { preview } = await collectCleanupPlan(profileDir, options.exportPaths);
  return preview;
}

async function nextBackupPath(profileDir: string, createdAt: number): Promise<string> {
  const dir = backupDirFor(profileDir);
  let suffix = 0;
  for (;;) {
    const name = `spotify-playlist-recovery-${createdAt}${suffix === 0 ? '' : `-${suffix}`}.json`;
    const candidate = path.join(dir, name);
    try {
      await fs.access(candidate);
      suffix += 1;
    } catch {
      return candidate;
    }
  }
}

export async function applySpotifyPlaylistCleanup(options: {
  profileDir: string;
  exportPaths: string[];
  now?: number;
}): Promise<SpotifyPlaylistCleanupApplyResult> {
  const profileDir = path.resolve(options.profileDir);
  await assertProfileNotInUse(profileDir);
  const { preview, snapshot } = await collectCleanupPlan(profileDir, options.exportPaths);
  if (preview.candidates.length === 0) {
    throw new SpotifyRecoveryError('No verified unmodified unnamed Spotify playlists were found to clean up.');
  }
  const playlists = snapshot.data;
  const candidateIds = new Set(preview.candidates.map((candidate) => candidate.id));
  const removedPlaylists = playlists.playlists.filter((playlist) => candidateIds.has(playlist.id));
  if (removedPlaylists.length !== preview.candidates.length) {
    throw new SpotifyRecoveryError('The profile changed while planning cleanup; re-run the command.');
  }
  const remainingPlaylists = playlists.playlists.filter((playlist) => !candidateIds.has(playlist.id));

  await assertProfileUnchanged(profileDir, snapshot.raw);

  const createdAt = options.now ?? Date.now();
  const backup: RecoveryBackup = {
    version: 1,
    kind: RECOVERY_BACKUP_KIND,
    createdAt,
    exportLabels: preview.exportLabels,
    candidateIds: preview.candidates.map((candidate) => candidate.id),
    playlistIdsBefore: playlists.playlists.map((playlist) => playlist.id),
    removedPlaylists
  };
  const backupPath = await nextBackupPath(profileDir, createdAt);
  await assertProfileNotInUse(profileDir);
  await assertProfileUnchanged(profileDir, snapshot.raw);
  await atomicWriteFile(backupPath, JSON.stringify(backup));

  await assertProfileNotInUse(profileDir);
  await assertProfileUnchanged(profileDir, snapshot.raw);
  const next = sanitizePlaylistsForSave({
    ...playlists,
    playlists: remainingPlaylists
  });
  await atomicWriteFile(playlistsPath(profileDir), JSON.stringify(next));
  return {
    ...preview,
    remainingPlaylists: next.playlists.length,
    backupPath,
    backupCreatedAt: createdAt,
    removedCount: removedPlaylists.length,
    removedTrackMemberships: removedPlaylists.reduce((sum, playlist) => sum + playlist.trackIds.length, 0)
  };
}

async function loadRecoveryBackup(
  profileDir: string,
  backupPath?: string
): Promise<{ backup: RecoveryBackup; file: string }> {
  let file: string | null;
  if (backupPath && backupPath !== 'latest') {
    file = path.resolve(backupPath);
  } else {
    file = await latestRecoveryBackupPath(profileDir);
  }
  if (!file) throw new SpotifyRecoveryError('No Spotify playlist recovery backup was found.');
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch {
    throw new SpotifyRecoveryError(`Could not read recovery backup ${file}.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SpotifyRecoveryError(`Recovery backup ${file} is not valid JSON.`);
  }
  if (!isRecord(raw) || raw.version !== 1 || raw.kind !== RECOVERY_BACKUP_KIND) {
    throw new SpotifyRecoveryError(`${file} is not a Muify Spotify playlist recovery backup.`);
  }
  if (
    typeof raw.createdAt !== 'number' ||
    !Number.isFinite(raw.createdAt) ||
    !Array.isArray(raw.removedPlaylists) ||
    !Array.isArray(raw.playlistIdsBefore) ||
    !raw.playlistIdsBefore.every((id) => typeof id === 'string')
  ) {
    throw new SpotifyRecoveryError(`${file} has an invalid recovery backup shape.`);
  }
  let cleanedRemoved: Playlist[];
  try {
    cleanedRemoved = sanitizePlaylistsForSave({
      version: 1,
      likedTrackIds: [],
      likedUpdatedAt: 0,
      playlists: raw.removedPlaylists
    }).playlists;
  } catch (error) {
    throw new SpotifyRecoveryError(
      `${file} has invalid playlist data: ${error instanceof Error ? error.message : 'invalid backup'}`
    );
  }
  const backup: RecoveryBackup = {
    version: 1,
    kind: RECOVERY_BACKUP_KIND,
    createdAt: raw.createdAt,
    exportLabels: Array.isArray(raw.exportLabels)
      ? raw.exportLabels.filter((label): label is string => typeof label === 'string')
      : [],
    candidateIds: Array.isArray(raw.candidateIds)
      ? raw.candidateIds.filter((id): id is string => typeof id === 'string')
      : [],
    playlistIdsBefore: raw.playlistIdsBefore as string[],
    removedPlaylists: cleanedRemoved
  };
  return { backup, file };
}

function buildRestorePlan(
  playlists: PlaylistsData,
  backup: RecoveryBackup
): { next: PlaylistsData; restoreCandidates: Array<{ id: string; name: string; trackCount: number }>; alreadyPresent: number } {
  const currentById = new Map(playlists.playlists.map((playlist) => [playlist.id, playlist]));
  const removedById = new Map(backup.removedPlaylists.map((playlist) => [playlist.id, playlist]));
  const restoreCandidates: Array<{ id: string; name: string; trackCount: number }> = [];
  let alreadyPresent = 0;
  for (const playlist of backup.removedPlaylists) {
    if (currentById.has(playlist.id)) {
      alreadyPresent += 1;
    } else {
      restoreCandidates.push({ id: playlist.id, name: playlist.name, trackCount: playlist.trackIds.length });
    }
  }
  const merged: Playlist[] = [];
  const seen = new Set<string>();
  for (const id of backup.playlistIdsBefore) {
    const playlist = currentById.get(id) ?? removedById.get(id);
    if (playlist && !seen.has(id)) {
      merged.push(playlist);
      seen.add(id);
    }
  }
  for (const playlist of playlists.playlists) {
    if (!seen.has(playlist.id)) {
      merged.push(playlist);
      seen.add(playlist.id);
    }
  }
  const next = sanitizePlaylistsForSave({ ...playlists, playlists: merged });
  return { next, restoreCandidates, alreadyPresent };
}

export async function previewSpotifyPlaylistRestore(options: {
  profileDir: string;
  backupPath?: string;
}): Promise<SpotifyPlaylistRestorePreview> {
  const profileDir = path.resolve(options.profileDir);
  const { data: playlists } = await readProfilePlaylists(profileDir);
  const { backup, file } = await loadRecoveryBackup(profileDir, options.backupPath);
  const { restoreCandidates, alreadyPresent, next } = buildRestorePlan(playlists, backup);
  return {
    profileDir,
    backupPath: file,
    backupCreatedAt: backup.createdAt,
    restoreCandidates,
    alreadyPresent,
    totalPlaylistsBefore: playlists.playlists.length,
    totalPlaylistsAfter: next.playlists.length,
    likedTracks: playlists.likedTrackIds.length
  };
}

export async function applySpotifyPlaylistRestore(options: {
  profileDir: string;
  backupPath?: string;
}): Promise<SpotifyPlaylistRestoreApplyResult> {
  const profileDir = path.resolve(options.profileDir);
  await assertProfileNotInUse(profileDir);
  const snapshot = await readProfilePlaylists(profileDir);
  const playlists = snapshot.data;
  const { backup, file } = await loadRecoveryBackup(profileDir, options.backupPath);
  const { restoreCandidates, alreadyPresent, next } = buildRestorePlan(playlists, backup);
  if (restoreCandidates.length > 0) {
    await assertProfileNotInUse(profileDir);
    await assertProfileUnchanged(profileDir, snapshot.raw);
    await atomicWriteFile(playlistsPath(profileDir), JSON.stringify(next));
  }
  return {
    profileDir,
    backupPath: file,
    backupCreatedAt: backup.createdAt,
    restoreCandidates,
    alreadyPresent,
    totalPlaylistsBefore: playlists.playlists.length,
    totalPlaylistsAfter: next.playlists.length,
    likedTracks: playlists.likedTrackIds.length,
    restoredCount: restoreCandidates.length
  };
}
