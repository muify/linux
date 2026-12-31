import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type {
  BootstrapData,
  CloudConfigureInput,
  DirectUrlInput,
  MediaKey,
  MuifyApi,
  SettingsPatch,
  TorrentAddOptions,
  TorrentPickResult
} from '../shared/api';
import type { LibraryData, PersistedPlaybackState, PlaylistsData, ScanProgress, Settings } from '../shared/types';
import type { DownloadInfo, UpdateUiState } from '../shared/update-core';
import type { CloudOfflineDownloadResult, CloudRequestResult, CloudSearchResult, CloudStatus, CloudSyncResult, StreamCacheStatus } from '../shared/cloud';
import type {
  AccountAuthResult,
  AccountCaptchaResult,
  AccountDeviceStartResult,
  AccountLoginInput,
  AccountRegisterInput,
  AccountStatus,
  AccountStatusResult
} from '../shared/account';
import type { TelegramStatus, TelegramSyncResult } from '../shared/telegram';
import type { ImportResult, ImportStatus } from '../shared/spotify-import';
import type {
  ImportLegacyCleanupApplyOptions,
  ImportLegacyCleanupOptions,
  ImportManagementState,
  ImportRemovalPreview,
  ImportRemovalResult,
  ImportRestorePreview,
  ImportRestoreResult
} from '../shared/import-management';
import type { HistoryState } from '../shared/history';
import type { AlbumTracklistResult, ArtistProfile, EnrichmentProgress, EnrichmentState, EnrichmentSummary } from '../shared/enrichment';
import type { DownloadTask, SmartDownloadResult, SmartDownloadState, StorageSummary } from '../shared/downloads';
import type { TorrentSearchResult, TorrentTask } from '../shared/torrent';
import type { ArchiveItem, ArchiveSearchItem } from '../shared/archive';
import type { CatalogAlbum, CatalogArtist, CatalogSearchResult, CatalogTrackHit, LyricsResult } from '../shared/catalog';
import type { LegalSourceMatch } from '../shared/smart-match';

/**
 * Sandboxed preload. Only type-only imports are allowed from shared modules,
 * because sandboxed preload scripts cannot `require` local files. The IPC
 * channel names below mirror `src/shared/api.ts`.
 */

const CHANNELS = {
  bootstrap: 'app:bootstrap',
  addFolders: 'library:add-folders',
  removeFolder: 'library:remove-folder',
  rescan: 'library:rescan',
  verifyLibraryFiles: 'library:verify-files',
  libraryUpdated: 'library:updated',
  scanProgress: 'library:scan-progress',
  savePlaylists: 'playlists:save',
  playlistsUpdated: 'playlists:updated',
  saveSettings: 'settings:save',
  savePlaybackState: 'state:save',
  openExternal: 'external:open',
  openWebUrl: 'external:open-web',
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

function subscribe<T>(channel: string, callback: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T): void => {
    callback(payload);
  };
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const api: MuifyApi = {
  bootstrap: (): Promise<BootstrapData> => ipcRenderer.invoke(CHANNELS.bootstrap),

  addFolders: (paths?: string[]): Promise<LibraryData> =>
    ipcRenderer.invoke(CHANNELS.addFolders, paths === undefined ? undefined : paths),
  removeFolder: (folderPath: string): Promise<LibraryData> => ipcRenderer.invoke(CHANNELS.removeFolder, folderPath),
  rescan: (): Promise<void> => ipcRenderer.invoke(CHANNELS.rescan),
  verifyLibraryFiles: () => ipcRenderer.invoke(CHANNELS.verifyLibraryFiles),
  getPathForFile: (file: File): string => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },

  savePlaylists: (data: PlaylistsData): Promise<PlaylistsData> => ipcRenderer.invoke(CHANNELS.savePlaylists, data),
  saveSettings: (patch: SettingsPatch): Promise<Settings> => ipcRenderer.invoke(CHANNELS.saveSettings, patch),
  savePlaybackState: (state: PersistedPlaybackState): void => {
    ipcRenderer.send(CHANNELS.savePlaybackState, state);
  },

  openExternal: (url: string): Promise<boolean> => ipcRenderer.invoke(CHANNELS.openExternal, url),
  openWebUrl: (url: string): Promise<boolean> => ipcRenderer.invoke(CHANNELS.openWebUrl, url),
  copyText: (text: string): Promise<boolean> => ipcRenderer.invoke(CHANNELS.copyText, text),

  checkForUpdates: (manual: boolean): Promise<UpdateUiState> => ipcRenderer.invoke(CHANNELS.checkForUpdates, manual),
  downloadUpdate: (): Promise<UpdateUiState> => ipcRenderer.invoke(CHANNELS.downloadUpdate),
  installUpdate: (): Promise<UpdateUiState> => ipcRenderer.invoke(CHANNELS.installUpdate),

  cloudConfigure: (input: CloudConfigureInput): Promise<CloudStatus> => ipcRenderer.invoke(CHANNELS.cloudConfigure, input),
  cloudSetIncludeUnavailableTracks: (value: boolean): Promise<CloudStatus> =>
    ipcRenderer.invoke(CHANNELS.cloudSetIncludeUnavailableTracks, value),
  cloudDisconnect: (): Promise<CloudStatus> => ipcRenderer.invoke(CHANNELS.cloudDisconnect),
  cloudSync: (): Promise<CloudSyncResult> => ipcRenderer.invoke(CHANNELS.cloudSync),
  cloudCancelSync: (): Promise<boolean> => ipcRenderer.invoke(CHANNELS.cloudCancelSync),
  cloudDownloadTrack: (trackId: string): Promise<CloudOfflineDownloadResult> =>
    ipcRenderer.invoke(CHANNELS.cloudDownloadTrack, trackId),
  cloudRequestTrack: (trackId: string): Promise<CloudRequestResult> =>
    ipcRenderer.invoke(CHANNELS.cloudRequestTrack, trackId),
  cloudRequestAlbum: (albumId: string): Promise<CloudRequestResult> =>
    ipcRenderer.invoke(CHANNELS.cloudRequestAlbum, albumId),
  cloudRequestArtist: (artistId: string): Promise<CloudRequestResult> =>
    ipcRenderer.invoke(CHANNELS.cloudRequestArtist, artistId),
  cloudStreamCacheStatus: (): Promise<StreamCacheStatus> => ipcRenderer.invoke(CHANNELS.cloudStreamCacheStatus),
  cloudClearStreamCache: (): Promise<boolean> => ipcRenderer.invoke(CHANNELS.cloudClearStreamCache),
  cloudSearch: (query: string): Promise<CloudSearchResult | null> => ipcRenderer.invoke(CHANNELS.cloudSearch, query),
  cloudQueueMetadata: (names: string[]): Promise<boolean> => ipcRenderer.invoke(CHANNELS.cloudQueueMetadata, names),
  cloudImportArtist: (artistId: string, name?: string): Promise<string> =>
    ipcRenderer.invoke(CHANNELS.cloudImportArtist, artistId, name),
  cloudImportAlbum: (artistId: string, albumId: string, artistName?: string): Promise<string> =>
    ipcRenderer.invoke(CHANNELS.cloudImportAlbum, artistId, albumId, artistName),
  cloudImportTrack: (artistId: string, trackId: string): Promise<string> =>
    ipcRenderer.invoke(CHANNELS.cloudImportTrack, artistId, trackId),

  accountGetCaptcha: (): Promise<AccountCaptchaResult> => ipcRenderer.invoke(CHANNELS.accountGetCaptcha),
  accountRegister: (input: AccountRegisterInput): Promise<AccountAuthResult> =>
    ipcRenderer.invoke(CHANNELS.accountRegister, input),
  accountLogin: (input: AccountLoginInput): Promise<AccountAuthResult> =>
    ipcRenderer.invoke(CHANNELS.accountLogin, input),
  accountDeviceStart: (): Promise<AccountDeviceStartResult> => ipcRenderer.invoke(CHANNELS.accountDeviceStart),
  accountDeviceCancel: (): Promise<AccountStatus> => ipcRenderer.invoke(CHANNELS.accountDeviceCancel),
  accountOpenDevicePage: (): Promise<boolean> => ipcRenderer.invoke(CHANNELS.accountOpenDevicePage),
  accountSignOut: (): Promise<AccountStatus> => ipcRenderer.invoke(CHANNELS.accountSignOut),
  accountRefresh: (): Promise<AccountStatus> => ipcRenderer.invoke(CHANNELS.accountRefresh),

  telegramConnect: (token: string): Promise<TelegramStatus> => ipcRenderer.invoke(CHANNELS.telegramConnect, token),
  telegramSetServerUrl: (url: string): Promise<TelegramStatus> =>
    ipcRenderer.invoke(CHANNELS.telegramSetServerUrl, url),
  telegramSetProxyUrl: (url: string): Promise<TelegramStatus> =>
    ipcRenderer.invoke(CHANNELS.telegramSetProxyUrl, url),
  telegramDisconnect: (): Promise<TelegramStatus> => ipcRenderer.invoke(CHANNELS.telegramDisconnect),
  telegramSync: (): Promise<TelegramSyncResult> => ipcRenderer.invoke(CHANNELS.telegramSync),

  importPick: (mode: 'files' | 'folder'): Promise<ImportResult | null> => ipcRenderer.invoke(CHANNELS.importPick, mode),
  importPaths: (paths: string[]): Promise<ImportResult> => ipcRenderer.invoke(CHANNELS.importPaths, paths),
  importPickSource: (mode: 'files' | 'folder'): Promise<string[] | null> =>
    ipcRenderer.invoke(CHANNELS.importPickSource, mode),
  importPreviewRemoval: (batchIds: string[]): Promise<ImportRemovalPreview> =>
    ipcRenderer.invoke(CHANNELS.importPreviewRemoval, batchIds),
  importApplyRemoval: (batchIds: string[], planHash: string): Promise<ImportRemovalResult> =>
    ipcRenderer.invoke(CHANNELS.importApplyRemoval, batchIds, planHash),
  importPreviewLegacyCleanup: (
    batchId: string,
    paths: string[],
    options?: ImportLegacyCleanupOptions
  ): Promise<ImportRemovalPreview> =>
    ipcRenderer.invoke(CHANNELS.importPreviewLegacyCleanup, batchId, paths, options),
  importApplyLegacyCleanup: (
    batchId: string,
    paths: string[],
    planHash: string,
    options?: ImportLegacyCleanupApplyOptions
  ): Promise<ImportRemovalResult> =>
    ipcRenderer.invoke(CHANNELS.importApplyLegacyCleanup, batchId, paths, planHash, options),
  importPreviewRestore: (backupId: string): Promise<ImportRestorePreview> =>
    ipcRenderer.invoke(CHANNELS.importPreviewRestore, backupId),
  importApplyRestore: (backupId: string, planHash: string): Promise<ImportRestoreResult> =>
    ipcRenderer.invoke(CHANNELS.importApplyRestore, backupId, planHash),

  historyRecordPlay: (trackId: string): void => {
    ipcRenderer.send(CHANNELS.historyRecordPlay, trackId);
  },
  addRecentSearch: (query: string): Promise<HistoryState> => ipcRenderer.invoke(CHANNELS.addRecentSearch, query),
  removeRecentSearch: (query: string): Promise<HistoryState> => ipcRenderer.invoke(CHANNELS.removeRecentSearch, query),
  clearRecentSearches: (): Promise<HistoryState> => ipcRenderer.invoke(CHANNELS.clearRecentSearches),

  downloadDirectUrl: (input: DirectUrlInput) => ipcRenderer.invoke(CHANNELS.downloadDirectUrl, input),
  smartDownload: (trackId: string): Promise<SmartDownloadResult> =>
    ipcRenderer.invoke(CHANNELS.smartDownload, trackId),
  smartDownloadTracks: (trackIds: string[], limit?: number): Promise<void> =>
    ipcRenderer.invoke(CHANNELS.smartDownloadTracks, trackIds, limit),
  findLegalSources: (trackId: string): Promise<LegalSourceMatch[]> =>
    ipcRenderer.invoke(CHANNELS.findLegalSources, trackId),
  downloadArchiveMatch: (trackId: string, match: LegalSourceMatch): Promise<DownloadTask> =>
    ipcRenderer.invoke(CHANNELS.downloadArchiveMatch, trackId, match),
  enqueueTrackDownload: (trackId: string): Promise<DownloadTask> =>
    ipcRenderer.invoke(CHANNELS.enqueueTrackDownload, trackId),
  pauseDownload: (trackId: string): Promise<boolean> => ipcRenderer.invoke(CHANNELS.pauseDownload, trackId),
  resumeDownload: (trackId: string): Promise<boolean> => ipcRenderer.invoke(CHANNELS.resumeDownload, trackId),
  cancelDownload: (trackId: string): Promise<boolean> => ipcRenderer.invoke(CHANNELS.cancelDownload, trackId),
  retryDownload: (trackId: string): Promise<boolean> => ipcRenderer.invoke(CHANNELS.retryDownload, trackId),
  removeDownload: (trackId: string): Promise<void> => ipcRenderer.invoke(CHANNELS.removeDownload, trackId),
  pauseAllDownloads: (): Promise<number> => ipcRenderer.invoke(CHANNELS.pauseAllDownloads),
  resumeAllDownloads: (): Promise<number> => ipcRenderer.invoke(CHANNELS.resumeAllDownloads),
  stopAllDownloads: (): Promise<number> => ipcRenderer.invoke(CHANNELS.stopAllDownloads),
  retryAllFailedDownloads: (): Promise<number> => ipcRenderer.invoke(CHANNELS.retryAllFailedDownloads),
  clearFinishedDownloads: (): Promise<number> => ipcRenderer.invoke(CHANNELS.clearFinishedDownloads),
  getStorageSummary: (): Promise<StorageSummary> => ipcRenderer.invoke(CHANNELS.storageSummary),

  searchArchive: (query: string, options?: { page?: number; rows?: number }): Promise<ArchiveSearchItem[]> =>
    ipcRenderer.invoke(CHANNELS.searchArchive, query, options),
  getArchiveItem: (identifier: string): Promise<ArchiveItem> => ipcRenderer.invoke(CHANNELS.getArchiveItem, identifier),
  archiveDownloadRelease: (identifier: string) => ipcRenderer.invoke(CHANNELS.archiveDownloadRelease, identifier),
  archiveDownloadTrack: (identifier: string, fileName: string): Promise<DownloadTask> =>
    ipcRenderer.invoke(CHANNELS.archiveDownloadTrack, identifier, fileName),

  torrentSearch: (query: string): Promise<TorrentSearchResult> => ipcRenderer.invoke(CHANNELS.torrentSearch, query),
  torrentPickFile: (): Promise<TorrentPickResult | null> => ipcRenderer.invoke(CHANNELS.torrentPickFile),
  torrentInspectPath: (filePath: string): Promise<TorrentPickResult> =>
    ipcRenderer.invoke(CHANNELS.torrentInspectPath, filePath),
  torrentAddFile: (filePath: string, options?: TorrentAddOptions): Promise<TorrentTask> =>
    ipcRenderer.invoke(CHANNELS.torrentAddFile, filePath, options),
  torrentAddMagnet: (magnet: string, options?: TorrentAddOptions): Promise<TorrentTask> =>
    ipcRenderer.invoke(CHANNELS.torrentAddMagnet, magnet, options),
  torrentAddUrl: (url: string, options?: TorrentAddOptions): Promise<TorrentTask> =>
    ipcRenderer.invoke(CHANNELS.torrentAddUrl, url, options),
  torrentSetSelection: (taskId: string, indices: number[]): Promise<boolean> =>
    ipcRenderer.invoke(CHANNELS.torrentSetSelection, taskId, indices),
  torrentPause: (taskId: string): Promise<boolean> => ipcRenderer.invoke(CHANNELS.torrentPause, taskId),
  torrentResume: (taskId: string): Promise<boolean> => ipcRenderer.invoke(CHANNELS.torrentResume, taskId),
  torrentCancel: (taskId: string): Promise<boolean> => ipcRenderer.invoke(CHANNELS.torrentCancel, taskId),
  torrentRemove: (taskId: string): Promise<void> => ipcRenderer.invoke(CHANNELS.torrentRemove, taskId),
  torrentPauseAll: (): Promise<number> => ipcRenderer.invoke(CHANNELS.torrentPauseAll),
  torrentResumeAll: (): Promise<number> => ipcRenderer.invoke(CHANNELS.torrentResumeAll),
  torrentStopAll: (): Promise<number> => ipcRenderer.invoke(CHANNELS.torrentStopAll),
  torrentClearFinished: (): Promise<number> => ipcRenderer.invoke(CHANNELS.torrentClearFinished),

  searchCatalog: (query: string): Promise<CatalogSearchResult> => ipcRenderer.invoke(CHANNELS.searchCatalog, query),
  ensureAlbumTracklist: (albumId: string, force?: boolean): Promise<AlbumTracklistResult> =>
    ipcRenderer.invoke(CHANNELS.ensureAlbumTracklist, albumId, force),
  enrichArtist: (artistId: string, nameHint?: string | null, force?: boolean): Promise<ArtistProfile | null> =>
    ipcRenderer.invoke(CHANNELS.enrichArtist, artistId, nameHint, force),
  enrichTrack: (trackId: string, force?: boolean): Promise<void> =>
    ipcRenderer.invoke(CHANNELS.enrichTrack, trackId, force),
  enrichLibraryMissing: (force?: boolean): Promise<EnrichmentSummary> =>
    ipcRenderer.invoke(CHANNELS.enrichLibraryMissing, force),
  cancelEnrichment: (): Promise<void> => ipcRenderer.invoke(CHANNELS.cancelEnrichment),
  materializeCatalogTrack: (hit: CatalogTrackHit): Promise<string> =>
    ipcRenderer.invoke(CHANNELS.materializeCatalogTrack, hit),
  ensureCatalogAlbum: (album: CatalogAlbum): Promise<string> => ipcRenderer.invoke(CHANNELS.ensureCatalogAlbum, album),
  ensureCatalogArtist: (artist: CatalogArtist): Promise<string> => ipcRenderer.invoke(CHANNELS.ensureCatalogArtist, artist),
  fetchLyrics: (trackId: string): Promise<LyricsResult | null> => ipcRenderer.invoke(CHANNELS.fetchLyrics, trackId),
  enrichAlbum: (albumId: string, force?: boolean): Promise<AlbumTracklistResult> =>
    ipcRenderer.invoke(CHANNELS.enrichAlbum, albumId, force),
  enrichmentPin: (kind: 'album' | 'artist', id: string, field: string, pinned: boolean): Promise<void> =>
    ipcRenderer.invoke(CHANNELS.enrichmentPin, kind, id, field, pinned),

  onLibraryUpdated: (callback: (library: LibraryData) => void) => subscribe<LibraryData>(CHANNELS.libraryUpdated, callback),
  onPlaylistsUpdated: (callback: (data: PlaylistsData) => void) =>
    subscribe<PlaylistsData>(CHANNELS.playlistsUpdated, callback),
  onScanProgress: (callback: (progress: ScanProgress) => void) =>
    subscribe<ScanProgress>(CHANNELS.scanProgress, callback),
  onUpdateState: (callback: (state: UpdateUiState) => void) => subscribe<UpdateUiState>(CHANNELS.updateState, callback),
  onUpdateProgress: (callback: (download: DownloadInfo) => void) =>
    subscribe<DownloadInfo>(CHANNELS.updateProgress, callback),
  onMediaKey: (callback: (key: MediaKey) => void) => subscribe<MediaKey>(CHANNELS.mediaKey, callback),
  onCloudState: (callback: (status: CloudStatus) => void) => subscribe<CloudStatus>(CHANNELS.cloudState, callback),
  onAccountState: (callback: (status: AccountStatus) => void) =>
    subscribe<AccountStatus>(CHANNELS.accountState, callback),
  onTelegramState: (callback: (status: TelegramStatus) => void) =>
    subscribe<TelegramStatus>(CHANNELS.telegramState, callback),
  onImportsState: (callback: (status: ImportStatus) => void) =>
    subscribe<ImportStatus>(CHANNELS.importsState, callback),
  onImportHistoryState: (callback: (state: ImportManagementState) => void) =>
    subscribe<ImportManagementState>(CHANNELS.importHistoryState, callback),
  onHistoryState: (callback: (state: HistoryState) => void) => subscribe<HistoryState>(CHANNELS.historyState, callback),
  onEnrichmentState: (callback: (state: EnrichmentState) => void) =>
    subscribe<EnrichmentState>(CHANNELS.enrichmentState, callback),
  onEnrichmentProgress: (callback: (progress: EnrichmentProgress) => void) =>
    subscribe<EnrichmentProgress>(CHANNELS.enrichmentProgress, callback),
  onDownloadsState: (callback: (tasks: DownloadTask[]) => void) =>
    subscribe<DownloadTask[]>(CHANNELS.downloadsState, callback),
  onSmartDownloadsState: (callback: (states: Record<string, SmartDownloadState>) => void) =>
    subscribe<Record<string, SmartDownloadState>>(CHANNELS.smartDownloadsState, callback),
  onTorrentState: (callback: (tasks: TorrentTask[]) => void) => subscribe<TorrentTask[]>(CHANNELS.torrentState, callback)
};

contextBridge.exposeInMainWorld('muify', api);
