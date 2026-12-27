import * as zlib from 'node:zlib';

/** Minimal ZIP reader for Spotify exports: stored/deflated entries, bounded memory, no disk extraction. */

export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipError';
  }
}

export interface ZipEntry {
  name: string;
  data: Buffer;
}

export interface ZipReadOptions {
  maxEntryBytes?: number;
  maxTotalBytes?: number;
  maxEntries?: number;
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;

function findEocd(buffer: Buffer): number {
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === SIG_EOCD) return offset;
  }
  return -1;
}

function readUint64Safe(buffer: Buffer, offset: number): number {
  const value = buffer.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZipError('ZIP field is too large.');
  return Number(value);
}

interface Zip64Values {
  uncompressedSize: number;
  compressedSize: number;
  localOffset: number;
}

function applyZip64Extra(
  extra: Buffer,
  values: Zip64Values,
  needs: { uncompressed: boolean; compressed: boolean; offset: boolean }
): void {
  let cursor = 0;
  while (cursor + 4 <= extra.length) {
    const id = extra.readUInt16LE(cursor);
    const size = extra.readUInt16LE(cursor + 2);
    const dataStart = cursor + 4;
    if (dataStart + size > extra.length) return;
    if (id === 0x0001) {
      let dataCursor = dataStart;
      const readNext = (): number => {
        if (dataCursor + 8 > dataStart + size) throw new ZipError('Malformed ZIP64 extra field.');
        const value = readUint64Safe(extra, dataCursor);
        dataCursor += 8;
        return value;
      };
      if (needs.uncompressed) values.uncompressedSize = readNext();
      if (needs.compressed) values.compressedSize = readNext();
      if (needs.offset) values.localOffset = readNext();
      return;
    }
    cursor = dataStart + size;
  }
}

export function readZipEntries(buffer: Buffer, options: ZipReadOptions = {}): ZipEntry[] {
  const maxEntryBytes = options.maxEntryBytes ?? 128 * 1024 * 1024;
  const maxTotalBytes = options.maxTotalBytes ?? 512 * 1024 * 1024;
  const maxEntries = options.maxEntries ?? 512;
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw new ZipError('Not a ZIP archive.');
  const eocdOffset = findEocd(buffer);
  if (eocdOffset < 0) throw new ZipError('Not a ZIP archive (missing central directory).');

  let totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  let centralSize = buffer.readUInt32LE(eocdOffset + 12);
  let centralOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    const locatorOffset = eocdOffset - 20;
    if (locatorOffset < 0 || buffer.readUInt32LE(locatorOffset) !== SIG_ZIP64_LOCATOR) {
      throw new ZipError('Malformed ZIP64 archive.');
    }
    const zip64Offset = readUint64Safe(buffer, locatorOffset + 8);
    if (zip64Offset + 56 > buffer.length || buffer.readUInt32LE(zip64Offset) !== SIG_ZIP64_EOCD) {
      throw new ZipError('Malformed ZIP64 central directory.');
    }
    totalEntries = readUint64Safe(buffer, zip64Offset + 32);
    centralSize = readUint64Safe(buffer, zip64Offset + 40);
    centralOffset = readUint64Safe(buffer, zip64Offset + 48);
  }

  if (totalEntries > maxEntries) throw new ZipError(`ZIP contains too many entries (${totalEntries}).`);
  if (centralOffset < 0 || centralSize < 0 || centralOffset + centralSize > buffer.length) {
    throw new ZipError('Truncated ZIP archive.');
  }

  const entries: ZipEntry[] = [];
  let cursor = centralOffset;
  let totalBytes = 0;

  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== SIG_CENTRAL) {
      throw new ZipError('Malformed ZIP central directory.');
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const values: Zip64Values = {
      compressedSize: buffer.readUInt32LE(cursor + 20),
      uncompressedSize: buffer.readUInt32LE(cursor + 24),
      localOffset: buffer.readUInt32LE(cursor + 42)
    };
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const entryEnd = cursor + 46 + nameLength + extraLength + commentLength;
    if (entryEnd > buffer.length) throw new ZipError('Truncated ZIP central directory.');
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    const extra = buffer.subarray(cursor + 46 + nameLength, cursor + 46 + nameLength + extraLength);
    cursor = entryEnd;

    if (flags & 0x0001) throw new ZipError(`Encrypted ZIP entries are not supported (${name}).`);
    if (method !== 0 && method !== 8) {
      throw new ZipError(`Unsupported ZIP compression method ${method} for ${name}.`);
    }
    const needs = {
      uncompressed: values.uncompressedSize === 0xffffffff,
      compressed: values.compressedSize === 0xffffffff,
      offset: values.localOffset === 0xffffffff
    };
    if (needs.uncompressed || needs.compressed || needs.offset) applyZip64Extra(extra, values, needs);
    if (values.uncompressedSize > maxEntryBytes) {
      throw new ZipError(`ZIP entry is too large (${name}).`);
    }
    if (values.localOffset + 30 > buffer.length || buffer.readUInt32LE(values.localOffset) !== SIG_LOCAL) {
      throw new ZipError(`Malformed ZIP local header (${name}).`);
    }
    const localNameLength = buffer.readUInt16LE(values.localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(values.localOffset + 28);
    const dataStart = values.localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + values.compressedSize;
    if (dataEnd > buffer.length) throw new ZipError(`Truncated ZIP entry (${name}).`);
    const compressed = buffer.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(compressed);
    } else {
      try {
        data = zlib.inflateRawSync(compressed, { maxOutputLength: maxEntryBytes });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ERR_BUFFER_TOO_LARGE') throw new ZipError(`ZIP entry is too large (${name}).`);
        throw new ZipError(`Could not decompress ZIP entry (${name}).`);
      }
    }
    if (data.length > maxEntryBytes) throw new ZipError(`ZIP entry is too large (${name}).`);
    totalBytes += data.length;
    if (totalBytes > maxTotalBytes) throw new ZipError('ZIP contents exceed the size limit.');
    entries.push({ name, data });
  }
  return entries;
}
