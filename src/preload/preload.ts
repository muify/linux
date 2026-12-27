import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type {
  BootstrapData,
  MediaKey,
  MuifyApi,
  SettingsPatch
} from '../shared/api';
import type { LibraryData, PersistedPlaybackState, PlaylistsData, ScanProgress, Settings } from '../shared/types';
import type { DownloadInfo, UpdateUiState } from '../shared/update-core';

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
  libraryUpdated: 'library:updated',
  scanProgress: 'library:scan-progress',
  savePlaylists: 'playlists:save',
  saveSettings: 'settings:save',
  savePlaybackState: 'state:save',
  openExternal: 'external:open',
  copyText: 'clipboard:write',
  checkForUpdates: 'updates:check',
  downloadUpdate: 'updates:download',
  installUpdate: 'updates:install',
  updateState: 'updates:state',
  updateProgress: 'updates:progress',
  mediaKey: 'media:key'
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
  copyText: (text: string): Promise<boolean> => ipcRenderer.invoke(CHANNELS.copyText, text),

  checkForUpdates: (manual: boolean): Promise<UpdateUiState> => ipcRenderer.invoke(CHANNELS.checkForUpdates, manual),
  downloadUpdate: (): Promise<UpdateUiState> => ipcRenderer.invoke(CHANNELS.downloadUpdate),
  installUpdate: (): Promise<UpdateUiState> => ipcRenderer.invoke(CHANNELS.installUpdate),

  onLibraryUpdated: (callback: (library: LibraryData) => void) => subscribe<LibraryData>(CHANNELS.libraryUpdated, callback),
  onScanProgress: (callback: (progress: ScanProgress) => void) =>
    subscribe<ScanProgress>(CHANNELS.scanProgress, callback),
  onUpdateState: (callback: (state: UpdateUiState) => void) => subscribe<UpdateUiState>(CHANNELS.updateState, callback),
  onUpdateProgress: (callback: (download: DownloadInfo) => void) =>
    subscribe<DownloadInfo>(CHANNELS.updateProgress, callback),
  onMediaKey: (callback: (key: MediaKey) => void) => subscribe<MediaKey>(CHANNELS.mediaKey, callback)
};

contextBridge.exposeInMainWorld('muify', api);
