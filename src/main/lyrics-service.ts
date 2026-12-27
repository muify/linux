import type { LyricsResult } from '../shared/catalog';
import type { LibraryData, Track } from '../shared/types';

export interface LyricsServiceDeps {
  fetchLyrics: (input: { title: string; artist: string; album: string; durationMs: number }) => Promise<LyricsResult | null>;
  getLibrary: () => LibraryData;
  maxEntries?: number;
}

/** In-memory LRU cache for LRCLIB lookups, keyed like the Android client (title|artist|duration). */
export class LyricsService {
  private readonly cache = new Map<string, LyricsResult>();
  private readonly maxEntries: number;

  constructor(private readonly deps: LyricsServiceDeps) {
    this.maxEntries = deps.maxEntries ?? 32;
  }

  private keyFor(track: Track): string {
    return `${track.title.toLowerCase()}|${track.artist.toLowerCase()}|${Math.round(track.durationMs / 1000)}`;
  }

  async fetch(trackId: string): Promise<LyricsResult | null> {
    const track = this.deps.getLibrary().tracks[trackId];
    if (!track) return null;
    const key = this.keyFor(track);
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached;
    }
    let result: LyricsResult | null = null;
    try {
      result = await this.deps.fetchLyrics({
        title: track.title,
        artist: track.artist,
        album: track.album === 'Unknown Album' ? '' : track.album,
        durationMs: track.durationMs
      });
    } catch {
      result = null;
    }
    if (result) {
      this.cache.set(key, result);
      while (this.cache.size > this.maxEntries) {
        const oldest = this.cache.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        this.cache.delete(oldest);
      }
    }
    return result;
  }

  clear(): void {
    this.cache.clear();
  }
}
