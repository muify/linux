import { createHash } from 'node:crypto';
import { createReadStream, promises as fsp } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { StreamCacheStatus } from '../shared/cloud';
import { mergeRanges, type ByteRange } from '../shared/range';
import type { CloudTrackLink } from '../shared/types';

export type { StreamCacheStatus };

export const STREAM_CACHE_DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;

const MAX_KEY_LENGTH = 512;
const MAX_SAFE_NAME_LENGTH = 200;
const MAX_TRACK_ID_LENGTH = 256;
const MAX_REVISION_LENGTH = 512;
const SAFE_NAME_PATTERN = /^[A-Za-z0-9._:-]+$/;

export interface StreamCacheEntry {
  key: string;
  trackId: string;
  revision: string;
  totalSize: number;
  contentType: string | null;
  intervals: ByteRange[];
  bytes: number;
  lastAccess: number;
}

export interface StreamCacheWriterMeta {
  trackId: string;
  revision: string;
  totalSize: number;
  contentType: string | null;
}

export interface StreamCacheWriter {
  writeAt(offset: number, chunk: Uint8Array): Promise<void>;
  addInterval(start: number, end: number): Promise<void>;
  close(): Promise<void>;
}

export interface StreamCacheOptions {
  dir: string;
  maxBytes?: number;
  now?: () => number;
}

interface WriterState {
  key: string;
  handle: FileHandle | null;
  entry: StreamCacheEntry;
  detached: boolean;
  closeRequested: boolean;
  closed: boolean;
  closePromise: Promise<void> | null;
  writeChain: Promise<void>;
}

function isNotFound(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function safeUnlink(filePath: string): Promise<void> {
  try {
    await fsp.unlink(filePath);
  } catch {
    // Missing files are fine; cleanup is best-effort.
  }
}

function safeKeyName(key: string): string {
  const safe =
    key.length > 0 &&
    key.length <= MAX_SAFE_NAME_LENGTH &&
    SAFE_NAME_PATTERN.test(key) &&
    !key.startsWith('.') &&
    !key.includes('..');
  if (safe) return key;
  return `h_${createHash('sha256').update(key).digest('hex')}`;
}

function sumBytes(intervals: ReadonlyArray<ByteRange>): number {
  let total = 0;
  for (const interval of intervals) total += interval.end - interval.start + 1;
  return total;
}

function cloneEntry(entry: StreamCacheEntry): StreamCacheEntry {
  return {
    ...entry,
    intervals: entry.intervals.map((interval) => ({ start: interval.start, end: interval.end }))
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function sanitizeEntry(raw: unknown): StreamCacheEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.key !== 'string' || value.key.length === 0 || value.key.length > MAX_KEY_LENGTH) return null;
  if (typeof value.trackId !== 'string' || value.trackId.length === 0) return null;
  if (typeof value.revision !== 'string' || value.revision.length === 0) return null;
  if (!isFiniteNumber(value.totalSize) || !Number.isSafeInteger(value.totalSize) || value.totalSize <= 0) return null;
  const totalSize = value.totalSize;
  let contentType: string | null = null;
  if (value.contentType !== null && value.contentType !== undefined) {
    if (typeof value.contentType !== 'string') return null;
    contentType = value.contentType;
  }
  if (!isFiniteNumber(value.lastAccess)) return null;
  if (!Array.isArray(value.intervals)) return null;
  const intervals: ByteRange[] = [];
  for (const item of value.intervals) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    if (!isFiniteNumber(record.start) || !isFiniteNumber(record.end)) return null;
    if (!Number.isSafeInteger(record.start) || !Number.isSafeInteger(record.end)) return null;
    if (record.start < 0 || record.end < record.start || record.end >= totalSize) return null;
    intervals.push({ start: record.start, end: record.end });
  }
  const merged = mergeRanges(intervals);
  if (merged.length === 0) return null;
  return {
    key: value.key,
    trackId: value.trackId,
    revision: value.revision,
    totalSize,
    contentType,
    intervals: merged,
    bytes: sumBytes(merged),
    lastAccess: value.lastAccess
  };
}

/**
 * Derive the audio revision string for a cloud link. Matches the provider
 * audio document's content identity: `sha256` when non-blank, otherwise
 * `<downloadedAt>:<sizeBytes>`.
 */
export function cloudRevisionFor(link: CloudTrackLink | null | undefined): string | null {
  if (!link || typeof link !== 'object') return null;
  const sha = typeof link.sha256 === 'string' ? link.sha256.trim() : '';
  if (sha.length > 0) {
    if (sha.length > MAX_REVISION_LENGTH || /[\u0000-\u001f\u007f]/.test(sha)) return null;
    return sha;
  }
  if (!isFiniteNumber(link.downloadedAt)) return null;
  if (!isFiniteNumber(link.sizeBytes) || link.sizeBytes < 0) return null;
  return `${Math.trunc(link.downloadedAt)}:${Math.trunc(link.sizeBytes)}`;
}

/**
 * Range-aware, write-through LRU disk cache for streamed cloud audio.
 * Metadata lives in `<dir>/entries/<safeKey>.json` (atomic tmp+rename) and
 * sparse audio bytes in `<dir>/entries/<safeKey>.data` (positional writes).
 * The whole index is kept in memory after `init()`; requests never scan the
 * directory, rewrite metadata per chunk, or buffer whole files.
 */
export class StreamCache {
  private readonly dir: string;
  private readonly entriesDir: string;
  private readonly maxBytes: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, StreamCacheEntry>();
  private readonly writers = new Map<string, Set<WriterState>>();
  private readonly persistQueues = new Map<string, Promise<void>>();
  private initPromise: Promise<void> | null = null;
  private tmpCounter = 0;

  constructor(opts: StreamCacheOptions) {
    this.dir = opts.dir;
    this.entriesDir = path.join(opts.dir, 'entries');
    const rawMax = opts.maxBytes;
    this.maxBytes =
      typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax >= 0
        ? Math.trunc(rawMax)
        : STREAM_CACHE_DEFAULT_MAX_BYTES;
    this.now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  }

  static keyFor(link: CloudTrackLink): string | null {
    if (!link || typeof link !== 'object') return null;
    const rawTrackId = typeof link.trackId === 'string' ? link.trackId.trim() : '';
    if (rawTrackId.length === 0 || rawTrackId.length > MAX_TRACK_ID_LENGTH) return null;
    if (/[\u0000-\u001f\u007f]/.test(rawTrackId)) return null;
    const revision = cloudRevisionFor(link);
    if (!revision) return null;
    const raw = `${rawTrackId}-${revision}`;
    if (raw.length > MAX_KEY_LENGTH) return null;
    return safeKeyName(raw);
  }

  init(): Promise<void> {
    if (!this.initPromise) {
      const promise = this.loadIndex().catch((error) => {
        if (this.initPromise === promise) this.initPromise = null;
        throw error;
      });
      this.initPromise = promise;
    }
    return this.initPromise;
  }

  async load(key: string): Promise<StreamCacheEntry | null> {
    await this.init();
    const entry = this.entries.get(key);
    return entry ? cloneEntry(entry) : null;
  }

  async createWriter(key: string, meta: StreamCacheWriterMeta): Promise<StreamCacheWriter> {
    await this.init();
    if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH) {
      throw new Error('Invalid stream cache key.');
    }
    if (!meta || typeof meta.trackId !== 'string' || meta.trackId.length === 0) {
      throw new Error('Invalid stream cache track id.');
    }
    if (typeof meta.revision !== 'string' || meta.revision.length === 0) {
      throw new Error('Invalid stream cache revision.');
    }
    if (!Number.isSafeInteger(meta.totalSize) || meta.totalSize <= 0) {
      throw new Error('Invalid stream cache total size.');
    }
    const contentType = typeof meta.contentType === 'string' ? meta.contentType : null;
    const dataPath = this.dataPath(key);
    const metaPath = this.metaPath(key);

    let entry = this.entries.get(key) ?? null;
    if (entry && (entry.trackId !== meta.trackId || entry.revision !== meta.revision || entry.totalSize !== meta.totalSize)) {
      this.entries.delete(key);
      entry = null;
    }

    let handle: FileHandle;
    if (entry) {
      try {
        handle = await fsp.open(dataPath, 'r+');
        if (entry.contentType === null && contentType !== null) entry.contentType = contentType;
      } catch (error) {
        if (!isNotFound(error)) throw error;
        this.entries.delete(key);
        entry = null;
        await safeUnlink(metaPath);
        await safeUnlink(dataPath);
        handle = await fsp.open(dataPath, 'w+');
      }
    } else {
      await safeUnlink(dataPath);
      handle = await fsp.open(dataPath, 'w+');
    }

    if (!entry) {
      entry = {
        key,
        trackId: meta.trackId,
        revision: meta.revision,
        totalSize: meta.totalSize,
        contentType,
        intervals: [],
        bytes: 0,
        lastAccess: this.now()
      };
      this.entries.set(key, entry);
    }
    const writerEntry = entry;

    const state: WriterState = {
      key,
      handle,
      entry: writerEntry,
      detached: false,
      closeRequested: false,
      closed: false,
      closePromise: null,
      writeChain: Promise.resolve()
    };
    this.registerWriter(state);

    const runChained = <T>(task: () => Promise<T>): Promise<T> => {
      const next = state.writeChain.then(task, task);
      state.writeChain = next.then(
        () => undefined,
        () => undefined
      );
      return next;
    };

    const writeAt = async (offset: number, chunk: Uint8Array): Promise<void> => {
      if (state.detached) return;
      if (state.closeRequested || state.closed) throw new Error('Stream cache writer is closed.');
      if (!isFiniteNumber(offset) || offset < 0) throw new RangeError('Invalid stream cache write offset.');
      if (!chunk || chunk.byteLength === 0) return;
      const start = Math.trunc(offset);
      await runChained(async () => {
        if (state.detached || state.handle === null) return;
        const available = writerEntry.totalSize - start;
        if (available <= 0) return;
        const length = Math.min(chunk.byteLength, available);
        let written = 0;
        while (written < length) {
          const result = await state.handle.write(chunk, written, length - written, start + written);
          if (result.bytesWritten <= 0) throw new Error('Stream cache write made no progress.');
          written += result.bytesWritten;
        }
      });
    };

    const addInterval = async (start: number, end: number): Promise<void> => {
      if (state.detached) return;
      if (state.closeRequested || state.closed) throw new Error('Stream cache writer is closed.');
      if (!isFiniteNumber(start) || !isFiniteNumber(end)) return;
      const clampedStart = Math.max(0, Math.trunc(start));
      const clampedEnd = Math.min(writerEntry.totalSize - 1, Math.trunc(end));
      if (clampedStart > clampedEnd) return;
      await runChained(async () => {
        if (state.detached) return;
        if (this.entries.get(key) !== writerEntry) {
          state.detached = true;
          return;
        }
        writerEntry.intervals = mergeRanges([...writerEntry.intervals, { start: clampedStart, end: clampedEnd }]);
        writerEntry.bytes = sumBytes(writerEntry.intervals);
        writerEntry.lastAccess = this.now();
        if (state.handle) {
          try {
            await state.handle.sync();
          } catch (error) {
            if (!isNotFound(error)) throw error;
          }
        }
        if (state.detached || this.entries.get(key) !== writerEntry) {
          await safeUnlink(metaPath);
          await safeUnlink(dataPath);
          return;
        }
        await this.persistEntry(writerEntry);
      });
    };

    const close = (): Promise<void> => {
      if (state.closePromise) return state.closePromise;
      state.closeRequested = true;
      state.closePromise = (async () => {
        await state.writeChain.catch(() => undefined);
        state.closed = true;
        const handleToClose = state.handle;
        state.handle = null;
        try {
          if (state.detached) return;
          if (this.entries.get(key) === writerEntry && writerEntry.intervals.length === 0) {
            this.entries.delete(key);
            await safeUnlink(metaPath);
            await safeUnlink(dataPath);
          }
        } finally {
          this.unregisterWriter(state);
          if (handleToClose) {
            try {
              await handleToClose.close();
            } catch {
              // Closing a best-effort cache handle should never fail playback.
            }
          }
        }
      })();
      return state.closePromise;
    };

    return { writeAt, addInterval, close };
  }

  async readStream(key: string, start: number, end: number): Promise<Readable> {
    await this.init();
    const entry = this.entries.get(key);
    if (!entry) throw new Error('Stream cache entry not found.');
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start ||
      end >= entry.totalSize
    ) {
      throw new RangeError('Invalid stream cache read range.');
    }
    const dataPath = this.dataPath(key);
    let stat;
    try {
      stat = await fsp.stat(dataPath);
    } catch {
      throw new Error('Stream cache data file is missing.');
    }
    if (!stat.isFile() || stat.size < end + 1) {
      throw new Error('Stream cache data file is truncated.');
    }
    return createReadStream(dataPath, { start, end });
  }

  async touch(key: string): Promise<void> {
    await this.init();
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.lastAccess = this.now();
    await this.persistEntry(entry);
  }

  async enforceBudget(activeKey?: string): Promise<void> {
    await this.init();
    let total = 0;
    for (const entry of this.entries.values()) total += entry.bytes;
    if (total <= this.maxBytes) return;
    const candidates = [...this.entries.values()]
      .filter((entry) => entry.key !== activeKey && (this.writers.get(entry.key)?.size ?? 0) === 0)
      .sort((a, b) => a.lastAccess - b.lastAccess);
    for (const entry of candidates) {
      if (total <= this.maxBytes) break;
      if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
      await this.removeEntryFiles(entry.key);
      total -= entry.bytes;
    }
  }

  async clear(): Promise<void> {
    await this.init();
    for (const set of this.writers.values()) {
      for (const state of set) state.detached = true;
    }
    this.writers.clear();
    this.entries.clear();
    const pendingPersists = [...this.persistQueues.values()];
    await Promise.allSettled(pendingPersists);
    this.persistQueues.clear();
    let names: string[] = [];
    try {
      names = await fsp.readdir(this.entriesDir);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    await Promise.all(names.map((name) => safeUnlink(path.join(this.entriesDir, name))));
  }

  async status(): Promise<StreamCacheStatus> {
    await this.init();
    let bytes = 0;
    let entries = 0;
    for (const entry of this.entries.values()) {
      if (entry.intervals.length === 0) continue;
      entries += 1;
      bytes += entry.bytes;
    }
    return { bytes, maxBytes: this.maxBytes, entries };
  }

  private dataPath(key: string): string {
    return path.join(this.entriesDir, `${safeKeyName(key)}.data`);
  }

  private metaPath(key: string): string {
    return path.join(this.entriesDir, `${safeKeyName(key)}.json`);
  }

  private registerWriter(state: WriterState): void {
    let set = this.writers.get(state.key);
    if (!set) {
      set = new Set();
      this.writers.set(state.key, set);
    }
    set.add(state);
  }

  private unregisterWriter(state: WriterState): void {
    const set = this.writers.get(state.key);
    if (!set) return;
    set.delete(state);
    if (set.size === 0) this.writers.delete(state.key);
  }

  private async loadIndex(): Promise<void> {
    await fsp.mkdir(this.entriesDir, { recursive: true, mode: 0o700 });
    const names = await fsp.readdir(this.entriesDir);
    this.entries.clear();
    const referencedData = new Set<string>();
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const metaPath = path.join(this.entriesDir, name);
      const parsed = await this.readEntryFile(metaPath);
      if (!parsed) {
        const base = name.slice(0, -'.json'.length);
        await safeUnlink(metaPath);
        await safeUnlink(path.join(this.entriesDir, `${base}.data`));
        continue;
      }
      const fileKey = safeKeyName(parsed.key);
      const expectedJson = `${fileKey}.json`;
      const dataName = `${fileKey}.data`;
      const dataPath = path.join(this.entriesDir, dataName);
      let valid = name === expectedJson;
      if (valid) {
        try {
          const stat = await fsp.stat(dataPath);
          if (!stat.isFile()) {
            valid = false;
          } else {
            const requiredEnd = parsed.intervals.reduce((max, interval) => Math.max(max, interval.end + 1), 0);
            if (stat.size < requiredEnd || stat.size > parsed.totalSize) valid = false;
          }
        } catch {
          valid = false;
        }
      }
      if (!valid) {
        await safeUnlink(metaPath);
        await safeUnlink(dataPath);
        continue;
      }
      referencedData.add(dataName);
      this.entries.set(parsed.key, parsed);
    }
    for (const name of names) {
      if (name.endsWith('.data')) {
        if (!referencedData.has(name)) await safeUnlink(path.join(this.entriesDir, name));
        continue;
      }
      if (name.startsWith('.tmp-')) {
        await safeUnlink(path.join(this.entriesDir, name));
      }
    }
  }

  private async readEntryFile(metaPath: string): Promise<StreamCacheEntry | null> {
    try {
      const raw = await fsp.readFile(metaPath, 'utf8');
      return sanitizeEntry(JSON.parse(raw) as unknown);
    } catch {
      return null;
    }
  }

  private persistEntry(entry: StreamCacheEntry): Promise<void> {
    const snapshot = JSON.stringify({
      key: entry.key,
      trackId: entry.trackId,
      revision: entry.revision,
      totalSize: entry.totalSize,
      contentType: entry.contentType,
      intervals: entry.intervals.map((interval) => ({ start: interval.start, end: interval.end })),
      bytes: entry.bytes,
      lastAccess: entry.lastAccess
    });
    return this.queuePersist(entry.key, snapshot, entry);
  }

  private queuePersist(key: string, snapshot: string, owner: StreamCacheEntry): Promise<void> {
    const previous = this.persistQueues.get(key) ?? Promise.resolve();
    const run = previous.then(() => {
      if (this.entries.get(key) !== owner) return undefined;
      return this.writeMetadata(key, snapshot);
    });
    const settled = run.then(
      () => undefined,
      () => undefined
    );
    this.persistQueues.set(key, settled);
    settled.then(() => {
      if (this.persistQueues.get(key) === settled) this.persistQueues.delete(key);
    });
    return run;
  }

  private async writeMetadata(key: string, snapshot: string): Promise<void> {
    const fileKey = safeKeyName(key);
    const tmpPath = path.join(this.entriesDir, `.tmp-${fileKey}-${process.pid}-${this.tmpCounter++}`);
    try {
      await fsp.writeFile(tmpPath, snapshot, { mode: 0o600 });
      await fsp.rename(tmpPath, this.metaPath(key));
    } catch (error) {
      await safeUnlink(tmpPath);
      throw error;
    }
  }

  private async removeEntryFiles(key: string): Promise<void> {
    const pending = this.persistQueues.get(key);
    if (pending) {
      try {
        await pending;
      } catch {
        // Best-effort cleanup.
      }
    }
    await safeUnlink(this.dataPath(key));
    await safeUnlink(this.metaPath(key));
  }
}
