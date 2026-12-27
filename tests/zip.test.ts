import { describe, expect, it } from 'vitest';
import * as zlib from 'node:zlib';
import { ZipError, readZipEntries } from '../src/main/zip';

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface BuildEntry {
  name: string;
  content: string | Buffer;
  method?: 0 | 8;
  flags?: number;
  compressionOverride?: number;
}

function buildZip(entries: BuildEntry[]): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const raw = typeof entry.content === 'string' ? Buffer.from(entry.content, 'utf8') : entry.content;
    const method = entry.method ?? 8;
    const compressed = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const name = Buffer.from(entry.name, 'utf8');
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(entry.flags ?? 0x800, 6);
    local.writeUInt16LE(entry.compressionOverride ?? method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, compressed);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(entry.flags ?? 0x800, 8);
    cd.writeUInt16LE(entry.compressionOverride ?? method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}

describe('readZipEntries', () => {
  it('reads stored and deflated entries including unicode names', () => {
    const data = '{"playlists":[]} ';
    const zip = buildZip([
      { name: 'Spotify Account Data/Playlist1.json', content: data, method: 8 },
      { name: 'Spotify Account Data/stored.txt', content: 'hello', method: 0 },
      { name: 'üñïçødé/файл.json', content: '{"ok":true}', method: 8 }
    ]);
    const entries = readZipEntries(zip);
    expect(entries.map((entry) => entry.name)).toEqual([
      'Spotify Account Data/Playlist1.json',
      'Spotify Account Data/stored.txt',
      'üñïçødé/файл.json'
    ]);
    expect(entries[0].data.toString('utf8')).toBe(data);
    expect(entries[1].data.toString('utf8')).toBe('hello');
    expect(entries[2].data.toString('utf8')).toBe('{"ok":true}');
  });

  it('enforces entry, total and count limits', () => {
    const zip = buildZip([
      { name: 'a.txt', content: 'x'.repeat(1000) },
      { name: 'b.txt', content: 'y'.repeat(1000) }
    ]);
    expect(() => readZipEntries(zip, { maxEntryBytes: 500 })).toThrow(ZipError);
    expect(() => readZipEntries(zip, { maxTotalBytes: 1500 })).toThrow(ZipError);
    expect(() => readZipEntries(zip, { maxEntries: 1 })).toThrow(ZipError);
  });

  it('rejects encrypted entries and unsupported compression', () => {
    const encrypted = buildZip([{ name: 'a.txt', content: 'secret', flags: 1 }]);
    expect(() => readZipEntries(encrypted)).toThrow(/encrypted/i);
    const unsupported = buildZip([{ name: 'a.txt', content: 'abc', compressionOverride: 99 }]);
    expect(() => readZipEntries(unsupported)).toThrow(/compress/i);
  });

  it('rejects buffers that are not zip archives', () => {
    expect(() => readZipEntries(Buffer.from('not a zip'))).toThrow(ZipError);
    const zip = buildZip([{ name: 'a.txt', content: 'abc' }]);
    expect(() => readZipEntries(zip.subarray(0, Math.max(0, zip.length - 40)))).toThrow(ZipError);
  });
});
