import {
  BrowserWindow,
  Menu,
  app,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  protocol,
  screen,
  session,
  shell
} from 'electron';
import { spawn } from 'node:child_process';
import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import type { BootstrapData, MediaKey } from '../shared/api';
import type { LibraryData, PersistedPlaybackState, PlaylistsData, ScanProgress, Settings } from '../shared/types';
import { defaultSettings, emptyLibrary, emptyPlaylists } from '../shared/types';
import { JsonStore } from './store';
import { LibraryService } from './library';
import { UpdateManager } from './updates';
import {
  ValidationError,
  isAllowedExternalUrl,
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

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_FOLDER_ARGS = 32;

let mainWindow: BrowserWindow | null = null;
let libraryStore: JsonStore<LibraryData>;
let playlistsStore: JsonStore<PlaylistsData>;
let settingsStore: JsonStore<Settings>;
let stateStore: JsonStore<PersistedPlaybackState | null>;
let libraryService: LibraryService;
let updateManager: UpdateManager;
let coversDir = '';
let quittingAfterFlush = false;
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
  const headers = new Headers({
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
          return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
        }
        start = Math.max(0, size - suffix);
        end = size - 1;
        status = 206;
      } else {
        start = Number(match[1]);
        end = match[2] === '' ? size - 1 : Math.min(size - 1, Number(match[2]));
        if (!Number.isFinite(start) || !Number.isFinite(end) || start >= size || start > end) {
          return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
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

async function handleMuifyProtocol(request: Request): Promise<Response> {
  try {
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
      return await serveFile(request, coverPath, mimeForCover(id), true);
    }
    if (url.hostname === 'audio') {
      if (!isValidTrackId(id)) return notFound();
      const track = libraryService.getLibrary().tracks[id];
      if (!track) return notFound();
      return await serveFile(request, track.path, mimeForAudioPath(track.path), false);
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
  });
  void win.loadFile(rendererIndex).catch(logError);
}

function onRendererReady(): void {
  try {
    if (libraryService.getLibrary().folders.length > 0) {
      void libraryService.requestScan().catch((error) => logError('startup scan failed', error));
    }
  } catch (error) {
    logError('startup scan failed', error);
  }
  void runUpdateCheck(false).catch((error) => logError('automatic update check failed', error));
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
    if (!current.autoCheckUpdates) return updateManager.getUiState();
    const last = current.lastUpdateCheckAt;
    if (last !== null && Date.now() - last >= 0 && Date.now() - last < DAY_MS) {
      return updateManager.getUiState();
    }
  }
  const state = await updateManager.checkLatest();
  try {
    const latest = settingsStore.get();
    await settingsStore.save({ ...latest, lastUpdateCheckAt: Date.now() });
  } catch (error) {
    logError('could not persist update check timestamp', error);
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
      playlists: playlistsStore.get(),
      settings: settingsStore.get(),
      playbackState: playback,
      updateState: updateManager.getUiState(),
      scan: libraryService.getProgress()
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
    scheduleScan();
    return updated;
  });

  ipcMain.handle(CHANNELS.removeFolder, async (_event, rawPath: unknown): Promise<LibraryData> => {
    if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > 4096) {
      throw new ValidationError('Invalid folder path.');
    }
    const updated = await libraryService.removeFolder(rawPath);
    scheduleScan();
    return updated;
  });

  ipcMain.handle(CHANNELS.rescan, (): void => {
    scheduleScan();
  });

  ipcMain.handle(CHANNELS.savePlaylists, async (_event, raw: unknown): Promise<PlaylistsData> => {
    const clean = sanitizePlaylistsForSave(raw);
    await playlistsStore.save(clean);
    return clean;
  });

  ipcMain.handle(CHANNELS.saveSettings, async (_event, raw: unknown): Promise<Settings> => {
    const patch = sanitizeSettingsPatch(raw);
    const current = settingsStore.get();
    const next: Settings = { ...current, autoCheckUpdates: patch.autoCheckUpdates };
    await settingsStore.save(next);
    if (patch.autoCheckUpdates) {
      void runUpdateCheck(false).catch((error) => logError('automatic update check failed', error));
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
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

async function initServices(): Promise<void> {
  const userData = app.getPath('userData');
  const covers = path.join(userData, 'covers');
  await fs.mkdir(covers, { recursive: true, mode: 0o700 });
  coversDir = covers;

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

  await Promise.all([libraryStore.load(), playlistsStore.load(), settingsStore.load(), stateStore.load()]);

  libraryService = new LibraryService(libraryStore, coversDir, {
    onProgress: (progress: ScanProgress) => sendToRenderer(CHANNELS.scanProgress, progress),
    onLibraryUpdated: (library: LibraryData) => sendToRenderer(CHANNELS.libraryUpdated, library)
  });

  updateManager = new UpdateManager({
    userDataDir: userData,
    currentVersion: app.getVersion(),
    appImagePath: process.env.APPIMAGE ?? null,
    onStateChanged: (state) => sendToRenderer(CHANNELS.updateState, state),
    onProgress: (download) => sendToRenderer(CHANNELS.updateProgress, download)
  });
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
    if (quittingAfterFlush || !libraryStore) return;
    event.preventDefault();
    quittingAfterFlush = true;
    void Promise.allSettled([
      libraryStore.flush(),
      playlistsStore.flush(),
      settingsStore.flush(),
      stateStore.flush()
    ]).finally(() => {
      app.quit();
    });
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
  });
}
