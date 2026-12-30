import { coverIdForUrl, sha1Hex } from './covers';
import { foldIdentity } from './cloud-identity';
import { albumIdFor, albumIdentityKey, artistIdFor, canonicalAlbumTitle, canonicalizeStoredAlbumKey, normalizeText } from './library';
import type { CatalogAlbum, CatalogTrack, CatalogTrackHit, TrackEnrichment } from './catalog';
import type { LibraryData, Track } from './types';

/** Persistent enrichment profiles plus pure merge rules used by clients. */

export interface AlbumTrackEntry {
  title: string;
  artists: string[];
  durationMs: number;
  trackNumber: number;
  discNumber: number;
  explicit: boolean;
  isrc?: string | null;
  mbid?: string | null;
  providerId?: string | null;
  materializedTrackId?: string | null;
}

export interface DiscographyRelease {
  title: string;
  mbid?: string | null;
  year?: number | null;
  releaseDate?: string | null;
  albumType: string;
  coverUrl?: string | null;
  coverId?: string | null;
  trackCount?: number | null;
  albumId?: string | null;
}

export interface AlbumProfile {
  albumId: string;
  mbid?: string | null;
  title?: string | null;
  artistName?: string | null;
  albumType?: string | null;
  releaseDate?: string | null;
  year?: number | null;
  genres: string[];
  tags: string[];
  label?: string | null;
  description?: string | null;
  coverUrl?: string | null;
  coverId?: string | null;
  coverSource?: string | null;
  coverKind?: string | null;
  trackCount?: number | null;
  externalIds: Record<string, string>;
  tracklist: AlbumTrackEntry[];
  tracklistUpdatedAt: number;
  sources: string[];
  enrichedAt: number;
  /** Field names pinned by the user; automated merges must not overwrite them. */
  pinnedFields?: string[];
}

export interface ArtistProfile {
  artistId: string;
  mbid?: string | null;
  name?: string | null;
  sortName?: string | null;
  disambiguation?: string | null;
  bio?: string | null;
  shortBio?: string | null;
  imageUrl?: string | null;
  coverId?: string | null;
  imageSource?: string | null;
  imageKind?: string | null;
  genres: string[];
  tags: string[];
  country?: string | null;
  area?: string | null;
  formedYear?: number | null;
  disbandedYear?: number | null;
  members: string[];
  aliases: string[];
  discography: DiscographyRelease[];
  sourceUrls: Record<string, string>;
  sources: string[];
  enrichedAt: number;
  /** Field names pinned by the user; automated merges must not overwrite them. */
  pinnedFields?: string[];
}

export interface EnrichmentState {
  version: 1;
  albums: Record<string, AlbumProfile>;
  artists: Record<string, ArtistProfile>;
  updatedAt: number;
}

export function defaultEnrichmentState(): EnrichmentState {
  return { version: 1, albums: {}, artists: {}, updatedAt: 0 };
}

export interface AlbumTracklistResult {
  albumId: string;
  added: number;
  updated: number;
  profile: AlbumProfile | null;
}

export interface EnrichmentSummary {
  requested: number;
  tracksUpdated: number;
  failures: number;
  elapsedMs: number;
  note: string;
}

export interface EnrichmentProgress {
  running: boolean;
  phase: string;
  currentLabel: string;
  processed: number;
  total: number;
  summary: EnrichmentSummary | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function uniqueStrings(values: readonly string[], max = 30): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const clean = raw.replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= max) break;
  }
  return out;
}

function uniqueSources(values: readonly string[]): string[] {
  return uniqueStrings(values, 16);
}

function safeUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return trimmed;
  } catch {
    return null;
  }
}

const ALBUM_PIN_FIELDS = new Set([
  'title',
  'artistName',
  'albumType',
  'releaseDate',
  'year',
  'genres',
  'tags',
  'label',
  'coverUrl',
  'description',
  'trackCount'
]);
const ARTIST_PIN_FIELDS = new Set([
  'name',
  'sortName',
  'disambiguation',
  'bio',
  'shortBio',
  'imageUrl',
  'genres',
  'tags',
  'country',
  'area',
  'formedYear',
  'disbandedYear',
  'members',
  'aliases'
]);

export function allowedAlbumPinFields(): string[] {
  return [...ALBUM_PIN_FIELDS];
}

export function allowedArtistPinFields(): string[] {
  return [...ARTIST_PIN_FIELDS];
}

export function pinnedFieldList(value: unknown, kind: 'album' | 'artist'): string[] {
  const allowed = kind === 'album' ? ALBUM_PIN_FIELDS : ARTIST_PIN_FIELDS;
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const clean = entry.trim();
    if (allowed.has(clean) && !out.includes(clean)) out.push(clean);
    if (out.length >= 16) break;
  }
  return out;
}

export function isFieldPinned(profile: { pinnedFields?: string[] } | null | undefined, field: string): boolean {
  return Boolean(profile?.pinnedFields?.includes(field));
}

/**
 * Profile lookups tolerate ids stored before identity folding, so imported
 * library items and archive items merge into the same visible metadata.
 */
export function findAlbumProfile(
  state: Pick<EnrichmentState, 'albums'>,
  album: { id: string; albumArtist: string; title: string }
): AlbumProfile | null {
  const direct = state.albums[album.id];
  if (direct) return direct;
  const wanted = albumIdentityKey(album.albumArtist, album.title);
  for (const profile of Object.values(state.albums)) {
    if (!profile.title) continue;
    if (albumIdentityKey(profile.artistName ?? '', profile.title) === wanted) return profile;
  }
  return null;
}

export function findArtistProfile(
  state: Pick<EnrichmentState, 'artists'>,
  artist: { id: string; name: string }
): ArtistProfile | null {
  const direct = state.artists[artist.id];
  if (direct) return direct;
  const wanted = foldIdentity(artist.name);
  for (const profile of Object.values(state.artists)) {
    if (profile.name && foldIdentity(profile.name) === wanted) return profile;
  }
  return null;
}

function meaningfulText(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const clean = value.trim().toLowerCase();
  return clean.length > 0 && clean !== 'unknown' && clean !== 'unknown album' && clean !== 'unknown artist';
}

function meaningfulAlbumType(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const clean = value.trim().toLowerCase();
  return clean.length > 0 && clean !== 'unknown' && clean !== 'other';
}

function meaningfulNumber(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** True when a cloud album seed carries real metadata rather than a placeholder stub. */
export function hasMeaningfulAlbumData(profile: AlbumProfile): boolean {
  return (
    meaningfulAlbumType(profile.albumType) ||
    meaningfulText(profile.releaseDate) ||
    meaningfulNumber(profile.year) ||
    meaningfulText(profile.label) ||
    Boolean(profile.coverUrl) ||
    meaningfulNumber(profile.trackCount) ||
    profile.genres.length > 0 ||
    profile.sources.length > 0 ||
    Object.keys(profile.externalIds ?? {}).length > 0
  );
}

/** True when a cloud artist seed carries real metadata rather than a bare name. */
export function hasMeaningfulArtistData(profile: ArtistProfile): boolean {
  return (
    meaningfulText(profile.name) &&
    (meaningfulText(profile.bio) ||
      meaningfulText(profile.shortBio) ||
      Boolean(profile.imageUrl) ||
      profile.genres.length > 0 ||
      profile.tags.length > 0 ||
      meaningfulText(profile.country) ||
      meaningfulText(profile.area) ||
      meaningfulNumber(profile.formedYear) ||
      profile.members.length > 0 ||
      profile.aliases.length > 0 ||
      profile.sources.length > 0)
  );
}

export function catalogTrackLocalId(albumId: string, entry: Pick<CatalogTrack, 'title' | 'trackNumber' | 'discNumber'>): string {
  const key = `catalog:${albumId}:${Math.max(1, entry.discNumber || 1)}:${entry.trackNumber || 0}:${normalizeText(entry.title)}`;
  return `t_${sha1Hex(key).slice(0, 16)}`;
}

function enrichmentCoverId(url: string | null | undefined): string | null {
  return url ? coverIdForUrl(url) : null;
}

function fillText(current: string | null | undefined, incoming: string | null | undefined, max = 300): string | null | undefined {
  if (typeof incoming !== 'string') return current;
  const clean = incoming.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  if (!clean) return current;
  if (typeof current === 'string' && current.trim().length > 0 && current !== 'Unknown Album' && current !== 'Unknown Artist' && current !== 'Unknown Title') {
    return current;
  }
  return clean;
}

/** Apply a partial track enrichment without overwriting existing user-visible values. */
export function applyTrackEnrichment(track: Track, enrichment: TrackEnrichment, now: number): Track {
  const next: Track = { ...track };
  let changed = false;
  const missing = (value: unknown): boolean => value === null || value === undefined || value === '' || value === 0;
  const setIfMissing = (key: keyof Track, value: unknown): void => {
    if (missing(next[key]) && value !== null && value !== undefined && value !== '') {
      (next as unknown as Record<string, unknown>)[key] = value;
      changed = true;
    }
  };

  if (enrichment.durationMs && enrichment.durationMs > 0 && !next.durationMs) {
    next.durationMs = Math.trunc(enrichment.durationMs);
    changed = true;
  }
  setIfMissing('trackNumber', enrichment.trackNumber && enrichment.trackNumber > 0 ? Math.trunc(enrichment.trackNumber) : null);
  setIfMissing('discNumber', enrichment.discNumber && enrichment.discNumber > 0 ? Math.trunc(enrichment.discNumber) : null);
  setIfMissing('year', enrichment.year && enrichment.year > 0 ? Math.trunc(enrichment.year) : null);
  setIfMissing('isrc', enrichment.isrc?.trim() || null);
  setIfMissing('mbid', enrichment.mbid?.trim() || null);
  setIfMissing('releaseDate', enrichment.releaseDate?.trim() || null);
  setIfMissing('albumType', enrichment.albumType?.trim() || null);
  setIfMissing('label', enrichment.label?.trim() || null);
  if (enrichment.explicit === true && !next.explicit) {
    next.explicit = true;
    changed = true;
  }
  if (!next.genre && enrichment.genres && enrichment.genres.length > 0) {
    next.genre = enrichment.genres[0];
    changed = true;
  }
  const genres = uniqueStrings([...(next.genres ?? []), ...(enrichment.genres ?? [])], 16);
  if (genres.length > 0 && JSON.stringify(genres) !== JSON.stringify(next.genres ?? [])) {
    next.genres = genres;
    changed = true;
  }
  const tags = uniqueStrings([...(next.tags ?? []), ...(enrichment.tags ?? [])], 24);
  if (tags.length > 0 && JSON.stringify(tags) !== JSON.stringify(next.tags ?? [])) {
    next.tags = tags;
    changed = true;
  }
  // Heal a cover selected for a different album (bad catalogue match): clear it so
  // the next enrichment pass can attach the correct artwork.
  const trackAlbumKey = albumIdentityKey(next.albumArtist, next.album);
  const storedCoverAlbumKey = next.coverAlbumKey ? canonicalizeStoredAlbumKey(next.coverAlbumKey) : null;
  if (!next.coverPinned && next.coverId && storedCoverAlbumKey && storedCoverAlbumKey !== trackAlbumKey) {
    next.coverUrl = null;
    next.coverId = null;
    next.coverAlbumKey = null;
    next.coverSource = null;
    next.coverKind = null;
    changed = true;
  }
  const coverUrl = safeUrl(enrichment.coverUrl);
  const enrichmentAlbumKey = enrichment.coverAlbumKey ? canonicalizeStoredAlbumKey(enrichment.coverAlbumKey) : null;
  const coverMatchesTrack = !enrichmentAlbumKey || enrichmentAlbumKey === trackAlbumKey;
  if (coverUrl && coverMatchesTrack && !next.coverPinned) {
    if (!next.coverUrl) {
      next.coverUrl = coverUrl;
      changed = true;
    }
    const shouldReplace =
      !next.coverId ||
      next.coverKind === 'logo' ||
      next.coverKind === 'clearart' ||
      (storedCoverAlbumKey !== null && storedCoverAlbumKey !== trackAlbumKey);
    if (shouldReplace) {
      const coverId = enrichmentCoverId(coverUrl);
      if (coverId) {
        next.coverUrl = coverUrl;
        next.coverId = coverId;
        next.coverAlbumKey = enrichmentAlbumKey ?? trackAlbumKey;
        next.coverSource = enrichment.coverSource?.trim() || enrichment.sources?.[0] || next.coverSource || null;
        next.coverKind = enrichment.coverKind?.trim() || 'cover';
        changed = true;
      }
    }
  }
  const sources = uniqueSources([...(next.enrichmentSources ?? []), ...(enrichment.sources ?? [])]);
  if (sources.length > 0 && JSON.stringify(sources) !== JSON.stringify(next.enrichmentSources ?? [])) {
    next.enrichmentSources = sources;
    changed = true;
  }
  const enrichedAt = enrichment.enrichedAt && enrichment.enrichedAt > 0 ? enrichment.enrichedAt : now;
  if (changed || !next.enrichedAt) {
    if (!next.enrichedAt || enrichedAt >= next.enrichedAt) {
      next.enrichedAt = enrichedAt;
      if (typeof enrichment.confidence === 'number') {
        next.enrichmentConfidence = Math.max(0, Math.min(1, enrichment.confidence));
      }
    }
  }
  if (!changed) return track;
  next.updatedAt = now;
  return next;
}

function albumDiscNumber(entry: { discNumber?: number }): number {
  return entry.discNumber && entry.discNumber > 0 ? Math.trunc(entry.discNumber) : 1;
}

function albumTrackNumber(entry: { trackNumber?: number }): number {
  return entry.trackNumber && entry.trackNumber > 0 ? Math.trunc(entry.trackNumber) : 0;
}

function matchesAlbum(track: Track, albumId: string, album: CatalogAlbum): boolean {
  if (albumIdFor(track.albumArtist, track.album) === albumId) return true;
  const albumTitle = normalizeText(track.album);
  const artist = normalizeText(track.albumArtist || track.artist);
  return albumTitle === normalizeText(album.title) && artist === normalizeText(album.artistName);
}

export interface AlbumTracklistApplyResult {
  library: LibraryData;
  added: number;
  updated: number;
  profile: AlbumProfile;
}

/** Materialize missing catalog tracks and fill missing metadata on existing album tracks. */
export function applyAlbumTracklist(
  library: LibraryData,
  albumId: string,
  album: CatalogAlbum,
  now: number
): AlbumTracklistApplyResult {
  const coverUrl = safeUrl(album.coverUrl);
  const coverId = enrichmentCoverId(coverUrl);
  const sortedTracks = album.tracks
    .map((track, index) => ({ track, index }))
    .sort(
      (a, b) =>
        albumDiscNumber(a.track) - albumDiscNumber(b.track) ||
        albumTrackNumber(a.track) - albumTrackNumber(b.track) ||
        a.index - b.index
    )
    .map((entry) => entry.track);

  const nextTracks: Record<string, Track> = { ...library.tracks };
  const albumTracks = Object.values(library.tracks).filter((track) => matchesAlbum(track, albumId, album));
  const used = new Set<string>();
  const entries: AlbumTrackEntry[] = [];
  let added = 0;
  let updated = 0;

  for (const entry of sortedTracks) {
    const title = entry.title.trim() || 'Unknown Track';
    const isrc = entry.isrc?.trim() || null;
    const mbid = entry.mbid?.trim() || null;
    const disc = albumDiscNumber(entry);
    const number = albumTrackNumber(entry);
    const normTitle = normalizeText(title);
    const normArtist = normalizeText(entry.artists[0] ?? album.artistName);

    let match: Track | undefined;
    const candidates = [...albumTracks, ...Object.values(nextTracks).filter((track) => !albumTracks.includes(track))];
    for (const candidate of candidates) {
      if (used.has(candidate.id)) continue;
      if (isrc && candidate.isrc && candidate.isrc.toUpperCase() === isrc.toUpperCase()) {
        match = candidate;
        break;
      }
      if (mbid && candidate.mbid && candidate.mbid === mbid) {
        match = candidate;
        break;
      }
    }
    if (!match && number > 0) {
      match = candidates.find(
        (candidate) =>
          !used.has(candidate.id) &&
          albumDiscNumber({ discNumber: candidate.discNumber ?? 1 }) === disc &&
          (candidate.trackNumber ?? 0) === number &&
          matchesAlbum(candidate, albumId, album)
      );
    }
    if (!match && normTitle) {
      match = candidates.find((candidate) => {
        if (used.has(candidate.id)) return false;
        if (normalizeText(candidate.title) !== normTitle) return false;
        const candidateArtist = normalizeText(candidate.artist);
        return !normArtist || !candidateArtist || candidateArtist === normArtist;
      });
    }

    const enrichment: TrackEnrichment = {
      durationMs: entry.durationMs > 0 ? entry.durationMs : undefined,
      trackNumber: number > 0 ? number : undefined,
      discNumber: disc,
      explicit: entry.explicit,
      isrc,
      mbid,
      year: album.year ?? undefined,
      releaseDate: album.releaseDate ?? null,
      albumType: album.albumType ?? null,
      genres: album.genres,
      tags: album.tags,
      label: album.label ?? null,
      coverUrl,
      coverAlbumKey: albumIdentityKey(album.artistName, album.title),
      coverSource: album.providerId ?? album.sources[0] ?? null,
      coverKind: 'cover',
      sources: uniqueSources([album.providerId, ...album.sources]),
      confidence: 1,
      enrichedAt: now
    };

    if (match) {
      const enriched = applyTrackEnrichment(match, enrichment, now);
      if (enriched !== match) {
        nextTracks[match.id] = enriched;
        updated += 1;
      }
      used.add(match.id);
      entries.push({
        title,
        artists: entry.artists.length > 0 ? entry.artists : [album.artistName],
        durationMs: entry.durationMs,
        trackNumber: number,
        discNumber: disc,
        explicit: entry.explicit,
        isrc,
        mbid,
        providerId: entry.providerId ?? null,
        materializedTrackId: match.id
      });
      continue;
    }

    let id = catalogTrackLocalId(albumId, { title, trackNumber: number, discNumber: disc });
    if (nextTracks[id]) id = `t_${sha1Hex(`catalog:${albumId}:${title}:${disc}:${number}:${now}`).slice(0, 16)}`;
    const primaryArtist = entry.artists[0]?.trim() || album.artistName || 'Unknown Artist';
    const track: Track = {
      id,
      path: '',
      title,
      artist: primaryArtist,
      album: album.title,
      albumArtist: album.artistName || primaryArtist,
      trackNumber: number > 0 ? number : null,
      discNumber: disc,
      year: album.year ?? null,
      genre: album.genres[0] ?? null,
      durationMs: Math.max(0, Math.trunc(entry.durationMs || 0)),
      coverId,
      format: 'Catalog',
      bitrate: null,
      sampleRate: null,
      lyrics: null,
      size: 0,
      mtimeMs: 0,
      addedAt: now,
      updatedAt: now,
      source: 'catalog',
      coverUrl: coverId ? coverUrl : null,
      coverAlbumKey: coverId ? albumIdentityKey(album.artistName, album.title) : null,
      coverSource: coverId ? album.providerId ?? album.sources[0] ?? null : null,
      coverKind: coverId ? 'cover' : null,
      isrc,
      mbid,
      explicit: entry.explicit,
      genres: [...album.genres],
      tags: [...album.tags],
      label: album.label ?? null,
      releaseDate: album.releaseDate ?? null,
      albumType: album.albumType ?? null,
      enrichedAt: now,
      enrichmentSources: uniqueSources([album.providerId, ...album.sources]),
      enrichmentConfidence: 1
    };
    nextTracks[id] = track;
    used.add(id);
    added += 1;
    entries.push({
      title,
      artists: entry.artists.length > 0 ? entry.artists : [album.artistName],
      durationMs: entry.durationMs,
      trackNumber: number,
      discNumber: disc,
      explicit: entry.explicit,
      isrc,
      mbid,
      providerId: entry.providerId ?? null,
      materializedTrackId: id
    });
  }

  const profile: AlbumProfile = {
    albumId,
    mbid: album.mbid ?? null,
    title: album.title,
    artistName: album.artistName,
    albumType: album.albumType ?? null,
    releaseDate: album.releaseDate ?? null,
    year: album.year ?? null,
    genres: uniqueStrings(album.genres, 16),
    tags: uniqueStrings(album.tags, 24),
    label: album.label ?? null,
    description: album.description ?? null,
    coverUrl: coverId ? coverUrl : null,
    coverId,
    trackCount: album.trackCount ?? entries.length,
    externalIds: { ...album.externalIds },
    tracklist: entries,
    tracklistUpdatedAt: now,
    sources: uniqueSources([album.providerId, ...album.sources]),
    enrichedAt: now
  };

  return {
    library: added > 0 || updated > 0 ? { ...library, tracks: nextTracks } : library,
    added,
    updated,
    profile
  };
}

function longerText(a: string | null | undefined, b: string | null | undefined): string | null {
  const left = typeof a === 'string' ? a.trim() : '';
  const right = typeof b === 'string' ? b.trim() : '';
  if (right.length > left.length) return right;
  return left || null;
}

/** URL + cache id pair whose id always matches the URL (never a mixed pair). */
function resolveCoverPair(rawUrl: unknown, rawCoverId: unknown = null): { coverUrl: string | null; coverId: string | null } {
  const url = safeUrl(rawUrl);
  if (!url) return { coverUrl: null, coverId: null };
  const derived = enrichmentCoverId(url);
  if (!derived) return { coverUrl: null, coverId: null };
  const stored = typeof rawCoverId === 'string' && rawCoverId === derived ? rawCoverId : derived;
  return { coverUrl: url, coverId: stored };
}

function wikipediaTitleFromUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl) return null;
  try {
    const url = new URL(rawUrl);
    if (!/(^|\.)wikipedia\.org$/i.test(url.hostname)) return null;
    const match = /^\/wiki\/(.+)$/.exec(url.pathname);
    if (!match) return null;
    let title = match[1];
    try {
      title = decodeURIComponent(title);
    } catch {
      // keep the raw path segment
    }
    return title.replace(/_/g, ' ').replace(/\s*\([^)]*\)\s*$/, '').trim() || null;
  } catch {
    return null;
  }
}

function wikiNameKey(value: string): string {
  return normalizeText(value).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** True when a stored Wikipedia source page refers to the same artist name. */
export function wikipediaSourceMatchesName(pageUrl: unknown, name: string | null | undefined): boolean {
  const title = wikipediaTitleFromUrl(pageUrl);
  if (!title) return false;
  const left = wikiNameKey(title);
  const right = wikiNameKey(name ?? '');
  return Boolean(left && right && left === right);
}

function isWikimediaImageUrl(url: string | null): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'wikimedia.org' || host.endsWith('.wikimedia.org');
  } catch {
    return false;
  }
}

function pinnedSet(profile: { pinnedFields?: string[] } | undefined | null): Set<string> {
  return new Set(profile?.pinnedFields ?? []);
}

export function mergeAlbumProfile(existing: AlbumProfile | undefined, incoming: AlbumProfile): AlbumProfile {
  if (!existing) {
    const cover = resolveCoverPair(incoming.coverUrl, incoming.coverId);
    return {
      ...incoming,
      genres: uniqueStrings(incoming.genres ?? [], 16),
      tags: uniqueStrings(incoming.tags ?? [], 24),
      sources: uniqueSources(incoming.sources ?? []),
      externalIds: { ...(incoming.externalIds ?? {}) },
      tracklist: incoming.tracklist ?? [],
      coverUrl: cover.coverUrl,
      coverId: cover.coverId,
      coverSource: incoming.coverSource ?? null,
      coverKind: incoming.coverKind ?? null,
      pinnedFields: pinnedFieldList(incoming.pinnedFields, 'album')
    };
  }
  const pinned = pinnedSet(existing);
  const existingCover = resolveCoverPair(existing.coverUrl, existing.coverId);
  const incomingCover = resolveCoverPair(incoming.coverUrl, incoming.coverId);
  const keepExistingCover = pinned.has('coverUrl') || Boolean(existingCover.coverId);
  const cover = keepExistingCover ? existingCover : incomingCover;
  const tracklist = (incoming.tracklist ?? []).length > 0 ? incoming.tracklist : existing.tracklist;
  return {
    ...existing,
    mbid: existing.mbid ?? incoming.mbid ?? null,
    title: pinned.has('title') ? existing.title ?? null : existing.title ?? incoming.title ?? null,
    artistName: pinned.has('artistName') ? existing.artistName ?? null : existing.artistName ?? incoming.artistName ?? null,
    albumType: pinned.has('albumType') ? existing.albumType ?? null : incoming.albumType ?? existing.albumType ?? null,
    releaseDate: pinned.has('releaseDate') ? existing.releaseDate ?? null : incoming.releaseDate ?? existing.releaseDate ?? null,
    year: pinned.has('year') ? existing.year ?? null : incoming.year ?? existing.year ?? null,
    genres: pinned.has('genres') ? existing.genres : uniqueStrings([...(existing.genres ?? []), ...(incoming.genres ?? [])], 16),
    tags: pinned.has('tags') ? existing.tags : uniqueStrings([...(existing.tags ?? []), ...(incoming.tags ?? [])], 24),
    label: pinned.has('label') ? existing.label ?? null : existing.label ?? incoming.label ?? null,
    description: pinned.has('description') ? existing.description ?? null : longerText(existing.description, incoming.description),
    coverUrl: cover.coverUrl,
    coverId: cover.coverId,
    coverSource: keepExistingCover ? existing.coverSource ?? null : incoming.coverSource ?? null,
    coverKind: keepExistingCover ? existing.coverKind ?? null : incoming.coverKind ?? null,
    trackCount: pinned.has('trackCount') ? existing.trackCount ?? null : incoming.trackCount ?? existing.trackCount ?? null,
    externalIds: { ...(incoming.externalIds ?? {}), ...(existing.externalIds ?? {}) },
    tracklist,
    tracklistUpdatedAt: incoming.tracklistUpdatedAt || existing.tracklistUpdatedAt,
    sources: uniqueSources([...(existing.sources ?? []), ...(incoming.sources ?? [])]),
    enrichedAt: Math.max(existing.enrichedAt ?? 0, incoming.enrichedAt ?? 0),
    pinnedFields: pinnedFieldList(existing.pinnedFields, 'album')
  };
}

function releaseYearCompatible(a: number | null | undefined, b: number | null | undefined): boolean {
  if (!a || !b) return true;
  return Math.abs(a - b) <= 1;
}

function releaseMatches(entry: DiscographyRelease, release: DiscographyRelease): boolean {
  if (release.mbid && entry.mbid && release.mbid === entry.mbid) return true;
  const leftTitle = normalizeText(canonicalAlbumTitle(entry.title));
  const rightTitle = normalizeText(canonicalAlbumTitle(release.title));
  return Boolean(leftTitle && leftTitle === rightTitle && releaseYearCompatible(entry.year, release.year));
}

function mergeDiscography(existing: DiscographyRelease[], incoming: DiscographyRelease[]): DiscographyRelease[] {
  const out = existing.map((release) => ({ ...release }));
  for (const release of incoming) {
    const existingIndex = out.findIndex((entry) => releaseMatches(entry, release));
    if (existingIndex < 0) {
      out.push({ ...release, coverId: release.coverId ?? enrichmentCoverId(release.coverUrl) });
    } else {
      const current = out[existingIndex];
      const coverUrl = safeUrl(current.coverUrl) ?? safeUrl(release.coverUrl);
      out[existingIndex] = {
        ...current,
        mbid: current.mbid ?? release.mbid ?? null,
        year: current.year ?? release.year ?? null,
        releaseDate: current.releaseDate ?? release.releaseDate ?? null,
        albumType: current.albumType || release.albumType,
        coverUrl,
        coverId: current.coverId ?? release.coverId ?? enrichmentCoverId(coverUrl),
        trackCount: current.trackCount ?? release.trackCount ?? null,
        albumId: current.albumId ?? release.albumId ?? null
      };
    }
  }
  return out;
}

function trustedArtistExisting(existing: ArtistProfile, incomingName?: string | null): {
  wikiTrusted: boolean;
  image: { coverUrl: string | null; coverId: string | null };
  sourceUrls: Record<string, string>;
} {
  const name = existing.name ?? incomingName ?? '';
  const wikiUrl = existing.sourceUrls?.wikipedia;
  const wikiTrusted = !wikiUrl || wikipediaSourceMatchesName(wikiUrl, name);
  const pair = resolveCoverPair(existing.imageUrl, existing.coverId);
  const sourceUrls = { ...(existing.sourceUrls ?? {}) };
  if (!wikiTrusted) delete sourceUrls.wikipedia;
  return {
    wikiTrusted,
    image: !wikiTrusted && isWikimediaImageUrl(pair.coverUrl) ? { coverUrl: null, coverId: null } : pair,
    sourceUrls
  };
}

export function mergeArtistProfile(existing: ArtistProfile | undefined, incoming: ArtistProfile): ArtistProfile {
  if (!existing) {
    const image = resolveCoverPair(incoming.imageUrl, incoming.coverId);
    return {
      ...incoming,
      imageUrl: image.coverUrl,
      coverId: image.coverId,
      imageSource: incoming.imageSource ?? null,
      imageKind: incoming.imageKind ?? null,
      genres: uniqueStrings(incoming.genres ?? [], 16),
      tags: uniqueStrings(incoming.tags ?? [], 24),
      members: uniqueStrings(incoming.members ?? [], 40),
      aliases: uniqueStrings(incoming.aliases ?? [], 20),
      discography: mergeDiscography([], incoming.discography ?? []),
      sources: uniqueSources(incoming.sources ?? []),
      sourceUrls: { ...(incoming.sourceUrls ?? {}) },
      pinnedFields: pinnedFieldList(incoming.pinnedFields, 'artist')
    };
  }
  const pinned = pinnedSet(existing);
  const trusted = trustedArtistExisting(existing, incoming.name);
  const incomingImage = resolveCoverPair(incoming.imageUrl, incoming.coverId);
  const keepExistingImage = pinned.has('imageUrl') || Boolean(trusted.image.coverId);
  const image = keepExistingImage ? trusted.image : incomingImage;
  return {
    ...existing,
    mbid: existing.mbid ?? incoming.mbid ?? null,
    name: pinned.has('name') ? existing.name ?? null : existing.name ?? incoming.name ?? null,
    sortName: pinned.has('sortName') ? existing.sortName ?? null : existing.sortName ?? incoming.sortName ?? null,
    disambiguation: pinned.has('disambiguation') ? existing.disambiguation ?? null : existing.disambiguation ?? incoming.disambiguation ?? null,
    bio: pinned.has('bio') ? existing.bio ?? null : longerText(trusted.wikiTrusted ? existing.bio : null, incoming.bio),
    shortBio: pinned.has('shortBio') ? existing.shortBio ?? null : longerText(trusted.wikiTrusted ? existing.shortBio : null, incoming.shortBio),
    imageUrl: image.coverUrl,
    coverId: image.coverId,
    imageSource: keepExistingImage ? existing.imageSource ?? null : incoming.imageSource ?? null,
    imageKind: keepExistingImage ? existing.imageKind ?? null : incoming.imageKind ?? null,
    genres: pinned.has('genres') ? existing.genres : uniqueStrings([...(existing.genres ?? []), ...(incoming.genres ?? [])], 16),
    tags: pinned.has('tags') ? existing.tags : uniqueStrings([...(existing.tags ?? []), ...(incoming.tags ?? [])], 24),
    country: pinned.has('country') ? existing.country ?? null : existing.country ?? incoming.country ?? null,
    area: pinned.has('area') ? existing.area ?? null : existing.area ?? incoming.area ?? null,
    formedYear: pinned.has('formedYear') ? existing.formedYear ?? null : existing.formedYear ?? incoming.formedYear ?? null,
    disbandedYear: pinned.has('disbandedYear') ? existing.disbandedYear ?? null : existing.disbandedYear ?? incoming.disbandedYear ?? null,
    members: pinned.has('members') ? existing.members : uniqueStrings([...(existing.members ?? []), ...(incoming.members ?? [])], 40),
    aliases: pinned.has('aliases') ? existing.aliases : uniqueStrings([...(existing.aliases ?? []), ...(incoming.aliases ?? [])], 20),
    discography: mergeDiscography(existing.discography ?? [], incoming.discography ?? []),
    sourceUrls: { ...(incoming.sourceUrls ?? {}), ...trusted.sourceUrls },
    sources: uniqueSources([...(existing.sources ?? []), ...(incoming.sources ?? [])]),
    enrichedAt: Math.max(existing.enrichedAt ?? 0, incoming.enrichedAt ?? 0),
    pinnedFields: pinnedFieldList(existing.pinnedFields, 'artist')
  };
}

/**
 * Merge a cloud archive album profile seed into the local enrichment profile.
 * Cloud-hosted artwork and meaningful album metadata refresh from the manifest;
 * placeholder values never downgrade stored data, pinned fields are untouched,
 * and locally enriched tracklists/descriptions are preserved.
 */
export function mergeCloudAlbumProfile(existing: AlbumProfile | undefined, incoming: AlbumProfile): AlbumProfile {
  if (!existing) {
    return mergeAlbumProfile(undefined, incoming);
  }
  const pinned = pinnedSet(existing);
  const existingCover = resolveCoverPair(existing.coverUrl, existing.coverId);
  const cloudCover = resolveCoverPair(incoming.coverUrl, incoming.coverId);
  const keepExistingCover = pinned.has('coverUrl');
  const useCloudCover = !keepExistingCover && Boolean(cloudCover.coverId);
  const cover = keepExistingCover ? existingCover : useCloudCover ? cloudCover : existingCover;
  return {
    ...existing,
    mbid: existing.mbid ?? incoming.mbid ?? null,
    title: pinned.has('title') ? existing.title ?? null : existing.title ?? incoming.title ?? null,
    artistName: pinned.has('artistName') ? existing.artistName ?? null : existing.artistName ?? incoming.artistName ?? null,
    albumType: pinned.has('albumType')
      ? existing.albumType ?? null
      : meaningfulAlbumType(incoming.albumType)
        ? incoming.albumType
        : existing.albumType ?? null,
    releaseDate: pinned.has('releaseDate')
      ? existing.releaseDate ?? null
      : meaningfulText(incoming.releaseDate)
        ? incoming.releaseDate
        : existing.releaseDate ?? null,
    year: pinned.has('year')
      ? existing.year ?? null
      : meaningfulNumber(incoming.year)
        ? incoming.year
        : existing.year ?? null,
    genres: pinned.has('genres') ? existing.genres : uniqueStrings([...(existing.genres ?? []), ...(incoming.genres ?? [])], 16),
    tags: pinned.has('tags') ? existing.tags : uniqueStrings([...(existing.tags ?? []), ...(incoming.tags ?? [])], 24),
    label: pinned.has('label')
      ? existing.label ?? null
      : meaningfulText(incoming.label)
        ? incoming.label
        : existing.label ?? null,
    description: pinned.has('description') ? existing.description ?? null : existing.description ?? incoming.description ?? null,
    coverUrl: cover.coverUrl,
    coverId: cover.coverId,
    coverSource: useCloudCover ? incoming.coverSource ?? null : existing.coverSource ?? null,
    coverKind: useCloudCover ? incoming.coverKind ?? 'cover' : existing.coverKind ?? null,
    trackCount: pinned.has('trackCount')
      ? existing.trackCount ?? null
      : meaningfulNumber(incoming.trackCount)
        ? incoming.trackCount
        : existing.trackCount ?? null,
    externalIds: { ...(existing.externalIds ?? {}), ...(incoming.externalIds ?? {}) },
    tracklist: existing.tracklist ?? [],
    tracklistUpdatedAt: existing.tracklistUpdatedAt ?? 0,
    sources: uniqueSources([...(existing.sources ?? []), ...(incoming.sources ?? [])]),
    enrichedAt: Math.max(existing.enrichedAt ?? 0, incoming.enrichedAt ?? 0),
    pinnedFields: pinnedFieldList(existing.pinnedFields, 'album')
  };
}

/**
 * Merge a cloud archive artist profile seed into the local enrichment profile.
 * Archive-hosted artwork wins; local biography and discography are preserved
 * unless they came from a Wikipedia page for a different artist, and pinned
 * fields are never overwritten.
 */
export function mergeCloudArtistProfile(existing: ArtistProfile | undefined, incoming: ArtistProfile): ArtistProfile {
  if (!existing) {
    return mergeArtistProfile(undefined, incoming);
  }
  const pinned = pinnedSet(existing);
  const trusted = trustedArtistExisting(existing, incoming.name);
  const cloudImage = resolveCoverPair(incoming.imageUrl, incoming.coverId);
  const keepExistingImage = pinned.has('imageUrl');
  const useCloudImage = !keepExistingImage && Boolean(cloudImage.coverId);
  const image = keepExistingImage ? trusted.image : useCloudImage ? cloudImage : trusted.image;
  return {
    ...existing,
    mbid: existing.mbid ?? incoming.mbid ?? null,
    name: pinned.has('name') ? existing.name ?? null : existing.name ?? incoming.name ?? null,
    sortName: pinned.has('sortName') ? existing.sortName ?? null : existing.sortName ?? incoming.sortName ?? null,
    disambiguation: pinned.has('disambiguation') ? existing.disambiguation ?? null : existing.disambiguation ?? incoming.disambiguation ?? null,
    bio: pinned.has('bio') ? existing.bio ?? null : longerText(trusted.wikiTrusted ? existing.bio : null, incoming.bio),
    shortBio: pinned.has('shortBio') ? existing.shortBio ?? null : longerText(trusted.wikiTrusted ? existing.shortBio : null, incoming.shortBio),
    imageUrl: image.coverUrl,
    coverId: image.coverId,
    imageSource: useCloudImage ? incoming.imageSource ?? null : existing.imageSource ?? null,
    imageKind: useCloudImage ? incoming.imageKind ?? null : existing.imageKind ?? null,
    genres: pinned.has('genres') ? existing.genres : uniqueStrings([...(existing.genres ?? []), ...(incoming.genres ?? [])], 16),
    tags: pinned.has('tags') ? existing.tags : uniqueStrings([...(existing.tags ?? []), ...(incoming.tags ?? [])], 24),
    country: pinned.has('country') ? existing.country ?? null : existing.country ?? incoming.country ?? null,
    area: pinned.has('area') ? existing.area ?? null : existing.area ?? incoming.area ?? null,
    formedYear: pinned.has('formedYear') ? existing.formedYear ?? null : existing.formedYear ?? incoming.formedYear ?? null,
    disbandedYear: pinned.has('disbandedYear') ? existing.disbandedYear ?? null : existing.disbandedYear ?? incoming.disbandedYear ?? null,
    members: pinned.has('members') ? existing.members : uniqueStrings([...(existing.members ?? []), ...(incoming.members ?? [])], 40),
    aliases: pinned.has('aliases') ? existing.aliases : uniqueStrings([...(existing.aliases ?? []), ...(incoming.aliases ?? [])], 20),
    discography: mergeDiscography(existing.discography ?? [], incoming.discography ?? []),
    sourceUrls: { ...(incoming.sourceUrls ?? {}), ...trusted.sourceUrls },
    sources: uniqueSources([...(existing.sources ?? []), ...(incoming.sources ?? [])]),
    enrichedAt: Math.max(existing.enrichedAt ?? 0, incoming.enrichedAt ?? 0),
    pinnedFields: pinnedFieldList(existing.pinnedFields, 'artist')
  };
}

function sanitizeStringArray(value: unknown, maxItems: number): string[] {
  if (!Array.isArray(value)) return [];
  return uniqueStrings(value.filter((entry): entry is string => typeof entry === 'string'), maxItems);
}

function sanitizeAlbumProfile(raw: unknown, albumId: string): AlbumProfile | null {
  if (!isRecord(raw)) return null;
  const tracklist: AlbumTrackEntry[] = [];
  if (Array.isArray(raw.tracklist)) {
    for (const entry of raw.tracklist.slice(0, 500)) {
      if (!isRecord(entry) || typeof entry.title !== 'string') continue;
      tracklist.push({
        title: entry.title.slice(0, 300),
        artists: sanitizeStringArray(entry.artists, 8),
        durationMs: typeof entry.durationMs === 'number' && entry.durationMs > 0 ? Math.trunc(entry.durationMs) : 0,
        trackNumber: typeof entry.trackNumber === 'number' && entry.trackNumber > 0 ? Math.trunc(entry.trackNumber) : 0,
        discNumber: typeof entry.discNumber === 'number' && entry.discNumber > 0 ? Math.trunc(entry.discNumber) : 1,
        explicit: entry.explicit === true,
        isrc: typeof entry.isrc === 'string' ? entry.isrc.slice(0, 40) : null,
        mbid: typeof entry.mbid === 'string' ? entry.mbid.slice(0, 80) : null,
        providerId: typeof entry.providerId === 'string' ? entry.providerId.slice(0, 100) : null,
        materializedTrackId: typeof entry.materializedTrackId === 'string' ? entry.materializedTrackId : null
      });
    }
  }
  const coverUrl = safeUrl(raw.coverUrl);
  const externalIds: Record<string, string> = {};
  if (isRecord(raw.externalIds)) {
    for (const [key, value] of Object.entries(raw.externalIds)) {
      if (typeof value === 'string' && key.length <= 40) externalIds[key.slice(0, 40)] = value.slice(0, 100);
    }
  }
  const numOrNull = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null;
  return {
    albumId,
    mbid: typeof raw.mbid === 'string' ? raw.mbid.slice(0, 80) : null,
    title: typeof raw.title === 'string' ? raw.title.slice(0, 300) : null,
    artistName: typeof raw.artistName === 'string' ? raw.artistName.slice(0, 200) : null,
    albumType: typeof raw.albumType === 'string' ? raw.albumType.slice(0, 40) : null,
    releaseDate: typeof raw.releaseDate === 'string' ? raw.releaseDate.slice(0, 40) : null,
    year: numOrNull(raw.year),
    genres: sanitizeStringArray(raw.genres, 16),
    tags: sanitizeStringArray(raw.tags, 24),
    label: typeof raw.label === 'string' ? raw.label.slice(0, 200) : null,
    description: typeof raw.description === 'string' ? raw.description.slice(0, 4000) : null,
    coverUrl,
    coverId: typeof raw.coverId === 'string' && /^[a-f0-9]{40}\.[a-z]+$/.test(raw.coverId) ? raw.coverId : enrichmentCoverId(coverUrl),
    coverSource: typeof raw.coverSource === 'string' ? raw.coverSource.slice(0, 60) : null,
    coverKind: typeof raw.coverKind === 'string' ? raw.coverKind.slice(0, 40) : null,
    trackCount: numOrNull(raw.trackCount),
    externalIds,
    tracklist,
    tracklistUpdatedAt: numOrNull(raw.tracklistUpdatedAt) ?? 0,
    sources: sanitizeStringArray(raw.sources, 16),
    enrichedAt: numOrNull(raw.enrichedAt) ?? 0,
    pinnedFields: pinnedFieldList(raw.pinnedFields, 'album')
  };
}

function sanitizeArtistProfile(raw: unknown, artistId: string): ArtistProfile | null {
  if (!isRecord(raw)) return null;
  const imageUrl = safeUrl(raw.imageUrl);
  const discography: DiscographyRelease[] = [];
  if (Array.isArray(raw.discography)) {
    for (const entry of raw.discography.slice(0, 200)) {
      if (!isRecord(entry) || typeof entry.title !== 'string') continue;
      const coverUrl = safeUrl(entry.coverUrl);
      discography.push({
        title: entry.title.slice(0, 300),
        mbid: typeof entry.mbid === 'string' ? entry.mbid.slice(0, 80) : null,
        year: typeof entry.year === 'number' && Number.isFinite(entry.year) ? Math.trunc(entry.year) : null,
        releaseDate: typeof entry.releaseDate === 'string' ? entry.releaseDate.slice(0, 40) : null,
        albumType: typeof entry.albumType === 'string' ? entry.albumType.slice(0, 40) : 'Album',
        coverUrl,
        coverId: typeof entry.coverId === 'string' && /^[a-f0-9]{40}\.[a-z]+$/.test(entry.coverId) ? entry.coverId : enrichmentCoverId(coverUrl),
        trackCount: typeof entry.trackCount === 'number' && Number.isFinite(entry.trackCount) ? Math.trunc(entry.trackCount) : null,
        albumId: typeof entry.albumId === 'string' ? entry.albumId.slice(0, 300) : null
      });
    }
  }
  const sourceUrls: Record<string, string> = {};
  if (isRecord(raw.sourceUrls)) {
    for (const [key, value] of Object.entries(raw.sourceUrls)) {
      const url = safeUrl(value);
      if (url && key.length <= 40) sourceUrls[key.slice(0, 40)] = url;
    }
  }
  const numOrNull = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null;
  return {
    artistId,
    mbid: typeof raw.mbid === 'string' ? raw.mbid.slice(0, 80) : null,
    name: typeof raw.name === 'string' ? raw.name.slice(0, 200) : null,
    sortName: typeof raw.sortName === 'string' ? raw.sortName.slice(0, 200) : null,
    disambiguation: typeof raw.disambiguation === 'string' ? raw.disambiguation.slice(0, 200) : null,
    bio: typeof raw.bio === 'string' ? raw.bio.slice(0, 8000) : null,
    shortBio: typeof raw.shortBio === 'string' ? raw.shortBio.slice(0, 600) : null,
    imageUrl,
    coverId: typeof raw.coverId === 'string' && /^[a-f0-9]{40}\.[a-z]+$/.test(raw.coverId) ? raw.coverId : enrichmentCoverId(imageUrl),
    imageSource: typeof raw.imageSource === 'string' ? raw.imageSource.slice(0, 60) : null,
    imageKind: typeof raw.imageKind === 'string' ? raw.imageKind.slice(0, 40) : null,
    genres: sanitizeStringArray(raw.genres, 16),
    tags: sanitizeStringArray(raw.tags, 24),
    country: typeof raw.country === 'string' ? raw.country.slice(0, 80) : null,
    area: typeof raw.area === 'string' ? raw.area.slice(0, 120) : null,
    formedYear: numOrNull(raw.formedYear),
    disbandedYear: numOrNull(raw.disbandedYear),
    members: sanitizeStringArray(raw.members, 40),
    aliases: sanitizeStringArray(raw.aliases, 20),
    discography,
    sourceUrls,
    sources: sanitizeStringArray(raw.sources, 16),
    enrichedAt: numOrNull(raw.enrichedAt) ?? 0,
    pinnedFields: pinnedFieldList(raw.pinnedFields, 'artist')
  };
}

export function sanitizeEnrichmentState(raw: unknown): EnrichmentState | null {
  if (!isRecord(raw) || raw.version !== 1) return null;
  const albums: Record<string, AlbumProfile> = {};
  if (isRecord(raw.albums)) {
    for (const [albumId, profile] of Object.entries(raw.albums)) {
      const clean = sanitizeAlbumProfile(profile, albumId);
      if (!clean) continue;
      // Re-key profiles whose stored id predates album identity folding
      // (`X - EP` and `X` are the same release) and merge any duplicates.
      const canonicalId =
        clean.artistName && clean.title ? albumIdFor(clean.artistName, clean.title) : albumId;
      const targetId = canonicalId || albumId;
      const target = { ...clean, albumId: targetId };
      const existing = albums[targetId];
      albums[targetId] = existing ? mergeAlbumProfile(existing, target) : target;
    }
  }
  const artists: Record<string, ArtistProfile> = {};
  if (isRecord(raw.artists)) {
    for (const [artistId, profile] of Object.entries(raw.artists)) {
      const clean = sanitizeArtistProfile(profile, artistId);
      if (!clean) continue;
      const canonicalId = clean.name ? artistIdFor(clean.name) : artistId;
      const targetId = canonicalId || artistId;
      const target = { ...clean, artistId: targetId };
      const existing = artists[targetId];
      artists[targetId] = existing ? mergeArtistProfile(existing, target) : target;
    }
  }
  return {
    version: 1,
    albums,
    artists,
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0
  };
}

/** Materialize a remote catalog search hit as a metadata-only library track (deduped by name). */
export function materializeCatalogTrackHit(
  library: LibraryData,
  hit: CatalogTrackHit,
  now: number
): { library: LibraryData; trackId: string } {
  const title = hit.track.title.trim() || 'Unknown Track';
  const primaryArtist = hit.track.artists[0]?.trim() || hit.albumArtist.trim() || 'Unknown Artist';
  const album = hit.albumTitle.trim() || 'Unknown Album';
  const albumArtist = hit.albumArtist.trim() || primaryArtist;
  const normTitle = normalizeText(title);
  const normArtist = normalizeText(primaryArtist);
  const existing = Object.values(library.tracks).find(
    (track) =>
      normalizeText(track.title) === normTitle &&
      normalizeText(track.artist) === normArtist &&
      (!hit.albumTitle || normalizeText(track.album) === normalizeText(album))
  );
  const enrichment: TrackEnrichment = {
    durationMs: hit.track.durationMs > 0 ? hit.track.durationMs : undefined,
    trackNumber: hit.track.trackNumber > 0 ? hit.track.trackNumber : undefined,
    discNumber: hit.track.discNumber > 0 ? hit.track.discNumber : undefined,
    explicit: hit.track.explicit,
    isrc: hit.track.isrc ?? null,
    mbid: hit.track.mbid ?? null,
    year: hit.year ?? null,
    releaseDate: hit.releaseDate ?? null,
    albumType: hit.albumType ?? null,
    coverUrl: hit.albumCoverUrl ?? null,
    coverAlbumKey: hit.albumTitle || hit.albumArtist ? albumIdentityKey(hit.albumArtist, hit.albumTitle) : null,
    coverSource: hit.providerId,
    coverKind: 'cover',
    sources: [hit.providerId],
    confidence: 0.85,
    enrichedAt: now
  };
  if (existing) {
    const updated = applyTrackEnrichment(existing, enrichment, now);
    if (updated === existing) return { library, trackId: existing.id };
    return {
      library: { ...library, tracks: { ...library.tracks, [existing.id]: updated } },
      trackId: existing.id
    };
  }
  const id = `t_${sha1Hex(`catalog-hit:${normalizeText(album)}|${normalizeText(albumArtist)}|${normTitle}|${normArtist}`).slice(0, 16)}`;
  const coverUrl = safeUrl(hit.albumCoverUrl);
  const coverId = enrichmentCoverId(coverUrl);
  const track: Track = {
    id,
    path: '',
    title,
    artist: primaryArtist,
    album,
    albumArtist,
    trackNumber: hit.track.trackNumber > 0 ? hit.track.trackNumber : null,
    discNumber: hit.track.discNumber > 0 ? hit.track.discNumber : null,
    year: hit.year ?? null,
    genre: null,
    durationMs: Math.max(0, Math.trunc(hit.track.durationMs || 0)),
    coverId,
    format: 'Catalog',
    bitrate: null,
    sampleRate: null,
    lyrics: null,
    size: 0,
    mtimeMs: 0,
    addedAt: now,
    updatedAt: now,
    source: 'catalog',
    coverUrl: coverId ? coverUrl : null,
    isrc: hit.track.isrc ?? null,
    mbid: hit.track.mbid ?? null,
    explicit: hit.track.explicit,
    releaseDate: hit.releaseDate ?? null,
    albumType: hit.albumType ?? null,
    enrichedAt: now,
    enrichmentSources: [hit.providerId],
    enrichmentConfidence: 0.85
  };
  return { library: { ...library, tracks: { ...library.tracks, [id]: track } }, trackId: id };
}
