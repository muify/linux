import { promises as fs } from 'node:fs';
import path from 'node:path';

let tmpCounter = 0;

/**
 * Atomic write: write to a uniquely named sibling temp file, fsync, then
 * rename over the target. A crash can never leave a half-written JSON file.
 */
export async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  tmpCounter += 1;
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${tmpCounter}.tmp`);
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(tmpPath, 'wx', 0o600);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // ignore close failures while handling the original error
      }
    }
    try {
      await fs.unlink(tmpPath);
    } catch {
      // temp file may not exist
    }
    throw error;
  }
  // Best-effort directory fsync so the rename itself survives a power loss.
  try {
    const dirHandle = await fs.open(dir, 'r');
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch {
    // Some filesystems do not support fsync on directories; safe to ignore.
  }
}

/**
 * Small atomic JSON store. Writes are serialized in call order, so rapid
 * playback-state saves can never interleave or overwrite newer data.
 */
export class JsonStore<T> {
  private cache: T | null = null;
  private loaded = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly filePath: string,
    private readonly createDefaults: () => T,
    private readonly validate: (raw: unknown) => T | null
  ) {}

  get path(): string {
    return this.filePath;
  }

  async load(): Promise<T> {
    if (this.loaded) return this.cache as T;
    let text: string;
    try {
      text = await fs.readFile(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const defaults = this.createDefaults();
        this.cache = defaults;
        this.loaded = true;
        return defaults;
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    const validated = parsed === undefined ? null : this.validate(parsed);
    if (validated !== null) {
      this.cache = validated;
      this.loaded = true;
      return validated;
    }
    // Keep the unreadable file for inspection instead of silently deleting it.
    try {
      await fs.rename(this.filePath, `${this.filePath}.corrupt-${Date.now()}`);
    } catch {
      // If it cannot be moved aside, the next save will replace it atomically.
    }
    const defaults = this.createDefaults();
    this.cache = defaults;
    this.loaded = true;
    await this.save(defaults);
    return defaults;
  }

  get(): T {
    if (!this.loaded) throw new Error(`Store not loaded: ${this.filePath}`);
    return this.cache as T;
  }

  async save(data: T): Promise<void> {
    this.cache = data;
    this.loaded = true;
    // Compact JSON keeps large libraries (cloud archives, imports) much smaller
    // and makes atomic snapshots considerably faster to write and parse.
    const serialized = JSON.stringify(data);
    const job = this.writeChain.catch(() => undefined).then(() => atomicWriteFile(this.filePath, serialized));
    // Keep the chain fulfilled; callers still observe errors through `job`.
    this.writeChain = job.catch(() => undefined);
    return job;
  }

  /** Wait for all queued writes to finish. */
  async flush(): Promise<void> {
    await this.writeChain;
  }
}
