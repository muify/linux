import type { LibraryData, PersistedPlaybackState, PlaylistsData, ScanProgress, Settings } from './types';
import type { DownloadInfo, UpdateUiState } from './update-core';

/** Typed contract between the sandboxed preload bridge and the renderer. */

export type MediaKey = 'playpause' | 'next' | 'prev' | 'stop';

export interface BootstrapData {
  appVersion: string;
  electronVersion: string;
  chromeVersion: string;
  nodeVersion: string;
  platform: string;
  isPackaged: boolean;
  userDataPath: string;
  library: LibraryData;
  playlists: PlaylistsData;
  settings: Settings;
  playbackState: PersistedPlaybackState | null;
  updateState: UpdateUiState;
  scan: ScanProgress | null;
}

export interface SettingsPatch {
  autoCheckUpdates: boolean;
}

export interface MuifyApi {
  bootstrap(): Promise<BootstrapData>;

  /** Add folders (absolute paths) or open the native folder picker when omitted/empty. */
  addFolders(paths?: string[]): Promise<LibraryData>;
  removeFolder(folderPath: string): Promise<LibraryData>;
  rescan(): Promise<void>;

  /** Resolve the absolute path of a File from a drag-and-drop operation. */
  getPathForFile(file: File): string;

  savePlaylists(data: PlaylistsData): Promise<PlaylistsData>;
  saveSettings(patch: SettingsPatch): Promise<Settings>;
  /** Fire-and-forget atomic save of playback + queue state. */
  savePlaybackState(state: PersistedPlaybackState): void;

  /** Opens an https URL in the system browser (restricted to Muify's GitHub pages). */
  openExternal(url: string): Promise<boolean>;
  copyText(text: string): Promise<boolean>;

  checkForUpdates(manual: boolean): Promise<UpdateUiState>;
  downloadUpdate(): Promise<UpdateUiState>;
  /** Install/replace a running AppImage, or reveal the download with instructions. */
  installUpdate(): Promise<UpdateUiState>;

  onLibraryUpdated(callback: (library: LibraryData) => void): () => void;
  onScanProgress(callback: (progress: ScanProgress) => void): () => void;
  onUpdateState(callback: (state: UpdateUiState) => void): () => void;
  onUpdateProgress(callback: (download: DownloadInfo) => void): () => void;
  onMediaKey(callback: (key: MediaKey) => void): () => void;
}

export const IPC = {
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
