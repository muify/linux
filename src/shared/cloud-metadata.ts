import { coverIdForUrl } from './covers';
import type { AlbumProfile, ArtistProfile } from './enrichment';
import { albumIdentityKey } from './library';
import type { Track } from './types';

/**
 * Cloud archive album/artist documents and the pure helpers that turn them into
 * library track updates and enrichment-profile seeds. Album/artist manifests can
 * change without any track doc changing (for example after an artwork host
 * migration or a metadata fill), so clients must apply them to existing tracks.
 */

export interface CloudArtistDoc {
  _id?: string;
  id?: string;
  name?: string;
  sortName?: string | null;
  imageUrl?: string | null;
  bannerUrl?: string | null;
  bio?: string | null;
  shortBio?: string | null;
  genres?: string[];
  tags?: string[];
  country?: string | null;
  area?: string | null;
  formedYear?: number | null;
  disbandedYear?: number | null;
  members?: unknown[];
  aliases?: string[];
  externalIds?: Record<string, unknown>;
  sources?: string[];
  updatedAt?: number;
}

export interface CloudAlbumDoc {
  _id?: string;
  id?: string;
  artistId?: string | null;
  title?: string;
  year?: number | null;
  releaseDate?: string | null;
  albumType?: string | null;
  coverUrl?: string | null;
  genres?: string[];
  label?: string | null;
  trackCount?: number | null;
  externalIds?: Record<string, unknown>;
  sources?: string[];
  updatedAt?: number;
}

export function cloudDocId(doc: { _id?: string; id?: string }): string {
  return typeof doc._id === 'string' && doc._id.trim()
    ? doc._id.trim()
    : typeof doc.id === 'string'
      ? doc.id.trim()
      : '';
}

function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function cleanLongText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\r\n?/g, '\n')
    .trim();
  return cleaned ? cleaned.slice(0, max) : null;
}

function cleanList(value: unknown, max: number, maxLength = 120): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    let raw = '';
    if (typeof entry === 'string') raw = entry;
    else if (entry && typeof entry === 'object' && typeof (entry as { name?: unknown }).name === 'string') {
      raw = (entry as { name: string }).name;
    }
    const clean = cleanText(raw, maxLength);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= max) break;
  }
  return out;
}

function cleanUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password) return null;
    return trimmed;
  } catch {
    return null;
  }
}

/** A valid cover URL plus the matching cache id, or a null pair. */
export function cloudCoverPair(rawUrl: unknown): { coverUrl: string | null; coverId: string | null } {
  const url = cleanUrl(rawUrl);
  if (!url) return { coverUrl: null, coverId: null };
  const coverId = coverIdForUrl(url);
  return coverId ? { coverUrl: url, coverId } : { coverUrl: null, coverId: null };
}

/** Drop a trailing time-of-day component (iTunes returns `2022-02-22T08:00:00Z`). */
export function normalizeReleaseDate(value: unknown): string | null {
  const text = cleanText(value, 40);
  if (!text) return null;
  const dateTime = /^(\d{4}-\d{2}-\d{2})(?:[T\s].*)?$/.exec(text);
  if (dateTime) return dateTime[1];
  return text;
}

function positiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
}

function timestamp(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

function cleanExternalIds(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const id =
      typeof raw === 'string'
        ? raw.trim()
        : typeof raw === 'number' && Number.isFinite(raw)
          ? String(Math.trunc(raw))
          : '';
    if (!key || key.length > 40 || !id || id.length > 100) continue;
    out[key.slice(0, 40)] = id.slice(0, 100);
  }
  return out;
}

/**
 * Apply album-level fields (artwork, year, first genre) to a library track.
 * Returns the same track reference when nothing changed.
 */
export function applyCloudAlbumFields(track: Track, album: CloudAlbumDoc): Track {
  const cover = cloudCoverPair(album.coverUrl);
  const year = positiveInt(album.year);
  const genres = cleanList(album.genres, 12, 80);
  let changed = false;
  const next: Track = { ...track };
  if (cover.coverUrl && cover.coverId && !next.coverPinned && (next.coverUrl !== cover.coverUrl || next.coverId !== cover.coverId)) {
    next.coverUrl = cover.coverUrl;
    next.coverId = cover.coverId;
    next.coverAlbumKey = albumIdentityKey(next.albumArtist, next.album);
    next.coverSource = cleanList(album.sources, 1, 60)[0] || 'cloud';
    next.coverKind = 'cover';
    changed = true;
  }
  if (year !== null && next.year !== year) {
    next.year = year;
    changed = true;
  }
  if (genres.length > 0 && next.genre !== genres[0]) {
    next.genre = genres[0];
    changed = true;
  }
  return changed ? next : track;
}

export interface CloudAlbumProfileSeed {
  albumId: string;
  doc: CloudAlbumDoc;
  fallbackTitle: string;
  artistName: string | null;
}

/** Build an AlbumProfile seed from a cloud album manifest document. */
export function cloudAlbumProfile(seed: CloudAlbumProfileSeed, now: number): AlbumProfile {
  const { doc } = seed;
  const cover = cloudCoverPair(doc.coverUrl);
  const externalIds = cleanExternalIds(doc.externalIds);
  return {
    albumId: seed.albumId,
    mbid: externalIds.musicbrainz ?? null,
    title: cleanText(doc.title, 300) || seed.fallbackTitle,
    artistName: seed.artistName,
    albumType: cleanText(doc.albumType, 40) || null,
    releaseDate: normalizeReleaseDate(doc.releaseDate),
    year: positiveInt(doc.year),
    genres: cleanList(doc.genres, 16, 80),
    tags: [],
    label: cleanText(doc.label, 200) || null,
    description: null,
    coverUrl: cover.coverUrl,
    coverId: cover.coverId,
    trackCount: positiveInt(doc.trackCount),
    externalIds,
    tracklist: [],
    tracklistUpdatedAt: 0,
    sources: cleanList(doc.sources, 16, 60),
    enrichedAt: timestamp(doc.updatedAt, now)
  };
}

export interface CloudArtistProfileSeed {
  artistId: string;
  doc: CloudArtistDoc;
  fallbackName: string;
}

/** Build an ArtistProfile seed from a cloud artist manifest document. */
export function cloudArtistProfile(seed: CloudArtistProfileSeed, now: number): ArtistProfile {
  const { doc } = seed;
  const image = cloudCoverPair(doc.imageUrl);
  const externalIds = cleanExternalIds(doc.externalIds);
  return {
    artistId: seed.artistId,
    mbid: externalIds.musicbrainz ?? null,
    name: cleanText(doc.name, 200) || seed.fallbackName,
    sortName: cleanText(doc.sortName, 200) || null,
    disambiguation: null,
    bio: cleanLongText(doc.bio, 8000),
    shortBio: cleanLongText(doc.shortBio, 600),
    imageUrl: image.coverUrl,
    coverId: image.coverId,
    genres: cleanList(doc.genres, 16, 80),
    tags: cleanList(doc.tags, 24, 80),
    country: cleanText(doc.country, 80) || null,
    area: cleanText(doc.area, 120) || null,
    formedYear: positiveInt(doc.formedYear),
    disbandedYear: positiveInt(doc.disbandedYear),
    members: cleanList(doc.members, 40, 120),
    aliases: cleanList(doc.aliases, 20, 120),
    discography: [],
    sourceUrls: {},
    sources: cleanList(doc.sources, 16, 60),
    enrichedAt: timestamp(doc.updatedAt, now)
  };
}
