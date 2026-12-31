import type { ArchiveSearchItem } from './archive';
import type { CatalogAlbum, CatalogArtist, CatalogSearchResult, CatalogTrackHit } from './catalog';
import { foldIdentity } from './cloud-identity';
import type { CloudSearchAlbum, CloudSearchArtist, CloudSearchResult, CloudSearchTrack } from './cloud';
import { albumIdentityKey } from './library';
import { editDistanceWithin } from './search';
import type { SearchResults } from './search';
import type { Album, Artist, Playlist, Track } from './types';

/**
 * Pure unified search merger shared across Muify clients.
 * Combines local library hits, Cloud Archive hits, open-catalog hits, and
 * Internet Archive hits into one deduplicated, ranked, artwork-enriched view
 * with zero source/provider labels exposed in display fields.
 */

const GENERIC_ARTISTS = new Set([
  '',
  'unknown',
  'unknown artist',
  'various',
  'various artists',
  'unknown creator',
  'va',
  'none',
  'n/a'
]);

export type UnifiedTrackItem =
  | { origin: 'local'; key: string; score: number; track: Track; coverUrl: string | null }
  | { origin: 'cloud'; key: string; score: number; track: CloudSearchTrack; coverUrl: string | null }
  | { origin: 'catalog'; key: string; score: number; hit: CatalogTrackHit; coverUrl: string | null };

export type UnifiedArtistItem =
  | { origin: 'local'; key: string; score: number; artist: Artist; imageUrl: string | null }
  | { origin: 'cloud'; key: string; score: number; artist: CloudSearchArtist; imageUrl: string | null }
  | { origin: 'catalog'; key: string; score: number; artist: CatalogArtist; imageUrl: string | null };

export type UnifiedAlbumItem =
  | { origin: 'local'; key: string; score: number; album: Album; coverUrl: string | null; year: number | null }
  | { origin: 'cloud'; key: string; score: number; album: CloudSearchAlbum; coverUrl: string | null; year: number | null }
  | { origin: 'catalog'; key: string; score: number; album: CatalogAlbum; coverUrl: string | null; year: number | null }
  | { origin: 'archive'; key: string; score: number; item: ArchiveSearchItem; coverUrl: string | null; year: number | null };

export type UnifiedTopResult =
  | { kind: 'track'; item: UnifiedTrackItem }
  | { kind: 'artist'; item: UnifiedArtistItem }
  | { kind: 'album'; item: UnifiedAlbumItem }
  | { kind: 'playlist'; playlist: Playlist };

export interface UnifiedSearchView {
  query: string;
  top: UnifiedTopResult | null;
  songs: UnifiedTrackItem[];
  artists: UnifiedArtistItem[];
  albums: UnifiedAlbumItem[];
  playlists: Playlist[];
  /** Top artist names from non-archive entities that should be queued with priority. */
  missingArchiveArtists: string[];
}

export interface UnifiedSearchInput {
  query: string;
  local: SearchResults;
  cloud: CloudSearchResult | null;
  catalog: CatalogSearchResult | null;
  archive: ArchiveSearchItem[];
  maxMissingArtists?: number;
}

function isGenericArtist(name: string | null | undefined): boolean {
  const norm = foldIdentity(name ?? '');
  return !norm || GENERIC_ARTISTS.has(norm);
}

function artistKey(name: string | null | undefined): string {
  return foldIdentity(name ?? '');
}

function trackKey(title: string, artist: string): string {
  return `${foldIdentity(title)}|${foldIdentity(artist)}`;
}

function albumKey(title: string, artist: string): string {
  const idKey = albumIdentityKey(artist, title);
  if (idKey) return idKey;
  return `${foldIdentity(title)}|${foldIdentity(artist)}`;
}

function tokensOf(normalized: string): string[] {
  return normalized.split(' ').filter((tok) => tok.length >= 2);
}

/**
 * Higher is better.
 * Exact > prefix > word boundary > all tokens > substring > fuzzy > secondary match.
 */
export function scoreUnifiedQuery(
  rawQuery: string,
  primaryText: string,
  secondaryText = ''
): number {
  const q = foldIdentity(rawQuery);
  if (!q) return 0;
  const p = foldIdentity(primaryText);
  const s = foldIdentity(secondaryText);
  const combined = `${p} ${s}`.trim();
  const tokens = tokensOf(q);

  if (p && p === q) return 120;
  if (p && p.startsWith(q)) return 96 + Math.min(8, Math.round((q.length / p.length) * 8));
  if (p && ` ${p}`.includes(` ${q}`)) return 82;
  if (tokens.length >= 2 && p && tokens.every((tok) => p.includes(tok))) return 74;
  if (tokens.length >= 2 && combined && tokens.every((tok) => combined.includes(tok))) return 68;
  if (p && p.includes(q)) return 62;
  if (s && s === q) return 58;
  if (s && s.startsWith(q)) return 52;
  if (s && ` ${s}`.includes(` ${q}`)) return 44;
  if (s && s.includes(q)) return 36;

  // Typo tolerance against primary text words.
  if (q.length >= 4 && p) {
    const qMax = q.length >= 7 ? 2 : 1;
    if (editDistanceWithin(q, p, qMax) <= qMax) return 48;
    const pWords = p.split(' ').filter((w) => w.length >= 3);
    if (tokens.length > 0 && pWords.length > 0) {
      const allClose = tokens.every((tok) => {
        if (combined.includes(tok)) return true;
        const maxD = tok.length >= 7 ? 2 : tok.length >= 4 ? 1 : 0;
        if (maxD === 0) return false;
        return pWords.some((w) => editDistanceWithin(tok, w, maxD) <= maxD);
      });
      if (allClose) return 38;
    }
  }
  return 10;
}

function trackOriginBonus(item: UnifiedTrackItem): number {
  if (item.origin === 'local') {
    if (item.track.path) return 12;
    if (item.track.cloud?.audioAvailable) return 10;
    return 8;
  }
  if (item.origin === 'cloud') {
    if (item.track.audioAvailable) return 7;
    return item.track.inArchive !== false ? 5 : 2;
  }
  return 1;
}

function artistOriginBonus(item: UnifiedArtistItem): number {
  if (item.origin === 'local') return 9;
  if (item.origin === 'cloud') return item.artist.inArchive !== false ? 6 : 2;
  return 1;
}

function albumOriginBonus(item: UnifiedAlbumItem): number {
  if (item.origin === 'local') return 9;
  if (item.origin === 'cloud') return item.album.inArchive !== false ? 6 : 2;
  if (item.origin === 'catalog') return 2;
  return 1;
}

export function buildUnifiedSearchView(input: UnifiedSearchInput): UnifiedSearchView {
  const query = input.query.trim();
  const maxMissing = input.maxMissingArtists ?? 3;
  if (!query) {
    return { query: '', top: null, songs: [], artists: [], albums: [], playlists: [], missingArchiveArtists: [] };
  }

  const archiveArtistKeys = new Set<string>();
  const missingCandidates: Array<{ name: string; score: number }> = [];
  const seenMissing = new Set<string>();

  const noteMissing = (name: string | null | undefined, score: number) => {
    const clean = String(name ?? '').trim();
    if (isGenericArtist(clean)) return;
    const key = artistKey(clean);
    if (!key || archiveArtistKeys.has(key) || seenMissing.has(key)) return;
    seenMissing.add(key);
    missingCandidates.push({ name: clean, score });
  };

  // Pre-collect known archive artists from cloud response so external hits for
  // an already-archived artist are not mistakenly flagged as missing.
  for (const artist of input.cloud?.artists ?? []) {
    if (artist.inArchive !== false) archiveArtistKeys.add(artistKey(artist.name));
  }
  for (const album of input.cloud?.albums ?? []) {
    if (album.inArchive !== false && !isGenericArtist(album.artistName)) {
      archiveArtistKeys.add(artistKey(album.artistName));
    }
  }

  // ---- Artists -------------------------------------------------------------
  const artistsMap = new Map<string, UnifiedArtistItem>();
  const addOrBackfillArtist = (key: string, candidate: UnifiedArtistItem) => {
    if (!key) return;
    const existing = artistsMap.get(key);
    if (!existing) {
      artistsMap.set(key, candidate);
      return;
    }
    if (!existing.imageUrl && candidate.imageUrl) {
      artistsMap.set(key, { ...existing, imageUrl: candidate.imageUrl });
    }
  };

  for (const artist of input.local.artists) {
    const key = artistKey(artist.name);
    addOrBackfillArtist(key, {
      origin: 'local',
      key: `local-ar-${artist.id}`,
      score: scoreUnifiedQuery(query, artist.name, artist.genre ?? ''),
      artist,
      imageUrl: null
    });
  }
  for (const artist of input.cloud?.artists ?? []) {
    const key = artistKey(artist.name);
    const score = scoreUnifiedQuery(query, artist.name);
    addOrBackfillArtist(key, {
      origin: 'cloud',
      key: `cloud-ar-${artist.id}`,
      score,
      artist,
      imageUrl: artist.imageUrl ?? null
    });
    if (artist.inArchive === false) noteMissing(artist.name, score + 4);
  }
  for (const artist of input.catalog?.artists ?? []) {
    const key = artistKey(artist.name);
    const score = scoreUnifiedQuery(query, artist.name, artist.genres.join(' '));
    addOrBackfillArtist(key, {
      origin: 'catalog',
      key: `cat-ar-${artist.providerId}-${artist.providerItemId ?? artist.name}`,
      score,
      artist,
      imageUrl: artist.imageUrl ?? null
    });
    noteMissing(artist.name, score + 3);
  }

  // ---- Albums --------------------------------------------------------------
  const albumsMap = new Map<string, UnifiedAlbumItem>();
  const albumCoverByTitleArtist = new Map<string, string>();
  const addOrBackfillAlbum = (key: string, candidate: UnifiedAlbumItem, title: string, artistName: string) => {
    if (!key) return;
    if (candidate.coverUrl) {
      const taKey = trackKey(title, artistName);
      if (!albumCoverByTitleArtist.has(taKey)) albumCoverByTitleArtist.set(taKey, candidate.coverUrl);
    }
    const existing = albumsMap.get(key);
    if (!existing) {
      albumsMap.set(key, candidate);
      return;
    }
    const coverUrl = existing.coverUrl ?? candidate.coverUrl;
    const year = existing.year ?? candidate.year;
    if (coverUrl !== existing.coverUrl || year !== existing.year) {
      albumsMap.set(key, { ...existing, coverUrl, year });
    }
  };

  for (const album of input.local.albums) {
    const key = albumKey(album.title, album.artist);
    addOrBackfillAlbum(
      key,
      {
        origin: 'local',
        key: `local-al-${album.id}`,
        score: scoreUnifiedQuery(query, album.title, album.artist),
        album,
        coverUrl: null,
        year: album.year ?? null
      },
      album.title,
      album.artist
    );
  }
  for (const album of input.cloud?.albums ?? []) {
    const key = albumKey(album.title, album.artistName);
    const score = scoreUnifiedQuery(query, album.title, album.artistName);
    addOrBackfillAlbum(
      key,
      {
        origin: 'cloud',
        key: `cloud-al-${album.id}`,
        score,
        album,
        coverUrl: album.coverUrl ?? null,
        year: album.year ?? null
      },
      album.title,
      album.artistName
    );
    if (album.inArchive === false) noteMissing(album.artistName, score + 1);
  }
  for (const album of input.catalog?.albums ?? []) {
    const key = albumKey(album.title, album.artistName);
    const score = scoreUnifiedQuery(query, album.title, album.artistName);
    addOrBackfillAlbum(
      key,
      {
        origin: 'catalog',
        key: `cat-al-${album.providerId}-${album.providerItemId ?? album.title}`,
        score,
        album,
        coverUrl: album.coverUrl ?? null,
        year: album.year ?? null
      },
      album.title,
      album.artistName
    );
    noteMissing(album.artistName, score);
  }
  for (const item of input.archive) {
    const creator = item.creator || 'Unknown Artist';
    const key = albumKey(item.title, creator);
    addOrBackfillAlbum(
      key,
      {
        origin: 'archive',
        key: `ia-al-${item.identifier}`,
        score: scoreUnifiedQuery(query, item.title, creator),
        item,
        coverUrl: item.coverUrl,
        year: item.year
      },
      item.title,
      creator
    );
  }

  // ---- Songs ---------------------------------------------------------------
  const songsMap = new Map<string, UnifiedTrackItem>();
  const addOrBackfillSong = (key: string, candidate: UnifiedTrackItem) => {
    if (!key) return;
    const existing = songsMap.get(key);
    if (!existing) {
      songsMap.set(key, candidate);
      return;
    }
    if (!existing.coverUrl && candidate.coverUrl) {
      songsMap.set(key, { ...existing, coverUrl: candidate.coverUrl });
    }
  };

  for (const track of input.local.songs) {
    const primaryArtist = track.artist || track.albumArtist || '';
    const key = trackKey(track.title, primaryArtist);
    const fallbackCover =
      track.coverUrl ??
      albumCoverByTitleArtist.get(trackKey(track.album, primaryArtist)) ??
      null;
    addOrBackfillSong(key, {
      origin: 'local',
      key: `local-tr-${track.id}`,
      score: scoreUnifiedQuery(query, track.title, `${track.artist} ${track.album}`),
      track,
      coverUrl: fallbackCover
    });
  }
  for (const track of input.cloud?.tracks ?? []) {
    const primaryArtist = track.artists[0] ?? '';
    const key = trackKey(track.title, primaryArtist);
    const coverUrl =
      track.coverUrl ??
      (track.albumTitle ? albumCoverByTitleArtist.get(trackKey(track.albumTitle, primaryArtist)) ?? null : null);
    const score = scoreUnifiedQuery(query, track.title, `${track.artists.join(' ')} ${track.albumTitle}`);
    addOrBackfillSong(key, {
      origin: 'cloud',
      key: `cloud-tr-${track.id}`,
      score,
      track,
      coverUrl
    });
    if (track.inArchive === false) noteMissing(primaryArtist, score - 1);
  }
  for (const hit of input.catalog?.tracks ?? []) {
    const primaryArtist = hit.track.artists[0] ?? hit.albumArtist ?? '';
    const key = trackKey(hit.track.title, primaryArtist);
    const coverUrl =
      hit.albumCoverUrl ??
      (hit.albumTitle ? albumCoverByTitleArtist.get(trackKey(hit.albumTitle, primaryArtist)) ?? null : null);
    const score = scoreUnifiedQuery(query, hit.track.title, `${primaryArtist} ${hit.albumTitle}`);
    addOrBackfillSong(key, {
      origin: 'catalog',
      key: `cat-tr-${hit.providerId}-${hit.track.providerId ?? hit.track.title}`,
      score,
      hit,
      coverUrl
    });
    noteMissing(primaryArtist, score - 2);
  }

  // ---- Rank each section ---------------------------------------------------
  const v2 = Boolean(input.cloud?.schemaVersion && input.cloud.schemaVersion >= 2);
  let songs: UnifiedTrackItem[];
  let artists: UnifiedArtistItem[];
  let albums: UnifiedAlbumItem[];

  if (v2) {
    const orderByCloud = <T extends { origin: string; key: string }>(
      cloudItems: Array<{ key: string; mapKey: string }>,
      fullMap: Map<string, T>
    ): T[] => {
      const out: T[] = [];
      const used = new Set<string>();
      for (const entry of cloudItems) {
        if (!entry.mapKey || used.has(entry.mapKey)) continue;
        const item = fullMap.get(entry.mapKey);
        if (item) {
          out.push(item);
          used.add(entry.mapKey);
        }
      }
      for (const [k, item] of fullMap.entries()) {
        if (!used.has(k)) out.push(item);
      }
      return out;
    };

    songs = orderByCloud(
      (input.cloud?.tracks ?? []).map((t) => ({
        key: t.id,
        mapKey: trackKey(t.title, t.artists[0] ?? '')
      })),
      songsMap
    );
    artists = orderByCloud(
      (input.cloud?.artists ?? []).map((a) => ({
        key: a.id,
        mapKey: artistKey(a.name)
      })),
      artistsMap
    );
    albums = orderByCloud(
      (input.cloud?.albums ?? []).map((a) => ({
        key: a.id,
        mapKey: albumKey(a.title, a.artistName)
      })),
      albumsMap
    );
  } else {
    songs = Array.from(songsMap.values()).sort(
      (a, b) =>
        b.score - a.score ||
        trackOriginBonus(b) - trackOriginBonus(a) ||
        (b.coverUrl ? 1 : 0) - (a.coverUrl ? 1 : 0)
    );
    artists = Array.from(artistsMap.values()).sort(
      (a, b) =>
        b.score - a.score ||
        artistOriginBonus(b) - artistOriginBonus(a) ||
        (b.imageUrl ? 1 : 0) - (a.imageUrl ? 1 : 0)
    );
    albums = Array.from(albumsMap.values()).sort(
      (a, b) =>
        b.score - a.score ||
        albumOriginBonus(b) - albumOriginBonus(a) ||
        (b.coverUrl ? 1 : 0) - (a.coverUrl ? 1 : 0)
    );
  }
  const playlists = input.local.playlists;

  // ---- Top result (Provider v2 authoritative, else local OR remote) --------
  const missingArchiveArtists = missingCandidates
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, maxMissing)
    .map((entry) => entry.name);

  if (v2 && input.cloud?.topResult) {
    const { kind, id } = input.cloud.topResult;
    let providerTop: UnifiedTopResult | null = null;
    if (kind === 'artist') {
      const c = input.cloud.artists.find((a) => a.id === id);
      const item = c ? artistsMap.get(artistKey(c.name)) : artists.find((a) => a.origin === 'cloud' && a.artist.id === id);
      if (item) providerTop = { kind: 'artist', item };
    } else if (kind === 'album') {
      const c = input.cloud.albums.find((a) => a.id === id);
      const item = c ? albumsMap.get(albumKey(c.title, c.artistName)) : albums.find((a) => a.origin === 'cloud' && a.album.id === id);
      if (item) providerTop = { kind: 'album', item };
    } else if (kind === 'track') {
      const c = input.cloud.tracks.find((t) => t.id === id);
      const item = c ? songsMap.get(trackKey(c.title, c.artists[0] ?? '')) : songs.find((t) => t.origin === 'cloud' && t.track.id === id);
      if (item) providerTop = { kind: 'track', item };
    }
    if (providerTop) {
      return { query, top: providerTop, songs, artists, albums, playlists, missingArchiveArtists };
    }
  }

  const topCandidates: Array<{ top: UnifiedTopResult; rank: number; tie: number }> = [];
  if (songs[0]) {
    topCandidates.push({ top: { kind: 'track', item: songs[0] }, rank: songs[0].score + (songs[0].origin === 'local' ? 6 : 0), tie: 4 });
  }
  if (artists[0]) {
    topCandidates.push({ top: { kind: 'artist', item: artists[0] }, rank: artists[0].score + (artists[0].origin === 'local' ? 6 : 0), tie: 3 });
  }
  if (albums[0]) {
    topCandidates.push({ top: { kind: 'album', item: albums[0] }, rank: albums[0].score + (albums[0].origin === 'local' ? 6 : 0), tie: 2 });
  }
  if (playlists[0]) {
    topCandidates.push({
      top: { kind: 'playlist', playlist: playlists[0] },
      rank: scoreUnifiedQuery(query, playlists[0].name, playlists[0].description) + 4,
      tie: 1
    });
  }
  topCandidates.sort((a, b) => b.rank - a.rank || b.tie - a.tie);

  return {
    query,
    top: topCandidates[0]?.top ?? null,
    songs,
    artists,
    albums,
    playlists,
    missingArchiveArtists
  };
}
