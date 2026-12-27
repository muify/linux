import { createWriteStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { coverIdForUrl, sha1Hex } from '../shared/covers';
import {
  isTaskActive,
  sanitizeDownloadState,
  sourceLabelFor
} from '../shared/downloads';
import type {
  DownloadState,
  DownloadStatus,
  DownloadTask,
  SmartDownloadResult,
  SmartDownloadState,
  StorageSummary
} from '../shared/downloads';
import type { ArchiveItem, ArchiveSearchItem, ArchiveTrack } from '../shared/archive';
import { matchTrackCandidate } from '../shared/smart-match';
import type { LegalSourceMatch, MatchCandidate, MatchTarget } from '../shared/smart-match';
import { validateHttpsUrl } from '../shared/network';
import type { UrlValidationResult } from '../shared/network';
import type { LibraryData, Track, TrackSource } from '../shared/types';
import type { JsonStore } from './store';
import type { LibraryService } from './library';
import type { PlaylistService } from './playlists';
import type { HistoryService } from './history-service';
import type { CloudService } from './cloud-service';

export interface ArchiveClientLike {
  search(
    query: string,
    options?: { permissiveOnly?: boolean; rows?: number; page?: number }
  ): Promise<ArchiveSearchItem[]>;
  item(identifier: string): Promise<ArchiveItem>;
}

export interface DownloadServiceDeps {
  store: JsonStore<DownloadState>;
  libraryService: LibraryService;
  playlistService: PlaylistService;
  historyService?: HistoryService;
  userDataDir: string;
  cloudService?: CloudService;
  archiveClient?: ArchiveClientLike;
  fetchImpl?: typeof fetch;
  validateUrl?: (raw: string) => UrlValidationResult;
  includeRestrictedLicenses?: () => boolean;
  onState?: (tasks: DownloadTask[]) => void;
  onSmartState?: (states: Record<string, SmartDownloadState>) => void;
  onDownloaded?: (trackId: string) => void;
  now?: () => number;
  maxConcurrent?: number;
}

interface HttpCandidate {
  kind: 'http';
  url: string;
  sourceLabel: string;
  score: number;
  match?: LegalSourceMatch;
}

type SmartCandidate = HttpCandidate;

const MAX_DOWNLOAD_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_PARTIAL_CACHE = 500;

function stripHash(raw: string): string {
  try {
    const url = new URL(raw);
    url.hash = '';
    return url.toString();
  } catch {
    return raw;
  }
}

function extensionFor(contentType: string | null, url: string): string {
  const mime = (contentType ?? '').split(';')[0].trim().toLowerCase();
  switch (mime) {
    case 'audio/mpeg':
    case 'audio/mp3':
      return 'mp3';
    case 'audio/flac':
    case 'audio/x-flac':
      return 'flac';
    case 'audio/mp4':
    case 'audio/m4a':
    case 'audio/x-m4a':
      return 'm4a';
    case 'audio/aac':
      return 'aac';
    case 'audio/ogg':
    case 'audio/opus':
      return 'ogg';
    case 'audio/wav':
    case 'audio/x-wav':
      return 'wav';
    case 'audio/webm':
      return 'webm';
    default:
      break;
  }
  try {
    const ext = path.extname(new URL(url).pathname).slice(1).toLowerCase();
    if (['mp3', 'flac', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'webm', 'm4b'].includes(ext)) {
      return ext === 'oga' ? 'ogg' : ext;
    }
  } catch {
    // ignore malformed URL
  }
  return 'mp3';
}

function fallbackTitleFromUrl(url: string): string {
  try {
    const name = path.basename(new URL(url).pathname).replace(/\.[a-z0-9]{2,5}$/i, '');
    const cleaned = decodeURIComponent(name).replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
    return cleaned.slice(0, 300) || 'Untitled Track';
  } catch {
    return 'Untitled Track';
  }
}

async function directorySize(dir: string): Promise<number> {
  let total = 0;
  const stack = [dir];
  let visited = 0;
  while (stack.length > 0 && visited < 20000) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      visited += 1;
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          const stat = await fs.stat(full);
          total += stat.size;
        } catch {
          // ignore races
        }
      }
    }
  }
  return total;
}

export class DownloadService {
  private tasks: DownloadTask[] = [];
  private smartStatesMap: Record<string, SmartDownloadState> = {};
  private readonly downloadsDir: string;
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly waiters = new Map<string, Array<(status: DownloadStatus) => void>>();
  private readonly legalCache = new Map<string, LegalSourceMatch[]>();
  private fetchImpl: typeof fetch;
  private validateUrl: (raw: string) => UrlValidationResult;
  private now: () => number;
  private maxConcurrent: number;
  private lastProgressEmit = 0;

  constructor(private readonly deps: DownloadServiceDeps) {
    this.downloadsDir = path.join(deps.userDataDir, 'downloads');
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.validateUrl = deps.validateUrl ?? validateHttpsUrl;
    this.now = deps.now ?? (() => Date.now());
    this.maxConcurrent = Math.max(1, deps.maxConcurrent ?? 2);
  }

  getTasks(): DownloadTask[] {
    return this.tasks;
  }

  smartStates(): Record<string, SmartDownloadState> {
    return { ...this.smartStatesMap };
  }

  /** Load persisted tasks; interrupted downloads become paused so they can be resumed. */
  async restore(): Promise<void> {
    for (const controller of this.activeControllers.values()) controller.abort();
    this.activeControllers.clear();
    const state = this.deps.store.get();
    let changed = false;
    this.tasks = state.tasks.map((task) => {
      if (task.status === 'downloading') {
        changed = true;
        return { ...task, status: 'paused' as const, updatedAt: this.now() };
      }
      return task;
    });
    if (changed) await this.persist();
    this.emit();
    this.pump();
  }

  private emit(): void {
    this.deps.onState?.([...this.tasks]);
  }

  private emitSmart(): void {
    this.deps.onSmartState?.({ ...this.smartStatesMap });
  }

  private setSmart(trackId: string, state: SmartDownloadState | null): void {
    if (state) this.smartStatesMap[trackId] = state;
    else delete this.smartStatesMap[trackId];
    this.emitSmart();
  }

  private async persist(): Promise<void> {
    await this.deps.store.save({ version: 1, tasks: this.tasks });
  }

  private async persistAndEmit(): Promise<void> {
    await this.persist();
    this.emit();
  }

  private notifyWaiters(trackId: string, status: DownloadStatus): void {
    const list = this.waiters.get(trackId);
    if (!list) return;
    this.waiters.delete(trackId);
    for (const resolve of list) resolve(status);
  }

  private waitForTaskOutcome(trackId: string): Promise<DownloadStatus> {
    return new Promise((resolve) => {
      const list = this.waiters.get(trackId) ?? [];
      list.push(resolve);
      this.waiters.set(trackId, list);
    });
  }

  private findTask(trackId: string): DownloadTask | undefined {
    return this.tasks.find((task) => task.trackId === trackId);
  }

  private replaceTask(task: DownloadTask): void {
    this.tasks = [...this.tasks.filter((entry) => entry.id !== task.id), task];
  }

  private updateTask(trackId: string, patch: Partial<DownloadTask>): DownloadTask | null {
    let updated: DownloadTask | null = null;
    this.tasks = this.tasks.map((task) => {
      if (task.trackId !== trackId) return task;
      updated = { ...task, ...patch };
      return updated;
    });
    return updated;
  }

  async enqueueTrack(input: { trackId: string; url: string; sourceLabel: string }): Promise<DownloadTask> {
    const track = this.deps.libraryService.getLibrary().tracks[input.trackId];
    if (!track) throw new Error('That track is no longer in your library.');
    if (track.path) {
      try {
        const stat = await fs.stat(track.path);
        if (stat.isFile() && stat.size > 0) throw new Error('That track is already saved on this computer.');
      } catch (error) {
        if (error instanceof Error && error.message.includes('already saved')) throw error;
      }
    }
    const validation = this.validateUrl(input.url);
    if (!validation.ok || !validation.url) throw new Error(validation.error ?? 'Enter a valid audio link.');
    const existing = this.findTask(input.trackId);
    if (existing && isTaskActive(existing)) return existing;
    const now = this.now();
    const task: DownloadTask = {
      id: input.trackId,
      trackId: input.trackId,
      title: track.title,
      artist: track.artist,
      album: track.album,
      sourceLabel: input.sourceLabel || sourceLabelFor(track.source),
      url: stripHash(validation.url),
      status: 'queued',
      bytesDownloaded: 0,
      totalBytes: -1,
      error: null,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null,
      filePath: null
    };
    this.replaceTask(task);
    await this.persistAndEmit();
    this.pump();
    return task;
  }

  async downloadDirectUrl(input: {
    url: string;
    title?: string;
    artist?: string;
    album?: string;
    attachTrackId?: string;
  }): Promise<{ trackId: string; task: DownloadTask }> {
    const validation = this.validateUrl(input.url);
    if (!validation.ok || !validation.url) throw new Error(validation.error ?? 'Enter a valid https:// audio link.');
    const cleanUrl = stripHash(validation.url);
    const existingAttach = input.attachTrackId ? this.deps.libraryService.getLibrary().tracks[input.attachTrackId] : null;
    let trackId: string;
    if (existingAttach) {
      trackId = existingAttach.id;
      await this.deps.libraryService.mutateLibrary((library) => {
        const current = library.tracks[trackId];
        if (!current) return library;
        return {
          ...library,
          tracks: { ...library.tracks, [trackId]: { ...current, downloadUrl: cleanUrl, updatedAt: this.now() } }
        };
      });
    } else {
      trackId = `t_${sha1Hex(`direct:${cleanUrl}`).slice(0, 16)}`;
      const title = (input.title ?? '').trim() || fallbackTitleFromUrl(cleanUrl);
      const artist = (input.artist ?? '').trim() || 'Unknown Artist';
      const album = (input.album ?? '').trim() || 'Singles';
      const now = this.now();
      const track: Track = {
        id: trackId,
        path: '',
        title: title.slice(0, 300),
        artist: artist.slice(0, 200),
        album: album.slice(0, 300),
        albumArtist: artist.slice(0, 200),
        trackNumber: null,
        discNumber: null,
        year: null,
        genre: null,
        durationMs: 0,
        coverId: null,
        format: 'Audio',
        bitrate: null,
        sampleRate: null,
        lyrics: null,
        size: 0,
        mtimeMs: 0,
        addedAt: now,
        updatedAt: now,
        source: 'direct',
        sourceUrl: cleanUrl,
        downloadUrl: cleanUrl
      };
      await this.deps.libraryService.mutateLibrary((library) => ({
        ...library,
        tracks: { ...library.tracks, [trackId]: library.tracks[trackId] ? { ...library.tracks[trackId], downloadUrl: cleanUrl } : track }
      }));
    }
    const task = await this.enqueueTrack({ trackId, url: cleanUrl, sourceLabel: 'Direct link' });
    return { trackId, task };
  }

  private pump(): void {
    let active = this.tasks.filter((task) => task.status === 'downloading').length;
    for (const task of this.tasks) {
      if (active >= this.maxConcurrent) break;
      if (task.status !== 'queued') continue;
      active += 1;
      void this.runTask(task.trackId);
    }
  }

  private async runTask(trackId: string): Promise<void> {
    const task = this.findTask(trackId);
    if (!task || task.status !== 'queued') return;
    const currentTrack = this.deps.libraryService.getLibrary().tracks[trackId];
    if (!currentTrack) {
      await this.failTask(trackId, 'That track is no longer in your library.');
      return;
    }
    const now = this.now();
    this.tasks = this.tasks.map((entry) =>
      entry.trackId === trackId
        ? { ...entry, status: 'downloading', startedAt: now, updatedAt: now, error: null }
        : entry
    );
    await this.persistAndEmit().catch(() => undefined);
    await fs.mkdir(this.downloadsDir, { recursive: true, mode: 0o700 });
    const partPath = path.join(this.downloadsDir, `${trackId}.part`);
    let existingBytes = 0;
    try {
      const stat = await fs.stat(partPath);
      if (stat.isFile() && stat.size > 0) existingBytes = stat.size;
    } catch {
      existingBytes = 0;
    }
    const controller = new AbortController();
    this.activeControllers.set(trackId, controller);
    let handle: fs.FileHandle | null = null;
    try {
      const headers: Record<string, string> = { 'User-Agent': 'Muify/1.0 (Linux; music client)' };
      if (existingBytes > 0) headers.Range = `bytes=${existingBytes}-`;
      const response = await this.fetchImpl(task.url, { method: 'GET', headers, signal: controller.signal });
      if (response.status === 416 && existingBytes > 0) {
        await response.body?.cancel().catch(() => undefined);
        await fs.unlink(partPath).catch(() => undefined);
        const reset = this.updateTask(trackId, { status: 'queued', bytesDownloaded: 0, totalBytes: -1, startedAt: null });
        if (reset) await this.persistAndEmit().catch(() => undefined);
        return;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`HTTP ${response.status} while downloading.`);
      }
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
      if (
        contentType.startsWith('text/html') ||
        contentType.startsWith('application/json') ||
        contentType.startsWith('text/plain')
      ) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error('The link did not return an audio file.');
      }
      const append = existingBytes > 0 && response.status === 206;
      if (!append) existingBytes = 0;
      const contentLengthRaw = Number(response.headers.get('content-length') ?? '');
      let totalBytes = response.headers.get('content-length') ? Math.max(0, Math.trunc(contentLengthRaw)) : -1;
      if (append) {
        const contentRange = response.headers.get('content-range') ?? '';
        const match = /\/(\d+)$/.exec(contentRange);
        if (match) totalBytes = Number(match[1]);
        else if (totalBytes >= 0) totalBytes += existingBytes;
      }
      if (totalBytes > MAX_DOWNLOAD_BYTES) throw new Error('That audio file is too large to download.');
      this.updateTask(trackId, { bytesDownloaded: existingBytes, totalBytes });
      handle = await fs.open(partPath, append ? 'a' : 'w', 0o600);
      let written = existingBytes;
      const body = response.body;
      if (body) {
        const reader = body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          written += value.byteLength;
          if (written > MAX_DOWNLOAD_BYTES) {
            await reader.cancel().catch(() => undefined);
            throw new Error('That audio file is too large to download.');
          }
          await handle.write(value);
          this.updateTask(trackId, { bytesDownloaded: written });
          const nowMs = this.now();
          if (nowMs - this.lastProgressEmit >= 150) {
            this.lastProgressEmit = nowMs;
            this.emit();
          }
        }
      }
      await handle.close();
      handle = null;
      if (written <= 0) throw new Error('The download was empty.');
      const ext = extensionFor(contentType, task.url);
      const finalPath = path.join(this.downloadsDir, `${trackId}.${ext}`);
      await fs.rename(partPath, finalPath);
      const stat = await fs.stat(finalPath);
      let analyzed: Track | null = null;
      try {
        analyzed = await this.deps.libraryService.analyzeAudioFile(finalPath, {
          source: currentTrack.source ?? 'direct',
          fallbackAlbum: currentTrack.album
        });
      } catch {
        analyzed = null;
      }
      if (!analyzed) {
        await fs.unlink(finalPath).catch(() => undefined);
        throw new Error("The downloaded file couldn't be read as audio.");
      }
      await this.deps.libraryService.mutateLibrary((library) => {
        const latest = library.tracks[trackId];
        if (!latest) return library;
        const updated: Track = {
          ...latest,
          path: finalPath,
          format: analyzed!.format,
          bitrate: analyzed!.bitrate ?? latest.bitrate,
          sampleRate: analyzed!.sampleRate ?? latest.sampleRate,
          size: analyzed!.size,
          mtimeMs: analyzed!.mtimeMs,
          durationMs: analyzed!.durationMs > 0 ? analyzed!.durationMs : latest.durationMs,
          lyrics: latest.lyrics ?? analyzed!.lyrics,
          coverId: latest.coverId ?? analyzed!.coverId,
          updatedAt: this.now()
        };
        return { ...library, tracks: { ...library.tracks, [trackId]: updated } };
      });
      try {
        await this.deps.historyService?.recordDownload(trackId);
      } catch {
        // history should never fail a finished download
      }
      this.deps.onDownloaded?.(trackId);
      await this.finishTask(trackId, {
        status: 'completed',
        bytesDownloaded: stat.size,
        totalBytes: stat.size,
        filePath: finalPath,
        finishedAt: this.now(),
        error: null
      });
    } catch (error) {
      if (handle) await handle.close().catch(() => undefined);
      const latest = this.findTask(trackId);
      if (!latest) return;
      if (controller.signal.aborted) {
        if (latest.status === 'paused') return;
        if (latest.status === 'cancelled') {
          this.notifyWaiters(trackId, 'cancelled');
          return;
        }
        if (latest.status === 'queued') return;
      }
      if (latest.status === 'paused' || latest.status === 'cancelled') return;
      const message = controller.signal.aborted
        ? 'Download stopped.'
        : error instanceof Error && error.message
          ? error.message
          : 'Download failed.';
      await this.failTask(trackId, message).catch(() => undefined);
    } finally {
      this.activeControllers.delete(trackId);
      this.pump();
    }
  }

  private async finishTask(trackId: string, patch: Partial<DownloadTask>): Promise<void> {
    const latest = this.findTask(trackId);
    if (!latest) return;
    if (latest.status !== 'downloading' && latest.status !== 'queued') return;
    const nextTasks = this.tasks.map((task) =>
      task.trackId === trackId ? { ...task, ...patch, updatedAt: this.now() } : task
    );
    await this.deps.store.save({ version: 1, tasks: nextTasks });
    this.tasks = nextTasks;
    this.emit();
    if (patch.status) this.notifyWaiters(trackId, patch.status);
  }

  private async failTask(trackId: string, message: string): Promise<void> {
    await this.finishTask(trackId, { status: 'failed', error: message.slice(0, 500), finishedAt: this.now() });
  }

  async pauseTask(trackId: string): Promise<boolean> {
    const task = this.findTask(trackId);
    if (!task || !isTaskActive(task)) return false;
    this.updateTask(trackId, { status: 'paused', updatedAt: this.now(), error: null });
    this.activeControllers.get(trackId)?.abort();
    await this.persistAndEmit();
    return true;
  }

  async resumeTask(trackId: string): Promise<boolean> {
    const task = this.findTask(trackId);
    if (!task || task.status !== 'paused') return false;
    this.updateTask(trackId, { status: 'queued', updatedAt: this.now(), error: null });
    await this.persistAndEmit();
    this.pump();
    return true;
  }

  async cancelTask(trackId: string): Promise<boolean> {
    const task = this.findTask(trackId);
    if (!task || !(isTaskActive(task) || task.status === 'paused')) return false;
    this.updateTask(trackId, { status: 'cancelled', updatedAt: this.now(), error: null });
    this.activeControllers.get(trackId)?.abort();
    await this.persistAndEmit();
    this.notifyWaiters(trackId, 'cancelled');
    return true;
  }

  async retryTask(trackId: string): Promise<boolean> {
    const task = this.findTask(trackId);
    if (!task || (task.status !== 'failed' && task.status !== 'cancelled')) return false;
    this.updateTask(trackId, { status: 'queued', error: null, updatedAt: this.now(), finishedAt: null });
    await this.persistAndEmit();
    this.pump();
    return true;
  }

  async removeTask(trackId: string): Promise<void> {
    const task = this.findTask(trackId);
    if (!task) return;
    if (isTaskActive(task) || task.status === 'paused') {
      this.activeControllers.get(trackId)?.abort();
    }
    this.tasks = this.tasks.filter((entry) => entry.trackId !== trackId);
    this.notifyWaiters(trackId, 'cancelled');
    await fs.unlink(path.join(this.downloadsDir, `${trackId}.part`)).catch(() => undefined);
    await this.persistAndEmit();
  }

  async pauseAll(): Promise<number> {
    let count = 0;
    for (const task of this.tasks) {
      if (!isTaskActive(task)) continue;
      this.updateTask(task.trackId, { status: 'paused', updatedAt: this.now(), error: null });
      this.activeControllers.get(task.trackId)?.abort();
      count += 1;
    }
    if (count > 0) await this.persistAndEmit();
    return count;
  }

  async resumeAll(): Promise<number> {
    let count = 0;
    for (const task of this.tasks) {
      if (task.status !== 'paused') continue;
      this.updateTask(task.trackId, { status: 'queued', updatedAt: this.now(), error: null });
      count += 1;
    }
    if (count > 0) {
      await this.persistAndEmit();
      this.pump();
    }
    return count;
  }

  async stopAll(): Promise<number> {
    let count = 0;
    for (const task of this.tasks) {
      if (!(isTaskActive(task) || task.status === 'paused')) continue;
      this.updateTask(task.trackId, { status: 'cancelled', updatedAt: this.now(), error: null });
      this.activeControllers.get(task.trackId)?.abort();
      this.notifyWaiters(task.trackId, 'cancelled');
      count += 1;
    }
    if (count > 0) await this.persistAndEmit();
    return count;
  }

  async retryAllFailed(): Promise<number> {
    let count = 0;
    for (const task of this.tasks) {
      if (task.status !== 'failed' && task.status !== 'cancelled') continue;
      this.updateTask(task.trackId, { status: 'queued', error: null, updatedAt: this.now(), finishedAt: null });
      count += 1;
    }
    if (count > 0) {
      await this.persistAndEmit();
      this.pump();
    }
    return count;
  }

  async clearFinished(): Promise<number> {
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((task) => task.status !== 'completed' && task.status !== 'cancelled');
    const removed = before - this.tasks.length;
    if (removed > 0) await this.persistAndEmit();
    return removed;
  }

  // ---------------------------------------------------------------------------
  // Legal source finder + smart downloads
  // ---------------------------------------------------------------------------

  private archiveTarget(track: Track): MatchTarget {
    return {
      title: track.title,
      artist: track.artist,
      album: track.album === 'Unknown Album' ? '' : track.album,
      durationMs: track.durationMs,
      year: track.year,
      isrc: track.isrc ?? null,
      mbid: track.mbid ?? null
    };
  }

  async findLegalSources(trackId: string): Promise<LegalSourceMatch[]> {
    const cached = this.legalCache.get(trackId);
    if (cached) return cached;
    const track = this.deps.libraryService.getLibrary().tracks[trackId];
    if (!track || !this.deps.archiveClient) return [];
    const permissiveOnly = !(this.deps.includeRestrictedLicenses?.() ?? false);
    const queries = [...new Set([`${track.artist} ${track.title}`, track.artist, track.title].map((q) => q.trim()).filter(Boolean))];
    const seenItems = new Set<string>();
    const items: ArchiveItem[] = [];
    for (const query of queries) {
      let results: ArchiveSearchItem[];
      try {
        results = await this.deps.archiveClient.search(query, { permissiveOnly, rows: 8, page: 1 });
      } catch {
        continue;
      }
      for (const result of results) {
        if (seenItems.has(result.identifier)) continue;
        seenItems.add(result.identifier);
        if (items.length >= 6) break;
        try {
          const item = await this.deps.archiveClient.item(result.identifier);
          items.push(item);
        } catch {
          // ignore unreadable releases
        }
      }
      if (items.length >= 6) break;
    }
    const target = this.archiveTarget(track);
    const matches: LegalSourceMatch[] = [];
    for (const item of items) {
      for (const archiveTrack of item.tracks) {
        const result = matchTrackCandidate(target, {
          title: archiveTrack.title,
          artists: archiveTrack.artists,
          album: item.title,
          durationMs: archiveTrack.durationMs,
          year: item.year
        });
        if (result.verdict === 'reject') continue;
        matches.push({
          ...result,
          identifier: item.identifier,
          itemTitle: item.title,
          itemPageUrl: item.pageUrl,
          track: archiveTrack
        });
      }
    }
    matches.sort((a, b) => Number(b.pinnable) - Number(a.pinnable) || b.score - a.score || b.confidence - a.confidence);
    const limited = matches.slice(0, 6);
    this.legalCache.set(trackId, limited);
    return limited;
  }

  private clearLegalCache(trackId: string): void {
    this.legalCache.delete(trackId);
  }

  private async resolveSmartCandidates(track: Track): Promise<SmartCandidate[]> {
    const candidates: SmartCandidate[] = [];
    const directUrl = track.downloadUrl ?? (track.source === 'direct' ? track.sourceUrl : null);
    if (directUrl) {
      const validation = this.validateUrl(directUrl);
      if (validation.ok && validation.url) {
        candidates.push({
          kind: 'http',
          url: stripHash(validation.url),
          sourceLabel: sourceLabelFor(track.source),
          score: 1700
        });
      }
    }
    if (this.deps.archiveClient) {
      try {
        const matches = await this.findLegalSources(track.id);
        for (const match of matches.filter((entry) => entry.pinnable).slice(0, 4)) {
          const validation = this.validateUrl(match.track.downloadUrl);
          if (!validation.ok || !validation.url) continue;
          candidates.push({
            kind: 'http',
            url: stripHash(validation.url),
            sourceLabel: 'Internet Archive',
            score: 300 + match.score,
            match
          });
        }
      } catch {
        // archive resolution is best-effort
      }
    }
    const seen = new Set<string>();
    return candidates
      .sort((a, b) => b.score - a.score)
      .filter((candidate) => {
        const key = candidate.url;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  }

  private async applyArchivePinning(trackId: string, match: LegalSourceMatch): Promise<void> {
    await this.deps.libraryService.mutateLibrary((library) => {
      const current = library.tracks[trackId];
      if (!current) return library;
      const coverUrl = current.coverUrl ?? match.track.coverUrl;
      const coverId = current.coverId ?? (coverUrl ? coverIdForUrl(coverUrl) : null);
      const updated: Track = {
        ...current,
        source: 'archive',
        sourceUrl: match.track.sourceUrl,
        license: match.track.license,
        attribution: match.track.attribution,
        downloadUrl: match.track.downloadUrl,
        coverUrl,
        coverId,
        year: current.year ?? null,
        updatedAt: this.now()
      };
      return { ...library, tracks: { ...library.tracks, [trackId]: updated } };
    });
  }

  private async runCloudDownload(track: Track, cloud: CloudService): Promise<SmartDownloadResult> {
    this.setSmart(track.id, {
      trackId: track.id,
      phase: 'downloading',
      message: 'Downloading from Cloud archive…',
      sourceLabel: 'Cloud archive',
      progress: null
    });
    try {
      const result = await cloud.downloadTrack(track.id);
      const stat = await fs.stat(result.track.path);
      const now = this.now();
      const completedTask: DownloadTask = {
        id: track.id,
        trackId: track.id,
        title: track.title,
        artist: track.artist,
        album: track.album,
        sourceLabel: 'Cloud archive',
        url: `cloud:${track.cloud?.trackId ?? track.id}`,
        status: 'completed',
        bytesDownloaded: stat.size,
        totalBytes: stat.size,
        error: null,
        createdAt: now,
        updatedAt: now,
        startedAt: now,
        finishedAt: now,
        filePath: result.track.path
      };
      this.replaceTask(completedTask);
      await this.persistAndEmit();
      try {
        await this.deps.historyService?.recordDownload(track.id);
      } catch {
        // ignore history failures
      }
      this.deps.onDownloaded?.(track.id);
      this.setSmart(track.id, null);
      return { status: 'downloaded', message: 'Cloud audio saved to this computer.' };
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Cloud download failed.';
      const message = `Cloud archive download failed: ${reason}`;
      this.setSmart(track.id, {
        trackId: track.id,
        phase: 'failed',
        message,
        sourceLabel: 'Cloud archive',
        progress: null
      });
      return { status: 'failed', message };
    }
  }

  private async queueCloudTrack(track: Track, cloud: CloudService): Promise<SmartDownloadResult> {
    this.setSmart(track.id, {
      trackId: track.id,
      phase: 'queued',
      message: 'Checking Cloud archive…',
      sourceLabel: 'Cloud archive',
      progress: null
    });
    let result;
    try {
      result = await cloud.requestTrack(track.id);
    } catch (error) {
      const raw = error instanceof Error ? error.message.trim() : 'Cloud archive request failed.';
      const lower = raw.toLowerCase();
      const notFound =
        lower.includes('not found') || lower.includes('could not find') || lower.includes('no such') || /\b404\b/.test(lower);
      const message = notFound
        ? raw
          ? `Not found in Cloud archive. ${raw}`
          : 'Not found in Cloud archive.'
        : `Could not queue in Cloud archive: ${raw || 'request failed.'}`;
      this.setSmart(track.id, {
        trackId: track.id,
        phase: 'failed',
        message,
        sourceLabel: 'Cloud archive',
        progress: null
      });
      return { status: 'failed', message };
    }
    if (result.queued > 0 || result.alreadyQueued > 0) {
      const message = result.alreadyQueued > 0 ? 'Already queued in Cloud archive' : 'Queued in Cloud archive';
      this.setSmart(track.id, {
        trackId: track.id,
        phase: 'queued',
        message,
        sourceLabel: 'Cloud archive',
        progress: null
      });
      return { status: 'queued', message: `${message}. Muify will download it when the archive has the audio.` };
    }
    if (result.alreadyAvailable > 0) {
      const message = 'Available in Cloud archive — syncing';
      this.setSmart(track.id, {
        trackId: track.id,
        phase: 'queued',
        message,
        sourceLabel: 'Cloud archive',
        progress: null
      });
      void cloud.syncNow().catch(() => undefined);
      return { status: 'queued', message: 'Track is available in Cloud archive. Syncing it into your library now.' };
    }
    const message = 'Not found in Cloud archive';
    this.setSmart(track.id, {
      trackId: track.id,
      phase: 'failed',
      message,
      sourceLabel: 'Cloud archive',
      progress: null
    });
    return { status: 'failed', message };
  }

  async smartDownloadResult(trackId: string): Promise<SmartDownloadResult> {
    const track = this.deps.libraryService.getLibrary().tracks[trackId];
    if (!track) return { status: 'failed', message: 'That track is no longer in your library.' };
    if (track.path) {
      try {
        const stat = await fs.stat(track.path);
        if (stat.isFile() && stat.size > 0) {
          return { status: 'downloaded', message: 'That track is already saved on this computer.' };
        }
      } catch {
        // treat missing file as not downloaded
      }
    }
    this.setSmart(trackId, {
      trackId,
      phase: 'searching',
      message: 'Finding best audio match…',
      sourceLabel: '',
      progress: null
    });

    const cloud = this.deps.cloudService;
    const cloudState = cloud?.status();
    if (cloud && cloudState?.enabled && cloudState.hasToken && cloudState.useForDownloads) {
      if (track.cloud?.audioAvailable) return this.runCloudDownload(track, cloud);
      return this.queueCloudTrack(track, cloud);
    }

    const candidates = await this.resolveSmartCandidates(track);
    let lastError = '';
    for (const candidate of candidates) {
      if (candidate.match) {
        await this.applyArchivePinning(trackId, candidate.match).catch(() => undefined);
      }
      this.setSmart(trackId, {
        trackId,
        phase: 'downloading',
        message: `Downloading from ${candidate.sourceLabel}…`,
        sourceLabel: candidate.sourceLabel,
        progress: null
      });
      const outcomePromise = this.waitForTaskOutcome(trackId);
      try {
        await this.enqueueTrack({ trackId, url: candidate.url, sourceLabel: candidate.sourceLabel });
      } catch (error) {
        this.notifyWaiters(trackId, 'cancelled');
        lastError = error instanceof Error ? error.message : 'Download could not start.';
        continue;
      }
      const outcome = await outcomePromise;
      if (outcome === 'completed') {
        this.setSmart(trackId, null);
        return { status: 'downloaded', message: 'Download complete.' };
      }
      const failedTask = this.findTask(trackId);
      if (failedTask?.error) lastError = failedTask.error;
      this.clearLegalCache(trackId);
    }
    const message = lastError
      ? `No legal source matched: ${lastError}`
      : 'No exact licensed source was found. Open the track menu to choose a source or attach a file.';
    this.setSmart(trackId, {
      trackId,
      phase: 'failed',
      message,
      sourceLabel: '',
      progress: null
    });
    return { status: 'failed', message };
  }

  async smartDownload(trackId: string): Promise<boolean> {
    const result = await this.smartDownloadResult(trackId);
    return result.status !== 'failed';
  }

  async smartDownloadTracks(trackIds: string[], limit = 25): Promise<void> {
    const ids = trackIds.slice(0, Math.max(0, limit));
    for (const trackId of ids) {
      await this.smartDownloadResult(trackId);
    }
  }

  /** Mark a track as queued in the cloud archive so its row can show the pending state. */
  markCloudQueued(trackId: string, message = 'Queued in Cloud archive'): void {
    const track = this.deps.libraryService.getLibrary().tracks[trackId];
    if (!track || track.path) return;
    this.setSmart(trackId, {
      trackId,
      phase: 'queued',
      message,
      sourceLabel: 'Cloud archive',
      progress: null
    });
  }

  markCloudQueuedForProviderTracks(providerTrackIds: readonly string[], message = 'Queued in Cloud archive'): void {
    const wanted = new Set(providerTrackIds);
    if (wanted.size === 0) return;
    let changed = false;
    for (const track of Object.values(this.deps.libraryService.getLibrary().tracks)) {
      const providerId = track.cloud?.trackId;
      if (!providerId || !wanted.has(providerId) || track.path) continue;
      this.smartStatesMap[track.id] = {
        trackId: track.id,
        phase: 'queued',
        message,
        sourceLabel: 'Cloud archive',
        progress: null
      };
      changed = true;
    }
    if (changed) this.emitSmart();
  }

  /** Clear pending/failed cloud states once the library has playable audio for a track. */
  reconcileWithLibrary(library: LibraryData): void {
    let changed = false;
    for (const [trackId, state] of Object.entries(this.smartStatesMap)) {
      const track = library.tracks[trackId];
      if (!track) {
        delete this.smartStatesMap[trackId];
        changed = true;
        continue;
      }
      const playable = Boolean(track.path || track.cloud?.audioAvailable);
      if (playable && (state.phase === 'queued' || state.phase === 'failed')) {
        delete this.smartStatesMap[trackId];
        changed = true;
      }
    }
    if (changed) this.emitSmart();
  }

  async materializeArchiveTrack(track: ArchiveTrack, item: Pick<ArchiveItem, 'title' | 'creator' | 'year' | 'coverUrl'>): Promise<Track> {
    const now = this.now();
    let result: Track | null = null;
    await this.deps.libraryService.mutateLibrary((library) => {
      const existing = library.tracks[track.id];
      if (existing && existing.path) {
        result = existing;
        return library;
      }
      const coverUrl = track.coverUrl || item.coverUrl;
      const coverId = coverUrl ? coverIdForUrl(coverUrl) : null;
      const primaryArtist = track.artists[0] || item.creator || 'Unknown Artist';
      const base: Track = existing ?? {
        id: track.id,
        path: '',
        title: track.title,
        artist: primaryArtist,
        album: item.title,
        albumArtist: item.creator || primaryArtist,
        trackNumber: track.trackNumber,
        discNumber: 1,
        year: item.year,
        genre: null,
        durationMs: track.durationMs,
        coverId,
        format: 'MP3',
        bitrate: null,
        sampleRate: null,
        lyrics: null,
        size: 0,
        mtimeMs: 0,
        addedAt: now,
        updatedAt: now,
        source: 'archive',
        coverUrl: coverId ? coverUrl : null,
        license: track.license,
        sourceUrl: track.sourceUrl,
        attribution: track.attribution,
        downloadUrl: track.downloadUrl
      };
      result = base;
      return { ...library, tracks: { ...library.tracks, [track.id]: base } };
    });
    return result as unknown as Track;
  }

  async downloadArchiveItem(identifierOrItem: string | ArchiveItem): Promise<{ tracks: Track[]; queued: number }> {
    if (!this.deps.archiveClient && typeof identifierOrItem === 'string') {
      throw new Error('The Internet Archive client is not available.');
    }
    const item = typeof identifierOrItem === 'string'
      ? await this.deps.archiveClient!.item(identifierOrItem)
      : identifierOrItem;
    if (item.tracks.length === 0) throw new Error('No downloadable audio tracks were found in this release.');
    const tracks: Track[] = [];
    let queued = 0;
    for (const archiveTrack of item.tracks) {
      const track = await this.materializeArchiveTrack(archiveTrack, item);
      tracks.push(track);
      if (track.path) continue;
      try {
        const validation = this.validateUrl(archiveTrack.downloadUrl);
        if (!validation.ok) continue;
        const task = await this.enqueueTrack({ trackId: track.id, url: archiveTrack.downloadUrl, sourceLabel: 'Internet Archive' });
        if (task.status === 'queued' || task.status === 'downloading') queued += 1;
      } catch {
        // skip tracks that cannot be queued
      }
    }
    return { tracks, queued };
  }

  async downloadArchiveTrack(archiveTrack: ArchiveTrack, item: ArchiveItem): Promise<DownloadTask> {
    const track = await this.materializeArchiveTrack(archiveTrack, item);
    return await this.enqueueTrack({ trackId: track.id, url: archiveTrack.downloadUrl, sourceLabel: 'Internet Archive' });
  }

  async downloadArchiveMatch(trackId: string, match: LegalSourceMatch): Promise<DownloadTask> {
    const validation = this.validateUrl(match.track.downloadUrl);
    if (!validation.ok || !validation.url) throw new Error(validation.error ?? 'That source link is not valid.');
    await this.applyArchivePinning(trackId, match);
    return await this.enqueueTrack({ trackId, url: match.track.downloadUrl, sourceLabel: 'Internet Archive' });
  }

  // ---------------------------------------------------------------------------
  // Storage summary
  // ---------------------------------------------------------------------------

  async storageSummary(): Promise<StorageSummary> {
    const library = this.deps.libraryService.getLibrary();
    const userDataDir = path.resolve(this.deps.userDataDir);
    const appAudioDirs = [
      this.downloadsDir,
      path.join(this.deps.userDataDir, 'cloud-audio'),
      path.join(this.deps.userDataDir, 'telegram')
    ];
    let audioBytes = 0;
    for (const dir of appAudioDirs) audioBytes += await directorySize(dir);
    const coverBytes = await directorySize(path.join(this.deps.userDataDir, 'covers'));
    let databaseBytes = 0;
    try {
      const entries = await fs.readdir(this.deps.userDataDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith('.json')) {
          try {
            databaseBytes += (await fs.stat(path.join(this.deps.userDataDir, entry.name))).size;
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
    let totalDiskBytes = 0;
    let freeBytes = 0;
    try {
      const stats = await fs.statfs(this.deps.userDataDir);
      totalDiskBytes = Number(stats.blocks) * Number(stats.bsize);
      freeBytes = Number(stats.bavail) * Number(stats.bsize);
    } catch {
      // statfs may be unavailable
    }
    const tracks = Object.values(library.tracks);
    let localAudioFiles = 0;
    let downloadedTracks = 0;
    for (const track of tracks) {
      if (!track.path) continue;
      const normalized = path.resolve(track.path);
      const insideApp = appAudioDirs.some((dir) => {
        const rel = path.relative(path.resolve(dir), normalized);
        return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
      });
      try {
        const stat = await fs.stat(track.path);
        if (stat.isFile() && stat.size > 0) {
          localAudioFiles += 1;
          if (insideApp) downloadedTracks += 1;
        }
      } catch {
        // missing local files are not counted
      }
    }
    const totalBytes = audioBytes + coverBytes + databaseBytes;
    return {
      totalTracks: tracks.length,
      downloadedTracks,
      localAudioFiles,
      audioBytes,
      coverBytes,
      databaseBytes,
      totalBytes,
      freeBytes,
      totalDiskBytes
    };
  }
}
