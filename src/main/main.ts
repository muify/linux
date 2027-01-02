import {
  BrowserWindow,
  Menu,
  app,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  protocol,
  safeStorage,
  screen,
  session,
  shell
} from 'electron';
import { spawn } from 'node:child_process';
import { createReadStream, promises as fs, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import type { BootstrapData, MediaKey, TorrentAddOptions, TorrentPickResult } from '../shared/api';
import type { LibraryData, PersistedPlaybackState, PlaylistsData, ScanProgress, Settings, Track } from '../shared/types';
import { defaultSettings, emptyLibrary, emptyPlaylists } from '../shared/types';
import { JsonStore } from './store';
import { LibraryService } from './library';
import { PlaylistService } from './playlists';
import { UpdateManager } from './updates';
import { fetchPublicHttps } from './safe-fetch';
import { isAutomaticUpdateCheckDue } from '../shared/update-core';
import { CloudService } from './cloud-service';
import { CloudPoller } from './cloud-poller';
import { AccountService } from './account-service';
import { StreamCache, STREAM_CACHE_DEFAULT_MAX_BYTES } from './stream-cache';
import { handleCloudAudioRequest } from './cloud-audio-proxy';
import { TelegramService } from './telegram-service';
import { ImportService } from './import-service';
import { ImportManagementService } from './import-management';
import { emptyImportHistory, IMPORT_HISTORY_FILE, sanitizeImportHistory } from '../shared/import-management';
import type { ImportHistoryData } from '../shared/import-management';
import { HistoryService } from './history-service';
import { EnrichmentService } from './enrichment-service';
import { DownloadService } from './download-service';
import { TorrentService } from './torrent-service';
import { OpenCatalogClient } from './catalog-client';
import { InternetArchiveClient } from './archive-client';
import { LyricsService } from './lyrics-service';
import { ensureCanonicalDesktopEntry, migrateLegacyDesktopEntry } from './desktop-entry';
import { defaultHistoryState, sanitizeHistoryState } from '../shared/history';
import type { HistoryState } from '../shared/history';
import { defaultEnrichmentState, sanitizeEnrichmentState } from '../shared/enrichment';
import type { AlbumTracklistResult, EnrichmentProgress, EnrichmentState } from '../shared/enrichment';
import { defaultDownloadState, sanitizeDownloadState } from '../shared/downloads';
import type { DownloadState } from '../shared/downloads';
import { defaultTorrentState, sanitizeTorrentState, inspectTorrentBytes } from '../shared/torrent';
import type { TorrentState } from '../shared/torrent';
import { albumIdFor, artistIdFor, getAlbums, getArtists } from '../shared/library';
import { applyAlbumTracklist, mergeAlbumProfile, materializeCatalogTrackHit } from '../shared/enrichment';
import type { CatalogAlbum, CatalogArtist, CatalogTrackHit } from '../shared/catalog';
import type { LegalSourceMatch } from '../shared/smart-match';
import { coverIdForUrl } from '../shared/covers';
import { DEFAULT_CLOUD_BASE_URL, defaultCloudState, sanitizeCloudState } from '../shared/cloud';
import type { CloudState, CloudStatus } from '../shared/cloud';
import { defaultAccountStore, sanitizeAccountStore, validAccountUsername } from '../shared/account';
import type { AccountStoreData, AccountStatus } from '../shared/account';
import { emptyTelegramState, sanitizeTelegramState } from '../shared/telegram';
import type { TelegramState, TelegramStatus } from '../shared/telegram';
import { sanitizeImportStatus } from '../shared/spotify-import';
import type { ImportStatus } from '../shared/spotify-import';
import {
  ValidationError,
  applySettingsPatch,
  isAllowedExternalUrl,
  isAllowedWebUrl,
  isValidCoverId,
  isValidTrackId,
  loadLibraryData,
  loadPlaylistsData,
  loadSettingsData,
  sanitizePlaybackState,
  sanitizePlaylistsForSave,
  sanitizeSettingsForLoad,
  sanitizeSettingsPatch
} from './validation';

// Ensure the development app uses the same profile folder as the packaged app.
app.setName('Muify');
// The music UI is lightweight; software compositing avoids the Wayland/Vulkan
// initialization path and roughly halves idle renderer/GPU memory on Linux.
app.disableHardwareAcceleration();
// Keep the Wayland app_id / X11 WM_CLASS aligned with the installed .desktop file
// so GNOME can associate windows with the launcher icon and pin it to the dash.
app.setDesktopName('com.muify.linux.desktop');
// Media keys are handled deterministically through globalShortcut with a
// before-input-event fallback, so Chromium's own MPRIS handler is disabled.
app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling');

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'muify',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: true,
      bypassCSP: false
    }
  }
]);

const CHANNELS = {
  bootstrap: 'app:bootstrap',
  addFolders: 'library:add-folders',
  removeFolder: 'library:remove-folder',
  rescan: 'library:rescan',
  libraryUpdated: 'library:updated',
  scanProgress: 'library:scan-progress',
  savePlaylists: 'playlists:save',
  playlistsUpdated: 'playlists:updated',
  saveSettings: 'settings:save',
  savePlaybackState: 'state:save',
  openExternal: 'external:open',
  copyText: 'clipboard:write',
  checkForUpdates: 'updates:check',
  downloadUpdate: 'updates:download',
  installUpdate: 'updates:install',
  updateState: 'updates:state',
  updateProgress: 'updates:progress',
  mediaKey: 'media:key',
  cloudConfigure: 'cloud:configure',
  cloudSetIncludeUnavailableTracks: 'cloud:set-include-unavailable-tracks',
  cloudDisconnect: 'cloud:disconnect',
  cloudSync: 'cloud:sync',
  cloudCancelSync: 'cloud:cancel-sync',
  cloudDownloadTrack: 'cloud:download-track',
  cloudRequestTrack: 'cloud:request-track',
  cloudRequestAlbum: 'cloud:request-album',
  cloudRequestArtist: 'cloud:request-artist',
  cloudStreamCacheStatus: 'cloud:stream-cache-status',
  cloudClearStreamCache: 'cloud:stream-cache-clear',
  cloudSearch: 'cloud:search',
  cloudQueueMetadata: 'cloud:queue-metadata',
  cloudImportArtist: 'cloud:import-artist',
  cloudImportAlbum: 'cloud:import-album',
  cloudImportTrack: 'cloud:import-track',
  cloudState: 'cloud:state',
  accountGetCaptcha: 'account:get-captcha',
  accountRegister: 'account:register',
  accountLogin: 'account:login',
  accountDeviceStart: 'account:device-start',
  accountDeviceCancel: 'account:device-cancel',
  accountOpenDevicePage: 'account:open-device-page',
  accountSignOut: 'account:sign-out',
  accountRefresh: 'account:refresh',
  accountState: 'account:state',
  telegramConnect: 'telegram:connect',
  telegramSetServerUrl: 'telegram:set-server-url',
  telegramSetProxyUrl: 'telegram:set-proxy-url',
  telegramDisconnect: 'telegram:disconnect',
  telegramSync: 'telegram:sync',
  telegramState: 'telegram:state',
  importPick: 'imports:pick',
  importPaths: 'imports:paths',
  importPickSource: 'imports:pick-source',
  importPreviewRemoval: 'imports:preview-removal',
  importApplyRemoval: 'imports:apply-removal',
  importPreviewLegacyCleanup: 'imports:preview-legacy-cleanup',
  importApplyLegacyCleanup: 'imports:apply-legacy-cleanup',
  importPreviewRestore: 'imports:preview-restore',
  importApplyRestore: 'imports:apply-restore',
  importsState: 'imports:state',
  importHistoryState: 'imports:history-state',
  verifyLibraryFiles: 'library:verify-files',
  openWebUrl: 'external:open-web',
  historyRecordPlay: 'history:record-play',
  addRecentSearch: 'history:add-search',
  removeRecentSearch: 'history:remove-search',
  clearRecentSearches: 'history:clear-searches',
  historyState: 'history:state',
  downloadDirectUrl: 'downloads:direct-url',
  smartDownload: 'downloads:smart',
  smartDownloadTracks: 'downloads:smart-many',
  findLegalSources: 'downloads:find-sources',
  downloadArchiveMatch: 'downloads:archive-match',
  enqueueTrackDownload: 'downloads:enqueue-track',
  pauseDownload: 'downloads:pause',
  resumeDownload: 'downloads:resume',
  cancelDownload: 'downloads:cancel',
  retryDownload: 'downloads:retry',
  removeDownload: 'downloads:remove',
  pauseAllDownloads: 'downloads:pause-all',
  resumeAllDownloads: 'downloads:resume-all',
  stopAllDownloads: 'downloads:stop-all',
  retryAllFailedDownloads: 'downloads:retry-all',
  clearFinishedDownloads: 'downloads:clear-finished',
  storageSummary: 'downloads:storage-summary',
  downloadsState: 'downloads:state',
  smartDownloadsState: 'downloads:smart-state',
  searchArchive: 'archive:search',
  getArchiveItem: 'archive:item',
  archiveDownloadRelease: 'archive:download-release',
  archiveDownloadTrack: 'archive:download-track',
  torrentSearch: 'torrent:search',
  torrentPickFile: 'torrent:pick-file',
  torrentInspectPath: 'torrent:inspect-path',
  torrentAddFile: 'torrent:add-file',
  torrentAddMagnet: 'torrent:add-magnet',
  torrentAddUrl: 'torrent:add-url',
  torrentSetSelection: 'torrent:set-selection',
  torrentPause: 'torrent:pause',
  torrentResume: 'torrent:resume',
  torrentCancel: 'torrent:cancel',
  torrentRemove: 'torrent:remove',
  torrentPauseAll: 'torrent:pause-all',
  torrentResumeAll: 'torrent:resume-all',
  torrentStopAll: 'torrent:stop-all',
  torrentClearFinished: 'torrent:clear-finished',
  torrentState: 'torrent:state',
  searchCatalog: 'catalog:search',
  ensureAlbumTracklist: 'enrichment:ensure-album-tracklist',
  enrichArtist: 'enrichment:artist',
  enrichTrack: 'enrichment:track',
  enrichLibraryMissing: 'enrichment:missing',
  cancelEnrichment: 'enrichment:cancel',
  materializeCatalogTrack: 'catalog:materialize-track',
  ensureCatalogAlbum: 'catalog:ensure-album',
  ensureCatalogArtist: 'catalog:ensure-artist',
  fetchLyrics: 'lyrics:fetch',
  enrichAlbum: 'enrichment:album',
  enrichmentPin: 'enrichment:pin',
  enrichmentState: 'enrichment:state',
  enrichmentProgress: 'enrichment:progress'
} as const;

const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const MAX_FOLDER_ARGS = 32;
const CLOUD_AUTO_SYNC_INTERVAL_MS = 10 * 60 * 1000;
const TELEGRAM_AUTO_SYNC_INTERVAL_MS = 5 * 60 * 1000;
const AUTO_SYNC_START_DELAY_MS = 2500;
const MAX_COVER_BYTES = 25 * 1024 * 1024;

function catalogTrackArtistNames(hit: CatalogTrackHit): string[] {
  return [...(hit.track.artists ?? []), hit.albumArtist ?? '']
    .map((name) => String(name ?? '').trim())
    .filter((name) => name.length > 0);
}

function catalogAlbumArtistNames(album: CatalogAlbum): string[] {
  return [
    album.artistName,
    ...(album.tracks ?? []).flatMap((track) => track.artists ?? [])
  ]
    .map((name) => String(name ?? '').trim())
    .filter((name) => name.length > 0);
}

/**
 * Queue discovered artists for the unified cloud archive metadata fill. This
 * only refreshes/creates artist, album, song and artwork metadata; audio
 * downloads stay explicit per song/album request.
 */
async function queueCloudMetadata(names: Iterable<string>): Promise<void> {
  try {
    await cloudService.queueArtistsForMetadata(names);
  } catch {
    // Metadata discovery is best-effort and never blocks the local action.
  }
}

let mainWindow: BrowserWindow | null = null;
let libraryStore: JsonStore<LibraryData>;
let playlistsStore: JsonStore<PlaylistsData>;
let settingsStore: JsonStore<Settings>;
let stateStore: JsonStore<PersistedPlaybackState | null>;
let cloudStore: JsonStore<CloudState>;
let accountStore: JsonStore<AccountStoreData>;
let telegramStore: JsonStore<TelegramState>;
let importStore: JsonStore<ImportStatus>;
let importHistoryStore: JsonStore<ImportHistoryData>;
let libraryService: LibraryService;
let playlistService: PlaylistService;
let updateManager: UpdateManager;
let cloudService: CloudService;
let accountService: AccountService;
let cloudPoller: CloudPoller | null = null;
let cloudForeground = false;
let telegramService: TelegramService;
let importService: ImportService;
let importManagement: ImportManagementService;
let historyStore: JsonStore<HistoryState>;
let enrichmentStore: JsonStore<EnrichmentState>;
let downloadStore: JsonStore<DownloadState>;
let torrentStore: JsonStore<TorrentState>;
let historyService: HistoryService;
let enrichmentService: EnrichmentService;
let downloadService: DownloadService;
let torrentService: TorrentService;
let archiveClient: InternetArchiveClient;
let catalogClient: OpenCatalogClient;
let lyricsService: LyricsService;
let coversDir = '';
let streamCacheReady: Promise<StreamCache | null> = Promise.resolve(null);
let quittingAfterFlush = false;
let startupSyncScheduled = false;
let cloudSyncTimer: NodeJS.Timeout | null = null;
let telegramSyncTimer: NodeJS.Timeout | null = null;
let folderWatchers: FSWatcher[] = [];
let folderWatchTimer: NodeJS.Timeout | null = null;
let historySyncTimer: NodeJS.Timeout | null = null;
let folderPollTimer: NodeJS.Timeout | null = null;
let updateCheckTimer: NodeJS.Timeout | null = null;
const globalMediaKeys: Record<MediaKey, boolean> = { playpause: false, next: false, prev: false, stop: false };

function log(...args: unknown[]): void {
  console.log('[muify]', ...args);
}

function logError(...args: unknown[]): void {
  console.error('[muify]', ...args);
}

function sendToRenderer(channel: string, payload: unknown): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const contents = mainWindow.webContents;
  if (contents.isDestroyed()) return;
  contents.send(channel, payload);
}

// ---------------------------------------------------------------------------
// Custom protocol: muify://audio/<trackId> and muify://cover/<coverId>
// ---------------------------------------------------------------------------

function mimeForAudioPath(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case '.mp3':
      return 'audio/mpeg';
    case '.flac':
      return 'audio/flac';
    case '.m4a':
      return 'audio/mp4';
    case '.ogg':
    case '.oga':
    case '.opus':
      return 'audio/ogg';
    case '.wav':
      return 'audio/wav';
    case '.webm':
      return 'audio/webm';
    default:
      return 'application/octet-stream';
  }
}

function mimeForCover(coverId: string): string {
  switch (path.extname(coverId).toLowerCase()) {
    case '.png':
      return 'image/png';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    default:
      return 'image/jpeg';
  }
}

function notFound(): Response {
  return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
}

const MEDIA_CORS_HEADERS: ReadonlyArray<[string, string]> = [
  ['Access-Control-Allow-Origin', '*'],
  ['Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS'],
  ['Access-Control-Allow-Headers', 'Range'],
  ['Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges, Content-Type']
];

function mediaCorsHeaders(base: HeadersInit = {}): Headers {
  const headers = new Headers(base);
  for (const [name, value] of MEDIA_CORS_HEADERS) headers.set(name, value);
  return headers;
}

function mediaPreflight(): Response {
  return new Response(null, { status: 204, headers: mediaCorsHeaders() });
}

/**
 * Serve a single local file with HTTP Range support (needed for reliable audio
 * seeking). Only files already validated by the caller are ever served.
 */
async function serveFile(request: Request, filePath: string, contentType: string, cacheable: boolean): Promise<Response> {
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    return notFound();
  }
  if (!stat.isFile()) return notFound();
  const size = stat.size;
  const headers = mediaCorsHeaders({
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': cacheable ? 'private, max-age=31536000, immutable' : 'no-store'
  });
  let start = 0;
  let end = size - 1;
  let status = 200;
  const rangeHeader = request.headers.get('range');
  if (rangeHeader && size > 0) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (match && (match[1] !== '' || match[2] !== '')) {
      if (match[1] === '') {
        const suffix = Number(match[2]);
        if (!Number.isFinite(suffix) || suffix <= 0) {
          return new Response(null, { status: 416, headers: mediaCorsHeaders({ 'Content-Range': `bytes */${size}` }) });
        }
        start = Math.max(0, size - suffix);
        end = size - 1;
        status = 206;
      } else {
        start = Number(match[1]);
        end = match[2] === '' ? size - 1 : Math.min(size - 1, Number(match[2]));
        if (!Number.isFinite(start) || !Number.isFinite(end) || start >= size || start > end) {
          return new Response(null, { status: 416, headers: mediaCorsHeaders({ 'Content-Range': `bytes */${size}` }) });
        }
        status = 206;
      }
    }
  }
  if (status === 206) {
    headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
    headers.set('Content-Length', String(end - start + 1));
  } else {
    headers.set('Content-Length', String(size));
  }
  if (request.method === 'HEAD' || size === 0) {
    return new Response(null, { status, headers });
  }
  const nodeStream = createReadStream(filePath, { start, end });
  const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
  return new Response(webStream, { status, headers });
}

let coverIndexLibrary: LibraryData | null = null;
let coverIndexEnrichment: EnrichmentState | null = null;
let coverUrlIndexIds = new Map<string, string>();

function remoteCoverUrlFor(coverId: string): string | null {
  const library = libraryService.getLibrary();
  const enrichment = enrichmentService?.getState() ?? null;
  if (library !== coverIndexLibrary || enrichment !== coverIndexEnrichment) {
    coverIndexLibrary = library;
    coverIndexEnrichment = enrichment;
    coverUrlIndexIds = new Map();
    for (const track of Object.values(library.tracks)) {
      if (!track.coverUrl) continue;
      const remoteId = coverIdForUrl(track.coverUrl);
      if (remoteId && !coverUrlIndexIds.has(remoteId)) coverUrlIndexIds.set(remoteId, track.coverUrl);
    }
    if (enrichment) {
      for (const profile of Object.values(enrichment.albums)) {
        const url = profile.coverUrl;
        if (!url) continue;
        const remoteId = profile.coverId ?? coverIdForUrl(url);
        if (remoteId && !coverUrlIndexIds.has(remoteId)) coverUrlIndexIds.set(remoteId, url);
      }
      for (const profile of Object.values(enrichment.artists)) {
        const url = profile.imageUrl;
        if (!url) continue;
        const remoteId = profile.coverId ?? coverIdForUrl(url);
        if (remoteId && !coverUrlIndexIds.has(remoteId)) coverUrlIndexIds.set(remoteId, url);
      }
    }
  }
  return coverUrlIndexIds.get(coverId) ?? null;
}

async function writeCoverFile(coverPath: string, data: Buffer): Promise<void> {
  const tmp = path.join(
    coversDir,
    `.tmp-remote-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  try {
    await fs.writeFile(tmp, data, { mode: 0o600 });
    await fs.rename(tmp, coverPath);
  } catch (error) {
    try {
      await fs.unlink(tmp);
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

function validCoverHint(rawUrl: string | null, coverId: string): string | null {
  if (!rawUrl || rawUrl.length > 4096) return null;
  return coverIdForUrl(rawUrl) === coverId ? rawUrl : null;
}

const REMOTE_COVER_TIMEOUT_MS = 8_000;
const inflightRemoteCovers = new Map<string, Promise<boolean>>();

async function fetchRemoteCoverToCache(remoteUrl: string, coverPath: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REMOTE_COVER_TIMEOUT_MS);
  try {
    const response = await fetchPublicHttps(remoteUrl, {
      headers: { Accept: 'image/*', 'User-Agent': 'Muify/1.0 (Linux; local music client)' },
      signal: controller.signal
    });
    if (!response.ok) return false;
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (contentType && !contentType.startsWith('image/')) return false;
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > MAX_COVER_BYTES) return false;
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length === 0 || data.length > MAX_COVER_BYTES) return false;
    await writeCoverFile(coverPath, data);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function serveRemoteCover(
  request: Request,
  coverId: string,
  coverPath: string,
  hintedUrl: string | null = null
): Promise<Response> {
  try {
    await fs.access(coverPath);
  } catch {
    const remoteUrl = remoteCoverUrlFor(coverId) ?? validCoverHint(hintedUrl, coverId);
    if (!remoteUrl) return notFound();
    let pending = inflightRemoteCovers.get(coverId);
    if (!pending) {
      pending = fetchRemoteCoverToCache(remoteUrl, coverPath).finally(() => {
        inflightRemoteCovers.delete(coverId);
      });
      inflightRemoteCovers.set(coverId, pending);
    }
    const ok = await pending;
    if (!ok) return notFound();
  }
  return await serveFile(request, coverPath, mimeForCover(coverId), true);
}

async function proxyCloudAudio(request: Request, track: Track): Promise<Response> {
  try {
    const cache = await streamCacheReady.catch(() => null);
    return await handleCloudAudioRequest(request, track, {
      openCloudAudio: (target, options) => cloudService.openCloudAudio(target, options),
      cache,
      log: (message) => log(message)
    });
  } catch (error) {
    logError('cloud audio proxy failed:', error instanceof Error ? error.message : error);
    return notFound();
  }
}

async function handleMuifyProtocol(request: Request): Promise<Response> {
  try {
    if (request.method === 'OPTIONS') return mediaPreflight();
    const url = new URL(request.url);
    const rawId = url.pathname.replace(/^\/+/, '');
    let id: string;
    try {
      id = decodeURIComponent(rawId);
    } catch {
      return notFound();
    }
    if (url.hostname === 'cover') {
      if (!isValidCoverId(id)) return notFound();
      const coverPath = path.join(coversDir, id);
      if (path.dirname(coverPath) !== coversDir) return notFound();
      return await serveRemoteCover(request, id, coverPath, url.searchParams.get('url'));
    }
    if (url.hostname === 'audio') {
      if (!isValidTrackId(id)) return notFound();
      const track = libraryService.getLibrary().tracks[id];
      if (!track) return notFound();
      if (track.path) {
        const local = await serveFile(request, track.path, mimeForAudioPath(track.path), false);
        if (local.status !== 404) return local;
      }
      if (track.cloud?.trackId && track.cloud.audioAvailable) {
        return await proxyCloudAudio(request, track);
      }
      return notFound();
    }
    return notFound();
  } catch {
    return notFound();
  }
}

// ---------------------------------------------------------------------------
// Media keys
// ---------------------------------------------------------------------------

function sendMediaKey(key: MediaKey): void {
  sendToRenderer(CHANNELS.mediaKey, key);
}

function mediaKeyFromElectronKey(key: string): MediaKey | null {
  switch (key) {
    case 'MediaPlayPause':
      return 'playpause';
    case 'MediaNextTrack':
      return 'next';
    case 'MediaPreviousTrack':
      return 'prev';
    case 'MediaStop':
      return 'stop';
    default:
      return null;
  }
}

function registerMediaKeys(): void {
  const shortcuts: Array<[string, MediaKey]> = [
    ['MediaPlayPause', 'playpause'],
    ['MediaNextTrack', 'next'],
    ['MediaPreviousTrack', 'prev'],
    ['MediaStop', 'stop']
  ];
  for (const [accelerator, key] of shortcuts) {
    try {
      globalMediaKeys[key] = globalShortcut.register(accelerator, () => sendMediaKey(key));
    } catch {
      globalMediaKeys[key] = false;
    }
  }
  log('media keys registered:', JSON.stringify(globalMediaKeys));
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

function resolveWindowIcon(): string {
  const iconBase = app.isPackaged ? path.join(process.resourcesPath, 'icons') : path.join(app.getAppPath(), 'build', 'icons');
  return path.join(iconBase, 'muify-icon-512.png');
}

function windowBoundsForDisplay(): { width: number; height: number } {
  try {
    const area = screen.getPrimaryDisplay().workAreaSize;
    return {
      width: Math.max(960, Math.min(1440, area.width)),
      height: Math.max(640, Math.min(900, area.height))
    };
  } catch {
    return { width: 1440, height: 900 };
  }
}

function cloudAppForeground(): boolean {
  return BrowserWindow.getAllWindows().some((win) => !win.isDestroyed() && win.isVisible() && !win.isMinimized());
}

function syncCloudForeground(): void {
  const foreground = cloudAppForeground();
  if (foreground === cloudForeground) return;
  cloudForeground = foreground;
  if (foreground) {
    cloudPoller?.update({ immediate: true, resetSchedule: true });
  } else {
    cloudPoller?.stop();
  }
}

function createWindow(): void {
  const bounds = windowBoundsForDisplay();
  const rendererIndex = path.join(__dirname, '..', 'renderer', 'index.html');
  const allowedUrl = pathToFileURL(rendererIndex).toString();
  const win = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    minWidth: 960,
    minHeight: 640,
    useContentSize: true,
    show: false,
    center: true,
    backgroundColor: '#000000',
    title: 'Muify',
    icon: resolveWindowIcon(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: false,
      devTools: !app.isPackaged,
      navigateOnDragDrop: false,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required'
    }
  });
  mainWindow = win;
  Menu.setApplicationMenu(null);

  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) win.show();
  });

  win.on('show', syncCloudForeground);
  win.on('hide', syncCloudForeground);
  win.on('minimize', syncCloudForeground);
  win.on('restore', syncCloudForeground);

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) void shell.openExternal(url).catch(logError);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== allowedUrl && !url.startsWith(`${allowedUrl}#`)) event.preventDefault();
  });
  win.webContents.on('will-redirect', (event) => event.preventDefault());
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = mediaKeyFromElectronKey(input.key);
    if (key) {
      // If globalShortcut could not claim this key, handle it while focused.
      if (!globalMediaKeys[key]) sendMediaKey(key);
      event.preventDefault();
    }
  });
  win.webContents.on('did-finish-load', () => {
    onRendererReady();
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    logError('renderer process gone:', details.reason, details.exitCode);
  });
  win.webContents.on('did-fail-load', (_event, code, description, url) => {
    logError('renderer failed to load:', code, description, url);
  });
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
    syncCloudForeground();
  });
  syncCloudForeground();
  void win.loadFile(rendererIndex).catch(logError);
}

function runBackgroundSyncs(): void {
  try {
    const cloudStatus = cloudService.status();
    if (cloudStatus.enabled && cloudStatus.hasToken && !cloudStatus.syncing) {
      void cloudService.syncNow().catch((error) => logError('automatic cloud sync failed:', error instanceof Error ? error.message : error));
    }
  } catch (error) {
    logError('automatic cloud sync failed:', error);
  }
  try {
    const telegramStatus = telegramService.status();
    if (telegramStatus.connected && !telegramStatus.syncing) {
      void telegramService.syncNow().catch((error) => logError('automatic Telegram sync failed:', error instanceof Error ? error.message : error));
    }
  } catch (error) {
    logError('automatic Telegram sync failed:', error);
  }
}

function scheduleHistorySync(): void {
  if (historySyncTimer) return;
  historySyncTimer = setTimeout(() => {
    historySyncTimer = null;
    void historyService.syncSystemPlaylists().catch((error) => logError('system playlist sync failed', error));
  }, 350);
  historySyncTimer.unref?.();
}

function scheduleDebouncedScan(): void {
  if (folderWatchTimer) clearTimeout(folderWatchTimer);
  folderWatchTimer = setTimeout(() => {
    folderWatchTimer = null;
    try {
      void libraryService.requestScan().catch((error) => logError('folder watcher scan failed', error));
    } catch (error) {
      logError('folder watcher scan failed', error);
    }
  }, 1200);
  folderWatchTimer.unref?.();
}

function configureFeatureWatchers(): void {
  for (const watcher of folderWatchers.splice(0)) {
    try {
      watcher.close();
    } catch {
      // ignore
    }
  }
  if (folderWatchTimer) {
    clearTimeout(folderWatchTimer);
    folderWatchTimer = null;
  }
  if (folderPollTimer) {
    clearInterval(folderPollTimer);
    folderPollTimer = null;
  }
  if (!settingsStore || !libraryService) return;
  const settings = settingsStore.get();
  const folders = libraryService.getLibrary().folders;
  if (!settings.autoWatchFolders || folders.length === 0) return;
  for (const folder of folders) {
    try {
      const watcher = watch(folder.path, { persistent: false, recursive: true }, () => scheduleDebouncedScan());
      watcher.on('error', () => undefined);
      folderWatchers.push(watcher);
    } catch {
      // Some filesystems do not support recursive watching; polling remains as a backstop.
    }
  }
  folderPollTimer = setInterval(() => {
    try {
      if (settingsStore.get().autoWatchFolders) void libraryService.requestScan().catch(() => undefined);
    } catch {
      // ignore
    }
  }, 15 * 60 * 1000);
  folderPollTimer.unref?.();
}

async function verifyLibraryFiles(): Promise<{ checked: number; missing: number; unreadable: number }> {
  const tracks = Object.values(libraryService.getLibrary().tracks).filter((track) => Boolean(track.path));
  let missing = 0;
  let unreadable = 0;
  for (const track of tracks) {
    try {
      const stat = await fs.stat(track.path);
      if (!stat.isFile() || stat.size <= 0) missing += 1;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') missing += 1;
      else unreadable += 1;
    }
  }
  return { checked: tracks.length, missing, unreadable };
}

function sanitizeTorrentOptions(raw: unknown): TorrentAddOptions {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new ValidationError('Invalid torrent options.');
  const value = raw as Record<string, unknown>;
  const optionalText = (key: string, max: number): string | undefined => {
    if (value[key] === undefined || value[key] === null) return undefined;
    if (typeof value[key] !== 'string') throw new ValidationError(`${key} must be a string.`);
    return (value[key] as string).slice(0, max);
  };
  let selectedIndices: number[] | undefined;
  if (Array.isArray(value.selectedIndices)) {
    selectedIndices = value.selectedIndices
      .filter((entry): entry is number => typeof entry === 'number' && Number.isInteger(entry) && entry >= 0)
      .slice(0, 5000);
  }
  return {
    name: optionalText('name', 300),
    selectedIndices,
    originLabel: optionalText('originLabel', 120),
    licenseLabel: optionalText('licenseLabel', 200) ?? null,
    attribution: optionalText('attribution', 600) ?? null,
    sourcePageUrl: optionalText('sourcePageUrl', 2048) ?? null
  };
}

async function inspectTorrentPath(filePath: string): Promise<TorrentPickResult> {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.length > 4096 || !path.isAbsolute(filePath)) {
    throw new ValidationError('Choose a .torrent file to inspect.');
  }
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    throw new ValidationError("That .torrent file couldn't be read.");
  }
  if (!stat.isFile()) throw new ValidationError('Choose a .torrent file.');
  if (stat.size > 5 * 1024 * 1024) throw new ValidationError('That .torrent file is too large (max 5 MB).');
  const bytes = await fs.readFile(filePath);
  const preview = inspectTorrentBytes(bytes);
  const { defaultTorrentSelection } = await import('../shared/torrent');
  return {
    filePath,
    name: path.basename(filePath),
    preview,
    defaultSelection: defaultTorrentSelection(preview.files)
  };
}

function requireTorrentsEnabled(): void {
  if (!settingsStore.get().torrentsEnabled) {
    throw new ValidationError('Torrents are off. Enable them in Settings → Cloud archive, Telegram & sources first.');
  }
}

function scheduleStartupSyncs(): void {
  if (startupSyncScheduled) return;
  startupSyncScheduled = true;
  const startupTimer = setTimeout(() => {
    runBackgroundSyncs();
  }, AUTO_SYNC_START_DELAY_MS);
  startupTimer.unref?.();
  cloudSyncTimer = setInterval(() => {
    try {
      const status = cloudService.status();
      if (status.enabled && status.hasToken && !status.syncing) {
        void cloudService.syncNow().catch((error) => logError('automatic cloud sync failed:', error instanceof Error ? error.message : error));
      }
    } catch {
      // ignore background timer errors
    }
  }, CLOUD_AUTO_SYNC_INTERVAL_MS);
  cloudSyncTimer.unref?.();
  telegramSyncTimer = setInterval(() => {
    try {
      const status = telegramService.status();
      if (status.connected && !status.syncing) {
        void telegramService
          .syncNow()
          .catch((error) => logError('automatic Telegram sync failed:', error instanceof Error ? error.message : error));
      }
    } catch {
      // ignore background timer errors
    }
  }, TELEGRAM_AUTO_SYNC_INTERVAL_MS);
  telegramSyncTimer.unref?.();
}

function onRendererReady(): void {
  try {
    if (libraryService.getLibrary().folders.length > 0) {
      void libraryService.requestScan().catch((error) => logError('startup scan failed', error));
    }
  } catch (error) {
    logError('startup scan failed', error);
  }
  void runUpdateCheck(false)
    .catch((error) => logError('automatic update check failed', error))
    .finally(() => {
      // Start the periodic timer after the startup check settles so the hourly
      // throttle lines up with the 1 h cadence when the app stays open.
      schedulePeriodicUpdateChecks();
    });
  scheduleStartupSyncs();
}

function schedulePeriodicUpdateChecks(): void {
  if (updateCheckTimer) return;
  updateCheckTimer = setInterval(() => {
    // The hourly throttle and autoCheckUpdates setting are enforced inside runUpdateCheck.
    void runUpdateCheck(false).catch((error) => logError('automatic update check failed', error));
  }, UPDATE_CHECK_INTERVAL_MS);
  updateCheckTimer.unref?.();
}

// ---------------------------------------------------------------------------
// Library helpers
// ---------------------------------------------------------------------------

function scheduleScan(): void {
  void libraryService.requestScan().catch((error) => logError('library scan failed', error));
}

function defaultMusicDialogPath(): string {
  try {
    return app.getPath('music');
  } catch {
    return app.getPath('home');
  }
}

// ---------------------------------------------------------------------------
// Updates
// ---------------------------------------------------------------------------

async function runUpdateCheck(manual: boolean): Promise<ReturnType<UpdateManager['getUiState']>> {
  if (!manual) {
    const current = settingsStore.get();
    if (!isAutomaticUpdateCheckDue(current.autoCheckUpdates, current.lastUpdateCheckAt, Date.now())) {
      return updateManager.getUiState();
    }
  }
  const state = await updateManager.checkLatest();
  if (state.error === null) {
    try {
      const latest = settingsStore.get();
      await settingsStore.save({ ...latest, lastUpdateCheckAt: Date.now() });
    } catch (error) {
      logError('could not persist update check timestamp', error);
    }
  }
  return state;
}

/**
 * Relaunch a freshly replaced AppImage. A tiny detached shell waits for the
 * old process to exit (releasing the single-instance lock) before exec'ing the
 * new AppImage at the same path.
 */
function relaunchFromAppImage(appImagePath: string): void {
  try {
    const child = spawn('/bin/sh', ['-c', 'sleep 0.8; exec "$1"', 'muify-update-relaunch', appImagePath], {
      detached: true,
      stdio: 'ignore',
      env: process.env
    });
    child.unref();
    log('scheduled relaunch from', appImagePath);
  } catch (error) {
    logError('could not relaunch AppImage:', error);
  }
  setTimeout(() => app.quit(), 250);
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

function registerIpc(): void {
  ipcMain.handle(CHANNELS.bootstrap, (): BootstrapData => {
    const playback = stateStore.get();
    return {
      appVersion: app.getVersion(),
      electronVersion: process.versions.electron ?? '',
      chromeVersion: process.versions.chrome ?? '',
      nodeVersion: process.versions.node ?? '',
      platform: process.platform,
      isPackaged: app.isPackaged,
      userDataPath: app.getPath('userData'),
      library: libraryService.getLibrary(),
      playlists: playlistService.get(),
      settings: settingsStore.get(),
      playbackState: playback,
      updateState: updateManager.getUiState(),
      scan: libraryService.getProgress(),
      cloud: cloudService.status(),
      account: accountService.getStatus(),
      telegram: telegramService.status(),
      imports: importService.status(),
      importManagement: importManagement.getState(),
      history: historyService.status(),
      enrichment: enrichmentService.getState(),
      enrichmentProgress: enrichmentService.status(),
      downloads: downloadService.getTasks(),
      smartDownloads: downloadService.smartStates(),
      torrents: torrentService.getTasks()
    };
  });

  ipcMain.handle(CHANNELS.addFolders, async (_event, rawPaths: unknown): Promise<LibraryData> => {
    let paths: string[];
    if (rawPaths === undefined || rawPaths === null) {
      const options: Electron.OpenDialogOptions = {
        title: 'Add a music folder',
        buttonLabel: 'Add folder',
        properties: ['openDirectory', 'multiSelections'],
        defaultPath: defaultMusicDialogPath()
      };
      const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
      if (result.canceled || result.filePaths.length === 0) return libraryService.getLibrary();
      paths = result.filePaths;
    } else {
      if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > MAX_FOLDER_ARGS) {
        throw new ValidationError('Provide between 1 and 32 folder paths.');
      }
      for (const candidate of rawPaths) {
        if (
          typeof candidate !== 'string' ||
          candidate.length === 0 ||
          candidate.length > 4096 ||
          !path.isAbsolute(candidate)
        ) {
          throw new ValidationError('Folder paths must be absolute paths.');
        }
      }
      paths = rawPaths as string[];
    }
    const updated = await libraryService.addFolders(paths);
    configureFeatureWatchers();
    scheduleScan();
    return updated;
  });

  ipcMain.handle(CHANNELS.removeFolder, async (_event, rawPath: unknown): Promise<LibraryData> => {
    if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > 4096) {
      throw new ValidationError('Invalid folder path.');
    }
    const updated = await libraryService.removeFolder(rawPath);
    configureFeatureWatchers();
    scheduleScan();
    return updated;
  });

  ipcMain.handle(CHANNELS.rescan, (): void => {
    scheduleScan();
  });

  ipcMain.handle(CHANNELS.savePlaylists, async (_event, raw: unknown): Promise<PlaylistsData> => {
    return await importManagement.savePlaylistsWithReconcile(() =>
      playlistService.saveFromRenderer(raw, { internal: true })
    );
  });

  ipcMain.handle(CHANNELS.saveSettings, async (_event, raw: unknown): Promise<Settings> => {
    const patch = sanitizeSettingsPatch(raw);
    const current = settingsStore.get();
    const next: Settings = applySettingsPatch(current, patch);
    await settingsStore.save(next);
    if (patch.autoCheckUpdates) {
      void runUpdateCheck(false).catch((error) => logError('automatic update check failed', error));
    }
    if (patch.autoWatchFolders !== undefined || patch.torrentsEnabled !== undefined) {
      void configureFeatureWatchers();
    }
    return next;
  });

  ipcMain.on(CHANNELS.savePlaybackState, (event, raw: unknown) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return;
    const clean = sanitizePlaybackState(raw);
    if (!clean) return;
    void stateStore.save(clean).catch((error) => logError('could not save playback state', error));
  });

  ipcMain.handle(CHANNELS.openExternal, async (_event, raw: unknown): Promise<boolean> => {
    if (!isAllowedExternalUrl(raw)) return false;
    try {
      await shell.openExternal(raw as string);
      return true;
    } catch (error) {
      logError('openExternal failed', error);
      return false;
    }
  });

  ipcMain.handle(CHANNELS.copyText, (_event, raw: unknown): boolean => {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4000) return false;
    clipboard.writeText(raw);
    return true;
  });

  ipcMain.handle(CHANNELS.checkForUpdates, async (_event, manual: unknown) => {
    if (typeof manual !== 'boolean') throw new ValidationError('manual must be a boolean.');
    return await runUpdateCheck(manual);
  });

  ipcMain.handle(CHANNELS.downloadUpdate, async () => {
    return await updateManager.downloadLatest();
  });

  ipcMain.handle(CHANNELS.installUpdate, async () => {
    const state = await updateManager.installDownloaded();
    if (state.install?.action === 'replaced') {
      const appImage = process.env.APPIMAGE;
      if (appImage) relaunchFromAppImage(appImage);
    } else if (state.install?.action === 'revealed') {
      shell.showItemInFolder(state.install.filePath);
    }
    return state;
  });

  ipcMain.handle(CHANNELS.cloudConfigure, async () => {
    const status = await cloudService.configure({ baseUrl: DEFAULT_CLOUD_BASE_URL });
    try {
      const migrated = await accountService.migrateLegacyToken();
      if (migrated) {
        cloudService.notifyAuthChanged();
        void accountService
          .refreshMe()
          .catch((error) => logError('account refresh failed:', error instanceof Error ? error.message : error));
      }
    } catch (error) {
      logError('cloud token migration failed:', error instanceof Error ? error.message : error);
    }
    cloudPoller?.update({ resetSchedule: true });
    void cloudService.syncNow().catch((error) => logError('automatic cloud sync failed:', error instanceof Error ? error.message : error));
    return status;
  });

  // -------------------------------------------------------------------------
  // Account authentication
  // -------------------------------------------------------------------------

  ipcMain.handle(CHANNELS.accountGetCaptcha, async () => {
    return await accountService.getCaptcha();
  });

  ipcMain.handle(CHANNELS.accountRegister, async (_event, raw: unknown) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ValidationError('Invalid account details.');
    }
    const input = raw as Record<string, unknown>;
    if (typeof input.username !== 'string' || !validAccountUsername(input.username)) {
      throw new ValidationError('Username must be 3-32 characters using letters, numbers, or . _ -.');
    }
    if (typeof input.password !== 'string' || input.password.length === 0 || input.password.length > 1024) {
      throw new ValidationError('Enter a password.');
    }
    const optional = (value: unknown, max: number): string | undefined =>
      typeof value === 'string' && value.length <= max ? value : undefined;
    return await accountService.register({
      username: input.username.trim(),
      password: input.password,
      captchaId: optional(input.captchaId, 512),
      captchaAnswer: optional(input.captchaAnswer, 256)
    });
  });

  ipcMain.handle(CHANNELS.accountLogin, async (_event, raw: unknown) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ValidationError('Invalid account details.');
    }
    const input = raw as Record<string, unknown>;
    const rawIdentifier = typeof input.identifier === 'string' ? input.identifier : input.email;
    if (typeof rawIdentifier !== 'string' || rawIdentifier.trim().length === 0 || rawIdentifier.length > 320) {
      throw new ValidationError('Enter your username.');
    }
    if (typeof input.password !== 'string' || input.password.length === 0 || input.password.length > 1024) {
      throw new ValidationError('Enter a password.');
    }
    const optional = (value: unknown, max: number): string | undefined =>
      typeof value === 'string' && value.length <= max ? value : undefined;
    return await accountService.login({
      identifier: rawIdentifier.trim(),
      password: input.password,
      captchaId: optional(input.captchaId, 512),
      captchaAnswer: optional(input.captchaAnswer, 256)
    });
  });

  ipcMain.handle(CHANNELS.accountDeviceStart, async () => {
    return await accountService.startDeviceFlow();
  });

  ipcMain.handle(CHANNELS.accountDeviceCancel, async () => {
    return await accountService.cancelDeviceFlow();
  });

  ipcMain.handle(CHANNELS.accountOpenDevicePage, async () => {
    return await accountService.openDevicePage();
  });

  ipcMain.handle(CHANNELS.accountSignOut, async () => {
    const status = await accountService.signOut();
    cloudPoller?.update({ resetSchedule: true });
    return status;
  });

  ipcMain.handle(CHANNELS.accountRefresh, async () => {
    return await accountService.refreshMe();
  });

  ipcMain.handle(CHANNELS.cloudSetIncludeUnavailableTracks, async (_event, rawValue: unknown) => {
    if (typeof rawValue !== 'boolean') throw new ValidationError('The unavailable-tracks switch must be true or false.');
    return await cloudService.setIncludeUnavailableTracks(rawValue);
  });

  ipcMain.handle(CHANNELS.cloudDisconnect, async () => {
    const status = await cloudService.disconnect();
    cloudPoller?.stop();
    return status;
  });

  ipcMain.handle(CHANNELS.cloudSync, async () => {
    return await cloudService.syncNow();
  });

  ipcMain.handle(CHANNELS.cloudCancelSync, async () => {
    return cloudService.cancelSync();
  });

  ipcMain.handle(CHANNELS.cloudDownloadTrack, async (_event, rawTrackId: unknown) => {
    if (!isValidTrackId(rawTrackId)) throw new ValidationError('Invalid track id.');
    const result = await cloudService.requestOfflineDownload(rawTrackId);
    cloudPoller?.update({ resetSchedule: true });
    return result;
  });

  ipcMain.handle(CHANNELS.cloudRequestTrack, async (_event, rawTrackId: unknown) => {
    if (!isValidTrackId(rawTrackId)) throw new ValidationError('Invalid track id.');
    const result = await cloudService.requestTrack(rawTrackId);
    cloudPoller?.update({ resetSchedule: true });
    return result;
  });

  ipcMain.handle(CHANNELS.cloudRequestAlbum, async (_event, rawAlbumId: unknown) => {
    if (typeof rawAlbumId !== 'string' || rawAlbumId.length === 0 || rawAlbumId.length > 1024) {
      throw new ValidationError('Invalid album id.');
    }
    const result = await cloudService.requestAlbum(rawAlbumId);
    cloudPoller?.update({ resetSchedule: true });
    return result;
  });

  ipcMain.handle(CHANNELS.cloudRequestArtist, async (_event, rawArtistId: unknown) => {
    if (typeof rawArtistId !== 'string' || rawArtistId.length === 0 || rawArtistId.length > 1024) {
      throw new ValidationError('Invalid artist id.');
    }
    const result = await cloudService.requestArtist(rawArtistId);
    cloudPoller?.update({ resetSchedule: true });
    return result;
  });

  ipcMain.handle(CHANNELS.cloudSearch, async (_event, rawQuery: unknown) => {
    if (typeof rawQuery !== 'string' || rawQuery.length > 200) {
      throw new ValidationError('Invalid cloud search query.');
    }
    return await cloudService.searchCatalog(rawQuery);
  });

  ipcMain.handle(CHANNELS.cloudQueueMetadata, async (_event, rawNames: unknown) => {
    if (!Array.isArray(rawNames)) return false;
    const names = rawNames
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0 && entry.length <= 200)
      .slice(0, 5);
    if (names.length === 0) return false;
    return await cloudService.queueArtistsForMetadata(names);
  });

  const cloudEntityIdArg = (raw: unknown, label: string): string => {
    if (typeof raw !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(raw)) {
      throw new ValidationError(`Invalid ${label} id.`);
    }
    return raw;
  };

  ipcMain.handle(CHANNELS.cloudImportArtist, async (_event, rawArtistId: unknown, rawName?: unknown) => {
    const artistId = cloudEntityIdArg(rawArtistId, 'artist');
    const name = typeof rawName === 'string' && rawName.trim().length > 0 && rawName.length <= 200 ? rawName.trim() : undefined;
    return await cloudService.importCloudArtist(artistId, name);
  });

  ipcMain.handle(
    CHANNELS.cloudImportAlbum,
    async (_event, rawArtistId: unknown, rawAlbumId: unknown, rawArtistName?: unknown) => {
      const artistId = cloudEntityIdArg(rawArtistId, 'artist');
      const albumId = cloudEntityIdArg(rawAlbumId, 'album');
      const artistName =
        typeof rawArtistName === 'string' && rawArtistName.trim().length > 0 && rawArtistName.length <= 200
          ? rawArtistName.trim()
          : undefined;
      return await cloudService.importCloudAlbum(artistId, albumId, artistName);
    }
  );

  ipcMain.handle(CHANNELS.cloudImportTrack, async (_event, rawArtistId: unknown, rawTrackId: unknown) => {
    const artistId = cloudEntityIdArg(rawArtistId, 'artist');
    const trackId = cloudEntityIdArg(rawTrackId, 'track');
    return await cloudService.importCloudTrack(artistId, trackId);
  });

  ipcMain.handle(CHANNELS.cloudStreamCacheStatus, async () => {
    const cache = await streamCacheReady.catch(() => null);
    if (!cache) return { bytes: 0, maxBytes: STREAM_CACHE_DEFAULT_MAX_BYTES, entries: 0 };
    try {
      return await cache.status();
    } catch (error) {
      logError('stream cache status failed:', error instanceof Error ? error.message : error);
      return { bytes: 0, maxBytes: STREAM_CACHE_DEFAULT_MAX_BYTES, entries: 0 };
    }
  });

  ipcMain.handle(CHANNELS.cloudClearStreamCache, async () => {
    const cache = await streamCacheReady.catch(() => null);
    if (!cache) return false;
    await cache.clear();
    return true;
  });

  ipcMain.handle(CHANNELS.telegramConnect, async (_event, rawToken: unknown) => {
    if (typeof rawToken !== 'string' || rawToken.length > 512) throw new ValidationError('Paste your BotFather bot token.');
    const status = await telegramService.connect(rawToken);
    if (status.connected && !status.syncing) {
      void telegramService
        .syncNow()
        .catch((error) => logError('Telegram sync after connect failed:', error instanceof Error ? error.message : error));
    }
    return status;
  });

  ipcMain.handle(CHANNELS.telegramSetServerUrl, async (_event, rawUrl: unknown) => {
    if (typeof rawUrl !== 'string' || rawUrl.length > 2048) throw new ValidationError('Enter a valid Bot API server URL.');
    const status = await telegramService.setServerUrl(rawUrl);
    if (status.connected && !status.syncing) {
      void telegramService
        .syncNow()
        .catch((error) => logError('Telegram sync after server change failed:', error instanceof Error ? error.message : error));
    }
    return status;
  });

  ipcMain.handle(CHANNELS.telegramSetProxyUrl, async (_event, rawUrl: unknown) => {
    if (typeof rawUrl !== 'string' || rawUrl.length > 2048) throw new ValidationError('Enter a valid proxy URL.');
    const status = await telegramService.setProxyUrl(rawUrl);
    if (status.connected && !status.syncing) {
      void telegramService
        .syncNow()
        .catch((error) => logError('Telegram sync after proxy change failed:', error instanceof Error ? error.message : error));
    }
    return status;
  });

  ipcMain.handle(CHANNELS.telegramDisconnect, async () => {
    return await telegramService.disconnect();
  });

  ipcMain.handle(CHANNELS.telegramSync, async () => {
    return await telegramService.syncNow();
  });

  ipcMain.handle(CHANNELS.importPick, async (_event, rawMode: unknown) => {
    const mode = rawMode === 'folder' ? 'folder' : rawMode === 'files' ? 'files' : null;
    if (!mode) throw new ValidationError('Choose whether to import files or a folder.');
    const options: Electron.OpenDialogOptions =
      mode === 'files'
        ? {
            title: 'Import Spotify backup',
            buttonLabel: 'Import',
            properties: ['openFile', 'multiSelections'],
            filters: [
              { name: 'Spotify backup', extensions: ['zip', 'json'] },
              { name: 'All files', extensions: ['*'] }
            ]
          }
        : {
            title: 'Import Spotify backup folder',
            buttonLabel: 'Import folder',
            properties: ['openDirectory', 'multiSelections']
          };
    const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) return null;
    const trackIdsBefore = new Set(Object.keys(libraryService.getLibrary().tracks));
    const imported = await importService.importPaths(result.filePaths);
    if (settingsStore.get().autoEnrichOnImport && imported.tracksAdded > 0) {
      void enrichmentService
        .enrichMissing({ limit: 25 })
        .catch((error) => logError('auto enrichment after import failed:', error instanceof Error ? error.message : error));
    }
    const restoredArtistNames = Object.values(libraryService.getLibrary().tracks)
      .filter((track) => !trackIdsBefore.has(track.id))
      .flatMap((track) => [track.artist, track.albumArtist]);
    void queueCloudMetadata(restoredArtistNames);
    cloudService.notifyLibraryImported();
    return imported;
  });

  ipcMain.handle(CHANNELS.importPaths, async (_event, rawPaths: unknown) => {
    if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > 32) {
      throw new ValidationError('Choose up to 32 backup files or folders.');
    }
    for (const candidate of rawPaths) {
      if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 4096 || !path.isAbsolute(candidate)) {
        throw new ValidationError('Backup paths must be absolute paths.');
      }
    }
    const trackIdsBefore = new Set(Object.keys(libraryService.getLibrary().tracks));
    const result = await importService.importPaths(rawPaths as string[]);
    if (settingsStore.get().autoEnrichOnImport && result.tracksAdded > 0) {
      void enrichmentService
        .enrichMissing({ limit: 25 })
        .catch((error) => logError('auto enrichment after import failed:', error instanceof Error ? error.message : error));
    }
    const restoredArtistNames = Object.values(libraryService.getLibrary().tracks)
      .filter((track) => !trackIdsBefore.has(track.id))
      .flatMap((track) => [track.artist, track.albumArtist]);
    void queueCloudMetadata(restoredArtistNames);
    cloudService.notifyLibraryImported();
    return result;
  });

  ipcMain.handle(CHANNELS.importPickSource, async (_event, rawMode: unknown): Promise<string[] | null> => {
    const mode = rawMode === 'folder' ? 'folder' : rawMode === 'files' ? 'files' : null;
    if (!mode) throw new ValidationError('Choose whether to select files or a folder.');
    const options: Electron.OpenDialogOptions =
      mode === 'files'
        ? {
            title: 'Choose original Spotify export files',
            buttonLabel: 'Choose',
            properties: ['openFile', 'multiSelections'],
            filters: [
              { name: 'Spotify export', extensions: ['zip', 'json'] },
              { name: 'All files', extensions: ['*'] }
            ]
          }
        : {
            title: 'Choose original Spotify export folder',
            buttonLabel: 'Choose folder',
            properties: ['openDirectory']
          };
    const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths;
  });

  ipcMain.handle(CHANNELS.importPreviewRemoval, async (_event, rawBatchIds: unknown) => {
    return await importManagement.previewRemoval(rawBatchIds);
  });

  ipcMain.handle(CHANNELS.importApplyRemoval, async (_event, rawBatchIds: unknown, rawPlanHash: unknown) => {
    if (typeof rawPlanHash !== 'string') throw new ValidationError('Invalid removal preview token.');
    const result = await importManagement.applyRemoval(rawBatchIds, rawPlanHash);
    cloudService.notifyLibraryImported();
    return result;
  });

  ipcMain.handle(
    CHANNELS.importPreviewLegacyCleanup,
    async (_event, rawBatchId: unknown, rawPaths: unknown, rawOptions: unknown) => {
      return await importManagement.previewLegacyCleanup(rawBatchId, rawPaths, rawOptions);
    }
  );

  ipcMain.handle(
    CHANNELS.importApplyLegacyCleanup,
    async (_event, rawBatchId: unknown, rawPaths: unknown, rawPlanHash: unknown, rawOptions: unknown) => {
      if (typeof rawPlanHash !== 'string') throw new ValidationError('Invalid cleanup preview token.');
      const result = await importManagement.applyLegacyCleanup(rawBatchId, rawPaths, rawPlanHash, rawOptions);
      cloudService.notifyLibraryImported();
      return result;
    }
  );

  ipcMain.handle(CHANNELS.importPreviewRestore, async (_event, rawBackupId: unknown) => {
    return await importManagement.previewRestore(rawBackupId);
  });

  ipcMain.handle(CHANNELS.importApplyRestore, async (_event, rawBackupId: unknown, rawPlanHash: unknown) => {
    if (typeof rawPlanHash !== 'string') throw new ValidationError('Invalid restore preview token.');
    const result = await importManagement.applyRestore(rawBackupId, rawPlanHash);
    cloudService.notifyLibraryImported();
    return result;
  });

  ipcMain.handle(CHANNELS.verifyLibraryFiles, async () => {
    return await verifyLibraryFiles();
  });

  ipcMain.handle(CHANNELS.openWebUrl, async (_event, raw: unknown): Promise<boolean> => {
    if (!isAllowedWebUrl(raw)) return false;
    try {
      await shell.openExternal(raw as string);
      return true;
    } catch (error) {
      logError('openWebUrl failed', error);
      return false;
    }
  });

  // -------------------------------------------------------------------------
  // History + recent searches
  // -------------------------------------------------------------------------

  ipcMain.on(CHANNELS.historyRecordPlay, (event, raw: unknown) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return;
    if (!isValidTrackId(raw)) return;
    void historyService.recordPlay(raw).catch((error) => logError('could not record play', error));
  });

  ipcMain.handle(CHANNELS.addRecentSearch, async (_event, raw: unknown) => {
    if (typeof raw !== 'string' || raw.length > 200) throw new ValidationError('Invalid search query.');
    return await historyService.addRecentSearch(raw);
  });

  ipcMain.handle(CHANNELS.removeRecentSearch, async (_event, raw: unknown) => {
    if (typeof raw !== 'string' || raw.length > 200) throw new ValidationError('Invalid search query.');
    return await historyService.removeRecentSearch(raw);
  });

  ipcMain.handle(CHANNELS.clearRecentSearches, async () => {
    return await historyService.clearRecentSearches();
  });

  // -------------------------------------------------------------------------
  // Downloads, archive, smart sourcing
  // -------------------------------------------------------------------------

  ipcMain.handle(CHANNELS.downloadDirectUrl, async (_event, raw: unknown) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new ValidationError('Invalid direct link request.');
    }
    const input = raw as Record<string, unknown>;
    if (typeof input.url !== 'string' || input.url.length === 0 || input.url.length > 4096) {
      throw new ValidationError('Enter a valid https:// audio link.');
    }
    for (const key of ['title', 'artist', 'album'] as const) {
      if (input[key] !== undefined && (typeof input[key] !== 'string' || (input[key] as string).length > 300)) {
        throw new ValidationError(`Invalid ${key}.`);
      }
    }
    if (input.attachTrackId !== undefined && !isValidTrackId(input.attachTrackId)) {
      throw new ValidationError('Invalid track id.');
    }
    return await downloadService.downloadDirectUrl({
      url: input.url,
      title: typeof input.title === 'string' ? input.title : undefined,
      artist: typeof input.artist === 'string' ? input.artist : undefined,
      album: typeof input.album === 'string' ? input.album : undefined,
      attachTrackId: typeof input.attachTrackId === 'string' ? input.attachTrackId : undefined
    });
  });

  ipcMain.handle(CHANNELS.smartDownload, async (_event, rawTrackId: unknown) => {
    if (!isValidTrackId(rawTrackId)) throw new ValidationError('Invalid track id.');
    return await downloadService.smartDownloadResult(rawTrackId);
  });

  ipcMain.handle(CHANNELS.smartDownloadTracks, async (_event, rawIds: unknown, rawLimit: unknown) => {
    if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > 500) {
      throw new ValidationError('Choose tracks to download.');
    }
    const ids: string[] = [];
    for (const id of rawIds) {
      if (!isValidTrackId(id)) throw new ValidationError('Invalid track id.');
      if (!ids.includes(id)) ids.push(id);
    }
    const limit = typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? Math.max(1, Math.min(25, Math.trunc(rawLimit))) : 25;
    await downloadService.smartDownloadTracks(ids, limit);
  });

  ipcMain.handle(CHANNELS.findLegalSources, async (_event, rawTrackId: unknown) => {
    if (!isValidTrackId(rawTrackId)) throw new ValidationError('Invalid track id.');
    return await downloadService.findLegalSources(rawTrackId);
  });

  ipcMain.handle(CHANNELS.downloadArchiveMatch, async (_event, rawTrackId: unknown, rawMatch: unknown) => {
    if (!isValidTrackId(rawTrackId)) throw new ValidationError('Invalid track id.');
    if (typeof rawMatch !== 'object' || rawMatch === null || Array.isArray(rawMatch)) {
      throw new ValidationError('Invalid source match.');
    }
    const candidate = rawMatch as Record<string, unknown>;
    if (typeof candidate.track !== 'object' || candidate.track === null || Array.isArray(candidate.track)) {
      throw new ValidationError('Invalid source match.');
    }
    const track = candidate.track as Record<string, unknown>;
    if (typeof track.downloadUrl !== 'string' || !/^https?:\/\//i.test(track.downloadUrl)) {
      throw new ValidationError('Invalid source download URL.');
    }
    const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.slice(0, max) : '');
    const cleanMatch = {
      identifier: text(candidate.identifier, 200),
      itemTitle: text(candidate.itemTitle, 300),
      itemPageUrl: text(candidate.itemPageUrl, 2048),
      verdict: candidate.verdict === 'exact' || candidate.verdict === 'strong' || candidate.verdict === 'possible' ? candidate.verdict : 'possible',
      pinnable: candidate.pinnable === true,
      score: typeof candidate.score === 'number' && Number.isFinite(candidate.score) ? candidate.score : 0,
      confidence: typeof candidate.confidence === 'number' && Number.isFinite(candidate.confidence) ? candidate.confidence : 0,
      reasons: Array.isArray(candidate.reasons) ? candidate.reasons.filter((entry): entry is string => typeof entry === 'string').slice(0, 6) : [],
      track: {
        id: text(track.id, 80),
        title: text(track.title, 300),
        artists: Array.isArray(track.artists) ? track.artists.filter((entry): entry is string => typeof entry === 'string').slice(0, 12) : [],
        durationMs: typeof track.durationMs === 'number' && Number.isFinite(track.durationMs) ? Math.max(0, Math.trunc(track.durationMs)) : 0,
        trackNumber: typeof track.trackNumber === 'number' ? Math.trunc(track.trackNumber) : null,
        fileName: text(track.fileName, 300),
        downloadUrl: track.downloadUrl,
        sizeBytes: typeof track.sizeBytes === 'number' ? Math.max(0, Math.trunc(track.sizeBytes)) : 0,
        coverUrl: text(track.coverUrl, 2048),
        licenseUrl: typeof track.licenseUrl === 'string' ? track.licenseUrl.slice(0, 2048) : null,
        license: text(track.license, 200),
        sourceUrl: text(track.sourceUrl, 2048),
        attribution: text(track.attribution, 600)
      }
    };
    return await downloadService.downloadArchiveMatch(rawTrackId, cleanMatch as unknown as LegalSourceMatch);
  });

  ipcMain.handle(CHANNELS.enqueueTrackDownload, async (_event, rawTrackId: unknown) => {
    if (!isValidTrackId(rawTrackId)) throw new ValidationError('Invalid track id.');
    const track = libraryService.getLibrary().tracks[rawTrackId];
    if (!track) throw new ValidationError('That track is no longer in your library.');
    if (!track.downloadUrl) throw new ValidationError('No download link is available for this track.');
    const label = track.source === 'archive' ? 'Internet Archive' : track.source === 'direct' ? 'Direct link' : 'Download';
    return await downloadService.enqueueTrack({ trackId: rawTrackId, url: track.downloadUrl, sourceLabel: label });
  });

  ipcMain.handle(CHANNELS.pauseDownload, async (_event, rawTrackId: unknown) => {
    if (!isValidTrackId(rawTrackId)) throw new ValidationError('Invalid track id.');
    return await downloadService.pauseTask(rawTrackId);
  });
  ipcMain.handle(CHANNELS.resumeDownload, async (_event, rawTrackId: unknown) => {
    if (!isValidTrackId(rawTrackId)) throw new ValidationError('Invalid track id.');
    return await downloadService.resumeTask(rawTrackId);
  });
  ipcMain.handle(CHANNELS.cancelDownload, async (_event, rawTrackId: unknown) => {
    if (!isValidTrackId(rawTrackId)) throw new ValidationError('Invalid track id.');
    return await downloadService.cancelTask(rawTrackId);
  });
  ipcMain.handle(CHANNELS.retryDownload, async (_event, rawTrackId: unknown) => {
    if (!isValidTrackId(rawTrackId)) throw new ValidationError('Invalid track id.');
    return await downloadService.retryTask(rawTrackId);
  });
  ipcMain.handle(CHANNELS.removeDownload, async (_event, rawTrackId: unknown) => {
    if (!isValidTrackId(rawTrackId)) throw new ValidationError('Invalid track id.');
    await downloadService.removeTask(rawTrackId);
  });
  ipcMain.handle(CHANNELS.pauseAllDownloads, async () => await downloadService.pauseAll());
  ipcMain.handle(CHANNELS.resumeAllDownloads, async () => await downloadService.resumeAll());
  ipcMain.handle(CHANNELS.stopAllDownloads, async () => await downloadService.stopAll());
  ipcMain.handle(CHANNELS.retryAllFailedDownloads, async () => await downloadService.retryAllFailed());
  ipcMain.handle(CHANNELS.clearFinishedDownloads, async () => await downloadService.clearFinished());
  ipcMain.handle(CHANNELS.storageSummary, async () => await downloadService.storageSummary());

  // -------------------------------------------------------------------------
  // Internet Archive
  // -------------------------------------------------------------------------

  ipcMain.handle(CHANNELS.searchArchive, async (_event, rawQuery: unknown, rawOptions: unknown) => {
    if (typeof rawQuery !== 'string' || rawQuery.length > 200) throw new ValidationError('Invalid archive search query.');
    const options = typeof rawOptions === 'object' && rawOptions !== null && !Array.isArray(rawOptions)
      ? (rawOptions as Record<string, unknown>)
      : {};
    const page = typeof options.page === 'number' && Number.isFinite(options.page) ? Math.max(1, Math.trunc(options.page)) : 1;
    const rows = typeof options.rows === 'number' && Number.isFinite(options.rows) ? Math.max(1, Math.min(50, Math.trunc(options.rows))) : 24;
    return await archiveClient.search(rawQuery, {
      permissiveOnly: !settingsStore.get().includeRestrictedLicenses,
      page,
      rows
    });
  });

  ipcMain.handle(CHANNELS.getArchiveItem, async (_event, rawIdentifier: unknown) => {
    if (typeof rawIdentifier !== 'string' || rawIdentifier.length === 0 || rawIdentifier.length > 200) {
      throw new ValidationError('Invalid Internet Archive identifier.');
    }
    return await archiveClient.item(rawIdentifier);
  });

  ipcMain.handle(CHANNELS.archiveDownloadRelease, async (_event, rawIdentifier: unknown) => {
    if (typeof rawIdentifier !== 'string' || rawIdentifier.length === 0 || rawIdentifier.length > 200) {
      throw new ValidationError('Invalid Internet Archive identifier.');
    }
    const item = await archiveClient.item(rawIdentifier);
    const result = await downloadService.downloadArchiveItem(item);
    return { queued: result.queued, tracks: result.tracks.length };
  });

  ipcMain.handle(CHANNELS.archiveDownloadTrack, async (_event, rawIdentifier: unknown, rawFileName: unknown) => {
    if (typeof rawIdentifier !== 'string' || rawIdentifier.length === 0 || rawIdentifier.length > 200) {
      throw new ValidationError('Invalid Internet Archive identifier.');
    }
    if (typeof rawFileName !== 'string' || rawFileName.length === 0 || rawFileName.length > 500) {
      throw new ValidationError('Invalid archive track.');
    }
    const item = await archiveClient.item(rawIdentifier);
    const track = item.tracks.find((entry) => entry.fileName === rawFileName);
    if (!track) throw new ValidationError('That track is not part of this release.');
    return await downloadService.downloadArchiveTrack(track, item);
  });

  // -------------------------------------------------------------------------
  // Torrents (opt-in)
  // -------------------------------------------------------------------------

  ipcMain.handle(CHANNELS.torrentSearch, async (_event, rawQuery: unknown) => {
    requireTorrentsEnabled();
    if (typeof rawQuery !== 'string' || rawQuery.length > 200) throw new ValidationError('Invalid torrent search query.');
    return await torrentService.search(rawQuery);
  });

  ipcMain.handle(CHANNELS.torrentPickFile, async () => {
    requireTorrentsEnabled();
    const options: Electron.OpenDialogOptions = {
      title: 'Choose a .torrent file',
      buttonLabel: 'Choose',
      properties: ['openFile'],
      filters: [{ name: 'Torrent file', extensions: ['torrent'] }]
    };
    const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) return null;
    return await inspectTorrentPath(result.filePaths[0]);
  });

  ipcMain.handle(CHANNELS.torrentInspectPath, async (_event, rawPath: unknown) => {
    requireTorrentsEnabled();
    if (typeof rawPath !== 'string') throw new ValidationError('Choose a .torrent file.');
    return await inspectTorrentPath(rawPath);
  });

  ipcMain.handle(CHANNELS.torrentAddFile, async (_event, rawPath: unknown, rawOptions: unknown) => {
    requireTorrentsEnabled();
    if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > 4096 || !path.isAbsolute(rawPath)) {
      throw new ValidationError('Choose a .torrent file.');
    }
    return await torrentService.addTorrentFile(rawPath, sanitizeTorrentOptions(rawOptions));
  });

  ipcMain.handle(CHANNELS.torrentAddMagnet, async (_event, rawMagnet: unknown, rawOptions: unknown) => {
    requireTorrentsEnabled();
    if (typeof rawMagnet !== 'string' || rawMagnet.length === 0 || rawMagnet.length > 4096) {
      throw new ValidationError('Enter a valid magnet link.');
    }
    return await torrentService.addMagnet(rawMagnet, sanitizeTorrentOptions(rawOptions));
  });

  ipcMain.handle(CHANNELS.torrentAddUrl, async (_event, rawUrl: unknown, rawOptions: unknown) => {
    requireTorrentsEnabled();
    if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 4096) {
      throw new ValidationError('Enter a valid .torrent link.');
    }
    return await torrentService.addTorrentUrl(rawUrl, sanitizeTorrentOptions(rawOptions));
  });

  const torrentIdArg = (raw: unknown): string => {
    if (typeof raw !== 'string' || !/^tor-[a-z0-9]{6,32}$/.test(raw)) throw new ValidationError('Invalid torrent task id.');
    return raw;
  };

  ipcMain.handle(CHANNELS.torrentSetSelection, async (_event, rawId: unknown, rawIndices: unknown) => {
    const id = torrentIdArg(rawId);
    if (!Array.isArray(rawIndices)) throw new ValidationError('Invalid file selection.');
    const indices = rawIndices
      .filter((entry): entry is number => typeof entry === 'number' && Number.isInteger(entry) && entry >= 0)
      .slice(0, 5000);
    return await torrentService.setTaskSelection(id, indices);
  });
  ipcMain.handle(CHANNELS.torrentPause, async (_event, rawId: unknown) => await torrentService.pauseTask(torrentIdArg(rawId)));
  ipcMain.handle(CHANNELS.torrentResume, async (_event, rawId: unknown) => await torrentService.resumeTask(torrentIdArg(rawId)));
  ipcMain.handle(CHANNELS.torrentCancel, async (_event, rawId: unknown) => await torrentService.cancelTask(torrentIdArg(rawId)));
  ipcMain.handle(CHANNELS.torrentRemove, async (_event, rawId: unknown) => {
    await torrentService.removeTask(torrentIdArg(rawId));
  });
  ipcMain.handle(CHANNELS.torrentPauseAll, async () => await torrentService.pauseAll());
  ipcMain.handle(CHANNELS.torrentResumeAll, async () => await torrentService.resumeAll());
  ipcMain.handle(CHANNELS.torrentStopAll, async () => await torrentService.stopAll());
  ipcMain.handle(CHANNELS.torrentClearFinished, async () => await torrentService.clearFinished());

  // -------------------------------------------------------------------------
  // Catalog + enrichment + lyrics
  // -------------------------------------------------------------------------

  ipcMain.handle(CHANNELS.searchCatalog, async (_event, rawQuery: unknown) => {
    if (typeof rawQuery !== 'string' || rawQuery.length > 200) throw new ValidationError('Invalid catalog search query.');
    if (rawQuery.trim().length < 2) return { albums: [], artists: [], tracks: [] };
    return await enrichmentService.searchCatalog(rawQuery);
  });

  ipcMain.handle(CHANNELS.ensureAlbumTracklist, async (_event, rawAlbumId: unknown, rawForce: unknown) => {
    if (typeof rawAlbumId !== 'string' || rawAlbumId.length === 0 || rawAlbumId.length > 1024) {
      throw new ValidationError('Invalid album id.');
    }
    return await enrichmentService.ensureAlbumTracklist(rawAlbumId, rawForce === true);
  });

  ipcMain.handle(CHANNELS.enrichAlbum, async (_event, rawAlbumId: unknown, rawForce: unknown) => {
    if (typeof rawAlbumId !== 'string' || rawAlbumId.length === 0 || rawAlbumId.length > 1024) {
      throw new ValidationError('Invalid album id.');
    }
    return await enrichmentService.ensureAlbumTracklist(rawAlbumId, rawForce === true);
  });

  ipcMain.handle(CHANNELS.enrichArtist, async (_event, rawArtistId: unknown, rawNameHint: unknown, rawForce: unknown) => {
    if (typeof rawArtistId !== 'string' || rawArtistId.length === 0 || rawArtistId.length > 1024) {
      throw new ValidationError('Invalid artist id.');
    }
    const nameHint = typeof rawNameHint === 'string' && rawNameHint.trim().length > 0 ? rawNameHint.slice(0, 200) : null;
    return await enrichmentService.enrichArtist(rawArtistId, rawForce === true, nameHint);
  });

  ipcMain.handle(CHANNELS.enrichTrack, async (_event, rawTrackId: unknown, rawForce: unknown) => {
    if (!isValidTrackId(rawTrackId)) throw new ValidationError('Invalid track id.');
    await enrichmentService.enrichTrack(rawTrackId, rawForce === true);
  });

  ipcMain.handle(CHANNELS.enrichLibraryMissing, async (_event, rawForce: unknown) => {
    return await enrichmentService.enrichMissing({ force: rawForce === true });
  });

  ipcMain.handle(
    CHANNELS.enrichmentPin,
    async (_event, rawKind: unknown, rawId: unknown, rawField: unknown, rawPinned: unknown) => {
      if (rawKind !== 'album' && rawKind !== 'artist') throw new ValidationError('Invalid metadata kind.');
      if (typeof rawId !== 'string' || rawId.length === 0 || rawId.length > 1024) {
        throw new ValidationError('Invalid metadata id.');
      }
      if (typeof rawField !== 'string' || rawField.length === 0 || rawField.length > 60) {
        throw new ValidationError('Invalid metadata field.');
      }
      if (typeof rawPinned !== 'boolean') throw new ValidationError('Invalid pin state.');
      await enrichmentService.setPinnedField(rawKind, rawId, rawField, rawPinned);
    }
  );

  ipcMain.handle(CHANNELS.cancelEnrichment, async () => {
    enrichmentService.cancel();
  });

  ipcMain.handle(CHANNELS.materializeCatalogTrack, async (_event, rawHit: unknown) => {
    if (typeof rawHit !== 'object' || rawHit === null || Array.isArray(rawHit)) {
      throw new ValidationError('Invalid catalog track.');
    }
    const hit = rawHit as Record<string, unknown>;
    if (typeof hit.track !== 'object' || hit.track === null || Array.isArray(hit.track)) {
      throw new ValidationError('Invalid catalog track.');
    }
    const track = hit.track as Record<string, unknown>;
    if (typeof track.title !== 'string' || typeof hit.providerId !== 'string') {
      throw new ValidationError('Invalid catalog track.');
    }
    const catalogHit = rawHit as CatalogTrackHit;
    const trackId = await enrichmentService.materializeCatalogTrack(catalogHit);
    void queueCloudMetadata(catalogTrackArtistNames(catalogHit));
    return trackId;
  });

  ipcMain.handle(CHANNELS.ensureCatalogAlbum, async (_event, rawAlbum: unknown) => {
    if (typeof rawAlbum !== 'object' || rawAlbum === null || Array.isArray(rawAlbum)) {
      throw new ValidationError('Invalid catalog album.');
    }
    const album = rawAlbum as Record<string, unknown>;
    if (typeof album.title !== 'string' || typeof album.artistName !== 'string') {
      throw new ValidationError('Invalid catalog album.');
    }
    const catalogAlbum = rawAlbum as CatalogAlbum;
    const albumId = await enrichmentService.ensureCatalogAlbum(catalogAlbum);
    void queueCloudMetadata(catalogAlbumArtistNames(catalogAlbum));
    return albumId;
  });

  ipcMain.handle(CHANNELS.ensureCatalogArtist, async (_event, rawArtist: unknown) => {
    if (typeof rawArtist !== 'object' || rawArtist === null || Array.isArray(rawArtist)) {
      throw new ValidationError('Invalid catalog artist.');
    }
    const artist = rawArtist as Record<string, unknown>;
    if (typeof artist.name !== 'string') throw new ValidationError('Invalid catalog artist.');
    const catalogArtist = rawArtist as CatalogArtist;
    const artistId = await enrichmentService.ensureCatalogArtist(catalogArtist);
    void queueCloudMetadata([catalogArtist.name]);
    return artistId;
  });

  ipcMain.handle(CHANNELS.fetchLyrics, async (_event, rawTrackId: unknown) => {
    if (!isValidTrackId(rawTrackId)) throw new ValidationError('Invalid track id.');
    return await lyricsService.fetch(rawTrackId);
  });
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

async function initServices(): Promise<void> {
  const userData = app.getPath('userData');
  const covers = path.join(userData, 'covers');
  await fs.mkdir(covers, { recursive: true, mode: 0o700 });
  coversDir = covers;
  const streamCache = new StreamCache({ dir: path.join(userData, 'stream-cache') });
  streamCacheReady = streamCache.init().then(
    () => streamCache,
    (error) => {
      logError('stream cache init failed:', error instanceof Error ? error.message : error);
      return null;
    }
  );

  libraryStore = new JsonStore<LibraryData>(path.join(userData, 'library.json'), emptyLibrary, (raw) => {
    // loadLibraryData always returns an object; treat structurally invalid data as corrupt.
    if (typeof raw !== 'object' || raw === null) return null;
    const candidate = raw as Record<string, unknown>;
    if (candidate.version !== 1 || !Array.isArray(candidate.folders) || typeof candidate.tracks !== 'object') return null;
    return loadLibraryData(raw);
  });
  playlistsStore = new JsonStore<PlaylistsData>(
    path.join(userData, 'playlists.json'),
    emptyPlaylists,
    (raw) => {
      try {
        return sanitizePlaylistsForSave(raw);
      } catch {
        return null;
      }
    }
  );
  settingsStore = new JsonStore<Settings>(
    path.join(userData, 'settings.json'),
    defaultSettings,
    (raw) => sanitizeSettingsForLoad(raw)
  );
  stateStore = new JsonStore<PersistedPlaybackState | null>(
    path.join(userData, 'state.json'),
    () => null,
    (raw) => sanitizePlaybackState(raw)
  );
  cloudStore = new JsonStore<CloudState>(
    path.join(userData, 'cloud.json'),
    defaultCloudState,
    (raw) => sanitizeCloudState(raw)
  );
  accountStore = new JsonStore<AccountStoreData>(
    path.join(userData, 'account.json'),
    defaultAccountStore,
    (raw) => sanitizeAccountStore(raw)
  );
  telegramStore = new JsonStore<TelegramState>(
    path.join(userData, 'telegram.json'),
    () => emptyTelegramState(),
    (raw) => sanitizeTelegramState(raw)
  );
  importStore = new JsonStore<ImportStatus>(
    path.join(userData, 'imports.json'),
    () => ({ version: 1, lastImportAt: null, backups: [] }),
    (raw) => sanitizeImportStatus(raw)
  );
  importHistoryStore = new JsonStore<ImportHistoryData>(
    path.join(userData, IMPORT_HISTORY_FILE),
    emptyImportHistory,
    (raw) => sanitizeImportHistory(raw)
  );
  historyStore = new JsonStore<HistoryState>(
    path.join(userData, 'history.json'),
    defaultHistoryState,
    (raw) => sanitizeHistoryState(raw)
  );
  enrichmentStore = new JsonStore<EnrichmentState>(
    path.join(userData, 'enrichment.json'),
    defaultEnrichmentState,
    (raw) => sanitizeEnrichmentState(raw)
  );
  downloadStore = new JsonStore<DownloadState>(
    path.join(userData, 'downloads.json'),
    defaultDownloadState,
    (raw) => sanitizeDownloadState(raw)
  );
  torrentStore = new JsonStore<TorrentState>(
    path.join(userData, 'torrents.json'),
    defaultTorrentState,
    (raw) => sanitizeTorrentState(raw)
  );

  await Promise.all([
    libraryStore.load(),
    playlistsStore.load(),
    settingsStore.load(),
    stateStore.load(),
    cloudStore.load(),
    accountStore.load(),
    telegramStore.load(),
    importStore.load(),
    importHistoryStore.load(),
    historyStore.load(),
    enrichmentStore.load(),
    downloadStore.load(),
    torrentStore.load()
  ]);

  libraryService = new LibraryService(libraryStore, coversDir, {
    onProgress: (progress: ScanProgress) => sendToRenderer(CHANNELS.scanProgress, progress),
    onLibraryUpdated: (library: LibraryData) => {
      if (downloadService) downloadService.reconcileWithLibrary(library);
      sendToRenderer(CHANNELS.libraryUpdated, library);
      scheduleHistorySync();
    }
  });
  playlistService = new PlaylistService(playlistsStore, {
    onUpdated: (data) => sendToRenderer(CHANNELS.playlistsUpdated, data),
    onExternalMutation: async (before, after) => {
      if (typeof importManagement !== 'undefined') {
        await importManagement.reconcileManualPlaylistSave(before, after);
      }
    }
  });
  historyService = new HistoryService({
    store: historyStore,
    libraryService,
    playlistService,
    onState: (state: HistoryState) => sendToRenderer(CHANNELS.historyState, state)
  });
  importManagement = new ImportManagementService({
    profileDir: userData,
    libraryService,
    playlistService,
    importStore,
    historyStore: importHistoryStore,
    getHistoryState: () => historyStore.get(),
    getPlaybackState: () => stateStore.get(),
    onHistoryUpdated: (state) => sendToRenderer(CHANNELS.importHistoryState, state),
    onImportState: (status) => sendToRenderer(CHANNELS.importsState, status)
  });
  await importManagement.init();
  catalogClient = new OpenCatalogClient();
  archiveClient = new InternetArchiveClient();
  lyricsService = new LyricsService({
    fetchLyrics: (input) => catalogClient.fetchLyrics(input),
    getLibrary: () => libraryService.getLibrary()
  });
  enrichmentService = new EnrichmentService({
    store: enrichmentStore,
    libraryService,
    client: catalogClient,
    onState: (state: EnrichmentState) => sendToRenderer(CHANNELS.enrichmentState, state),
    onProgress: (progress: EnrichmentProgress) => sendToRenderer(CHANNELS.enrichmentProgress, progress)
  });
  accountService = new AccountService({
    store: accountStore,
    cloudStore,
    safeStorage: {
      isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
      encryptString: (plainText) => safeStorage.encryptString(plainText),
      decryptString: (encrypted) => safeStorage.decryptString(encrypted),
      getSelectedStorageBackend: () =>
        process.platform === 'linux' && typeof safeStorage.getSelectedStorageBackend === 'function'
          ? safeStorage.getSelectedStorageBackend()
          : 'unknown'
    },
    platform: process.platform,
    openExternal: async (url) => {
      await shell.openExternal(url);
    },
    onState: (status: AccountStatus) => sendToRenderer(CHANNELS.accountState, status),
    onSignedIn: async ({ baseUrl }) => {
      try {
        await cloudService.configure({ baseUrl });
        cloudPoller?.update({ resetSchedule: true });
        void cloudService.syncNow().catch((error) => logError('automatic cloud sync failed:', error instanceof Error ? error.message : error));
      } catch (error) {
        logError('cloud configure after sign-in failed:', error instanceof Error ? error.message : error);
      }
    },
    onAuthChanged: () => {
      cloudService?.notifyAuthChanged();
      cloudPoller?.update({ resetSchedule: true });
    }
  });
  cloudService = new CloudService({
    store: cloudStore,
    libraryService,
    playlistService,
    userDataDir: userData,
    onState: (status: CloudStatus) => sendToRenderer(CHANNELS.cloudState, status),
    tokenProvider: () => accountService.getActiveToken(),
    onUnauthorized: () => accountService.markExpired(),
    applyCloudProfiles: (profiles) => enrichmentService.applyCloudProfiles(profiles)
  });
  cloudPoller = new CloudPoller({
    fetchStatuses: (ids) => cloudService.fetchTrackStatuses(ids),
    applyStatuses: (statuses) => cloudService.applyStatusResults(statuses),
    autoDownload: (ids) => cloudService.autoDownloadPendingOffline(ids),
    pendingStatusIds: () => (cloudService.isCloudConfigured() ? cloudService.pollingStatusIds() : []),
    isForeground: () => cloudAppForeground(),
    onUnauthorized: async (message) => {
      await accountService.markExpired();
      await cloudService.recordPollingAuthError(message);
    },
    onPollSuccess: () => cloudService.clearPollingAuthError(),
    log: (message) => log(message)
  });
  await accountService.init({ refresh: false });
  void cloudService.refreshStaleTrackStatuses().catch(() => undefined);
  void accountService
    .refreshMe()
    .catch((error) => logError('account refresh failed:', error instanceof Error ? error.message : error));
  telegramService = new TelegramService({
    store: telegramStore,
    libraryService,
    playlistService,
    userDataDir: userData,
    onState: (status: TelegramStatus) => sendToRenderer(CHANNELS.telegramState, status)
  });
  importService = new ImportService({
    store: importStore,
    libraryService,
    playlistService,
    management: importManagement,
    onState: (status: ImportStatus) => sendToRenderer(CHANNELS.importsState, status)
  });
  downloadService = new DownloadService({
    store: downloadStore,
    libraryService,
    playlistService,
    historyService,
    archiveClient,
    userDataDir: userData,
    includeRestrictedLicenses: () => settingsStore.get().includeRestrictedLicenses,
    onState: (tasks) => sendToRenderer(CHANNELS.downloadsState, tasks),
    onSmartState: (states) => sendToRenderer(CHANNELS.smartDownloadsState, states),
    onDownloaded: (trackId) => {
      if (settingsStore.get().autoEnrichOnImport) {
        void enrichmentService
          .enrichTrack(trackId)
          .catch((error) => logError('auto enrichment after download failed:', error instanceof Error ? error.message : error));
      }
    }
  });
  torrentService = new TorrentService({
    store: torrentStore,
    libraryService,
    historyService,
    userDataDir: userData,
    onState: (tasks) => sendToRenderer(CHANNELS.torrentState, tasks)
  });

  updateManager = new UpdateManager({
    userDataDir: userData,
    currentVersion: app.getVersion(),
    appImagePath: process.env.APPIMAGE ?? null,
    onStateChanged: (state) => sendToRenderer(CHANNELS.updateState, state),
    onProgress: (download) => sendToRenderer(CHANNELS.updateProgress, download)
  });
  await Promise.all([
    downloadService.restore().catch((error) => logError('download restore failed', error)),
    torrentService.restore().catch((error) => logError('torrent restore failed', error))
  ]);
  if (!cloudStore.get().includeUnavailableTracks) {
    try {
      const { removed } = await cloudService.pruneUnavailableTracks();
      if (removed > 0) log(`removed ${removed} unavailable cloud placeholder tracks`);
    } catch (error) {
      logError('cloud placeholder cleanup failed:', error instanceof Error ? error.message : error);
    }
  }
  try {
    await cloudService.resumePendingWork();
  } catch (error) {
    logError('cloud pending restore failed:', error instanceof Error ? error.message : error);
  }
  cloudPoller?.update({ resetSchedule: true });
  await historyService.syncSystemPlaylists().catch((error) => logError('system playlist sync failed', error));
  configureFeatureWatchers();
  log(`data directory: ${userData}`);
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady()
    .then(async () => {
      session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
      session.defaultSession.setPermissionCheckHandler(() => false);
      await initServices();
      registerIpc();
      protocol.handle('muify', (request) => handleMuifyProtocol(request));
      if (process.platform === 'linux') {
        const iconSource = resolveWindowIcon();
        await migrateLegacyDesktopEntry({ iconSource }).catch((error) =>
          logError('desktop entry migration failed', error)
        );
        if (process.env.APPIMAGE) {
          await ensureCanonicalDesktopEntry({
            appImagePath: process.env.APPIMAGE,
            iconSource,
            iconSourceDir: path.dirname(iconSource)
          }).catch((error) => logError('desktop entry repair failed', error));
        }
      }
      createWindow();
      registerMediaKeys();
    })
    .catch((error) => {
      logError('failed to start:', error);
      try {
        dialog.showErrorBox('Muify couldn’t start', error instanceof Error ? error.message : String(error));
      } catch {
        // ignore dialog failures
      }
      app.quit();
    });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && libraryStore) createWindow();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', (event) => {
    cloudPoller?.stop();
    if (quittingAfterFlush || !libraryStore) return;
    event.preventDefault();
    quittingAfterFlush = true;
    void Promise.allSettled([
      libraryStore.flush(),
      playlistsStore.flush(),
      settingsStore.flush(),
      stateStore.flush(),
      cloudStore.flush(),
      accountStore.flush(),
      telegramStore.flush(),
      importStore.flush(),
      importHistoryStore.flush(),
      historyStore.flush(),
      enrichmentStore.flush(),
      downloadStore.flush(),
      torrentStore.flush()
    ]).finally(() => {
      app.quit();
    });
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    cloudPoller?.stop();
    if (cloudSyncTimer) clearInterval(cloudSyncTimer);
    if (telegramSyncTimer) clearInterval(telegramSyncTimer);
    if (updateCheckTimer) clearInterval(updateCheckTimer);
    if (folderWatchTimer) clearTimeout(folderWatchTimer);
    if (historySyncTimer) clearTimeout(historySyncTimer);
    if (folderPollTimer) clearInterval(folderPollTimer);
    for (const watcher of folderWatchers.splice(0)) {
      try {
        watcher.close();
      } catch {
        // ignore
      }
    }
    torrentService?.dispose();
    telegramService?.dispose();
  });
}
