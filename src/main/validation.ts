import path from 'node:path';
import type {
  CloudTrackLink,
  DownloadQuality,
  EqualizerPreset,
  LibraryData,
  LibraryFolder,
  PersistedPlaybackState,
  Playlist,
  PlaylistsData,
  QueueEntry,
  RecentItem,
  RepeatMode,
  Settings,
  Track,
  TrackSource
} from '../shared/types';
import { MAX_PLAYLIST_DESCRIPTION, MAX_PLAYLIST_NAME, MAX_PLAYLISTS, MAX_PLAYLIST_TRACKS } from '../shared/playlists';
import { defaultSettings, emptyLibrary, emptyPlaylists } from '../shared/types';
import type { SettingsPatch } from '../shared/api';
import { isAppLanguage } from '../shared/i18n';
import type { AppLanguage } from '../shared/i18n';

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

const TRACK_ID_RE = /^t_[a-f0-9]{16}$/;
const PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const COVER_ID_RE = /^[a-f0-9]{24,64}\.(jpg|jpeg|png|webp|gif)$/;

export function isValidTrackId(value: unknown): value is string {
  return typeof value === 'string' && TRACK_ID_RE.test(value);
}

export function isValidCoverId(value: unknown): value is string {
  return typeof value === 'string' && COVER_ID_RE.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonNegativeInt(value: unknown): number | null {
  const num = finiteNumber(value);
  if (num === null || num < 0) return null;
  return Math.trunc(num);
}

function positiveIntOrNull(value: unknown): number | null {
  const num = finiteNumber(value);
  if (num === null || num <= 0) return null;
  return Math.trunc(num);
}

function stringOr(value: unknown, fallback: string, maxLength = 500): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (trimmed.length === 0) return fallback;
  return trimmed.slice(0, maxLength);
}

/** True when `child` is the same as, or nested inside, `parent`. */
export function isPathInside(child: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  if (rel === '') return true;
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

// ---------------------------------------------------------------------------
// Library
// ---------------------------------------------------------------------------

const TRACK_SOURCES: readonly TrackSource[] = [
  'local',
  'cloud',
  'spotify',
  'telegram',
  'archive',
  'direct',
  'torrent',
  'catalog',
  'import'
];
const SETTING_QUALITIES: readonly DownloadQuality[] = ['normal', 'high', 'very_high'];
const EQUALIZER_PRESETS: readonly EqualizerPreset[] = ['flat', 'bass', 'rock', 'pop', 'vocal', 'electronic'];

function cleanStringList(value: unknown, maxItems: number, maxLength: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const entry of value) {
    const clean = cleanOptionalString(entry, maxLength);
    if (clean && !out.includes(clean)) out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}
const CLOUD_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function cleanOptionalString(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return trimmed.slice(0, maxLength);
}

function safeHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password) return null;
    return trimmed;
  } catch {
    return null;
  }
}

function cleanCloudSha256(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed.length > 128) return null;
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

function cleanCloudContentType(value: unknown): string | null {
  const cleaned = cleanOptionalString(value, 120);
  if (!cleaned) return null;
  const safe = cleaned.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return safe || null;
}

function sanitizeCloudLink(raw: unknown): CloudTrackLink | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.trackId !== 'string' || !CLOUD_ID_RE.test(raw.trackId)) return undefined;
  const idOrNull = (value: unknown): string | null =>
    typeof value === 'string' && CLOUD_ID_RE.test(value) ? value : null;
  let streamPath: string | null = null;
  if (typeof raw.streamPath === 'string') {
    const candidate = raw.streamPath.trim();
    if (candidate.startsWith('/v1/') && candidate.length <= 2048 && !candidate.includes('..')) {
      streamPath = candidate;
    }
  }
  const audioAvailable = raw.audioAvailable === true;
  const audioStatus =
    cleanOptionalString(raw.audioStatus, 40) ?? (audioAvailable ? 'available' : 'none');
  return {
    trackId: raw.trackId,
    artistId: idOrNull(raw.artistId),
    albumId: idOrNull(raw.albumId),
    streamPath,
    audioAvailable,
    audioStatus,
    sha256: cleanCloudSha256(raw.sha256),
    sizeBytes: nonNegativeInt(raw.sizeBytes) ?? 0,
    downloadedAt: positiveIntOrNull(raw.downloadedAt),
    contentType: cleanCloudContentType(raw.contentType),
    provider: cleanOptionalString(raw.provider, 60),
    license: cleanOptionalString(raw.license, 200),
    sourceUrl: safeHttpUrl(raw.sourceUrl),
    updatedAt: nonNegativeInt(raw.updatedAt) ?? 0,
    ...(raw.pinned === true ? { pinned: true } : {})
  };
}

export function sanitizeTrack(raw: unknown): Track | null {
  if (!isRecord(raw)) return null;
  if (!isValidTrackId(raw.id)) return null;
  const source: TrackSource =
    typeof raw.source === 'string' && (TRACK_SOURCES as readonly string[]).includes(raw.source)
      ? (raw.source as TrackSource)
      : 'local';
  let trackPath = '';
  if (source === 'local' || source === 'telegram') {
    if (typeof raw.path !== 'string' || raw.path.length === 0 || raw.path.length > 4096) return null;
    if (!path.isAbsolute(raw.path)) return null;
    trackPath = path.normalize(raw.path);
  } else {
    if (typeof raw.path !== 'string' || raw.path.length > 4096) return null;
    if (raw.path.length > 0) {
      if (!path.isAbsolute(raw.path)) return null;
      trackPath = path.normalize(raw.path);
    }
  }
  const now = Date.now();
  const coverId = isValidCoverId(raw.coverId) ? raw.coverId : null;
  const track: Track = {
    id: raw.id,
    path: trackPath,
    title: stringOr(raw.title, 'Unknown Title'),
    artist: stringOr(raw.artist, 'Unknown Artist'),
    album: stringOr(raw.album, 'Unknown Album'),
    albumArtist: stringOr(raw.albumArtist, 'Unknown Artist'),
    trackNumber: positiveIntOrNull(raw.trackNumber),
    discNumber: positiveIntOrNull(raw.discNumber),
    year: positiveIntOrNull(raw.year),
    genre: typeof raw.genre === 'string' && raw.genre.trim().length > 0 ? raw.genre.trim().slice(0, 200) : null,
    durationMs: nonNegativeInt(raw.durationMs) ?? 0,
    coverId,
    format: stringOr(raw.format, 'Audio', 60),
    bitrate: positiveIntOrNull(raw.bitrate),
    sampleRate: positiveIntOrNull(raw.sampleRate),
    lyrics: typeof raw.lyrics === 'string' && raw.lyrics.length > 0 ? raw.lyrics.slice(0, 200000) : null,
    size: nonNegativeInt(raw.size) ?? 0,
    mtimeMs: finiteNumber(raw.mtimeMs) ?? 0,
    addedAt: finiteNumber(raw.addedAt) ?? now,
    updatedAt: finiteNumber(raw.updatedAt) ?? now
  };
  if (source !== 'local') track.source = source;
  const cloud = sanitizeCloudLink(raw.cloud);
  if (cloud) track.cloud = cloud;
  if ('coverUrl' in raw) track.coverUrl = safeHttpUrl(raw.coverUrl);
  if ('coverAlbumKey' in raw) track.coverAlbumKey = cleanOptionalString(raw.coverAlbumKey, 300);
  if ('coverSource' in raw) track.coverSource = cleanOptionalString(raw.coverSource, 60);
  if ('coverKind' in raw) track.coverKind = cleanOptionalString(raw.coverKind, 40);
  if (typeof raw.coverPinned === 'boolean') track.coverPinned = raw.coverPinned;
  if ('isrc' in raw) track.isrc = cleanOptionalString(raw.isrc, 40);
  if (typeof raw.explicit === 'boolean') track.explicit = raw.explicit;
  if ('spotifyUri' in raw) track.spotifyUri = cleanOptionalString(raw.spotifyUri, 300);
  if ('spotifyId' in raw) track.spotifyId = cleanOptionalString(raw.spotifyId, 128);
  if ('sourceUrl' in raw) track.sourceUrl = safeHttpUrl(raw.sourceUrl);
  if ('attribution' in raw) track.attribution = cleanOptionalString(raw.attribution, 600);
  if ('mbid' in raw) track.mbid = cleanOptionalString(raw.mbid, 80);
  if ('genres' in raw) track.genres = cleanStringList(raw.genres, 12, 80);
  if ('tags' in raw) track.tags = cleanStringList(raw.tags, 24, 80);
  if ('label' in raw) track.label = cleanOptionalString(raw.label, 200);
  if ('releaseDate' in raw) track.releaseDate = cleanOptionalString(raw.releaseDate, 40);
  if ('albumType' in raw) track.albumType = cleanOptionalString(raw.albumType, 40);
  if (typeof raw.enrichedAt === 'number' && Number.isFinite(raw.enrichedAt) && raw.enrichedAt >= 0) {
    track.enrichedAt = Math.trunc(raw.enrichedAt);
  }
  if ('enrichmentSources' in raw) {
    track.enrichmentSources = cleanStringList(raw.enrichmentSources, 12, 60) ?? [];
  }
  if (
    typeof raw.enrichmentConfidence === 'number' &&
    Number.isFinite(raw.enrichmentConfidence) &&
    raw.enrichmentConfidence >= 0 &&
    raw.enrichmentConfidence <= 1
  ) {
    track.enrichmentConfidence = raw.enrichmentConfidence;
  }
  if ('downloadUrl' in raw) track.downloadUrl = safeHttpUrl(raw.downloadUrl);
  if ('license' in raw) track.license = cleanOptionalString(raw.license, 200);
  if ('previewUrl' in raw) track.previewUrl = safeHttpUrl(raw.previewUrl);
  return track;
}

export function sanitizeLibraryData(raw: unknown): LibraryData | null {
  if (!isRecord(raw)) return null;
  if (raw.version !== 1) return null;
  if (!Array.isArray(raw.folders)) return null;
  if (!isRecord(raw.tracks)) return null;
  const folders: LibraryFolder[] = [];
  const seenFolders = new Set<string>();
  for (const item of raw.folders) {
    if (!isRecord(item) || typeof item.path !== 'string' || !path.isAbsolute(item.path)) continue;
    const folderPath = path.resolve(item.path);
    if (seenFolders.has(folderPath)) continue;
    seenFolders.add(folderPath);
    folders.push({
      path: folderPath,
      addedAt: finiteNumber(item.addedAt) ?? Date.now(),
      lastScanAt: finiteNumber(item.lastScanAt) ?? null
    });
    if (folders.length >= 64) break;
  }
  const tracks: Record<string, Track> = {};
  for (const [key, value] of Object.entries(raw.tracks)) {
    const track = sanitizeTrack(value);
    if (track && track.id === key) tracks[key] = track;
  }
  return {
    version: 1,
    folders,
    tracks,
    lastScanAt: finiteNumber(raw.lastScanAt) ?? null
  };
}

export function loadLibraryData(raw: unknown): LibraryData {
  return sanitizeLibraryData(raw) ?? emptyLibrary();
}

// ---------------------------------------------------------------------------
// Playlists
// ---------------------------------------------------------------------------

/**
 * Strict validation for playlists received over IPC. Throws ValidationError
 * with a human-readable message; returns a clean copy containing only known
 * fields.
 */
export function sanitizePlaylistsForSave(raw: unknown): PlaylistsData {
  if (!isRecord(raw)) throw new ValidationError('Playlists payload must be an object.');
  if (raw.version !== 1) throw new ValidationError('Unsupported playlists version.');
  if (!Array.isArray(raw.likedTrackIds)) throw new ValidationError('likedTrackIds must be an array.');
  if (!Array.isArray(raw.playlists)) throw new ValidationError('playlists must be an array.');
  if (raw.likedTrackIds.length > MAX_PLAYLIST_TRACKS) throw new ValidationError('Too many liked songs.');
  if (raw.playlists.length > MAX_PLAYLISTS) throw new ValidationError('Too many playlists.');
  const likedSeen = new Set<string>();
  const likedTrackIds: string[] = [];
  for (const id of raw.likedTrackIds) {
    if (!isValidTrackId(id)) throw new ValidationError('Invalid track id in liked songs.');
    if (!likedSeen.has(id)) {
      likedSeen.add(id);
      likedTrackIds.push(id);
    }
  }
  const playlistIds = new Set<string>();
  const playlists = raw.playlists.map((entry, index) => {
    if (!isRecord(entry)) throw new ValidationError(`Playlist ${index + 1} is invalid.`);
    if (typeof entry.id !== 'string' || !PLAYLIST_ID_RE.test(entry.id)) {
      throw new ValidationError(`Playlist ${index + 1} has an invalid id.`);
    }
    if (playlistIds.has(entry.id)) throw new ValidationError('Duplicate playlist id.');
    playlistIds.add(entry.id);
    if (typeof entry.name !== 'string') throw new ValidationError('Playlist name must be a string.');
    const name = entry.name.replace(/\s+/g, ' ').trim();
    if (name.length === 0 || name.length > MAX_PLAYLIST_NAME) throw new ValidationError('Invalid playlist name.');
    if (typeof entry.description !== 'string') throw new ValidationError('Playlist description must be a string.');
    const description = entry.description.trim();
    if (description.length > MAX_PLAYLIST_DESCRIPTION) throw new ValidationError('Playlist description is too long.');
    if (!Array.isArray(entry.trackIds) || entry.trackIds.length > MAX_PLAYLIST_TRACKS) {
      throw new ValidationError('Invalid playlist track list.');
    }
    const seen = new Set<string>();
    const trackIds: string[] = [];
    for (const trackId of entry.trackIds) {
      if (!isValidTrackId(trackId)) throw new ValidationError('Invalid track id in playlist.');
      if (!seen.has(trackId)) {
        seen.add(trackId);
        trackIds.push(trackId);
      }
    }
    const now = Date.now();
    const createdAt = finiteNumber(entry.createdAt) ?? now;
    const updatedAt = finiteNumber(entry.updatedAt) ?? createdAt;
    const playlist: Playlist = { id: entry.id, name, description, trackIds, createdAt, updatedAt };
    if (entry.pinned === true) playlist.pinned = true;
    if (entry.system === true) playlist.system = true;
    return playlist;
  });
  return {
    version: 1,
    likedTrackIds,
    likedUpdatedAt: finiteNumber(raw.likedUpdatedAt) ?? 0,
    playlists
  };
}

export function loadPlaylistsData(raw: unknown): PlaylistsData {
  try {
    return sanitizePlaylistsForSave(raw);
  } catch {
    return emptyPlaylists();
  }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export function sanitizeSettingsForLoad(raw: unknown): Settings | null {
  if (!isRecord(raw) || raw.version !== 1) return null;
  if (typeof raw.autoCheckUpdates !== 'boolean') return null;
  const defaults = defaultSettings();
  const lastCheck =
    raw.lastUpdateCheckAt === null || raw.lastUpdateCheckAt === undefined
      ? null
      : finiteNumber(raw.lastUpdateCheckAt);
  const quality = SETTING_QUALITIES.includes(raw.downloadQuality as DownloadQuality)
    ? (raw.downloadQuality as DownloadQuality)
    : defaults.downloadQuality;
  const preset = EQUALIZER_PRESETS.includes(raw.equalizerPreset as EqualizerPreset)
    ? (raw.equalizerPreset as EqualizerPreset)
    : defaults.equalizerPreset;
  const speed =
    typeof raw.playbackSpeed === 'number' && Number.isFinite(raw.playbackSpeed)
      ? Math.max(0.5, Math.min(2, raw.playbackSpeed))
      : defaults.playbackSpeed;
  // Older settings.json files have no language field: migrate them to Persian.
  const language: AppLanguage = isAppLanguage(raw.language) ? raw.language : defaults.language;
  return {
    version: 1,
    language,
    autoCheckUpdates: raw.autoCheckUpdates,
    lastUpdateCheckAt: lastCheck,
    downloadQuality: quality,
    includeRestrictedLicenses:
      typeof raw.includeRestrictedLicenses === 'boolean' ? raw.includeRestrictedLicenses : defaults.includeRestrictedLicenses,
    autoEnrichOnImport: typeof raw.autoEnrichOnImport === 'boolean' ? raw.autoEnrichOnImport : defaults.autoEnrichOnImport,
    torrentsEnabled: typeof raw.torrentsEnabled === 'boolean' ? raw.torrentsEnabled : defaults.torrentsEnabled,
    losslessAudio: typeof raw.losslessAudio === 'boolean' ? raw.losslessAudio : defaults.losslessAudio,
    normalizeVolume: typeof raw.normalizeVolume === 'boolean' ? raw.normalizeVolume : defaults.normalizeVolume,
    equalizerPreset: preset,
    playbackSpeed: speed,
    autoWatchFolders: typeof raw.autoWatchFolders === 'boolean' ? raw.autoWatchFolders : defaults.autoWatchFolders
  };
}

export function loadSettingsData(raw: unknown): Settings {
  return sanitizeSettingsForLoad(raw) ?? defaultSettings();
}

export function sanitizeSettingsPatch(raw: unknown): SettingsPatch {
  if (!isRecord(raw)) {
    throw new ValidationError('autoCheckUpdates must be a boolean.');
  }
  const patch: SettingsPatch = {};
  let count = 0;
  if (raw.language !== undefined) {
    if (!isAppLanguage(raw.language)) throw new ValidationError('language must be fa or en.');
    patch.language = raw.language;
    count += 1;
  }
  if (raw.autoCheckUpdates !== undefined) {
    if (typeof raw.autoCheckUpdates !== 'boolean') throw new ValidationError('autoCheckUpdates must be a boolean.');
    patch.autoCheckUpdates = raw.autoCheckUpdates;
    count += 1;
  }
  if (raw.downloadQuality !== undefined) {
    if (!SETTING_QUALITIES.includes(raw.downloadQuality as DownloadQuality)) {
      throw new ValidationError('download quality must be normal, high or very_high.');
    }
    patch.downloadQuality = raw.downloadQuality as DownloadQuality;
    count += 1;
  }
  for (const key of [
    'includeRestrictedLicenses',
    'autoEnrichOnImport',
    'torrentsEnabled',
    'losslessAudio',
    'normalizeVolume',
    'autoWatchFolders'
  ] as const) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== 'boolean') throw new ValidationError(`${key} must be a boolean.`);
    patch[key] = raw[key] as boolean;
    count += 1;
  }
  if (raw.playbackSpeed !== undefined) {
    if (
      typeof raw.playbackSpeed !== 'number' ||
      !Number.isFinite(raw.playbackSpeed) ||
      raw.playbackSpeed < 0.5 ||
      raw.playbackSpeed > 2
    ) {
      throw new ValidationError('playbackSpeed must be between 0.5 and 2.');
    }
    patch.playbackSpeed = raw.playbackSpeed;
    count += 1;
  }
  if (raw.equalizerPreset !== undefined) {
    if (!EQUALIZER_PRESETS.includes(raw.equalizerPreset as EqualizerPreset)) {
      throw new ValidationError('equalizerPreset is not a supported equalizer preset.');
    }
    patch.equalizerPreset = raw.equalizerPreset as EqualizerPreset;
    count += 1;
  }
  if (count === 0) throw new ValidationError('No setting to update was provided.');
  return patch;
}

/**
 * Applies a validated partial patch on top of the current persisted settings.
 * Every field not present in the patch is preserved verbatim.
 */
export function applySettingsPatch(current: Settings, patch: SettingsPatch): Settings {
  const next: Settings = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) {
      (next as unknown as Record<string, unknown>)[key] = value;
    }
  }
  return next;
}

// ---------------------------------------------------------------------------
// Playback state
// ---------------------------------------------------------------------------

const REPEAT_MODES: RepeatMode[] = ['off', 'all', 'one'];
const RECENT_TYPES = new Set(['album', 'artist', 'playlist', 'liked', 'mix']);

export function sanitizePlaybackState(raw: unknown): PersistedPlaybackState | null {
  if (!isRecord(raw)) return null;
  if (raw.version !== 1) return null;
  if (!Array.isArray(raw.queue) || raw.queue.length > 100000) return null;
  const queue: QueueEntry[] = [];
  const uids = new Set<string>();
  for (const item of raw.queue) {
    if (!isRecord(item)) return null;
    if (typeof item.uid !== 'string' || item.uid.length === 0 || item.uid.length > 128) return null;
    if (!isValidTrackId(item.trackId)) return null;
    if (uids.has(item.uid)) return null;
    uids.add(item.uid);
    queue.push({ uid: item.uid, trackId: item.trackId });
  }
  let currentIndex = finiteNumber(raw.currentIndex);
  if (currentIndex === null || !Number.isInteger(currentIndex)) return null;
  if (queue.length === 0) {
    if (currentIndex !== -1) return null;
  } else if (currentIndex < -1 || currentIndex >= queue.length) {
    return null;
  }
  if (typeof raw.shuffle !== 'boolean') return null;
  if (typeof raw.repeat !== 'string' || !REPEAT_MODES.includes(raw.repeat as RepeatMode)) return null;
  const volume = finiteNumber(raw.volume);
  if (volume === null) return null;
  if (typeof raw.muted !== 'boolean') return null;
  const positionMs = nonNegativeInt(raw.positionMs);
  if (positionMs === null) return null;
  const recentlyPlayed: RecentItem[] = [];
  if (Array.isArray(raw.recentlyPlayed)) {
    for (const entry of raw.recentlyPlayed.slice(0, 20)) {
      if (!isRecord(entry)) continue;
      if (typeof entry.type !== 'string' || !RECENT_TYPES.has(entry.type)) continue;
      if (typeof entry.id !== 'string' || entry.id.length === 0 || entry.id.length > 200) continue;
      const playedAt = finiteNumber(entry.playedAt);
      if (playedAt === null) continue;
      recentlyPlayed.push({ type: entry.type as RecentItem['type'], id: entry.id, playedAt });
    }
  }
  return {
    version: 1,
    queue,
    currentIndex,
    shuffle: raw.shuffle,
    repeat: raw.repeat as RepeatMode,
    volume: Math.max(0, Math.min(1, volume)),
    muted: raw.muted,
    positionMs: Math.min(positionMs, 24 * 60 * 60 * 1000),
    recentlyPlayed
  };
}

// ---------------------------------------------------------------------------
// External URLs
// ---------------------------------------------------------------------------

/**
 * shell.openExternal allowlist: only HTTPS pages under github.com/muify/linux
 * (the project's own repository, releases and issue tracker).
 */
export function isAllowedExternalUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== '443') return false;
  if (url.hostname.toLowerCase() !== 'github.com') return false;
  const pathname = url.pathname.toLowerCase().replace(/\/+$/, '');
  return pathname === '/muify/linux' || pathname.startsWith('/muify/linux/');
}

const WEB_SOURCE_HOSTS = [
  'archive.org',
  'wikipedia.org',
  'wikimedia.org',
  'creativecommons.org',
  'musicbrainz.org',
  'coverartarchive.org',
  'deezer.com',
  'music.apple.com',
  'itunes.apple.com',
  'lrclib.net',
  'thepiratebay.org',
  'knaben.org',
  'torrents-csv.com',
  'bt4gprx.com',
  'bt4g.com',
  't.me',
  'telegram.org',
  'github.com'
];

/** Allowlist for opening https source/licence/artist pages in the system browser. */
export function isAllowedWebUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== '443') return false;
  const host = url.hostname.toLowerCase();
  if (host === 'github.com') return isAllowedExternalUrl(raw);
  return WEB_SOURCE_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}
