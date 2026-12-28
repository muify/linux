import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { contentRangeHeader, mergeRanges, parseByteRange, subtractRanges } from '../src/shared/range';
import { STREAM_CACHE_DEFAULT_MAX_BYTES, StreamCache } from '../src/main/stream-cache';
import type { CloudTrackLink } from '../src/shared/types';
import { makeTempDir } from './helpers';

const tempDirs: string[] = [];

function tempCacheDir(): string {
  const dir = makeTempDir('muify-stream-cache-');
  tempDirs.push(dir);
  return dir;
}

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

function cloudLink(overrides: Partial<CloudTrackLink> = {}): CloudTrackLink {
  return {
    trackId: 'tr-1',
    artistId: null,
    albumId: null,
    streamPath: '/v1/tracks/tr-1/audio',
    audioAvailable: true,
    audioStatus: 'available',
    sha256: 'abc123',
    sizeBytes: 4096,
    downloadedAt: 1700000000000,
    contentType: 'audio/mpeg',
    provider: null,
    license: null,
    sourceUrl: null,
    updatedAt: 1,
    ...overrides
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('range helpers', () => {
  it('parses closed, open-ended, suffix and clamped ranges', () => {
    expect(parseByteRange('bytes=0-99', 100)).toEqual({ start: 0, end: 99 });
    expect(parseByteRange('bytes=10-20', 100)).toEqual({ start: 10, end: 20 });
    expect(parseByteRange('bytes=0-', 100)).toEqual({ start: 0, end: 99 });
    expect(parseByteRange('bytes=90-', 100)).toEqual({ start: 90, end: 99 });
    expect(parseByteRange('bytes=10-500', 100)).toEqual({ start: 10, end: 99 });
    expect(parseByteRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 });
    expect(parseByteRange('bytes=-500', 100)).toEqual({ start: 0, end: 99 });
    expect(parseByteRange(' Bytes = 5 - 9 ', 100)).toBeNull();
    expect(parseByteRange('Bytes=5-9', 100)).toEqual({ start: 5, end: 9 });
  });

  it('returns null for missing or malformed headers', () => {
    expect(parseByteRange(null, 100)).toBeNull();
    expect(parseByteRange(undefined, 100)).toBeNull();
    expect(parseByteRange('', 100)).toBeNull();
    expect(parseByteRange('bytes=-', 100)).toBeNull();
    expect(parseByteRange('bytes=abc', 100)).toBeNull();
    expect(parseByteRange('items=0-5', 100)).toBeNull();
    expect(parseByteRange('bytes=0-5, 10-15', 100)).toBeNull();
    expect(parseByteRange('bytes=0-5', Number.NaN)).toBeNull();
    expect(parseByteRange('bytes=0-5', -1)).toBeNull();
  });

  it('marks out-of-bounds ranges unsatisfiable', () => {
    expect(parseByteRange('bytes=100-', 100)).toBe('unsatisfiable');
    expect(parseByteRange('bytes=100-200', 100)).toBe('unsatisfiable');
    expect(parseByteRange('bytes=50-10', 100)).toBe('unsatisfiable');
    expect(parseByteRange('bytes=-0', 100)).toBe('unsatisfiable');
    expect(parseByteRange('bytes=0-', 0)).toBe('unsatisfiable');
    expect(parseByteRange('bytes=-5', 0)).toBe('unsatisfiable');
  });

  it('merges overlapping and adjacent intervals sorted by start', () => {
    expect(mergeRanges([])).toEqual([]);
    expect(
      mergeRanges([
        { start: 20, end: 29 },
        { start: 0, end: 4 },
        { start: 5, end: 9 },
        { start: 8, end: 15 }
      ])
    ).toEqual([
      { start: 0, end: 15 },
      { start: 20, end: 29 }
    ]);
    expect(mergeRanges([{ start: 5, end: 4 }])).toEqual([]);
    expect(mergeRanges([{ start: 10, end: 19 }, { start: 20, end: 20 }])).toEqual([{ start: 10, end: 20 }]);
  });

  it('subtracts cached intervals from a requested inclusive range', () => {
    expect(subtractRanges(0, 99, [])).toEqual([{ start: 0, end: 99 }]);
    expect(subtractRanges(0, 99, [{ start: 0, end: 99 }])).toEqual([]);
    expect(subtractRanges(0, 99, [{ start: 20, end: 39 }, { start: 60, end: 79 }])).toEqual([
      { start: 0, end: 19 },
      { start: 40, end: 59 },
      { start: 80, end: 99 }
    ]);
    expect(subtractRanges(50, 199, [{ start: 0, end: 99 }])).toEqual([{ start: 100, end: 199 }]);
    expect(subtractRanges(50, 70, [{ start: 0, end: 49 }, { start: 71, end: 99 }])).toEqual([{ start: 50, end: 70 }]);
    expect(subtractRanges(10, 5, [])).toEqual([]);
    expect(subtractRanges(0, 99, [{ start: 0, end: 49 }, { start: 40, end: 60 }, { start: 61, end: 99 }])).toEqual([]);
  });

  it('formats Content-Range headers with inclusive ends', () => {
    expect(contentRangeHeader(0, 99, 100)).toBe('bytes 0-99/100');
    expect(contentRangeHeader(10, 19, 1000)).toBe('bytes 10-19/1000');
  });
});

describe('StreamCache', () => {
  it('exposes the 1 GiB default budget', () => {
    expect(STREAM_CACHE_DEFAULT_MAX_BYTES).toBe(1024 * 1024 * 1024);
  });

  it('derives stable safe keys from cloud links', () => {
    expect(StreamCache.keyFor(cloudLink())).toBe('tr-1-abc123');
    expect(StreamCache.keyFor(cloudLink({ sha256: '  ', downloadedAt: 1700000000000, sizeBytes: 4096 }))).toBe(
      'tr-1-1700000000000:4096'
    );
    expect(StreamCache.keyFor(cloudLink({ sha256: null, downloadedAt: 42, sizeBytes: 7 }))).toBe('tr-1-42:7');

    expect(StreamCache.keyFor(cloudLink({ trackId: '' }))).toBeNull();
    expect(StreamCache.keyFor(cloudLink({ trackId: '   ' }))).toBeNull();
    expect(StreamCache.keyFor(cloudLink({ sha256: null, downloadedAt: null }))).toBeNull();
    expect(StreamCache.keyFor(cloudLink({ sha256: '   ', downloadedAt: null, sizeBytes: 10 }))).toBeNull();

    const unsafeA = StreamCache.keyFor(cloudLink({ trackId: 'tr/../../evil' }));
    const unsafeB = StreamCache.keyFor(cloudLink({ trackId: 'tr/../../evil' }));
    expect(unsafeA).not.toBeNull();
    expect(unsafeA).toMatch(/^h_[0-9a-f]{64}$/);
    expect(unsafeA).toBe(unsafeB);
    expect(StreamCache.keyFor(cloudLink({ trackId: 'tr/other' }))).not.toBe(unsafeA);
  });

  it('writes concurrently at absolute offsets, merges intervals and persists metadata', async () => {
    const dir = tempCacheDir();
    const cache = new StreamCache({ dir, now: () => 1000 });
    await cache.init();

    const key = StreamCache.keyFor(cloudLink())!;
    const writer = await cache.createWriter(key, {
      trackId: 'tr-1',
      revision: 'abc123',
      totalSize: 100,
      contentType: 'audio/mpeg'
    });
    await writer.writeAt(50, new Uint8Array([9, 8, 7]));
    await writer.writeAt(0, new Uint8Array([1, 2, 3, 4]));
    await writer.addInterval(51, 52);
    await writer.addInterval(0, 3);
    await writer.addInterval(49, 50);
    await writer.close();

    const entry = await cache.load(key);
    expect(entry).not.toBeNull();
    expect(entry!.key).toBe(key);
    expect(entry!.trackId).toBe('tr-1');
    expect(entry!.revision).toBe('abc123');
    expect(entry!.totalSize).toBe(100);
    expect(entry!.contentType).toBe('audio/mpeg');
    expect(entry!.intervals).toEqual([
      { start: 0, end: 3 },
      { start: 49, end: 52 }
    ]);
    expect(entry!.bytes).toBe(8);
    expect(entry!.lastAccess).toBe(1000);

    expect(Buffer.from(await readAll(await cache.readStream(key, 0, 3)))).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(Buffer.from(await readAll(await cache.readStream(key, 49, 52)))).toEqual(Buffer.from([0, 9, 8, 7]));

    const entriesDir = path.join(dir, 'entries');
    expect(fs.existsSync(path.join(entriesDir, `${key}.json`))).toBe(true);
    expect(fs.existsSync(path.join(entriesDir, `${key}.data`))).toBe(true);

    // A fresh instance reloads the persisted index.
    const reloaded = new StreamCache({ dir, now: () => 2000 });
    await reloaded.init();
    const loaded = await reloaded.load(key);
    expect(loaded!.intervals).toEqual(entry!.intervals);
    expect(loaded!.bytes).toBe(8);
    expect(Buffer.from(await readAll(await reloaded.readStream(key, 0, 3)))).toEqual(Buffer.from([1, 2, 3, 4]));
  });

  it('handles sparse writes beyond EOF after reload', async () => {
    const dir = tempCacheDir();
    const cache = new StreamCache({ dir });
    await cache.init();
    const writer = await cache.createWriter('sparse', {
      trackId: 'tr-s',
      revision: 'r',
      totalSize: 200,
      contentType: null
    });
    await writer.writeAt(150, new Uint8Array([7, 7, 7, 7]));
    await writer.addInterval(150, 153);
    await writer.close();

    const reloaded = new StreamCache({ dir });
    await reloaded.init();
    const entry = await reloaded.load('sparse');
    expect(entry!.intervals).toEqual([{ start: 150, end: 153 }]);
    expect(entry!.contentType).toBeNull();
    expect(Buffer.from(await readAll(await reloaded.readStream('sparse', 150, 153)))).toEqual(
      Buffer.from([7, 7, 7, 7])
    );
  });

  it('uses a new key when the audio revision changes', async () => {
    const dir = tempCacheDir();
    const cache = new StreamCache({ dir });
    await cache.init();

    const keyA = StreamCache.keyFor(cloudLink({ sha256: 'rev-a' }))!;
    const keyB = StreamCache.keyFor(cloudLink({ sha256: 'rev-b' }))!;
    expect(keyA).not.toBe(keyB);

    const writer = await cache.createWriter(keyA, {
      trackId: 'tr-1',
      revision: 'rev-a',
      totalSize: 10,
      contentType: 'audio/mpeg'
    });
    await writer.writeAt(0, new Uint8Array([1, 2, 3]));
    await writer.addInterval(0, 2);
    await writer.close();

    expect(await cache.load(keyA)).not.toBeNull();
    expect(await cache.load(keyB)).toBeNull();

    const keyFallbackA = StreamCache.keyFor(cloudLink({ sha256: null, downloadedAt: 10, sizeBytes: 5 }))!;
    const keyFallbackB = StreamCache.keyFor(cloudLink({ sha256: null, downloadedAt: 11, sizeBytes: 5 }))!;
    expect(keyFallbackA).toBe('tr-1-10:5');
    expect(keyFallbackB).toBe('tr-1-11:5');
    expect(keyFallbackA).not.toBe(keyFallbackB);
  });

  it('repairs the index on init by dropping corrupt or missing entries', async () => {
    const dir = tempCacheDir();
    const cache = new StreamCache({ dir });
    await cache.init();
    const entriesDir = path.join(dir, 'entries');

    const goodWriter = await cache.createWriter('good', {
      trackId: 'tr-g',
      revision: 'g',
      totalSize: 20,
      contentType: 'audio/mpeg'
    });
    await goodWriter.writeAt(0, new Uint8Array([1, 2, 3, 4]));
    await goodWriter.addInterval(0, 3);
    await goodWriter.close();

    fs.writeFileSync(path.join(entriesDir, 'bad.json'), '{not json');
    fs.writeFileSync(
      path.join(entriesDir, 'missing.json'),
      JSON.stringify({
        key: 'missing',
        trackId: 'tr-m',
        revision: 'm',
        totalSize: 100,
        contentType: 'audio/mpeg',
        intervals: [{ start: 0, end: 9 }],
        bytes: 10,
        lastAccess: 1
      })
    );
    fs.writeFileSync(path.join(entriesDir, 'short.json'), JSON.stringify({
      key: 'short',
      trackId: 'tr-s',
      revision: 's',
      totalSize: 100,
      contentType: 'audio/mpeg',
      intervals: [{ start: 0, end: 99 }],
      bytes: 100,
      lastAccess: 1
    }));
    fs.writeFileSync(path.join(entriesDir, 'short.data'), Buffer.alloc(10));
    fs.writeFileSync(path.join(entriesDir, 'orphan.data'), Buffer.alloc(5));
    fs.writeFileSync(path.join(entriesDir, '.tmp-leftover'), 'x');

    const repaired = new StreamCache({ dir });
    await repaired.init();

    expect(await repaired.load('good')).not.toBeNull();
    expect(await repaired.load('bad')).toBeNull();
    expect(await repaired.load('missing')).toBeNull();
    expect(await repaired.load('short')).toBeNull();
    const status = await repaired.status();
    expect(status.entries).toBe(1);
    expect(status.bytes).toBe(4);
    expect(fs.existsSync(path.join(entriesDir, 'bad.json'))).toBe(false);
    expect(fs.existsSync(path.join(entriesDir, 'missing.json'))).toBe(false);
    expect(fs.existsSync(path.join(entriesDir, 'short.data'))).toBe(false);
    expect(fs.existsSync(path.join(entriesDir, 'orphan.data'))).toBe(false);
  });

  it('evicts least-recently-used whole entries by budget and never the active entry', async () => {
    const dir = tempCacheDir();
    let clock = 1;
    const cache = new StreamCache({ dir, maxBytes: 10, now: () => clock++ });
    await cache.init();

    const addEntry = async (key: string, size: number): Promise<void> => {
      const writer = await cache.createWriter(key, {
        trackId: key,
        revision: 'r',
        totalSize: size,
        contentType: 'audio/mpeg'
      });
      await writer.writeAt(0, new Uint8Array(size).fill(1));
      await writer.addInterval(0, size - 1);
      await writer.close();
    };

    await addEntry('a', 10);
    await addEntry('b', 10);
    await addEntry('c', 10);
    expect((await cache.status()).bytes).toBe(30);

    await cache.touch('b');
    await cache.enforceBudget('b');
    expect(await cache.load('a')).toBeNull();
    expect(await cache.load('c')).toBeNull();
    expect(await cache.load('b')).not.toBeNull();
    expect((await cache.status()).entries).toBe(1);
    expect((await cache.status()).bytes).toBe(10);

    // Active entry is protected even when it alone exceeds the budget.
    const tiny = new StreamCache({ dir: tempCacheDir(), maxBytes: 5, now: () => clock++ });
    await tiny.init();
    const writer = await tiny.createWriter('big', {
      trackId: 'big',
      revision: 'r',
      totalSize: 10,
      contentType: 'audio/mpeg'
    });
    await writer.writeAt(0, new Uint8Array(10));
    await writer.addInterval(0, 9);
    await writer.close();
    await tiny.enforceBudget('big');
    expect(await tiny.load('big')).not.toBeNull();
    expect(await tiny.status()).toEqual({ bytes: 10, maxBytes: 5, entries: 1 });
    await tiny.enforceBudget();
    expect(await tiny.load('big')).toBeNull();
    expect(await tiny.status()).toEqual({ bytes: 0, maxBytes: 5, entries: 0 });
  });

  it('clears all entries and removes files', async () => {
    const dir = tempCacheDir();
    const cache = new StreamCache({ dir });
    await cache.init();
    for (const key of ['k1', 'k2']) {
      const writer = await cache.createWriter(key, {
        trackId: key,
        revision: 'r',
        totalSize: 8,
        contentType: 'audio/mpeg'
      });
      await writer.writeAt(0, new Uint8Array(4));
      await writer.addInterval(0, 3);
      await writer.close();
    }
    expect(await cache.status()).toEqual({
      bytes: 8,
      maxBytes: STREAM_CACHE_DEFAULT_MAX_BYTES,
      entries: 2
    });

    await cache.clear();
    expect(await cache.load('k1')).toBeNull();
    expect(await cache.status()).toEqual({
      bytes: 0,
      maxBytes: STREAM_CACHE_DEFAULT_MAX_BYTES,
      entries: 0
    });
    const entriesDir = path.join(dir, 'entries');
    expect(fs.readdirSync(entriesDir)).toEqual([]);

    // The cache remains usable after clearing.
    const writer = await cache.createWriter('k3', {
      trackId: 'k3',
      revision: 'r',
      totalSize: 4,
      contentType: 'audio/mpeg'
    });
    await writer.writeAt(0, new Uint8Array([5, 6, 7, 8]));
    await writer.addInterval(0, 3);
    await writer.close();
    expect((await cache.load('k3'))!.bytes).toBe(4);
  });

  it('clears safely while a writer is still active without resurrecting files', async () => {
    const dir = tempCacheDir();
    const cache = new StreamCache({ dir });
    await cache.init();
    const writer = await cache.createWriter('active', {
      trackId: 'tr-a',
      revision: 'r',
      totalSize: 100,
      contentType: 'audio/mpeg'
    });
    await writer.writeAt(0, new Uint8Array([1, 2, 3, 4]));
    await cache.clear();
    await writer.writeAt(50, new Uint8Array([9, 9]));
    await writer.addInterval(0, 3);
    await writer.close();

    expect(await cache.load('active')).toBeNull();
    expect(await cache.status()).toEqual({
      bytes: 0,
      maxBytes: STREAM_CACHE_DEFAULT_MAX_BYTES,
      entries: 0
    });
    expect(fs.readdirSync(path.join(dir, 'entries'))).toEqual([]);

    const reloaded = new StreamCache({ dir });
    await reloaded.init();
    expect(await reloaded.load('active')).toBeNull();
  });

  it('updates lastAccess on touch so LRU order is persisted', async () => {
    const dir = tempCacheDir();
    let clock = 100;
    const cache = new StreamCache({ dir, maxBytes: 20, now: () => clock });
    await cache.init();
    const write = async (key: string): Promise<void> => {
      clock += 1;
      const writer = await cache.createWriter(key, {
        trackId: key,
        revision: 'r',
        totalSize: 10,
        contentType: 'audio/mpeg'
      });
      await writer.writeAt(0, new Uint8Array(10));
      await writer.addInterval(0, 9);
      await writer.close();
    };
    await write('old');
    await write('new');
    clock = 500;
    await cache.touch('old');
    expect((await cache.load('old'))!.lastAccess).toBe(500);

    const reloaded = new StreamCache({ dir, maxBytes: 10, now: () => 600 });
    await reloaded.init();
    expect((await reloaded.load('old'))!.lastAccess).toBe(500);
    await reloaded.enforceBudget();
    expect(await reloaded.load('new')).toBeNull();
    expect(await reloaded.load('old')).not.toBeNull();
  });

  it('clamps writes and intervals to totalSize', async () => {
    const cache = new StreamCache({ dir: tempCacheDir() });
    await cache.init();
    const writer = await cache.createWriter('clamp', {
      trackId: 'tr',
      revision: 'r',
      totalSize: 4,
      contentType: null
    });
    await writer.writeAt(2, new Uint8Array([1, 2, 3, 4]));
    await writer.addInterval(2, 99);
    await writer.close();
    const entry = await cache.load('clamp');
    expect(entry!.intervals).toEqual([{ start: 2, end: 3 }]);
    expect(entry!.bytes).toBe(2);
    expect(Buffer.from(await readAll(await cache.readStream('clamp', 2, 3)))).toEqual(Buffer.from([1, 2]));
  });
});
