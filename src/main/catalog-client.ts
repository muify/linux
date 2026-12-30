import { albumIdentityKey, normalizeText } from '../shared/library';
import { parseLrc } from '../shared/lyrics';
import type {
  CatalogAlbum,
  CatalogArtist,
  CatalogSearchResult,
  CatalogTrack,
  CatalogTrackHit,
  LyricsResult,
  TrackEnrichment
} from '../shared/catalog';
import { mergeArtistProfile } from '../shared/enrichment';
import type { ArtistProfile, DiscographyRelease } from '../shared/enrichment';

/** Keyless open-catalog clients: iTunes Search, Deezer, MusicBrainz, Wikipedia and LRCLIB. */

export interface OpenCatalogOptions {
  fetchImpl?: typeof fetch;
  musicBrainzMinIntervalMs?: number;
  requestTimeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const USER_AGENT = 'Muify/1.0 (https://github.com/muify/linux)';
const DEFAULT_TIMEOUT_MS = 8000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function num(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function firstYear(value: unknown): number | null {
  const text = str(value);
  const match = /\b(1[5-9]\d{2}|20\d{2}|21\d{2})\b/.exec(text);
  return match ? Number(match[1]) : null;
}

function keyText(value: string): string {
  return normalizeText(value).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Drop an ISO time-of-day component from provider dates (`2022-02-22T08:00:00Z`). */
function dateOnly(value: unknown): string | null {
  const text = str(value);
  if (!text) return null;
  const match = /^(\d{4}-\d{2}-\d{2})(?:[T\s].*)?$/.exec(text);
  return match ? match[1] : text;
}

function stripWikipediaDisambiguation(title: string): string {
  return title.replace(/\s*\([^)]*\)\s*$/, '').trim();
}

/** Pick a Wikipedia search hit whose page title is the artist itself (not an unrelated band). */
function pickWikipediaArtistTitle(name: string, results: unknown): string {
  if (!Array.isArray(results)) return '';
  const wanted = keyText(stripWikipediaDisambiguation(name));
  if (!wanted) return '';
  for (const entry of results) {
    if (!isRecord(entry)) continue;
    const candidate = str(entry.title);
    if (!candidate) continue;
    if (keyText(stripWikipediaDisambiguation(candidate)) === wanted) return candidate;
  }
  return '';
}

function compact(value: string): string {
  return keyText(value).replace(/\s+/g, '');
}

function upgradeITunesArtwork(url: unknown): string | null {
  const raw = str(url);
  if (!raw) return null;
  const upgraded = raw.replace(/\/\d+x\d+(?:bb)?\.(jpg|jpeg|png|webp)/i, '/600x600bb.$1');
  return upgraded.startsWith('https://') ? upgraded : null;
}

function coverArtArchiveUrl(releaseGroupId: string | null | undefined): string | null {
  if (!releaseGroupId || !/^[A-Za-z0-9_-]{1,80}$/.test(releaseGroupId)) return null;
  return `https://coverartarchive.org/release-group/${encodeURIComponent(releaseGroupId)}/front-500`;
}

function safeSourceUrl(value: unknown): string | null {
  const raw = str(value);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return raw;
  } catch {
    return null;
  }
}

function cleanLabel(value: unknown): string | null {
  const raw = str(value);
  if (!raw) return null;
  const cleaned = raw.replace(/^(?:℗|©|\(p\)|\(c\))\s*(?:\d{4})?\s*/i, '').trim();
  return cleaned || null;
}

function normalizeAlbumType(raw: unknown): string {
  const value = str(raw).toLowerCase();
  if (value.includes('single')) return 'single';
  if (value === 'ep' || value.includes('ep')) return 'ep';
  if (value.includes('compilation')) return 'compilation';
  if (value.includes('live')) return 'live';
  if (value.includes('album')) return 'album';
  return 'album';
}

function titleScore(wantedTitle: string, wantedArtist: string, candidateTitle: string, candidateArtist: string): number {
  const wt = keyText(wantedTitle);
  const ct = keyText(candidateTitle);
  if (!wt || !ct) return 0;
  const wtc = compact(wt);
  const ctc = compact(ct);
  let score = 0;
  if (wtc === ctc) score += 60;
  else if (ctc.includes(wtc) || wtc.includes(ctc)) score += 35;
  else {
    const wantedTokens = new Set(wt.split(' '));
    const candidateTokens = new Set(ct.split(' '));
    let overlap = 0;
    for (const token of wantedTokens) if (candidateTokens.has(token)) overlap += 1;
    const ratio = overlap / Math.max(1, Math.min(wantedTokens.size, candidateTokens.size));
    if (ratio >= 0.6) score += Math.round(ratio * 25);
  }
  const wa = keyText(wantedArtist);
  const ca = keyText(candidateArtist);
  if (wa && ca) {
    if (wa === ca) score += 40;
    else if (wa.includes(ca) || ca.includes(wa)) score += 25;
    else score -= 20;
  }
  return score;
}

function durationScore(wantedMs: number, candidateMs: number): number {
  if (wantedMs <= 0 || candidateMs <= 0) return 0;
  const diff = Math.abs(wantedMs - candidateMs);
  if (diff <= 5000) return 15;
  if (diff <= Math.max(15000, wantedMs * 0.08)) return 8;
  if (diff > Math.max(45000, wantedMs * 0.25)) return -30;
  return 0;
}

function mergeUniqueStrings(target: string[], values: readonly string[], max = 20): void {
  const seen = new Set(target.map((entry) => entry.toLowerCase()));
  for (const value of values) {
    const clean = value.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    target.push(clean);
    if (target.length >= max) break;
  }
}

interface RawITunesItem {
  wrapperType?: unknown;
  collectionType?: unknown;
  artistType?: unknown;
  kind?: unknown;
  trackId?: unknown;
  trackName?: unknown;
  artistName?: unknown;
  collectionName?: unknown;
  collectionId?: unknown;
  artistId?: unknown;
  trackNumber?: unknown;
  discNumber?: unknown;
  trackTimeMillis?: unknown;
  collectionExplicitness?: unknown;
  trackExplicitness?: unknown;
  artworkUrl100?: unknown;
  artworkUrl60?: unknown;
  releaseDate?: unknown;
  primaryGenreName?: unknown;
  isrc?: unknown;
  trackViewUrl?: unknown;
  collectionViewUrl?: unknown;
  artistLinkUrl?: unknown;
  trackCount?: unknown;
  copyright?: unknown;
}

export class OpenCatalogClient {
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly mbMinIntervalMs: number;
  private mbLastAt = 0;
  private mbChain: Promise<unknown> = Promise.resolve();

  constructor(options: OpenCatalogOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.mbMinIntervalMs = options.musicBrainzMinIntervalMs ?? 1100;
  }

  private async fetchJson(url: string): Promise<unknown | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
        signal: controller.signal
      });
      if (!response.ok) return null;
      const text = await response.text();
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        return null;
      }
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private mbJson(url: string): Promise<unknown | null> {
    const run = async (): Promise<unknown | null> => {
      if (this.mbMinIntervalMs > 0) {
        const wait = this.mbLastAt + this.mbMinIntervalMs - this.now();
        if (wait > 0) await this.sleep(wait);
      }
      this.mbLastAt = this.now();
      return this.fetchJson(url);
    };
    const job = this.mbChain.then(run, run);
    this.mbChain = job.then(
      () => null,
      () => null
    );
    return job;
  }

  // ---------------------------------------------------------------------------
  // iTunes
  // ---------------------------------------------------------------------------

  private async itunesSearch(term: string, entity: string, limit = 8): Promise<RawITunesItem[]> {
    const params = new URLSearchParams({ term, entity, limit: String(limit), country: 'US', media: 'music' });
    const data = await this.fetchJson(`https://itunes.apple.com/search?${params.toString()}`);
    if (!isRecord(data) || !Array.isArray(data.results)) return [];
    return data.results.filter(isRecord) as RawITunesItem[];
  }

  private parseITunesAlbum(item: RawITunesItem): CatalogAlbum | null {
    const id = num(item.collectionId);
    const title = str(item.collectionName);
    const artistName = str(item.artistName);
    if (id === null || !title) return null;
    const coverUrl = upgradeITunesArtwork(item.artworkUrl100) ?? upgradeITunesArtwork(item.artworkUrl60);
    const genre = str(item.primaryGenreName);
    return {
      providerId: 'itunes',
      providerItemId: String(id),
      title,
      artistName: artistName || 'Unknown Artist',
      year: firstYear(item.releaseDate),
      releaseDate: dateOnly(item.releaseDate),
      albumType: normalizeAlbumType(item.collectionType ?? 'album'),
      coverUrl,
      trackCount: num(item.trackCount) ?? null,
      label: cleanLabel(item.copyright),
      genres: genre ? [genre] : [],
      tags: [],
      mbid: null,
      sourceUrl: safeSourceUrl(item.collectionViewUrl),
      externalIds: { itunes: String(id) },
      tracks: [],
      sources: ['itunes']
    };
  }

  private parseITunesTrack(item: RawITunesItem): CatalogTrackHit | null {
    const title = str(item.trackName);
    const artistName = str(item.artistName);
    if (!title) return null;
    const albumTitle = str(item.collectionName);
    const collectionId = num(item.collectionId);
    const explicitRaw = str(item.trackExplicitness) || str(item.collectionExplicitness);
    const track: CatalogTrack = {
      title,
      artists: artistName ? [artistName] : [],
      durationMs: Math.max(0, Math.trunc(num(item.trackTimeMillis) ?? 0)),
      trackNumber: num(item.trackNumber) ?? 0,
      discNumber: num(item.discNumber) ?? 1,
      explicit: explicitRaw.toLowerCase() === 'explicit',
      isrc: str(item.isrc) || null,
      mbid: null,
      providerId: num(item.trackId) !== null ? String(num(item.trackId)) : null
    };
    return {
      track,
      albumTitle,
      albumArtist: artistName,
      albumProviderId: collectionId !== null ? String(collectionId) : null,
      albumCoverUrl: upgradeITunesArtwork(item.artworkUrl100),
      year: firstYear(item.releaseDate),
      releaseDate: dateOnly(item.releaseDate),
      albumType: null,
      providerId: 'itunes',
      genres: str(item.primaryGenreName) ? [str(item.primaryGenreName)] : []
    };
  }

  private async itunesAlbumLookup(collectionId: string): Promise<CatalogAlbum | null> {
    const params = new URLSearchParams({ id: collectionId, entity: 'song', limit: '200' });
    const data = await this.fetchJson(`https://itunes.apple.com/lookup?${params.toString()}`);
    if (!isRecord(data) || !Array.isArray(data.results)) return null;
    const items = data.results.filter(isRecord) as RawITunesItem[];
    const collection = items.find((item) => item.wrapperType === 'collection' || num(item.collectionId) === Number(collectionId));
    if (!collection) return null;
    const album = this.parseITunesAlbum(collection);
    if (!album) return null;
    const tracks: CatalogTrack[] = [];
    for (const item of items) {
      if (item === collection) continue;
      const parsed = this.parseITunesTrack(item);
      if (parsed) tracks.push(parsed.track);
    }
    if (tracks.length === 0) return null;
    tracks.sort((a, b) => a.discNumber - b.discNumber || a.trackNumber - b.trackNumber || a.title.localeCompare(b.title));
    return { ...album, tracks, trackCount: album.trackCount ?? tracks.length };
  }

  // ---------------------------------------------------------------------------
  // Deezer
  // ---------------------------------------------------------------------------

  private parseDeezerAlbum(raw: Record<string, unknown>): CatalogAlbum | null {
    const id = num(raw.id);
    const title = str(raw.title);
    if (id === null || !title) return null;
    const artist = isRecord(raw.artist) ? str(raw.artist.name) : '';
    const genresObj = isRecord(raw.genres) && Array.isArray(raw.genres.data) ? raw.genres.data : [];
    const genres = genresObj.map((entry) => (isRecord(entry) ? str(entry.name) : '')).filter(Boolean);
    const coverUrl = safeSourceUrl(raw.cover_xl) ?? safeSourceUrl(raw.cover_big) ?? safeSourceUrl(raw.cover_medium);
    return {
      providerId: 'deezer',
      providerItemId: String(id),
      title,
      artistName: artist || 'Unknown Artist',
      year: firstYear(raw.release_date),
      releaseDate: str(raw.release_date) || null,
      albumType: normalizeAlbumType(raw.record_type ?? raw.type ?? 'album'),
      coverUrl,
      trackCount: num(raw.nb_tracks) ?? null,
      label: str(raw.label) || null,
      genres,
      tags: [],
      mbid: null,
      sourceUrl: safeSourceUrl(raw.link),
      externalIds: { deezer: String(id) },
      tracks: [],
      sources: ['deezer']
    };
  }

  private parseDeezerTrack(raw: Record<string, unknown>): CatalogTrackHit | null {
    const title = str(raw.title);
    if (!title) return null;
    const artistObj = isRecord(raw.artist) ? raw.artist : {};
    const artistName = str(artistObj.name);
    const albumObj = isRecord(raw.album) ? raw.album : {};
    const albumId = num(albumObj.id);
    const track: CatalogTrack = {
      title,
      artists: artistName ? [artistName] : [],
      durationMs: Math.max(0, Math.trunc((num(raw.duration) ?? 0) * 1000)),
      trackNumber: num(raw.track_position) ?? 0,
      discNumber: num(raw.disk_number) ?? 1,
      explicit: raw.explicit_lyrics === true,
      isrc: str(raw.isrc) || null,
      mbid: null,
      providerId: num(raw.id) !== null ? String(num(raw.id)) : null
    };
    return {
      track,
      albumTitle: str(albumObj.title),
      albumArtist: artistName,
      albumProviderId: albumId !== null ? String(albumId) : null,
      albumCoverUrl: safeSourceUrl(albumObj.cover_big) ?? safeSourceUrl(albumObj.cover_xl) ?? safeSourceUrl(albumObj.cover_medium),
      year: null,
      releaseDate: null,
      albumType: null,
      providerId: 'deezer'
    };
  }

  private async deezerAlbumDetail(albumId: string): Promise<CatalogAlbum | null> {
    const data = await this.fetchJson(`https://api.deezer.com/album/${encodeURIComponent(albumId)}`);
    if (!isRecord(data) || data.error) return null;
    const album = this.parseDeezerAlbum(data);
    if (!album) return null;
    const tracksObj = isRecord(data.tracks) ? data.tracks : {};
    const tracksData = Array.isArray(tracksObj.data) ? tracksObj.data : [];
    const tracks: CatalogTrack[] = [];
    for (const entry of tracksData) {
      if (!isRecord(entry)) continue;
      const parsed = this.parseDeezerTrack({ ...entry, album: { id: album.providerItemId, title: album.title } });
      if (parsed) tracks.push(parsed.track);
    }
    if (tracks.length === 0) return null;
    tracks.sort((a, b) => a.discNumber - b.discNumber || a.trackNumber - b.trackNumber || a.title.localeCompare(b.title));
    return { ...album, tracks, trackCount: album.trackCount ?? tracks.length };
  }

  // ---------------------------------------------------------------------------
  // MusicBrainz
  // ---------------------------------------------------------------------------

  private parseMbArtist(raw: Record<string, unknown>): CatalogArtist | null {
    const id = str(raw.id);
    const name = str(raw.name);
    if (!id || !name) return null;
    const genres = [
      ...(Array.isArray(raw.genres) ? raw.genres.map((g) => (isRecord(g) ? str(g.name) : '')) : []),
      ...(Array.isArray(raw.tags) ? raw.tags.map((t) => (isRecord(t) ? str(t.name) : '')) : [])
    ].filter(Boolean);
    return {
      providerId: 'musicbrainz',
      providerItemId: id,
      name,
      imageUrl: null,
      genres: [...new Set(genres)].slice(0, 12),
      sourceUrl: `https://musicbrainz.org/artist/${id}`,
      mbid: id,
      disambiguation: str(raw.disambiguation) || null
    };
  }

  private parseMbReleaseGroup(raw: Record<string, unknown>): CatalogAlbum | null {
    const id = str(raw.id);
    const title = str(raw.title);
    if (!id || !title) return null;
    const credits = Array.isArray(raw['artist-credit']) ? raw['artist-credit'] : [];
    const artistName =
      credits
        .map((credit) => (isRecord(credit) ? str(credit.name) || str(credit.artist?.toString?.()) : ''))
        .filter(Boolean)[0] ?? 'Unknown Artist';
    const secondary = Array.isArray(raw['secondary-types']) ? raw['secondary-types'].map(str).filter(Boolean) : [];
    const primary = str(raw['primary-type']) || 'Album';
    const albumType = normalizeAlbumType(secondary.length > 0 ? secondary[0] : primary);
    const date = str(raw['first-release-date']);
    return {
      providerId: 'musicbrainz',
      providerItemId: id,
      title,
      artistName,
      year: firstYear(date),
      releaseDate: date || null,
      albumType,
      coverUrl: coverArtArchiveUrl(id),
      trackCount: null,
      label: null,
      genres: [],
      tags: [],
      mbid: id,
      sourceUrl: `https://musicbrainz.org/release-group/${id}`,
      externalIds: { musicbrainz: id },
      tracks: [],
      sources: ['musicbrainz']
    };
  }

  private parseMbRecording(raw: Record<string, unknown>): CatalogTrackHit | null {
    const id = str(raw.id);
    const title = str(raw.title);
    if (!id || !title) return null;
    const credits = Array.isArray(raw['artist-credit']) ? raw['artist-credit'] : [];
    const artists = credits
      .map((credit) => (isRecord(credit) ? str(credit.name) : ''))
      .filter(Boolean);
    const releases = Array.isArray(raw.releases) ? raw.releases.filter(isRecord) : [];
    const release = releases[0];
    const track: CatalogTrack = {
      title,
      artists,
      durationMs: Math.max(0, Math.trunc(num(raw.length) ?? 0)),
      trackNumber: 0,
      discNumber: 1,
      explicit: false,
      isrc: null,
      mbid: id,
      providerId: id
    };
    return {
      track,
      albumTitle: release ? str(release.title) : '',
      albumArtist: artists[0] ?? '',
      albumProviderId: null,
      albumCoverUrl: null,
      year: release ? firstYear(release.date) : null,
      releaseDate: release ? str(release.date) || null : null,
      albumType: null,
      providerId: 'musicbrainz'
    };
  }

  // ---------------------------------------------------------------------------
  // Search
  // ---------------------------------------------------------------------------

  async search(rawQuery: string): Promise<CatalogSearchResult> {
    const query = rawQuery.trim();
    if (!query) return { albums: [], artists: [], tracks: [] };
    const encoded = encodeURIComponent(query);
    const [
      itunesAlbums,
      itunesArtists,
      itunesTracks,
      deezerTracks,
      deezerAlbums,
      deezerArtists,
      mbReleaseGroups,
      mbArtists,
      mbRecordings
    ] = await Promise.all([
      this.itunesSearch(query, 'album', 8),
      this.itunesSearch(query, 'musicArtist', 8),
      this.itunesSearch(query, 'song', 8),
      this.fetchJson(`https://api.deezer.com/search?q=${encoded}&limit=8`),
      this.fetchJson(`https://api.deezer.com/search/album?q=${encoded}&limit=8`),
      this.fetchJson(`https://api.deezer.com/search/artist?q=${encoded}&limit=8`),
      this.mbJson(`https://musicbrainz.org/ws/2/release-group?query=${encodeURIComponent(`releasegroup:"${query}"`)}&fmt=json&limit=8`),
      this.mbJson(`https://musicbrainz.org/ws/2/artist?query=${encodeURIComponent(query)}&fmt=json&limit=8`),
      this.mbJson(`https://musicbrainz.org/ws/2/recording?query=${encodeURIComponent(query)}&fmt=json&limit=8`)
    ]);

    const albums = new Map<string, CatalogAlbum>();
    const addAlbum = (album: CatalogAlbum | null): void => {
      if (!album || !album.title) return;
      const key = `${keyText(album.title)}|${keyText(album.artistName)}`;
      const existing = albums.get(key);
      if (!existing) {
        albums.set(key, album);
        return;
      }
      const genres = [...existing.genres];
      mergeUniqueStrings(genres, album.genres);
      const sources = [...existing.sources];
      mergeUniqueStrings(sources, album.sources);
      albums.set(key, {
        ...existing,
        providerItemId: existing.providerItemId ?? album.providerItemId,
        year: existing.year ?? album.year,
        releaseDate: existing.releaseDate ?? album.releaseDate,
        albumType: existing.albumType ?? album.albumType,
        coverUrl: existing.coverUrl ?? album.coverUrl,
        trackCount: existing.trackCount ?? album.trackCount,
        label: existing.label ?? album.label,
        mbid: existing.mbid ?? album.mbid,
        sourceUrl: existing.sourceUrl ?? album.sourceUrl,
        genres,
        externalIds: { ...album.externalIds, ...existing.externalIds },
        sources
      });
    };

    const artists = new Map<string, CatalogArtist>();
    const addArtist = (artist: CatalogArtist | null): void => {
      if (!artist || !artist.name) return;
      const key = keyText(artist.name);
      const existing = artists.get(key);
      if (!existing) {
        artists.set(key, artist);
        return;
      }
      const genres = [...existing.genres];
      mergeUniqueStrings(genres, artist.genres);
      artists.set(key, {
        ...existing,
        providerItemId: existing.providerItemId ?? artist.providerItemId,
        imageUrl: existing.imageUrl ?? artist.imageUrl,
        mbid: existing.mbid ?? artist.mbid,
        sourceUrl: existing.sourceUrl ?? artist.sourceUrl,
        disambiguation: existing.disambiguation ?? artist.disambiguation,
        genres
      });
    };

    const tracks = new Map<string, CatalogTrackHit>();
    const addTrack = (hit: CatalogTrackHit | null): void => {
      if (!hit || !hit.track.title) return;
      const artist = hit.track.artists[0] ?? hit.albumArtist;
      const key = `${keyText(hit.track.title)}|${keyText(artist)}`;
      const existing = tracks.get(key);
      if (!existing) {
        tracks.set(key, hit);
        return;
      }
      tracks.set(key, {
        ...existing,
        track: {
          ...existing.track,
          artists: existing.track.artists.length > 0 ? existing.track.artists : hit.track.artists,
          durationMs: existing.track.durationMs > 0 ? existing.track.durationMs : hit.track.durationMs,
          trackNumber: existing.track.trackNumber || hit.track.trackNumber,
          discNumber: existing.track.discNumber || hit.track.discNumber,
          explicit: existing.track.explicit || hit.track.explicit,
          isrc: existing.track.isrc ?? hit.track.isrc,
          mbid: existing.track.mbid ?? hit.track.mbid
        },
        albumTitle: existing.albumTitle || hit.albumTitle,
        albumArtist: existing.albumArtist || hit.albumArtist,
        albumProviderId: existing.albumProviderId ?? hit.albumProviderId,
        albumCoverUrl: existing.albumCoverUrl ?? hit.albumCoverUrl,
        year: existing.year ?? hit.year,
        releaseDate: existing.releaseDate ?? hit.releaseDate,
        albumType: existing.albumType ?? hit.albumType
      });
    };

    for (const item of itunesAlbums) addAlbum(this.parseITunesAlbum(item));
    for (const item of itunesArtists) {
      const id = num(item.artistId);
      const name = str(item.artistName);
      if (id !== null && name) {
        const genre = str(item.primaryGenreName);
        addArtist({
          providerId: 'itunes',
          providerItemId: String(id),
          name,
          imageUrl: null,
          genres: genre ? [genre] : [],
          sourceUrl: safeSourceUrl(item.artistLinkUrl),
          mbid: null,
          disambiguation: null
        });
      }
    }
    for (const item of itunesTracks) addTrack(this.parseITunesTrack(item));

    const deezerData = (raw: unknown): Record<string, unknown>[] =>
      isRecord(raw) && Array.isArray(raw.data) ? raw.data.filter(isRecord) : [];
    for (const item of deezerData(deezerTracks)) addTrack(this.parseDeezerTrack(item));
    for (const item of deezerData(deezerAlbums)) addAlbum(this.parseDeezerAlbum(item));
    for (const item of deezerData(deezerArtists)) {
      const name = str(item.name);
      if (!name) continue;
      addArtist({
        providerId: 'deezer',
        providerItemId: num(item.id) !== null ? String(num(item.id)) : null,
        name,
        imageUrl: safeSourceUrl(item.picture_xl) ?? safeSourceUrl(item.picture_big) ?? safeSourceUrl(item.picture_medium),
        genres: [],
        sourceUrl: safeSourceUrl(item.link),
        mbid: null,
        disambiguation: null
      });
    }

    if (isRecord(mbReleaseGroups) && Array.isArray(mbReleaseGroups['release-groups'])) {
      for (const item of mbReleaseGroups['release-groups']) {
        if (isRecord(item)) addAlbum(this.parseMbReleaseGroup(item));
      }
    }
    if (isRecord(mbArtists) && Array.isArray(mbArtists.artists)) {
      for (const item of mbArtists.artists) {
        if (isRecord(item)) addArtist(this.parseMbArtist(item));
      }
    }
    if (isRecord(mbRecordings) && Array.isArray(mbRecordings.recordings)) {
      for (const item of mbRecordings.recordings) {
        if (isRecord(item)) addTrack(this.parseMbRecording(item));
      }
    }

    return {
      albums: [...albums.values()].slice(0, 8),
      artists: [...artists.values()].slice(0, 8),
      tracks: [...tracks.values()].slice(0, 8)
    };
  }

  // ---------------------------------------------------------------------------
  // Album tracklist
  // ---------------------------------------------------------------------------

  async fetchAlbumTracklist(input: {
    title: string;
    artist: string;
    year?: number | null;
    externalIds?: Record<string, string>;
  }): Promise<CatalogAlbum | null> {
    const title = input.title.trim();
    if (!title) return null;
    const external = input.externalIds ?? {};

    // 1. iTunes
    try {
      let album: CatalogAlbum | null = null;
      let itunesId = external.itunes?.trim() || null;
      if (!itunesId) {
        const term = `${title} ${input.artist}`.trim();
        const candidates = (await this.itunesSearch(term, 'album', 8))
          .map((item) => this.parseITunesAlbum(item))
          .filter((entry): entry is CatalogAlbum => Boolean(entry));
        const best = candidates
          .map((candidate) => ({ candidate, score: titleScore(title, input.artist, candidate.title, candidate.artistName) }))
          .sort((a, b) => b.score - a.score)[0];
        if (best && best.score >= 35) itunesId = best.candidate.providerItemId ?? null;
      }
      if (itunesId) album = await this.itunesAlbumLookup(itunesId);
      if (album && album.tracks.length > 0) return album;
    } catch {
      // fall through
    }

    // 2. Deezer
    try {
      let deezerId = external.deezer?.trim() || null;
      if (!deezerId) {
        const query = encodeURIComponent(`${title} ${input.artist}`.trim());
        const data = await this.fetchJson(`https://api.deezer.com/search/album?q=${query}&limit=8`);
        const candidates = (isRecord(data) && Array.isArray(data.data) ? data.data : [])
          .filter(isRecord)
          .map((item) => this.parseDeezerAlbum(item))
          .filter((entry): entry is CatalogAlbum => Boolean(entry));
        const best = candidates
          .map((candidate) => ({ candidate, score: titleScore(title, input.artist, candidate.title, candidate.artistName) }))
          .sort((a, b) => b.score - a.score)[0];
        if (best && best.score >= 35) deezerId = best.candidate.providerItemId ?? null;
      }
      if (deezerId) {
        const album = await this.deezerAlbumDetail(deezerId);
        if (album && album.tracks.length > 0) return album;
      }
    } catch {
      // fall through
    }

    return null;
  }

  // ---------------------------------------------------------------------------
  // Track / artist enrichment
  // ---------------------------------------------------------------------------

  private pickBestTrack(
    input: { title: string; artist: string; album: string; durationMs: number },
    hits: CatalogTrackHit[]
  ): { hit: CatalogTrackHit; score: number } | null {
    let best: { hit: CatalogTrackHit; score: number } | null = null;
    for (const hit of hits) {
      const artist = hit.track.artists[0] ?? hit.albumArtist;
      let score = titleScore(input.title, input.artist, hit.track.title, artist);
      if (score < 35) continue;
      score += durationScore(input.durationMs, hit.track.durationMs);
      if (input.album && hit.albumTitle && keyText(input.album) === keyText(hit.albumTitle)) score += 8;
      if (!best || score > best.score) best = { hit, score };
    }
    return best;
  }

  async enrichTrack(input: {
    title: string;
    artist: string;
    album: string;
    durationMs: number;
  }): Promise<TrackEnrichment | null> {
    const title = input.title.trim();
    const artist = input.artist.trim();
    if (!title || !artist) return null;
    const query = `${title} ${artist}`.trim();
    const encoded = encodeURIComponent(query);
    const [itunesRaw, deezerRaw, mbRaw] = await Promise.all([
      this.itunesSearch(query, 'song', 6),
      this.fetchJson(`https://api.deezer.com/search?q=${encoded}&limit=6`),
      this.mbJson(
        `https://musicbrainz.org/ws/2/recording?query=${encodeURIComponent(`recording:"${title}" AND artist:"${artist}"`)}&fmt=json&limit=5`
      )
    ]);

    const providers: Array<{ provider: string; hit: CatalogTrackHit; score: number }> = [];
    for (const item of itunesRaw) {
      const hit = this.parseITunesTrack(item);
      if (!hit) continue;
      const picked = this.pickBestTrack(input, [hit]);
      if (picked) providers.push({ provider: 'itunes', hit: picked.hit, score: picked.score });
    }
    if (isRecord(deezerRaw) && Array.isArray(deezerRaw.data)) {
      for (const item of deezerRaw.data) {
        if (!isRecord(item)) continue;
        const hit = this.parseDeezerTrack(item);
        if (!hit) continue;
        const picked = this.pickBestTrack(input, [hit]);
        if (picked) providers.push({ provider: 'deezer', hit: picked.hit, score: picked.score });
      }
    }
    if (isRecord(mbRaw) && Array.isArray(mbRaw.recordings)) {
      for (const item of mbRaw.recordings) {
        if (!isRecord(item)) continue;
        const hit = this.parseMbRecording(item);
        if (!hit) continue;
        const picked = this.pickBestTrack(input, [hit]);
        if (picked) providers.push({ provider: 'musicbrainz', hit: picked.hit, score: picked.score });
      }
    }
    if (providers.length === 0) return null;
    providers.sort((a, b) => b.score - a.score);

    const enrichment: TrackEnrichment = {
      genres: [],
      tags: [],
      sources: [],
      confidence: 0,
      enrichedAt: this.now()
    };
    const mergeHit = (provider: string, hit: CatalogTrackHit): void => {
      const track = hit.track;
      if (track.durationMs > 0 && !enrichment.durationMs) enrichment.durationMs = track.durationMs;
      if (track.trackNumber > 0 && !enrichment.trackNumber) enrichment.trackNumber = track.trackNumber;
      if (track.discNumber > 0 && !enrichment.discNumber) enrichment.discNumber = track.discNumber;
      if (track.isrc && !enrichment.isrc) enrichment.isrc = track.isrc;
      if (track.mbid && !enrichment.mbid) enrichment.mbid = track.mbid;
      if (track.explicit) enrichment.explicit = true;
      if (!enrichment.year && hit.year) enrichment.year = hit.year;
      if (!enrichment.releaseDate && hit.releaseDate) enrichment.releaseDate = hit.releaseDate;
      if (!enrichment.albumType && hit.albumType) enrichment.albumType = hit.albumType;
      if (!enrichment.coverUrl && hit.albumCoverUrl) {
        enrichment.coverUrl = hit.albumCoverUrl;
        enrichment.coverAlbumKey = albumIdentityKey(hit.albumArtist || input.artist, hit.albumTitle || input.album);
        enrichment.coverSource = provider;
        enrichment.coverKind = 'cover';
      }
      if (hit.albumTitle && !enrichment.albumTitle) enrichment.albumTitle = hit.albumTitle;
      if (hit.genres && hit.genres.length > 0) mergeUniqueStrings(enrichment.genres ?? [], hit.genres, 12);
      mergeUniqueStrings(enrichment.sources ?? [], [provider]);
    };

    // Highest-scoring provider first; fill each field from the remaining providers if missing.
    for (const entry of providers) mergeHit(entry.provider, entry.hit);
    const bestScore = providers[0].score;
    enrichment.confidence = Math.max(0.5, Math.min(0.99, bestScore / 120));
    if ((enrichment.genres ?? []).length === 0) delete enrichment.genres;
    if ((enrichment.tags ?? []).length === 0) delete enrichment.tags;
    return enrichment;
  }

  async enrichArtist(input: { artistId?: string; name: string; mbid?: string | null }): Promise<ArtistProfile | null> {
    const name = input.name.trim();
    if (!name) return null;
    const artistId = input.artistId ?? `artist:${encodeURIComponent(name.toLowerCase())}`;
    const now = this.now();
    const parts: ArtistProfile[] = [];

    // Wikipedia
    try {
      const search = await this.fetchJson(
        `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(`intitle:"${name.replace(/"/g, ' ')}"`)}&srlimit=5&format=json`
      );
      const title = isRecord(search) && isRecord(search.query) ? pickWikipediaArtistTitle(name, search.query.search) : '';
      if (title) {
        const summary = await this.fetchJson(
          `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/\s+/g, '_'))}`
        );
        if (isRecord(summary)) {
          const extract = str(summary.extract);
          const description = str(summary.description);
          const original = isRecord(summary.originalimage) ? safeSourceUrl(summary.originalimage.source) : null;
          const thumbnail = isRecord(summary.thumbnail) ? safeSourceUrl(summary.thumbnail.source) : null;
          const page = isRecord(summary.content_urls) && isRecord(summary.content_urls.desktop)
            ? safeSourceUrl(summary.content_urls.desktop.page)
            : null;
          if (extract || page) {
            const shortSource = extract.split(/(?<=[.!?])\s+/)[0] ?? extract;
            parts.push({
              artistId,
              name,
              bio: extract || null,
              shortBio: (shortSource || description).slice(0, 300) || null,
              imageUrl: original ?? thumbnail,
              genres: [],
              tags: [],
              members: [],
              aliases: [],
              discography: [],
              sourceUrls: page ? { wikipedia: page } : {},
              sources: ['wikipedia'],
              enrichedAt: now
            });
          }
        }
      }
    } catch {
      // ignore provider failure
    }

    // MusicBrainz
    try {
      let mbid = input.mbid?.trim() || '';
      let mbArtist: Record<string, unknown> | null = null;
      if (mbid) {
        const lookup = await this.mbJson(
          `https://musicbrainz.org/ws/2/artist/${encodeURIComponent(mbid)}?inc=genres+tags+aliases&fmt=json`
        );
        if (isRecord(lookup)) {
          mbArtist = isRecord(lookup.artists) && Array.isArray(lookup.artists) && isRecord(lookup.artists[0])
            ? lookup.artists[0]
            : lookup;
        }
      } else {
        const search = await this.mbJson(
          `https://musicbrainz.org/ws/2/artist?query=${encodeURIComponent(name)}&fmt=json&limit=5`
        );
        if (isRecord(search) && Array.isArray(search.artists)) {
          const candidates = search.artists.filter(isRecord);
          const matched = candidates.find((candidate) => keyText(str(candidate.name)) === keyText(name));
          mbArtist = matched ?? candidates[0] ?? null;
        }
      }
      if (mbArtist) {
        const id = str(mbArtist.id);
        mbid = id;
        const lifeSpan = isRecord(mbArtist['life-span']) ? mbArtist['life-span'] : {};
        const genres = Array.isArray(mbArtist.genres)
          ? mbArtist.genres.map((g) => (isRecord(g) ? str(g.name) : '')).filter(Boolean)
          : [];
        const tags = Array.isArray(mbArtist.tags)
          ? mbArtist.tags.map((t) => (isRecord(t) ? str(t.name) : '')).filter(Boolean)
          : [];
        const aliases = Array.isArray(mbArtist.aliases)
          ? mbArtist.aliases.map((alias) => (isRecord(alias) ? str(alias.name) : '')).filter(Boolean)
          : [];
        const discography: DiscographyRelease[] = [];
        if (mbid) {
          const groups = await this.mbJson(
            `https://musicbrainz.org/ws/2/release-group?artist=${encodeURIComponent(mbid)}&limit=100&fmt=json`
          );
          const list = isRecord(groups) && Array.isArray(groups['release-groups']) ? groups['release-groups'] : [];
          for (const group of list) {
            if (!isRecord(group)) continue;
            const title = str(group.title);
            const groupId = str(group.id);
            if (!title) continue;
            const secondary = Array.isArray(group['secondary-types'])
              ? group['secondary-types'].map(str).filter(Boolean)
              : [];
            const primary = str(group['primary-type']) || 'Album';
            const date = str(group['first-release-date']);
            discography.push({
              title,
              mbid: groupId || null,
              year: firstYear(date),
              releaseDate: date || null,
              albumType: secondary.length > 0 ? secondary[0] : primary,
              coverUrl: coverArtArchiveUrl(groupId),
              coverId: null,
              trackCount: null,
              albumId: null
            });
          }
        }
        const formedYear = firstYear(lifeSpan.begin);
        const disbandedYear = firstYear(lifeSpan.end);
        const area = isRecord(mbArtist.area) ? str(mbArtist.area.name) : '';
        parts.push({
          artistId,
          mbid: mbid || null,
          name: str(mbArtist.name) || name,
          sortName: str(mbArtist['sort-name']) || null,
          disambiguation: str(mbArtist.disambiguation) || null,
          genres,
          tags,
          country: str(mbArtist.country) || null,
          area: area || null,
          formedYear,
          disbandedYear,
          members: [],
          aliases,
          discography,
          sourceUrls: mbid ? { musicbrainz: `https://musicbrainz.org/artist/${mbid}` } : {},
          sources: ['musicbrainz'],
          enrichedAt: now
        });
      }
    } catch {
      // ignore provider failure
    }

    // Deezer image fallback
    try {
      const data = await this.fetchJson(`https://api.deezer.com/search/artist?q=${encodeURIComponent(name)}&limit=5`);
      const candidates = isRecord(data) && Array.isArray(data.data) ? data.data.filter(isRecord) : [];
      const matched = candidates.find((candidate) => keyText(str(candidate.name)) === keyText(name)) ?? candidates[0];
      if (matched) {
        const imageUrl = safeSourceUrl(matched.picture_xl) ?? safeSourceUrl(matched.picture_big) ?? null;
        parts.push({
          artistId,
          name: str(matched.name) || name,
          imageUrl,
          genres: [],
          tags: [],
          members: [],
          aliases: [],
          discography: [],
          sourceUrls: safeSourceUrl(matched.link) ? { deezer: safeSourceUrl(matched.link)! } : {},
          sources: ['deezer'],
          enrichedAt: now
        });
      }
    } catch {
      // ignore provider failure
    }

    if (parts.length === 0) return null;
    let merged: ArtistProfile | undefined;
    for (const part of parts) merged = mergeArtistProfile(merged, part);
    return merged ?? null;
  }

  // ---------------------------------------------------------------------------
  // Lyrics
  // ---------------------------------------------------------------------------

  async fetchLyrics(input: {
    title: string;
    artist: string;
    album: string;
    durationMs: number;
  }): Promise<LyricsResult | null> {
    const title = input.title.trim();
    const artist = input.artist.trim();
    if (!title || !artist) return null;
    const params = new URLSearchParams({ track_name: title, artist_name: artist });
    if (input.album.trim()) params.set('album_name', input.album.trim());
    if (input.durationMs > 0) params.set('duration', String(Math.round(input.durationMs / 1000)));
    const data = await this.fetchJson(`https://lrclib.net/api/search?${params.toString()}`);
    if (!Array.isArray(data)) return null;
    interface Candidate {
      item: Record<string, unknown>;
      diff: number;
      synced: boolean;
      plain: string;
      instrumental: boolean;
    }
    const candidates: Candidate[] = [];
    for (const entry of data) {
      if (!isRecord(entry)) continue;
      const syncedRaw = str(entry.syncedLyrics);
      const plain = typeof entry.plainLyrics === 'string' ? entry.plainLyrics : '';
      const instrumental = entry.instrumental === true;
      if (!syncedRaw && !plain.trim() && !instrumental) continue;
      const durationMs = (num(entry.duration) ?? 0) * 1000;
      const diff = input.durationMs > 0 && durationMs > 0 ? Math.abs(input.durationMs - durationMs) : 5000;
      candidates.push({ item: entry, diff, synced: syncedRaw.length > 0, plain, instrumental });
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => a.diff - b.diff || Number(b.synced) - Number(a.synced));
    // Prefer a synced candidate within 5 seconds of the requested duration when available.
    const best = candidates.find((candidate) => candidate.synced && candidate.diff <= 5000) ?? candidates[0];
    if (best.instrumental) return { synced: [], plain: '', instrumental: true };
    const synced = best.synced ? parseLrc(str(best.item.syncedLyrics)) : [];
    const plain = best.plain.trim();
    if (synced.length === 0 && !plain) return null;
    return { synced, plain, instrumental: false };
  }
}
