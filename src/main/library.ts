import { promises as fs } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { LibraryData, LibraryFolder, ScanProgress, Track, TrackSource } from '../shared/types';
import { AUDIO_EXTENSIONS } from '../shared/types';
import type { JsonStore } from './store';
import { isPathInside, isValidCoverId } from './validation';

let musicMetadataPromise: Promise<typeof import('music-metadata')> | null = null;

/** Load the tag parser lazily so app startup doesn't pay for it until a scan/import needs it. */
function loadMusicMetadata(): Promise<typeof import('music-metadata')> {
  if (!musicMetadataPromise) musicMetadataPromise = import('music-metadata');
  return musicMetadataPromise;
}

const AUDIO_EXT_SET = new Set<string>(AUDIO_EXTENSIONS);
const EXTERNAL_COVER_BASENAMES = ['cover', 'folder', 'front', 'album', 'artwork'];
const EXTERNAL_COVER_EXTS = ['.jpg', '.jpeg', '.png', '.webp'];
const MAX_FOLDERS = 32;
const MAX_DEPTH = 64;
const READ_CONCURRENCY = 4;
const MAX_COVER_BYTES = 25 * 1024 * 1024;
const COVER_FILE_RE = /^[a-f0-9]{24,64}\.(?:jpg|jpeg|png|webp|gif)$/;

const FORMAT_LABELS: Record<string, string> = {
  mp3: 'MP3',
  flac: 'FLAC',
  m4a: 'M4A',
  ogg: 'OGG',
  oga: 'OGG',
  opus: 'Opus',
  wav: 'WAV',
  webm: 'WebM'
};

export interface ScanHooks {
  onProgress?: (progress: ScanProgress) => void;
  onLibraryUpdated?: (library: LibraryData) => void;
  now?: () => number;
}

export function isAudioFilePath(filePath: string): boolean {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return AUDIO_EXT_SET.has(ext);
}

/** Deterministic track id derived from the normalized absolute path. */
export function trackIdForPath(filePath: string): string {
  const normalized = path.normalize(path.resolve(filePath));
  const hash = crypto.createHash('sha1').update(normalized, 'utf8').digest('hex').slice(0, 16);
  return `t_${hash}`;
}

function cleanTag(value: unknown, maxLength = 300): string | null {
  if (typeof value !== 'string') return null;
  // Strip control characters and collapse whitespace so tags cannot break layout.
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length === 0) return null;
  return cleaned.slice(0, maxLength);
}

function positiveInteger(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.trunc(value);
  return null;
}

function lyricsFromMetadata(common: { lyrics?: unknown }): string | null {
  const raw = common.lyrics;
  if (!Array.isArray(raw)) return null;
  const parts: string[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string') {
      const text = entry.replace(/\r\n/g, '\n').trim();
      if (text.length > 0) parts.push(text);
    }
  }
  if (parts.length === 0) return null;
  return parts.join('\n\n').slice(0, 200000);
}

function coverExtensionFromMime(mime: string | undefined): string | null {
  if (!mime) return null;
  const lower = mime.toLowerCase();
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg';
  if (lower.includes('png')) return 'png';
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('gif')) return 'gif';
  return null;
}

function coverExtensionFromMagic(data: Buffer): string {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'jpg';
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'png';
  if (
    data.length >= 12 &&
    data.toString('ascii', 0, 4) === 'RIFF' &&
    data.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp';
  }
  if (data.length >= 6 && data.toString('ascii', 0, 3) === 'GIF') return 'gif';
  return 'jpg';
}

/**
 * Cache a cover image under userData/covers/<sha1>.<ext>. Content-addressed
 * names make writes idempotent and safe across rescans.
 */
export async function cacheCover(
  coversDir: string,
  data: Buffer | Uint8Array,
  mimeOrExt: string | undefined
): Promise<string | null> {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (buffer.length === 0 || buffer.length > MAX_COVER_BYTES) return null;
  let ext = coverExtensionFromMime(mimeOrExt);
  if (!ext && mimeOrExt) {
    const lower = mimeOrExt.toLowerCase().replace(/^\./, '');
    if (['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(lower)) ext = lower === 'jpeg' ? 'jpg' : lower;
  }
  if (!ext) ext = coverExtensionFromMagic(buffer);
  const hash = crypto.createHash('sha1').update(buffer).digest('hex');
  const coverId = `${hash}.${ext}`;
  if (!isValidCoverId(coverId)) return null;
  await fs.mkdir(coversDir, { recursive: true, mode: 0o700 });
  const target = path.join(coversDir, coverId);
  try {
    await fs.access(target);
    return coverId;
  } catch {
    // not cached yet
  }
  const tmp = path.join(coversDir, `.tmp-${hash}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  try {
    await fs.writeFile(tmp, buffer, { mode: 0o600 });
    await fs.rename(tmp, target);
  } catch (error) {
    try {
      await fs.unlink(tmp);
    } catch {
      // ignore cleanup failure
    }
    // A concurrent worker may have cached the same image first.
    try {
      await fs.access(target);
      return coverId;
    } catch {
      throw error;
    }
  }
  return coverId;
}

/** Remove cached cover files that no remaining track references. */
export async function pruneCovers(coversDir: string, referenced: ReadonlySet<string>): Promise<number> {
  let entries: string[];
  try {
    entries = await fs.readdir(coversDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!COVER_FILE_RE.test(entry) || referenced.has(entry)) continue;
    try {
      await fs.unlink(path.join(coversDir, entry));
      removed += 1;
    } catch {
      // ignore files removed concurrently
    }
  }
  return removed;
}

interface Candidate {
  filePath: string;
}

interface DiscoveryResult {
  candidates: Candidate[];
  available: boolean;
  warning: string | null;
  /** Subdirectories that could not be read; existing tracks inside them must be kept. */
  unreadable: string[];
}

async function discoverFolder(
  root: string,
  onFound: (count: number) => void
): Promise<DiscoveryResult> {
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  let available = true;
  let warning: string | null = null;
  let rootReadOk = false;
  const unreadable: string[] = [];

  while (stack.length > 0) {
    const { dir, depth } = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
      if (dir === root) rootReadOk = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown error';
      if (dir === root) {
        if (!available) return { candidates, available: false, warning, unreadable };
        available = false;
        warning = `“${root}” is unavailable (${code}). Its tracks were kept.`;
        return { candidates, available: false, warning, unreadable };
      }
      // A vanished subfolder is a genuine removal; any other read failure (permissions,
      // I/O) means we cannot know what is inside, so protect its existing tracks.
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        unreadable.push(path.normalize(dir));
        if (!warning) {
          warning = `Some subfolders inside “${root}” could not be read (${code}). Their tracks were kept.`;
        }
      }
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (fullPath.length > 4096) continue;
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        if (depth + 1 > MAX_DEPTH) continue;
        // Do not traverse symlinked directories (prevents cycles); symlinked
        // audio files are still picked up below.
        stack.push({ dir: fullPath, depth: depth + 1 });
      } else if ((entry.isFile() || entry.isSymbolicLink()) && isAudioFilePath(entry.name)) {
        const normalized = path.normalize(fullPath);
        if (!seen.has(normalized)) {
          seen.add(normalized);
          candidates.push({ filePath: normalized });
          onFound(candidates.length);
        }
      }
    }
  }
  if (!rootReadOk) {
    return {
      candidates: [],
      available: false,
      warning: `“${root}” could not be read. Its tracks were kept.`,
      unreadable: []
    };
  }
  return { candidates, available: true, warning, unreadable };
}

function chooseExternalCover(dirEntries: string[]): string | null {
  let bestName: string | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const name of dirEntries) {
    const lower = name.toLowerCase();
    const ext = path.extname(lower);
    const extIndex = EXTERNAL_COVER_EXTS.indexOf(ext);
    if (extIndex < 0) continue;
    const base = lower.slice(0, -ext.length);
    const baseIndex = EXTERNAL_COVER_BASENAMES.indexOf(base);
    if (baseIndex < 0) continue;
    const score = baseIndex * 10 + extIndex;
    if (score < bestScore) {
      bestScore = score;
      bestName = name;
    }
  }
  return bestName;
}

async function readExternalCover(dirPath: string, dirCoverCache: Map<string, string | null>): Promise<Buffer | null> {
  let name: string | null;
  if (dirCoverCache.has(dirPath)) {
    name = dirCoverCache.get(dirPath) ?? null;
  } else {
    try {
      const entries = await fs.readdir(dirPath);
      name = chooseExternalCover(entries);
    } catch {
      name = null;
    }
    dirCoverCache.set(dirPath, name);
  }
  if (!name) return null;
  try {
    const fullPath = path.join(dirPath, name);
    const stat = await fs.stat(fullPath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_COVER_BYTES) return null;
    return await fs.readFile(fullPath);
  } catch {
    return null;
  }
}

export interface ExternalAudioOptions {
  source?: TrackSource;
  sourceUrl?: string | null;
  attribution?: string | null;
  fallbackAlbum?: string;
  now?: number;
}

interface BuildTrackOptions extends ExternalAudioOptions {
  existing?: Track;
  coversDir: string;
  dirCoverCache: Map<string, string | null>;
  now: number;
}

async function buildTrack(filePath: string, stat: { size: number; mtimeMs: number }, options: BuildTrackOptions): Promise<Track> {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  const fallbackTitle =
    cleanTag(path.basename(filePath, path.extname(filePath)).replace(/_/g, ' '), 300) ?? 'Unknown Title';
  let title = fallbackTitle;
  let artist = 'Unknown Artist';
  let albumArtist = 'Unknown Artist';
  let album = 'Unknown Album';
  let trackNumber: number | null = null;
  let discNumber: number | null = null;
  let year: number | null = null;
  let genre: string | null = null;
  let durationMs = 0;
  let bitrate: number | null = null;
  let sampleRate: number | null = null;
  let lyrics: string | null = null;
  let embeddedPicture: { data: Buffer; format: string } | null = null;

  try {
    const { parseFile, selectCover } = await loadMusicMetadata();
    const metadata = await parseFile(filePath, { duration: true, skipCovers: false });
    const common = metadata.common ?? ({} as typeof metadata.common);
    const format = metadata.format ?? ({} as typeof metadata.format);
    title = cleanTag(common.title) ?? fallbackTitle;
    const artistTag = cleanTag(common.artist) ?? cleanTag(common.artists?.filter(Boolean).join(', '));
    artist = artistTag ?? 'Unknown Artist';
    albumArtist = cleanTag(common.albumartist) ?? artist;
    album = cleanTag(common.album) ?? 'Unknown Album';
    trackNumber = positiveInteger(common.track?.no);
    discNumber = positiveInteger(common.disk?.no);
    year = positiveInteger(common.year);
    const genres = Array.isArray(common.genre) ? common.genre.map((g) => cleanTag(g, 120)).filter(Boolean) : [];
    genre = (genres[0] as string | undefined) ?? null;
    lyrics = lyricsFromMetadata(common);
    if (typeof format.duration === 'number' && Number.isFinite(format.duration) && format.duration > 0) {
      durationMs = Math.round(format.duration * 1000);
    }
    bitrate = positiveInteger(format.bitrate);
    sampleRate = positiveInteger(format.sampleRate);
    const picture = selectCover(common.picture);
    if (picture && picture.data && picture.data.length > 0) {
      embeddedPicture = { data: picture.data, format: picture.format ?? '' };
    }
  } catch {
    // Malformed or partially supported tags: keep a playable entry with
    // filename-based metadata rather than dropping the file from the library.
  }

  let coverId: string | null = null;
  try {
    if (embeddedPicture) {
      coverId = await cacheCover(options.coversDir, embeddedPicture.data, embeddedPicture.format);
    } else {
      const external = await readExternalCover(path.dirname(filePath), options.dirCoverCache);
      if (external) coverId = await cacheCover(options.coversDir, external, undefined);
    }
  } catch {
    coverId = null;
  }

  if (album === 'Unknown Album' && options.fallbackAlbum) album = options.fallbackAlbum;

  const track: Track = {
    id: trackIdForPath(filePath),
    path: filePath,
    title,
    artist,
    album,
    albumArtist,
    trackNumber,
    discNumber,
    year,
    genre,
    durationMs,
    coverId,
    format: FORMAT_LABELS[ext] ?? ext.toUpperCase(),
    bitrate,
    sampleRate,
    lyrics,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    addedAt: options.existing?.addedAt ?? options.now,
    updatedAt: options.now
  };
  if (options.source && options.source !== 'local') track.source = options.source;
  if (options.sourceUrl) track.sourceUrl = options.sourceUrl;
  if (options.attribution) track.attribution = options.attribution;
  return track;
}

function isExternalTrack(track: Track): boolean {
  return track.source !== undefined && track.source !== 'local';
}

async function mapWithConcurrency<T>(items: readonly T[], limit: number, worker: (item: T, index: number) => Promise<void>): Promise<void> {
  let cursor = 0;
  const runners: Array<Promise<void>> = [];
  const count = Math.min(limit, items.length);
  for (let i = 0; i < count; i += 1) {
    runners.push(
      (async () => {
        while (true) {
          const index = cursor;
          cursor += 1;
          if (index >= items.length) return;
          await worker(items[index], index);
        }
      })()
    );
  }
  await Promise.all(runners);
}

export class LibraryService {
  private activePromise: Promise<void> | null = null;
  private rerunRequested = false;
  private mutationChain: Promise<void> = Promise.resolve();
  private progress: ScanProgress | null = null;
  private readonly now: () => number;

  constructor(
    private readonly store: JsonStore<LibraryData>,
    private readonly coversDir: string,
    private readonly hooks: ScanHooks = {}
  ) {
    this.now = hooks.now ?? (() => Date.now());
  }

  getProgress(): ScanProgress | null {
    return this.progress;
  }

  isScanning(): boolean {
    return this.activePromise !== null;
  }

  getLibrary(): LibraryData {
    return this.store.get();
  }

  /**
   * Serialize an external library mutation (cloud sync, imports, Telegram downloads)
   * and emit the updated library. Returning the same object is a no-op.
   */
  async mutateLibrary(transform: (library: LibraryData) => LibraryData): Promise<LibraryData> {
    let outcome: LibraryData | null = null;
    const run = async (): Promise<void> => {
      if (this.activePromise) {
        try {
          await this.activePromise;
        } catch {
          // A failed scan must not block external library updates.
        }
      }
      const current = this.store.get();
      const next = transform(current);
      if (next === current) {
        outcome = current;
        return;
      }
      await this.store.save(next);
      this.emitLibrary(next);
      outcome = next;
    };
    const job = this.mutationChain.then(run, run);
    this.mutationChain = job.then(
      () => undefined,
      () => undefined
    );
    await job;
    return outcome as unknown as LibraryData;
  }

  /** Read tags/artwork from a downloaded external audio file without adding it to the library. */
  async analyzeAudioFile(filePath: string, options: ExternalAudioOptions = {}): Promise<Track> {
    const normalized = path.resolve(filePath);
    const stat = await fs.stat(normalized);
    if (!stat.isFile()) throw new Error('Not an audio file.');
    return buildTrack(normalized, stat, {
      coversDir: this.coversDir,
      dirCoverCache: new Map(),
      now: options.now ?? this.now(),
      source: options.source,
      sourceUrl: options.sourceUrl ?? null,
      attribution: options.attribution ?? null,
      fallbackAlbum: options.fallbackAlbum
    });
  }

  private emitProgress(progress: ScanProgress): void {
    this.progress = progress;
    this.hooks.onProgress?.(progress);
  }

  private emitLibrary(library: LibraryData): void {
    this.hooks.onLibraryUpdated?.(library);
  }

  /**
   * Validate and add folders. Files are mapped to their parent directory.
   * Throws Error with a user-readable message when a path is not usable.
   */
  async addFolders(rawPaths: readonly string[]): Promise<LibraryData> {
    const library = this.store.get();
    const existing = new Set(library.folders.map((folder) => folder.path));
    const additions: LibraryFolder[] = [];
    const errors: string[] = [];
    for (const raw of rawPaths) {
      if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096 || !path.isAbsolute(raw)) {
        errors.push('Only absolute folder paths can be added.');
        continue;
      }
      let dirPath = path.resolve(raw);
      try {
        const stat = await fs.stat(dirPath);
        if (stat.isFile()) dirPath = path.dirname(dirPath);
        else if (!stat.isDirectory()) {
          errors.push(`“${raw}” is not a folder.`);
          continue;
        }
      } catch {
        errors.push(`“${raw}” does not exist or cannot be read.`);
        continue;
      }
      if (path.dirname(dirPath) === dirPath) {
        errors.push('Choose a music folder rather than the filesystem root.');
        continue;
      }
      if (existing.has(dirPath)) continue;
      if (library.folders.length + additions.length >= MAX_FOLDERS) {
        errors.push(`Muify supports up to ${MAX_FOLDERS} music folders.`);
        break;
      }
      existing.add(dirPath);
      additions.push({ path: dirPath, addedAt: this.now(), lastScanAt: null });
    }
    if (additions.length === 0) {
      if (errors.length > 0) throw new Error(errors[0]);
      return library;
    }
    const updated: LibraryData = { ...library, folders: [...library.folders, ...additions] };
    await this.store.save(updated);
    this.emitLibrary(updated);
    return updated;
  }

  async removeFolder(rawPath: string): Promise<LibraryData> {
    if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > 4096) {
      throw new Error('Invalid folder path.');
    }
    const library = this.store.get();
    const target = path.resolve(rawPath);
    if (!library.folders.some((folder) => folder.path === target)) return library;
    const updated: LibraryData = { ...library, folders: library.folders.filter((folder) => folder.path !== target) };
    await this.store.save(updated);
    this.emitLibrary(updated);
    return updated;
  }

  /**
   * Request a scan. Concurrent requests coalesce: if a scan is running, one
   * follow-up scan is queued and the returned promise resolves when all work
   * (including the rerun) has finished.
   */
  requestScan(): Promise<void> {
    if (this.activePromise) {
      this.rerunRequested = true;
      return this.activePromise;
    }
    const run = (async () => {
      do {
        this.rerunRequested = false;
        await this.scanOnce();
      } while (this.rerunRequested);
    })().finally(() => {
      this.activePromise = null;
    });
    this.activePromise = run;
    return run;
  }

  private async scanOnce(): Promise<void> {
    const startedAt = this.now();
    const baseProgress: ScanProgress = {
      phase: 'discovering',
      found: 0,
      total: 0,
      processed: 0,
      currentFile: null,
      added: 0,
      updated: 0,
      removed: 0,
      warnings: [],
      startedAt,
      finishedAt: null
    };
    const progress: ScanProgress = { ...baseProgress, warnings: [] };
    let lastEmit = 0;
    const emitThrottled = (force = false): void => {
      const nowMs = Date.now();
      if (!force && nowMs - lastEmit < 80) return;
      lastEmit = nowMs;
      this.emitProgress({ ...progress, warnings: progress.warnings.slice() });
    };
    emitThrottled(true);

    try {
      const library = this.store.get();
      const foldersSnapshot = library.folders.slice();
      const existingTracks = library.tracks;
      const candidatesById = new Map<string, Candidate>();
      const unavailableFolders: string[] = [];
      const unreadablePaths: string[] = [];
      const scannedAvailablePaths = new Set<string>();
      const warnings: string[] = [];

      // 1. Discovery ---------------------------------------------------------
      for (const folder of foldersSnapshot) {
        const discovery = await discoverFolder(folder.path, (count) => {
          progress.found = count;
          emitThrottled();
        });
        if (!discovery.available) {
          unavailableFolders.push(folder.path);
          if (discovery.warning) warnings.push(discovery.warning);
          continue;
        }
        scannedAvailablePaths.add(folder.path);
        if (discovery.unreadable.length > 0) {
          unreadablePaths.push(...discovery.unreadable);
          warnings.push(
            `${discovery.unreadable.length} subfolder${discovery.unreadable.length === 1 ? '' : 's'} inside “${folder.path}” could not be read. Existing tracks there were kept.`
          );
        }
        for (const candidate of discovery.candidates) {
          if (!candidatesById.has(candidate.filePath)) candidatesById.set(candidate.filePath, candidate);
        }
      }
      const candidates = [...candidatesById.values()];
      progress.found = candidates.length;
      progress.total = candidates.length;
      progress.phase = 'reading';
      progress.warnings = warnings.slice();
      emitThrottled(true);

      // 2. Reading metadata --------------------------------------------------
      const newTracks: Record<string, Track> = {};
      const dirCoverCache = new Map<string, string | null>();
      const readNow = this.now();
      await mapWithConcurrency(candidates, READ_CONCURRENCY, async (candidate) => {
        const filePath = candidate.filePath;
        progress.currentFile = filePath;
        try {
          const stat = await fs.stat(filePath);
          if (!stat.isFile()) return;
          const id = trackIdForPath(filePath);
          const existing = existingTracks[id];
          if (existing && existing.path === filePath && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) {
            newTracks[id] = existing;
            return;
          }
          const track = await buildTrack(filePath, stat, {
            existing,
            coversDir: this.coversDir,
            dirCoverCache,
            now: readNow
          });
          newTracks[track.id] = track;
          if (existing) progress.updated += 1;
          else progress.added += 1;
        } catch {
          // File vanished or cannot be read; it will be treated as missing.
        } finally {
          progress.processed += 1;
          emitThrottled();
        }
      });

      // 3. Merge additions/updates and remove only files that are really gone.
      progress.phase = 'saving';
      progress.currentFile = null;
      emitThrottled(true);

      const finalTracks: Record<string, Track> = { ...newTracks };
      const folderPaths = foldersSnapshot.map((folder) => folder.path);
      const latestLibrary = this.store.get();
      for (const [id, track] of Object.entries(latestLibrary.tracks)) {
        if (newTracks[id]) continue;
        if (isExternalTrack(track)) {
          // Cloud, Spotify and Telegram tracks are not owned by folder scans.
          finalTracks[id] = track;
          continue;
        }
        const inUnavailable = unavailableFolders.some((folder) => isPathInside(track.path, folder));
        const inUnreadable = unreadablePaths.some((dir) => isPathInside(track.path, dir));
        if (inUnavailable || inUnreadable) {
          // Keep metadata for tracks in an unmounted/unreadable folder or subfolder.
          finalTracks[id] = track;
          continue;
        }
        const stillConfigured = folderPaths.some((folder) => isPathInside(track.path, folder));
        if (!stillConfigured || folderPaths.length === 0) {
          // Folder was removed from Muify (or no folders remain).
          progress.removed += 1;
          continue;
        }
        // File no longer exists inside an available, configured folder.
        progress.removed += 1;
      }

      const finishedNow = this.now();
      // Merge folder list from the latest store state: folders may have been
      // added or removed while this scan was reading files.
      const latestFolders = latestLibrary.folders;
      const mergedFolders: LibraryFolder[] = latestFolders.map((folder) =>
        scannedAvailablePaths.has(folder.path) ? { ...folder, lastScanAt: finishedNow } : folder
      );
      const nextLibrary: LibraryData = {
        version: 1,
        folders: mergedFolders,
        tracks: finalTracks,
        lastScanAt: finishedNow
      };
      await this.store.save(nextLibrary);

      const referencedCovers = new Set<string>();
      for (const track of Object.values(finalTracks)) {
        if (track.coverId) referencedCovers.add(track.coverId);
      }
      try {
        await pruneCovers(this.coversDir, referencedCovers);
      } catch {
        // Cover cleanup failure must never fail the scan.
      }

      this.emitLibrary(nextLibrary);
      progress.warnings = warnings.slice();
      progress.phase = 'done';
      progress.finishedAt = this.now();
      emitThrottled(true);
    } catch (error) {
      progress.phase = 'error';
      progress.finishedAt = this.now();
      progress.warnings = [...progress.warnings, error instanceof Error ? error.message : 'Scan failed.'];
      emitThrottled(true);
    }
  }
}
