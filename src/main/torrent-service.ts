import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  defaultTorrentSelection,
  inspectTorrentBytes,
  isTorrentAudioPath,
  isValidMagnetUri,
  magnetDisplayName,
  sanitizeTorrentState
} from '../shared/torrent';
import type {
  TorrentFileEntry,
  TorrentPreview,
  TorrentState,
  TorrentTask,
  TorrentTaskStatus
} from '../shared/torrent';
import type { JsonStore } from './store';
import type { LibraryService } from './library';
import type { HistoryService } from './history-service';
import { TorrentSearchClient } from './torrent-client';
import type { TorrentSearchResult } from './torrent-client';
import { validateHttpsUrl } from '../shared/network';
import { fetchPublicHttps } from './safe-fetch';

export interface TorrentFileHandle {
  path: string;
  length: number;
  select?: () => void;
  deselect?: () => void;
}

export interface TorrentHandleLike {
  files: TorrentFileHandle[];
  length: number;
  downloaded: number;
  downloadSpeed: number;
  numPeers: number;
  infoHash?: string;
  pause?: () => void;
  resume?: () => void;
  destroy: (callback?: (error?: Error) => void) => void;
  on: (event: string, listener: (...args: unknown[]) => void) => void;
}

export interface TorrentEngineLike {
  add: (
    source: Buffer | string,
    options: { path: string },
    callback?: (handle: TorrentHandleLike) => void
  ) => TorrentHandleLike | undefined;
  destroy?: () => void | Promise<void>;
}

export interface TorrentServiceDeps {
  store: JsonStore<TorrentState>;
  libraryService: LibraryService;
  historyService?: HistoryService;
  userDataDir: string;
  fetchImpl?: typeof fetch;
  createEngine?: () => Promise<TorrentEngineLike>;
  searchClient?: TorrentSearchClient;
  onState?: (tasks: TorrentTask[]) => void;
  now?: () => number;
}

export interface AddTorrentOptions {
  name?: string;
  selectedIndices?: number[];
  originLabel?: string;
  licenseLabel?: string | null;
  attribution?: string | null;
  sourcePageUrl?: string | null;
  sourceUri?: string;
  sourceKind?: 'magnet' | 'torrent' | 'url';
}

const MAX_TORRENT_BYTES = 5 * 1024 * 1024;
const POLL_MS = 500;

async function loadWebTorrentEngine(): Promise<TorrentEngineLike> {
  const resolved = require.resolve('webtorrent');
  // WebTorrent is ESM-only; native import avoids the CommonJS require transform.
  const dynamicImport = new Function('specifier', 'return import(specifier)') as (
    specifier: string
  ) => Promise<{ default?: unknown }>;
  const mod = await dynamicImport(pathToFileURL(resolved).href);
  const WebTorrent = (mod.default ?? mod) as new () => {
    add: (source: unknown, options: { path: string }, callback?: (torrent: unknown) => void) => TorrentHandleLike | undefined;
    destroy: (callback?: () => void) => unknown;
  };
  const client = new WebTorrent();
  return {
    add(source, options, callback) {
      return client.add(source as unknown, options, callback as ((torrent: unknown) => void) | undefined) as
        | TorrentHandleLike
        | undefined;
    },
    destroy() {
      return new Promise<void>((resolve) => {
        let settled = false;
        const done = (): void => {
          if (!settled) {
            settled = true;
            resolve();
          }
        };
        try {
          const result = client.destroy(done);
          if (result && typeof (result as Promise<unknown>).then === 'function') {
            (result as Promise<unknown>).then(done, done);
          }
        } catch {
          done();
        }
        setTimeout(done, 2000).unref?.();
      });
    }
  };
}

function safeTorrentFileName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'release';
}

function taskId(): string {
  return `tor-${crypto.randomBytes(6).toString('hex')}`;
}

export class TorrentService {
  private tasks: TorrentTask[] = [];
  private readonly handles = new Map<string, TorrentHandleLike>();
  private readonly attachedHandles = new WeakSet<TorrentHandleLike>();
  private engine: TorrentEngineLike | null = null;
  private enginePromise: Promise<TorrentEngineLike> | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private readonly searchClient: TorrentSearchClient;
  private readonly fetchImpl: typeof fetch;
  private readonly torrentsDir: string;
  private now: () => number;
  private readonly createEngine: () => Promise<TorrentEngineLike>;
  private disposed = false;

  constructor(private readonly deps: TorrentServiceDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.createEngine = deps.createEngine ?? loadWebTorrentEngine;
    this.searchClient = deps.searchClient ?? new TorrentSearchClient({ fetchImpl: this.fetchImpl, now: this.now });
    this.torrentsDir = path.join(deps.userDataDir, 'torrents');
  }

  getTasks(): TorrentTask[] {
    return this.tasks;
  }

  search(query: string): Promise<TorrentSearchResult> {
    return this.searchClient.search(query);
  }

  inspect(bytes: Buffer): { preview: TorrentPreview; defaultSelection: number[] } {
    const preview = inspectTorrentBytes(bytes);
    return { preview, defaultSelection: defaultTorrentSelection(preview.files) };
  }

  async restore(): Promise<void> {
    for (const handle of this.handles.values()) {
      try {
        handle.destroy();
      } catch {
        // ignore
      }
    }
    this.handles.clear();
    const state = this.deps.store.get();
    let changed = false;
    this.tasks = state.tasks.map((task) => {
      if (task.status === 'fetching' || task.status === 'downloading' || task.status === 'importing') {
        changed = true;
        return { ...task, status: 'paused' as TorrentTaskStatus, updatedAt: this.now() };
      }
      return task;
    });
    if (changed) await this.persist();
    this.emit();
  }

  private emit(): void {
    this.deps.onState?.([...this.tasks]);
  }

  private async persist(): Promise<void> {
    await this.deps.store.save({ version: 1, tasks: this.tasks });
  }

  private async persistAndEmit(): Promise<void> {
    await this.persist();
    this.emit();
  }

  private findTask(id: string): TorrentTask | undefined {
    return this.tasks.find((task) => task.id === id);
  }

  private updateTask(id: string, patch: Partial<TorrentTask>): TorrentTask | null {
    let updated: TorrentTask | null = null;
    this.tasks = this.tasks.map((task) => {
      if (task.id !== id) return task;
      updated = { ...task, ...patch, updatedAt: this.now() };
      return updated;
    });
    return updated;
  }

  private engineInstance(): Promise<TorrentEngineLike> {
    if (this.engine) return Promise.resolve(this.engine);
    if (!this.enginePromise) {
      this.enginePromise = this.createEngine().then(
        (engine) => {
          this.engine = engine;
          return engine;
        },
        (error) => {
          this.enginePromise = null;
          throw error;
        }
      );
    }
    return this.enginePromise;
  }

  private ensurePoll(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      if (this.handles.size === 0) {
        if (this.pollTimer) clearInterval(this.pollTimer);
        this.pollTimer = null;
        return;
      }
      let changed = false;
      for (const [id, handle] of this.handles) {
        const task = this.findTask(id);
        if (!task || task.status !== 'downloading') continue;
        const downloaded = Math.max(0, Math.trunc(handle.downloaded ?? 0));
        const speed = Math.max(0, Math.trunc(handle.downloadSpeed ?? 0));
        const peers = Math.max(0, Math.trunc(handle.numPeers ?? 0));
        const length = handle.length && handle.length > 0 ? Math.trunc(handle.length) : task.totalBytes;
        if (
          task.downloadedBytes !== downloaded ||
          task.downloadSpeed !== speed ||
          task.peers !== peers ||
          task.totalBytes !== length
        ) {
          this.updateTask(id, {
            downloadedBytes: downloaded,
            downloadSpeed: speed,
            peers,
            totalBytes: length
          });
          changed = true;
        }
      }
      if (changed) this.emit();
    }, POLL_MS);
    this.pollTimer.unref?.();
  }

  dispose(): void {
    this.disposed = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    for (const handle of this.handles.values()) {
      try {
        handle.destroy();
      } catch {
        // ignore
      }
    }
    this.handles.clear();
    if (this.engine?.destroy) void Promise.resolve(this.engine.destroy()).catch(() => undefined);
  }

  async addTorrentBytes(bytes: Buffer, options: AddTorrentOptions = {}): Promise<TorrentTask> {
    if (!bytes || bytes.length === 0) throw new Error('That .torrent file is empty.');
    if (bytes.length > MAX_TORRENT_BYTES) throw new Error('That .torrent file is too large (max 5 MB).');
    const preview = inspectTorrentBytes(bytes);
    const id = taskId();
    await fs.mkdir(this.torrentsDir, { recursive: true, mode: 0o700 });
    const savedTorrentPath = path.join(this.torrentsDir, `${id}.torrent`);
    await fs.writeFile(savedTorrentPath, bytes, { mode: 0o600 });
    const audioIndices = new Set(preview.files.filter((file) => file.audio).map((file) => file.index));
    const selected = (options.selectedIndices ?? defaultTorrentSelection(preview.files))
      .filter((index) => audioIndices.has(index))
      .sort((a, b) => a - b);
    if (selected.length === 0) throw new Error('That torrent has no audio files selected.');
    const now = this.now();
    const task: TorrentTask = {
      id,
      name: options.name?.trim() || preview.name,
      infoHash: null,
      sourceKind: options.sourceKind ?? 'torrent',
      sourceUri: options.sourceUri ?? savedTorrentPath,
      savedTorrentPath,
      originLabel: options.originLabel?.trim() || 'Torrent',
      status: 'fetching',
      totalBytes: preview.files.filter((file) => selected.includes(file.index)).reduce((sum, file) => sum + file.sizeBytes, 0),
      downloadedBytes: 0,
      downloadSpeed: 0,
      peers: 0,
      files: preview.files,
      selectedIndices: selected,
      saveDir: path.join(this.torrentsDir, id),
      error: null,
      importedTrackIds: [],
      licenseLabel: options.licenseLabel ?? null,
      attribution: options.attribution ?? null,
      sourcePageUrl: options.sourcePageUrl ?? null,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null
    };
    this.tasks = [...this.tasks, task];
    await this.persistAndEmit();
    void this.startTask(id, bytes).catch((error) => {
      void this.failTask(id, error instanceof Error ? error.message : 'Torrent failed to start.');
    });
    return task;
  }

  async addTorrentFile(filePath: string, options: AddTorrentOptions = {}): Promise<TorrentTask> {
    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch {
      throw new Error("That .torrent file couldn't be read.");
    }
    if (!stat.isFile()) throw new Error('Choose a .torrent file.');
    if (stat.size > MAX_TORRENT_BYTES) throw new Error('That .torrent file is too large (max 5 MB).');
    const bytes = await fs.readFile(filePath);
    return this.addTorrentBytes(bytes, {
      ...options,
      sourceKind: 'torrent',
      sourceUri: filePath,
      originLabel: options.originLabel ?? 'Torrent file'
    });
  }

  async addTorrentUrl(rawUrl: string, options: AddTorrentOptions = {}): Promise<TorrentTask> {
    const validation = validateHttpsUrl(rawUrl);
    if (!validation.ok || !validation.url) throw new Error(validation.error ?? 'Enter a valid https:// .torrent link.');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    let bytes: Buffer;
    try {
      const response = await fetchPublicHttps(
        validation.url,
        {
          headers: { Accept: 'application/x-bittorrent, application/octet-stream, */*', 'User-Agent': 'Muify/1.0 (Linux; music client)' },
          signal: controller.signal
        },
        { fetchImpl: this.fetchImpl }
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const length = Number(response.headers.get('content-length') ?? '0');
      if (Number.isFinite(length) && length > MAX_TORRENT_BYTES) throw new Error('That .torrent file is too large (max 5 MB).');
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length > MAX_TORRENT_BYTES) throw new Error('That .torrent file is too large (max 5 MB).');
      bytes = buffer;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('That .torrent')) throw error;
      throw new Error("Couldn't download that .torrent link.");
    } finally {
      clearTimeout(timer);
    }
    return this.addTorrentBytes(bytes, {
      ...options,
      sourceKind: 'url',
      sourceUri: validation.url,
      originLabel: options.originLabel ?? 'Torrent URL'
    });
  }

  async addMagnet(rawMagnet: string, options: AddTorrentOptions = {}): Promise<TorrentTask> {
    const magnet = rawMagnet.trim();
    if (!isValidMagnetUri(magnet)) throw new Error("That magnet link doesn't contain a supported BitTorrent v1 info hash.");
    const id = taskId();
    const now = this.now();
    const task: TorrentTask = {
      id,
      name: options.name?.trim() || magnetDisplayName(magnet),
      infoHash: null,
      sourceKind: 'magnet',
      sourceUri: magnet,
      savedTorrentPath: null,
      originLabel: options.originLabel?.trim() || 'Magnet link',
      status: 'fetching',
      totalBytes: 0,
      downloadedBytes: 0,
      downloadSpeed: 0,
      peers: 0,
      files: [],
      selectedIndices: options.selectedIndices ?? [],
      saveDir: path.join(this.torrentsDir, id),
      error: null,
      importedTrackIds: [],
      licenseLabel: options.licenseLabel ?? null,
      attribution: options.attribution ?? null,
      sourcePageUrl: options.sourcePageUrl ?? null,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null
    };
    this.tasks = [...this.tasks, task];
    await this.persistAndEmit();
    void this.startTask(id).catch((error) => {
      void this.failTask(id, error instanceof Error ? error.message : 'Torrent failed to start.');
    });
    return task;
  }

  private async startTask(id: string, preloadedBytes?: Buffer): Promise<void> {
    const task = this.findTask(id);
    if (!task || this.disposed) return;
    if (task.status === 'cancelled' || task.status === 'completed') return;
    let source: Buffer | string;
    if (preloadedBytes) {
      source = preloadedBytes;
    } else if (task.savedTorrentPath) {
      try {
        source = await fs.readFile(task.savedTorrentPath);
      } catch {
        throw new Error('The saved .torrent file is missing.');
      }
    } else if (task.sourceKind === 'magnet') {
      source = task.sourceUri;
    } else {
      throw new Error('The torrent source is missing.');
    }
    await fs.mkdir(task.saveDir, { recursive: true, mode: 0o700 });
    const engine = await this.engineInstance();
    if (this.disposed || !this.findTask(id)) return;
    let handleRef: TorrentHandleLike | null = null;
    const callback = (handle: TorrentHandleLike): void => {
      if (handle) this.attachHandle(id, handle);
    };
    const returned = engine.add(source, { path: task.saveDir }, callback);
    if (returned) handleRef = returned;
    if (returned) this.attachHandle(id, returned);
  }

  private attachHandle(id: string, handle: TorrentHandleLike): void {
    if (!handle) return;
    if (this.attachedHandles.has(handle)) {
      this.onHandleReady(id, handle);
      return;
    }
    this.attachedHandles.add(handle);
    this.handles.set(id, handle);
    handle.on('metadata', () => this.onHandleReady(id, handle));
    handle.on('ready', () => this.onHandleReady(id, handle));
    handle.on('error', (error: unknown) => {
      const message = error instanceof Error ? error.message : typeof error === 'string' ? error : 'Torrent error.';
      void this.failTask(id, message);
    });
    handle.on('done', () => {
      void this.completeTask(id, handle);
    });
    handle.on('download', () => {
      this.touchProgress(id, handle);
    });
    this.onHandleReady(id, handle);
  }

  private touchProgress(id: string, handle: TorrentHandleLike): void {
    const task = this.findTask(id);
    if (!task || task.status !== 'downloading') return;
    const downloaded = Math.max(0, Math.trunc(handle.downloaded ?? 0));
    const speed = Math.max(0, Math.trunc(handle.downloadSpeed ?? 0));
    const peers = Math.max(0, Math.trunc(handle.numPeers ?? 0));
    if (task.downloadedBytes !== downloaded || task.downloadSpeed !== speed || task.peers !== peers) {
      this.updateTask(id, { downloadedBytes: downloaded, downloadSpeed: speed, peers });
      this.emit();
    }
  }

  private applySelection(handle: TorrentHandleLike, task: TorrentTask): void {
    const selected = new Set(task.selectedIndices);
    const entries = task.files;
    handle.files.forEach((fileHandle, position) => {
      const entry = entries.find((file) => file.index === position) ?? entries[position];
      const shouldSelect = Boolean(entry && entry.audio && selected.has(entry.index));
      try {
        if (shouldSelect) fileHandle.select?.();
        else fileHandle.deselect?.();
      } catch {
        // file selection methods are best-effort
      }
    });
  }

  private onHandleReady(id: string, handle: TorrentHandleLike): void {
    const task = this.findTask(id);
    if (!task || task.status === 'cancelled' || task.status === 'completed' || task.status === 'failed') return;
    if (!Array.isArray(handle.files) || handle.files.length === 0) return;
    let files = task.files;
    if (files.length === 0) {
      files = handle.files.map((file, index) => ({
        index,
        path: (file.path || `file-${index}`).replace(/\\/g, '/'),
        sizeBytes: Math.max(0, Math.trunc(file.length ?? 0)),
        audio: isTorrentAudioPath(file.path || '')
      }));
    }
    let selected = task.selectedIndices;
    if (selected.length === 0) {
      selected = defaultTorrentSelection(files);
    }
    const audioIndices = new Set(files.filter((file) => file.audio).map((file) => file.index));
    selected = selected.filter((index) => audioIndices.has(index)).sort((a, b) => a - b);
    if (selected.length === 0) {
      void this.failTask(id, 'This torrent has no audio files.');
      return;
    }
    if (task.status === 'paused') {
      this.updateTask(id, { files, selectedIndices: selected });
      this.applySelection(handle, { ...task, files, selectedIndices: selected });
      return;
    }
    const totalBytes = handle.length && handle.length > 0
      ? Math.trunc(handle.length)
      : files.filter((file) => selected.includes(file.index)).reduce((sum, file) => sum + file.sizeBytes, 0);
    const next = this.updateTask(id, {
      files,
      selectedIndices: selected,
      infoHash: typeof handle.infoHash === 'string' ? handle.infoHash.toLowerCase() : task.infoHash,
      totalBytes,
      status: 'downloading',
      startedAt: task.startedAt ?? this.now(),
      error: null
    });
    if (next) {
      this.applySelection(handle, next);
      void this.persistAndEmit().catch(() => undefined);
      this.ensurePoll();
    }
  }

  private async destroyHandle(id: string): Promise<void> {
    const handle = this.handles.get(id);
    if (!handle) return;
    this.handles.delete(id);
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (!done) {
          done = true;
          resolve();
        }
      };
      try {
        handle.destroy(() => finish());
      } catch {
        finish();
      }
      setTimeout(finish, 1500).unref?.();
    });
  }

  private async failTask(id: string, message: string): Promise<void> {
    const task = this.findTask(id);
    if (!task || task.status === 'completed' || task.status === 'cancelled' || task.status === 'failed') return;
    await this.destroyHandle(id);
    this.updateTask(id, {
      status: 'failed',
      error: message.replace(/\s+/g, ' ').trim().slice(0, 500) || 'Torrent failed.',
      finishedAt: this.now()
    });
    await this.persistAndEmit().catch(() => undefined);
  }

  private async completeTask(id: string, handle: TorrentHandleLike): Promise<void> {
    const task = this.findTask(id);
    if (!task || task.status === 'completed' || task.status === 'cancelled' || task.status === 'importing') return;
    this.handles.delete(id);
    this.updateTask(id, {
      status: 'importing',
      downloadedBytes: Math.max(task.downloadedBytes, handle.downloaded ?? 0),
      error: null
    });
    await this.persistAndEmit().catch(() => undefined);
    const importedIds: string[] = [];
    const saveDir = path.resolve(task.saveDir);
    const selected = new Set(task.selectedIndices);
    for (const entry of task.files) {
      if (!entry.audio || !selected.has(entry.index)) continue;
      const filePath = path.resolve(saveDir, entry.path);
      const relative = path.relative(saveDir, filePath);
      if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
      try {
        const stat = await fs.stat(filePath);
        if (!stat.isFile() || stat.size <= 0) continue;
        const track = await this.deps.libraryService.analyzeAudioFile(filePath, {
          source: 'torrent',
          sourceUrl: task.sourcePageUrl ?? null,
          attribution: task.attribution ?? `Torrent: ${task.name}`,
          fallbackAlbum: task.name,
          now: this.now()
        });
        await this.deps.libraryService.mutateLibrary((library) => {
          if (library.tracks[track.id]?.path === filePath) return library;
          return { ...library, tracks: { ...library.tracks, [track.id]: track } };
        });
        try {
          await this.deps.historyService?.recordDownload(track.id);
        } catch {
          // ignore history failures
        }
        importedIds.push(track.id);
      } catch {
        // skip unreadable audio files
      }
    }
    await new Promise<void>((resolve) => {
      try {
        handle.destroy(() => resolve());
      } catch {
        resolve();
      }
      setTimeout(resolve, 1500).unref?.();
    });
    const latest = this.findTask(id);
    if (!latest || latest.status === 'cancelled') return;
    if (importedIds.length === 0) {
      this.updateTask(id, {
        status: 'failed',
        error: 'No audio files were imported from this torrent.',
        finishedAt: this.now()
      });
    } else {
      this.updateTask(id, {
        status: 'completed',
        importedTrackIds: importedIds,
        downloadedBytes: latest.totalBytes || latest.downloadedBytes,
        finishedAt: this.now(),
        error: null
      });
    }
    await this.persistAndEmit().catch(() => undefined);
  }

  async pauseTask(id: string): Promise<boolean> {
    const task = this.findTask(id);
    if (!task || (task.status !== 'fetching' && task.status !== 'downloading')) return false;
    const handle = this.handles.get(id);
    if (handle?.pause) {
      try {
        handle.pause();
      } catch {
        // ignore
      }
    } else {
      await this.destroyHandle(id);
    }
    this.updateTask(id, { status: 'paused', downloadSpeed: 0 });
    await this.persistAndEmit();
    return true;
  }

  async resumeTask(id: string): Promise<boolean> {
    const task = this.findTask(id);
    if (!task || task.status !== 'paused') return false;
    this.updateTask(id, { status: task.files.length > 0 ? 'downloading' : 'fetching', error: null });
    await this.persistAndEmit();
    void this.startTask(id).catch((error) => {
      void this.failTask(id, error instanceof Error ? error.message : 'Torrent failed to resume.');
    });
    return true;
  }

  async cancelTask(id: string): Promise<boolean> {
    const task = this.findTask(id);
    if (!task || !(task.status === 'fetching' || task.status === 'downloading' || task.status === 'paused' || task.status === 'importing')) {
      return false;
    }
    await this.destroyHandle(id);
    this.updateTask(id, { status: 'cancelled', downloadSpeed: 0, finishedAt: this.now() });
    await this.persistAndEmit();
    return true;
  }

  async removeTask(id: string): Promise<void> {
    const task = this.findTask(id);
    if (!task) return;
    await this.destroyHandle(id);
    this.tasks = this.tasks.filter((entry) => entry.id !== id);
    await fs.rm(task.saveDir, { recursive: true, force: true }).catch(() => undefined);
    if (task.savedTorrentPath) await fs.unlink(task.savedTorrentPath).catch(() => undefined);
    await this.persistAndEmit();
  }

  async setTaskSelection(id: string, indices: number[]): Promise<boolean> {
    const task = this.findTask(id);
    if (!task || task.status === 'completed' || task.status === 'importing' || task.status === 'cancelled') return false;
    const audioIndices = new Set(task.files.filter((file) => file.audio).map((file) => file.index));
    const selected = [...new Set(indices)].filter((index) => audioIndices.has(index)).sort((a, b) => a - b);
    if (selected.length === 0) return false;
    const next = this.updateTask(id, {
      selectedIndices: selected,
      totalBytes: task.files.filter((file) => selected.includes(file.index)).reduce((sum, file) => sum + file.sizeBytes, 0)
    });
    const handle = this.handles.get(id);
    if (next && handle) this.applySelection(handle, next);
    await this.persistAndEmit();
    return true;
  }

  async pauseAll(): Promise<number> {
    let count = 0;
    for (const task of this.tasks) {
      if (task.status !== 'fetching' && task.status !== 'downloading') continue;
      const handle = this.handles.get(task.id);
      if (handle?.pause) {
        try {
          handle.pause();
        } catch {
          // ignore
        }
      } else {
        await this.destroyHandle(task.id);
      }
      this.updateTask(task.id, { status: 'paused', downloadSpeed: 0 });
      count += 1;
    }
    if (count > 0) await this.persistAndEmit();
    return count;
  }

  async resumeAll(): Promise<number> {
    let count = 0;
    for (const task of this.tasks) {
      if (task.status !== 'paused') continue;
      this.updateTask(task.id, { status: task.files.length > 0 ? 'downloading' : 'fetching', error: null });
      void this.startTask(task.id).catch((error) => {
        void this.failTask(task.id, error instanceof Error ? error.message : 'Torrent failed to resume.');
      });
      count += 1;
    }
    if (count > 0) await this.persistAndEmit();
    return count;
  }

  async stopAll(): Promise<number> {
    let count = 0;
    for (const task of this.tasks) {
      if (!(task.status === 'fetching' || task.status === 'downloading' || task.status === 'paused')) continue;
      await this.destroyHandle(task.id);
      this.updateTask(task.id, { status: 'cancelled', downloadSpeed: 0, finishedAt: this.now() });
      count += 1;
    }
    if (count > 0) await this.persistAndEmit();
    return count;
  }

  async clearFinished(): Promise<number> {
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((task) => task.status !== 'completed' && task.status !== 'cancelled');
    const removed = before - this.tasks.length;
    if (removed > 0) await this.persistAndEmit();
    return removed;
  }
}
