import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, constants as fsConstants, readFileSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  downloadTargetPath,
  evaluateRelease,
  findChecksumAsset,
  installInstructions,
  isTrustedDownloadUrl,
  parseChecksumText,
  parseDigest,
  planAppImageInstall,
  updatesDirectory
} from '../shared/update-core';
import type {
  DownloadInfo,
  InstallInfo,
  ReleaseAsset,
  ReleaseInfo,
  UpdateAssetKind,
  UpdateCheckResult,
  UpdateUiState
} from '../shared/update-core';
import { GITHUB_RELEASES_API } from '../shared/types';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface UpdateManagerOptions {
  userDataDir: string;
  currentVersion: string;
  appImagePath?: string | null;
  fetchImpl?: FetchLike;
  now?: () => number;
  pid?: number;
  onStateChanged?: (state: UpdateUiState) => void;
  onProgress?: (download: DownloadInfo) => void;
}

interface AvailableRelease {
  release: ReleaseInfo;
  asset: ReleaseAsset;
  kind: UpdateAssetKind;
}

interface ReadyDownload {
  filePath: string;
  asset: ReleaseAsset;
  kind: UpdateAssetKind;
  release: ReleaseInfo;
  verified: boolean;
}

interface VerificationResult {
  verified: boolean;
  method: 'sha256-asset' | 'digest' | 'none';
  error: string | null;
}

export class UpdateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UpdateError';
  }
}

const MAX_CHECKSUM_BYTES = 128 * 1024;
const MAX_RELEASE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_UPDATE_BYTES = 512 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;
const CHECK_TIMEOUT_MS = 20 * 1000;
const UPDATE_STATE_FILE = 'update-state.json';

function userAgentFor(version: string): string {
  return `Muify/${version} (Linux)`;
}

export async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function friendlyNetworkError(error: unknown): string {
  if (error instanceof UpdateError) return error.message;
  const name = (error as { name?: string } | null)?.name;
  if (name === 'TimeoutError' || name === 'AbortError') {
    return 'GitHub took too long to respond. Check your connection and try again.';
  }
  return 'Couldn’t reach GitHub. Check your internet connection and try again.';
}

function clampPercent(received: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((received / total) * 1000) / 10));
}

/**
 * Owns the in-app update workflow. It is deliberately free of Electron imports
 * so tests can exercise the real check/download/verify/install code against a
 * temporary userData directory and a mocked GitHub API.
 *
 * It only ever writes inside `<userData>/updates`, a small update-state.json
 * cache next to it (and the AppImage's own directory when self-replacing), so
 * library.json, playlists.json, state.json and settings.json are never modified
 * by an update.
 */
export class UpdateManager {
  private readonly userDataDir: string;
  private readonly currentVersion: string;
  private readonly appImagePath: string | null;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly pid: number;
  private readonly onStateChanged?: (state: UpdateUiState) => void;
  private readonly onProgress?: (download: DownloadInfo) => void;

  private checking = false;
  private checkedAt: number | null = null;
  private result: UpdateCheckResult | null = null;
  private error: string | null = null;
  private download: DownloadInfo | null = null;
  private install: InstallInfo | null = null;
  private available: AvailableRelease | null = null;
  private ready: ReadyDownload | null = null;
  private checkPromise: Promise<UpdateUiState> | null = null;
  private downloadPromise: Promise<UpdateUiState> | null = null;
  private lastProgressEmit = 0;

  constructor(options: UpdateManagerOptions) {
    this.userDataDir = options.userDataDir;
    this.currentVersion = options.currentVersion;
    this.appImagePath =
      typeof options.appImagePath === 'string' && path.isAbsolute(options.appImagePath) ? options.appImagePath : null;
    // Main-process HTTP client, not a UI component: update states/errors are surfaced in the UI.
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init)); // ui-craft-detect-ignore
    this.now = options.now ?? (() => Date.now());
    this.pid = options.pid ?? process.pid;
    this.onStateChanged = options.onStateChanged;
    this.onProgress = options.onProgress;
    this.restorePersistedState();
  }

  /**
   * Restore the last successful check result so a cold start inside the 1 h
   * automatic-check window still shows a previously discovered update.
   */
  private restorePersistedState(): void {
    try {
      const raw = readFileSync(path.join(this.userDataDir, UPDATE_STATE_FILE), 'utf8');
      if (raw.length > MAX_RELEASE_FILE_BYTES) return;
      const parsed = JSON.parse(raw) as { checkedAt?: unknown; result?: unknown };
      if (typeof parsed !== 'object' || parsed === null) return;
      const result = parsed.result as UpdateCheckResult | null;
      if (!result || typeof result !== 'object') return;
      if (result.status !== 'available' && result.status !== 'up-to-date' && result.status !== 'ignored') return;
      if (result.currentVersion !== this.currentVersion) return;
      this.result = result;
      this.checkedAt = typeof parsed.checkedAt === 'number' && Number.isFinite(parsed.checkedAt) ? parsed.checkedAt : null;
      if (result.status === 'available' && result.release && result.asset && result.kind) {
        this.available = { release: result.release, asset: result.asset, kind: result.kind };
      }
    } catch {
      // Missing or corrupt update cache is harmless; the next check rewrites it.
    }
  }

  private async persistState(): Promise<void> {
    try {
      await fs.writeFile(
        path.join(this.userDataDir, UPDATE_STATE_FILE),
        JSON.stringify({ checkedAt: this.checkedAt, result: this.result }),
        'utf8'
      );
    } catch {
      // Best-effort cache only; update checks still work without it.
    }
  }

  getDownloadDirectory(): string {
    return updatesDirectory(this.userDataDir);
  }

  getUiState(): UpdateUiState {
    return {
      currentVersion: this.currentVersion,
      checking: this.checking,
      checkedAt: this.checkedAt,
      result: this.result,
      error: this.error,
      download: this.download,
      install: this.install,
      appImagePath: this.appImagePath
    };
  }

  private emitState(): void {
    this.onStateChanged?.(this.getUiState());
  }

  private emitProgress(download: DownloadInfo, force = false): void {
    const nowMs = Date.now();
    if (!force && nowMs - this.lastProgressEmit < 80) return;
    this.lastProgressEmit = nowMs;
    this.onProgress?.({ ...download });
  }

  private async readJsonResponse(response: Response, label: string): Promise<unknown> {
    const text = await response.text();
    if (text.length > MAX_RELEASE_FILE_BYTES) throw new UpdateError(`${label} was unexpectedly large.`);
    try {
      return JSON.parse(text);
    } catch {
      throw new UpdateError(`GitHub returned a ${label} that Muify could not read.`);
    }
  }

  /** Fetch the latest release from GitHub and evaluate it against this build. */
  checkLatest(): Promise<UpdateUiState> {
    if (this.checkPromise) return this.checkPromise;
    this.checkPromise = this.runCheck().finally(() => {
      this.checkPromise = null;
    });
    return this.checkPromise;
  }

  private async runCheck(): Promise<UpdateUiState> {
    this.checking = true;
    this.error = null;
    this.install = null;
    this.emitState();
    let nextResult: UpdateCheckResult | null = null;
    let nextAvailable: AvailableRelease | null = null;
    let nextError: string | null = null;
    try {
      const response = await this.fetchImpl(GITHUB_RELEASES_API, {
        method: 'GET',
        headers: {
          'User-Agent': userAgentFor(this.currentVersion),
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28'
        },
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
      });
      if (response.status === 404) {
        throw new UpdateError('No releases have been published yet. Check back soon.');
      }
      if (response.status === 403 || response.status === 429) {
        throw new UpdateError('GitHub’s request limit was reached. Please try again in a little while.');
      }
      if (!response.ok) {
        throw new UpdateError(`GitHub returned an unexpected response (HTTP ${response.status}).`);
      }
      const payload = await this.readJsonResponse(response, 'release');
      const evaluated = evaluateRelease(this.currentVersion, payload);
      nextResult = evaluated;
      if (evaluated.status === 'available' && evaluated.release && evaluated.asset && evaluated.kind) {
        nextAvailable = { release: evaluated.release, asset: evaluated.asset, kind: evaluated.kind };
      }
    } catch (error) {
      nextError = friendlyNetworkError(error);
    }
    this.checking = false;
    this.checkedAt = this.now();
    this.error = nextError;
    // A transient network/refresh failure must not discard a release that was
    // already found (or a verified download of it). A later successful check
    // replaces this state normally.
    this.result = nextError ? this.result : nextResult;
    this.available = nextError ? this.available : nextAvailable;
    // Keep an already-downloaded file only when a check resolves to the very
    // same asset; otherwise reset the download panel.
    const retained = this.available;
    const keepReady =
      this.ready &&
      this.download &&
      this.download.status === 'ready' &&
      retained &&
      this.ready.asset.name === retained.asset.name &&
      this.ready.asset.downloadUrl === retained.asset.downloadUrl;
    if (!keepReady) {
      this.download = null;
      this.ready = null;
    }
    if (nextError === null) await this.persistState();
    this.emitState();
    return this.getUiState();
  }

  /** Download + verify the release asset found by the last successful check. */
  downloadLatest(): Promise<UpdateUiState> {
    if (this.downloadPromise) return this.downloadPromise;
    this.downloadPromise = this.runDownload().finally(() => {
      this.downloadPromise = null;
    });
    return this.downloadPromise;
  }

  private setDownloadError(base: DownloadInfo, message: string): void {
    this.download = { ...base, status: 'error', error: message };
    this.emitProgress(this.download, true);
    this.emitState();
  }

  private async runDownload(): Promise<UpdateUiState> {
    const available = this.available;
    if (!available) {
      throw new UpdateError('There is no update ready to download. Check for updates first.');
    }
    const { release, asset, kind } = available;
    const targetPath = downloadTargetPath(this.userDataDir, asset.name);
    if (!targetPath) {
      this.download = {
        status: 'error',
        fileName: asset.name,
        kind,
        received: 0,
        total: asset.size,
        percent: 0,
        verified: false,
        filePath: null,
        error: 'The update asset has an unsafe file name.'
      };
      this.emitState();
      return this.getUiState();
    }
    if (asset.size > MAX_UPDATE_BYTES) {
      this.download = {
        status: 'error',
        fileName: asset.name,
        kind,
        received: 0,
        total: asset.size,
        percent: 0,
        verified: false,
        filePath: null,
        error: 'The update file is larger than the safety limit and was not downloaded.'
      };
      this.emitProgress(this.download, true);
      this.emitState();
      return this.getUiState();
    }
    const partPath = `${targetPath}.part`;
    let info: DownloadInfo = {
      status: 'downloading',
      fileName: asset.name,
      kind,
      received: 0,
      total: asset.size,
      percent: 0,
      verified: false,
      filePath: null,
      error: null
    };
    this.install = null;
    this.ready = null;
    this.download = info;
    this.emitProgress(info, true);
    this.emitState();

    let handle: fs.FileHandle | null = null;
    try {
      await fs.mkdir(updatesDirectory(this.userDataDir), { recursive: true, mode: 0o700 });
      await fs.rm(partPath, { force: true });
      const response = await this.fetchImpl(asset.downloadUrl, {
        method: 'GET',
        headers: {
          'User-Agent': userAgentFor(this.currentVersion),
          Accept: 'application/octet-stream'
        },
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
      });
      if (!response.ok) {
        throw new UpdateError(`The download failed (HTTP ${response.status}). Please try again.`);
      }
      if (!isTrustedDownloadUrl(response.url)) {
        throw new UpdateError('The update download was redirected to an untrusted host and was stopped.');
      }
      if (!response.body) throw new UpdateError('The download response was empty.');
      const headerTotal = Number(response.headers.get('content-length') ?? '');
      const total = asset.size > 0 ? asset.size : Number.isFinite(headerTotal) && headerTotal > 0 ? headerTotal : 0;
      if (total > MAX_UPDATE_BYTES) {
        throw new UpdateError('The update file is larger than the safety limit and was not downloaded.');
      }
      info = { ...info, total };
      handle = await fs.open(partPath, 'w', 0o600);
      const reader = response.body.getReader();
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (received + value.byteLength > MAX_UPDATE_BYTES || (total > 0 && received + value.byteLength > total)) {
          throw new UpdateError('The update download exceeded the expected file size and was stopped.');
        }
        await handle.write(value);
        received += value.byteLength;
        info = { ...info, received, percent: clampPercent(received, total) };
        this.download = info;
        this.emitProgress(info);
      }
      await handle.sync();
      await handle.close();
      handle = null;
      if (received === 0) throw new UpdateError('The downloaded update was empty.');
      if (total > 0 && received !== total) {
        throw new UpdateError('The update download was incomplete. Please try again.');
      }
      await fs.rename(partPath, targetPath);
      info = { ...info, received, percent: total > 0 ? clampPercent(received, total) : 100 };
    } catch (error) {
      if (handle) {
        try {
          await handle.close();
        } catch {
          // ignore
        }
      }
      try {
        await fs.rm(partPath, { force: true });
      } catch {
        // ignore cleanup failures
      }
      this.setDownloadError(info, friendlyNetworkError(error));
      return this.getUiState();
    }

    info = { ...info, status: 'verifying', percent: 100 };
    this.download = info;
    this.emitProgress(info, true);
    this.emitState();

    const verification = await this.verifyDownloaded(targetPath, asset, release);
    if (verification.error) {
      try {
        await fs.rm(targetPath, { force: true });
      } catch {
        // ignore
      }
      this.setDownloadError({ ...info, status: 'verifying' }, verification.error);
      return this.getUiState();
    }
    const readyInfo: DownloadInfo = {
      ...info,
      status: 'ready',
      percent: 100,
      verified: verification.verified,
      filePath: targetPath,
      error: null
    };
    this.download = readyInfo;
    this.ready = { filePath: targetPath, asset, kind, release, verified: verification.verified };
    this.emitProgress(readyInfo, true);
    this.emitState();
    return this.getUiState();
  }

  private async verifyDownloaded(
    filePath: string,
    asset: ReleaseAsset,
    release: ReleaseInfo
  ): Promise<VerificationResult> {
    const checksumAsset = findChecksumAsset(release.assets, asset.name);
    let expected: string | null = null;
    let method: VerificationResult['method'] = 'none';
    if (checksumAsset) {
      method = 'sha256-asset';
      try {
        const response = await this.fetchImpl(checksumAsset.downloadUrl, {
          method: 'GET',
          headers: {
            'User-Agent': userAgentFor(this.currentVersion),
            Accept: 'application/octet-stream'
          },
          signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
        });
        if (!response.ok) throw new UpdateError(`Checksum download failed (HTTP ${response.status}).`);
        if (!isTrustedDownloadUrl(response.url)) {
          throw new UpdateError('The checksum download was redirected to an untrusted host.');
        }
        const text = await response.text();
        if (text.length > MAX_CHECKSUM_BYTES) throw new UpdateError('Checksum file was unexpectedly large.');
        expected = parseChecksumText(text, asset.name);
        if (!expected) {
          return { verified: false, method, error: 'The published checksum file could not be read.' };
        }
      } catch (error) {
        if (error instanceof UpdateError && error.message.startsWith('The published checksum')) throw error;
        return {
          verified: false,
          method,
          error: error instanceof UpdateError ? error.message : 'Couldn’t download the checksum file for verification.'
        };
      }
    } else {
      const digest = parseDigest(asset.digest);
      if (digest) {
        expected = digest;
        method = 'digest';
      }
    }
    if (!expected) {
      // No checksum was published with this release; keep the file and tell
      // the user honestly that it could not be verified.
      return { verified: false, method: 'none', error: null };
    }
    let actual: string;
    try {
      actual = await sha256File(filePath);
    } catch {
      return { verified: false, method, error: 'Muify couldn’t read the downloaded file to verify it.' };
    }
    if (actual !== expected) {
      return {
        verified: false,
        method,
        error: 'The downloaded update did not match its published SHA-256 checksum. The file was removed.'
      };
    }
    return { verified: true, method, error: null };
  }

  /**
   * Install the verified download. When running from an AppImage this atomically
   * replaces the running AppImage file (the caller respawns it). Otherwise it
   * returns instructions for the user; the caller reveals the file in the file
   * manager. Never touches library or playlist data.
   */
  async installDownloaded(): Promise<UpdateUiState> {
    const ready = this.ready;
    if (!ready || !this.download || this.download.status !== 'ready') {
      throw new UpdateError('There is no downloaded update ready to install.');
    }
    let stat;
    try {
      stat = await fs.stat(ready.filePath);
    } catch {
      throw new UpdateError('The downloaded update file is no longer available. Please download it again.');
    }
    if (!stat.isFile() || stat.size === 0) {
      throw new UpdateError('The downloaded update file is invalid. Please download it again.');
    }
    if (!ready.verified) {
      throw new UpdateError(
        'This update could not be verified against a published SHA-256 checksum, so it was not installed.'
      );
    }

    if (this.appImagePath && ready.kind === 'appimage') {
      // Random staging name + exclusive create: a shared-writable directory cannot
      // pre-plant a symlink for us to overwrite. Never replace an AppImage with a .deb.
      const nonce = randomBytes(8).toString('hex');
      const plan = planAppImageInstall(this.appImagePath, this.pid, nonce);
      if (!plan) throw new UpdateError('Muify could not determine where to place the updated AppImage.');
      try {
        await fs.rm(plan.stagingPath, { force: true });
        await fs.copyFile(ready.filePath, plan.stagingPath, fsConstants.COPYFILE_EXCL);
        const stagedStat = await fs.lstat(plan.stagingPath);
        if (!stagedStat.isFile() || stagedStat.isSymbolicLink()) {
          throw new UpdateError('The update staging file was not created safely.');
        }
        await fs.chmod(plan.stagingPath, 0o755);
        const staged = await fs.open(plan.stagingPath, fsConstants.O_RDWR | fsConstants.O_NOFOLLOW);
        try {
          await staged.sync();
        } finally {
          await staged.close();
        }
        await fs.rename(plan.stagingPath, plan.targetPath);
      } catch (error) {
        try {
          await fs.rm(plan.stagingPath, { force: true });
        } catch {
          // ignore cleanup failures
        }
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS' || code === 'EXDEV') {
          throw new UpdateError(
            'Muify doesn’t have permission to replace the AppImage in its current folder. Move the AppImage to a writable folder or install the .deb package instead.'
          );
        }
        throw new UpdateError('The AppImage could not be replaced. Your existing version is unchanged.');
      }
      this.install = {
        action: 'replaced',
        kind: ready.kind,
        filePath: plan.targetPath,
        message: 'The update was installed. Muify will restart in a moment.',
        instructions: null
      };
    } else {
      this.install = {
        action: 'revealed',
        kind: ready.kind,
        filePath: ready.filePath,
        message:
          ready.kind === 'deb'
            ? 'The Debian package is ready. Install it with the command below, then relaunch Muify.'
            : 'The new AppImage is ready. Make it executable and run it to use the update.',
        instructions: installInstructions(ready.kind, ready.filePath)
      };
    }
    this.emitState();
    return this.getUiState();
  }
}
