import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  applyImportedBackups,
  parseSpotifyBackupFiles
} from '../shared/spotify-import';
import type {
  BackupApplyDetail,
  BackupApplySummary,
  ImportBackupReport,
  ImportFileInput,
  ImportResult,
  ImportStatus,
  ParsedBackup
} from '../shared/spotify-import';
import type { JsonStore } from './store';
import type { LibraryService } from './library';
import type { PlaylistService } from './playlists';
import type { ImportManagementService, ImportTransactionStep } from './import-management';
import { readZipEntries } from './zip';

export class ImportServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImportServiceError';
  }
}

export interface ImportServiceDeps {
  store: JsonStore<ImportStatus>;
  libraryService: LibraryService;
  playlistService: PlaylistService;
  management?: ImportManagementService;
  onState?: (status: ImportStatus) => void;
  now?: () => number;
}

const MAX_INPUTS = 32;
const MAX_JSON_FILES = 200;
const MAX_JSON_BYTES = 128 * 1024 * 1024;
const MAX_TOTAL_JSON_BYTES = 512 * 1024 * 1024;
const MAX_ZIP_BYTES = 300 * 1024 * 1024;

const JSON_EXT = '.json';

function baseLabel(filePath: string): string {
  return path.basename(filePath) || filePath;
}

async function readJsonDirectory(root: string): Promise<ImportFileInput[]> {
  const files: string[] = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 8) stack.push({ dir: full, depth: depth + 1 });
      } else if (entry.isFile() && path.extname(entry.name).toLowerCase() === JSON_EXT) {
        files.push(full);
        if (files.length > MAX_JSON_FILES) {
          throw new ImportServiceError('That folder contains too many JSON files to import.');
        }
      }
    }
  }
  files.sort();
  const inputs: ImportFileInput[] = [];
  let totalBytes = 0;
  for (const file of files) {
    let stat;
    try {
      stat = await fs.stat(file);
    } catch {
      continue;
    }
    if (stat.size > MAX_JSON_BYTES) continue;
    totalBytes += stat.size;
    if (totalBytes > MAX_TOTAL_JSON_BYTES) throw new ImportServiceError('That folder is too large to import.');
    try {
      const text = await fs.readFile(file, 'utf8');
      inputs.push({ name: path.relative(root, file), text });
    } catch {
      // unreadable file: skip rather than failing the whole backup
    }
  }
  return inputs;
}

async function readZipFile(filePath: string, label: string): Promise<ImportFileInput[]> {
  let buffer: Buffer;
  try {
    buffer = await fs.readFile(filePath);
  } catch {
    throw new ImportServiceError(`Could not read “${label}”.`);
  }
  if (buffer.length > MAX_ZIP_BYTES) throw new ImportServiceError(`“${label}” is too large to import.`);
  try {
    const entries = readZipEntries(buffer, {
      maxEntryBytes: MAX_JSON_BYTES,
      maxTotalBytes: MAX_TOTAL_JSON_BYTES,
      maxEntries: 512
    });
    const inputs: ImportFileInput[] = [];
    for (const entry of entries) {
      if (!entry.name.toLowerCase().endsWith(JSON_EXT)) continue;
      if (inputs.length >= MAX_JSON_FILES) {
        throw new ImportServiceError(`“${label}” contains too many JSON files.`);
      }
      inputs.push({ name: entry.name, text: entry.data.toString('utf8') });
    }
    return inputs;
  } catch (error) {
    if (error instanceof ImportServiceError) throw error;
    throw new ImportServiceError(`Could not read ZIP file “${label}”: ${error instanceof Error ? error.message : 'invalid archive'}`);
  }
}

export interface ImportSourceInputs {
  label: string;
  inputs: ImportFileInput[];
}

/** Read a single backup path (.zip, .json or a folder of JSON files) into parser inputs. */
export async function readImportSource(raw: string): Promise<ImportSourceInputs> {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) {
    throw new ImportServiceError('Invalid backup path.');
  }
  const resolved = path.resolve(raw);
  const label = baseLabel(resolved);
  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch {
    throw new ImportServiceError(`“${label}” does not exist or could not be read.`);
  }
  let inputs: ImportFileInput[];
  if (stat.isDirectory()) {
    inputs = await readJsonDirectory(resolved);
  } else if (stat.isFile()) {
    const ext = path.extname(resolved).toLowerCase();
    if (ext === '.zip') {
      inputs = await readZipFile(resolved, label);
    } else if (ext === JSON_EXT) {
      if (stat.size > MAX_JSON_BYTES) throw new ImportServiceError(`“${label}” is too large to import.`);
      try {
        inputs = [{ name: label, text: await fs.readFile(resolved, 'utf8') }];
      } catch {
        throw new ImportServiceError(`Could not read “${label}”.`);
      }
    } else {
      throw new ImportServiceError(`“${label}” isn't a Spotify backup (.zip, .json or a folder of JSON files).`);
    }
  } else {
    throw new ImportServiceError(`“${label}” isn't a Spotify backup (.zip, .json or a folder of JSON files).`);
  }
  return { label, inputs };
}

export class ImportService {
  private now: () => number;

  constructor(private readonly deps: ImportServiceDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  status(): ImportStatus {
    return this.deps.store.get();
  }

  async importPaths(rawPaths: string[]): Promise<ImportResult> {
    if (this.deps.management) {
      return await this.deps.management.runImportTransaction((notifyStep) =>
        this.importPathsInternal(rawPaths, notifyStep)
      );
    }
    return await this.importPathsInternal(rawPaths);
  }

  private async importPathsInternal(
    rawPaths: string[],
    notifyStep?: (step: ImportTransactionStep) => Promise<void>
  ): Promise<ImportResult> {
    if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > MAX_INPUTS) {
      throw new ImportServiceError('Choose up to 32 Spotify backup files or folders to import.');
    }
    const entries: Array<{ backup: ParsedBackup; sourceLabel: string }> = [];
    for (const raw of rawPaths) {
      const { label, inputs } = await readImportSource(raw);
      const parsed = parseSpotifyBackupFiles(inputs);
      if (parsed.length === 0) {
        throw new ImportServiceError(`No Spotify backup data was found in “${label}”.`);
      }
      for (const backup of parsed) entries.push({ backup, sourceLabel: label });
    }

    const now = this.now();
    const backups = entries.map((entry) => entry.backup);
    let summaries: BackupApplySummary[] = [];
    const initialPlaylists = this.deps.playlistService.get();
    let details: BackupApplyDetail[] = [];
    await this.deps.libraryService.mutateLibrary((library) => {
      const applied = applyImportedBackups(library, initialPlaylists, backups, now);
      summaries = applied.summaries;
      details = applied.details;
      return applied.library;
    });
    await notifyStep?.('library-written');
    await this.deps.playlistService.mutate(
      (playlists) => {
        const applied = applyImportedBackups(this.deps.libraryService.getLibrary(), playlists, backups, now);
        return applied.playlists;
      },
      { internal: true }
    );
    await notifyStep?.('playlists-written');

    const reports: ImportBackupReport[] = summaries.map((summary, index) => ({
      ...summary,
      sourceLabel: entries[index]?.sourceLabel ?? '',
      importedAt: now
    }));
    const previous = this.deps.store.get();
    const merged = new Map<string, ImportBackupReport>();
    for (const report of [...reports, ...previous.backups]) {
      const key = `${report.kind}\u0000${report.backupName}\u0000${report.sourceLabel}`;
      if (!merged.has(key)) merged.set(key, report);
    }
    const next: ImportStatus = {
      version: 1,
      lastImportAt: now,
      backups: [...merged.values()]
        .sort((a, b) => b.importedAt - a.importedAt || a.backupName.localeCompare(b.backupName) || a.sourceLabel.localeCompare(b.sourceLabel))
        .slice(0, 12)
    };
    await this.deps.store.save(next);
    await notifyStep?.('imports-written');
    if (this.deps.management) {
      await this.deps.management.recordImport({
        entries: reports.map((report, index) => ({
          report,
          detail: details[index] ?? {
            backupName: report.backupName,
            kind: report.kind,
            createdTrackIds: [],
            updatedTrackIds: [],
            referencedTrackIds: [],
            createdPlaylistIds: [],
            updatedPlaylistIds: [],
            playlists: [],
            likedAddedIds: [],
            likedReferencedIds: []
          }
        })),
        playlistsBefore: initialPlaylists
      });
    }
    await notifyStep?.('history-written');
    await notifyStep?.('stores-written');
    this.deps.onState?.(next);
    return {
      backups: reports,
      tracksAdded: reports.reduce((sum, report) => sum + report.tracksAdded, 0),
      tracksUpdated: reports.reduce((sum, report) => sum + report.tracksUpdated, 0),
      playlistsCreated: reports.reduce((sum, report) => sum + report.playlistsCreated, 0),
      playlistsSkipped: reports.reduce((sum, report) => sum + report.playlistsSkipped, 0)
    };
  }
}
