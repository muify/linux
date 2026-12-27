import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { UpdateManager } from '../src/main/updates';
import type { FetchLike } from '../src/main/updates';
import type { DownloadInfo } from '../src/shared/update-core';
import { makeTempDir, sha256, snapshotFiles } from './helpers';

const temps: string[] = [];
function tempDir(): string {
  const dir = makeTempDir('muify-update-');
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const APP_NAME = 'muify-linux-v1.2.0-x86_64.AppImage';
const DEB_NAME = 'muify-linux-v1.2.0-x86_64.deb';
const APP_URL = `https://github.com/muify/linux/releases/download/v1.2.0/${APP_NAME}`;
const SHA_URL = `https://github.com/muify/linux/releases/download/v1.2.0/${APP_NAME}.sha256`;
const DEB_URL = `https://github.com/muify/linux/releases/download/v1.2.0/${DEB_NAME}`;
const NEW_APPIMAGE = 'NEW-APPIMAGE-BYTES-v1.2.0'.repeat(200);
const SHA_TEXT = `${sha256(NEW_APPIMAGE)}  ${APP_NAME}\n`;

interface Call {
  url: string;
  headers: Record<string, string>;
}

interface ReleasePayload {
  tag_name: string;
  name: string;
  body: string;
  draft: boolean;
  prerelease: boolean;
  published_at: string;
  html_url: string;
  assets: Array<Record<string, unknown>>;
}

function makeRelease(
  overrides: Partial<Pick<ReleasePayload, 'assets' | 'tag_name' | 'prerelease' | 'draft'>> = {}
): ReleasePayload {
  return {
    tag_name: 'v1.2.0',
    name: 'Muify 1.2.0',
    body: 'Bug fixes and a faster library scan.',
    draft: false,
    prerelease: false,
    published_at: '2026-12-20T10:00:00Z',
    html_url: 'https://github.com/muify/linux/releases/tag/v1.2.0',
    assets: [
      { name: APP_NAME, size: NEW_APPIMAGE.length, browser_download_url: APP_URL, content_type: 'application/octet-stream', digest: `sha256:${sha256(NEW_APPIMAGE)}` },
      { name: `${APP_NAME}.sha256`, size: SHA_TEXT.length, browser_download_url: SHA_URL, content_type: 'text/plain' },
      { name: DEB_NAME, size: 123, browser_download_url: DEB_URL, content_type: 'application/vnd.debian.binary-package' }
    ],
    ...overrides
  };
}

function makeFetch(options: { release?: unknown; status?: number; checksumText?: string | null; downloadBody?: string; downloadStatus?: number } = {}) {
  const calls: Call[] = [];
  const releaseStatus = options.status ?? 200;
  const fetchImpl: FetchLike = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, headers });
    if (url === 'https://api.github.com/repos/muify/linux/releases/latest') {
      if (releaseStatus !== 200) return new Response(JSON.stringify({ message: 'error' }), { status: releaseStatus });
      return new Response(JSON.stringify(options.release ?? makeRelease()), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url === SHA_URL) {
      const text = options.checksumText === undefined ? SHA_TEXT : options.checksumText;
      if (text === null) return new Response('missing', { status: 404 });
      return new Response(text, { status: 200 });
    }
    if (url === APP_URL) {
      if (options.downloadStatus && options.downloadStatus !== 200) return new Response('nope', { status: options.downloadStatus });
      return new Response(options.downloadBody ?? NEW_APPIMAGE, { status: 200, headers: { 'Content-Length': String((options.downloadBody ?? NEW_APPIMAGE).length) } });
    }
    return new Response('not found', { status: 404 });
  };
  return { fetchImpl, calls };
}

function seedUserData(root: string): string {
  const files: Record<string, string> = {
    'library.json': JSON.stringify({ version: 1, folders: [{ path: '/music', addedAt: 1, lastScanAt: 2 }], tracks: {}, lastScanAt: 2 }),
    'playlists.json': JSON.stringify({ version: 1, likedTrackIds: [], likedUpdatedAt: 0, playlists: [{ id: 'pl_keep_me', name: 'Keep Me', description: '', trackIds: [], createdAt: 1, updatedAt: 1 }] }),
    'state.json': JSON.stringify({ version: 1, queue: [], currentIndex: -1, shuffle: false, repeat: 'off', volume: 0.8, muted: false, positionMs: 40, recentlyPlayed: [] }),
    'settings.json': JSON.stringify({ version: 1, autoCheckUpdates: true, lastUpdateCheckAt: 1000 }),
    'covers/abc.jpg': 'cover-bytes'
  };
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  return Object.keys(files).join(',');
}

describe('UpdateManager checks', () => {
  it('calls the public GitHub Releases API with a descriptive User-Agent and selects the AppImage', async () => {
    const userData = tempDir();
    const { fetchImpl, calls } = makeFetch();
    const manager = new UpdateManager({ userDataDir: userData, currentVersion: '1.0.0', fetchImpl, now: () => 5555 });
    const state = await manager.checkLatest();
    expect(calls[0].url).toBe('https://api.github.com/repos/muify/linux/releases/latest');
    expect(calls[0].headers['User-Agent']).toBe('Muify/1.0.0 (Linux)');
    expect(calls[0].headers.Accept).toBe('application/vnd.github+json');
    expect(state).toMatchObject({ checking: false, checkedAt: 5555, error: null });
    expect(state.result).toMatchObject({ status: 'available', latestVersion: '1.2.0', kind: 'appimage' });
    expect(state.result?.asset?.name).toBe(APP_NAME);
    expect(state.result?.release?.notes).toContain('faster library scan');
    expect(fs.existsSync(path.join(userData, 'updates'))).toBe(false);
  });

  it('reports up-to-date and ignored releases (pre-release, drafts, missing assets)', async () => {
    const userData = tempDir();
    const current = new UpdateManager({ userDataDir: userData, currentVersion: '1.2.0', fetchImpl: makeFetch().fetchImpl });
    expect((await current.checkLatest()).result?.status).toBe('up-to-date');

    const pre = new UpdateManager({ userDataDir: userData, currentVersion: '1.0.0', fetchImpl: makeFetch({ release: makeRelease({ prerelease: true }) }).fetchImpl });
    expect((await pre.checkLatest()).result).toMatchObject({ status: 'ignored', reason: 'prerelease' });

    const draft = new UpdateManager({ userDataDir: userData, currentVersion: '1.0.0', fetchImpl: makeFetch({ release: makeRelease({ draft: true }) }).fetchImpl });
    expect((await draft.checkLatest()).result).toMatchObject({ status: 'ignored', reason: 'draft' });

    const noAsset = new UpdateManager({ userDataDir: userData, currentVersion: '1.0.0', fetchImpl: makeFetch({ release: makeRelease({ assets: [] }) }).fetchImpl });
    expect((await noAsset.checkLatest()).result).toMatchObject({ status: 'ignored', reason: 'no-compatible-asset' });
  });

  it('maps HTTP and network failures to friendly errors without throwing', async () => {
    const userData = tempDir();
    const missing = new UpdateManager({ userDataDir: userData, currentVersion: '1.0.0', fetchImpl: makeFetch({ status: 404 }).fetchImpl });
    expect(await missing.checkLatest()).toMatchObject({ error: expect.stringMatching(/No releases have been published yet/), result: null, checking: false });
    const limited = new UpdateManager({ userDataDir: userData, currentVersion: '1.0.0', fetchImpl: makeFetch({ status: 403 }).fetchImpl });
    expect((await limited.checkLatest()).error).toMatch(/request limit/i);
    const offline = new UpdateManager({
      userDataDir: userData,
      currentVersion: '1.0.0',
      fetchImpl: async () => {
        throw new TypeError('fetch failed');
      }
    });
    expect((await offline.checkLatest()).error).toMatch(/Couldn’t reach GitHub/);
  });
});

describe('UpdateManager download + verification', () => {
  it('downloads into userData/updates, verifies the .sha256 asset and never touches library/playlist/state/settings files', async () => {
    const root = tempDir();
    const fileNames = seedUserData(root).split(',');
    const before = snapshotFiles(root, fileNames);
    const progress: DownloadInfo[] = [];
    const { fetchImpl, calls } = makeFetch();
    const manager = new UpdateManager({ userDataDir: root, currentVersion: '1.0.0', fetchImpl, onProgress: (info) => progress.push(info) });
    await manager.checkLatest();
    const state = await manager.downloadLatest();

    expect(state.download).toMatchObject({ status: 'ready', verified: true, fileName: APP_NAME, kind: 'appimage', percent: 100, error: null });
    const target = path.join(root, 'updates', APP_NAME);
    expect(state.download?.filePath).toBe(target);
    expect(fs.readFileSync(target, 'utf8')).toBe(NEW_APPIMAGE);
    expect(fs.readdirSync(path.join(root, 'updates'))).toEqual([APP_NAME]);
    expect(calls.some((call) => call.url === SHA_URL && call.headers['User-Agent'] === 'Muify/1.0.0 (Linux)')).toBe(true);
    expect(progress.some((info) => info.status === 'downloading')).toBe(true);
    expect(progress[progress.length - 1]).toMatchObject({ status: 'ready', verified: true, received: NEW_APPIMAGE.length });
    expect(snapshotFiles(root, fileNames)).toEqual(before);
  });

  it('falls back to the asset digest when no checksum asset is attached', async () => {
    const root = tempDir();
    const payload = makeRelease();
    payload.assets = [payload.assets[0]];
    const manager = new UpdateManager({ userDataDir: root, currentVersion: '1.0.0', fetchImpl: makeFetch({ release: payload }).fetchImpl });
    await manager.checkLatest();
    const state = await manager.downloadLatest();
    expect(state.download).toMatchObject({ status: 'ready', verified: true });
  });

  it('keeps a downloaded file when no checksum is published, clearly marked unverified', async () => {
    const root = tempDir();
    const payload = makeRelease();
    payload.assets = [{ ...payload.assets[0], digest: null }];
    const manager = new UpdateManager({ userDataDir: root, currentVersion: '1.0.0', fetchImpl: makeFetch({ release: payload }).fetchImpl });
    await manager.checkLatest();
    const state = await manager.downloadLatest();
    expect(state.download).toMatchObject({ status: 'ready', verified: false, error: null });
    expect(fs.existsSync(state.download!.filePath!)).toBe(true);
  });

  it('deletes the download and reports an error when the SHA-256 checksum does not match', async () => {
    const root = tempDir();
    seedUserData(root);
    const before = snapshotFiles(root, ['library.json', 'playlists.json', 'state.json', 'settings.json']);
    const manager = new UpdateManager({
      userDataDir: root,
      currentVersion: '1.0.0',
      fetchImpl: makeFetch({ checksumText: `${'0'.repeat(64)}  ${APP_NAME}\n` }).fetchImpl
    });
    await manager.checkLatest();
    const state = await manager.downloadLatest();
    expect(state.download).toMatchObject({ status: 'error', verified: false });
    expect(state.download?.error).toMatch(/did not match its published SHA-256/);
    expect(fs.existsSync(path.join(root, 'updates', APP_NAME))).toBe(false);
    expect(fs.existsSync(path.join(root, 'updates', `${APP_NAME}.part`))).toBe(false);
    expect(snapshotFiles(root, Object.keys(before))).toEqual(before);
    await expect(manager.installDownloaded()).rejects.toThrow(/no downloaded update/i);
  });

  it('handles download HTTP failures and missing prior check cleanly', async () => {
    const root = tempDir();
    const noCheck = new UpdateManager({ userDataDir: root, currentVersion: '1.0.0', fetchImpl: makeFetch().fetchImpl });
    await expect(noCheck.downloadLatest()).rejects.toThrow(/Check for updates first/);
    const manager = new UpdateManager({ userDataDir: root, currentVersion: '1.0.0', fetchImpl: makeFetch({ downloadStatus: 500 }).fetchImpl });
    await manager.checkLatest();
    const state = await manager.downloadLatest();
    expect(state.download).toMatchObject({ status: 'error' });
    expect(state.download?.error).toMatch(/HTTP 500/);
  });
});

describe('UpdateManager install', () => {
  it('reveals a .deb download with the exact apt command and leaves userData untouched', async () => {
    const root = tempDir();
    const fileNames = seedUserData(root).split(',');
    const before = snapshotFiles(root, fileNames);
    // Make the AppImage asset unavailable so the deb is chosen, and route the deb download.
    const payload = makeRelease();
    payload.assets = [
      { name: DEB_NAME, size: 9, browser_download_url: DEB_URL, content_type: 'application/vnd.debian.binary-package' },
      { name: `${APP_NAME}.sha256`, size: SHA_TEXT.length, browser_download_url: SHA_URL, content_type: 'text/plain' }
    ];
    const fetch = makeFetch({ release: payload });
    const fetchImpl: FetchLike = async (url, init) => {
      if (url === DEB_URL) return new Response('DEB-BYTES', { status: 200, headers: { 'Content-Length': '9' } });
      return fetch.fetchImpl(url, init);
    };
    const manager = new UpdateManager({ userDataDir: root, currentVersion: '1.0.0', fetchImpl });
    await manager.checkLatest();
    const state = await manager.downloadLatest();
    expect(state.result?.kind).toBe('deb');
    expect(state.download).toMatchObject({ status: 'ready', verified: false });
    const installed = await manager.installDownloaded();
    const target = path.join(root, 'updates', DEB_NAME);
    expect(installed.install).toMatchObject({ action: 'revealed', kind: 'deb', filePath: target });
    expect(installed.install?.instructions?.command).toBe('sudo apt install ' + target);
    expect(fs.existsSync(target)).toBe(true);
    expect(snapshotFiles(root, fileNames)).toEqual(before);
  });

  it('atomically replaces a running AppImage next to it and leaves library data intact', async () => {
    const root = tempDir();
    const userData = path.join(root, 'userdata');
    fs.mkdirSync(userData, { recursive: true });
    const fileNames = seedUserData(userData).split(',');
    const before = snapshotFiles(userData, fileNames);
    const appDir = path.join(root, 'apps');
    fs.mkdirSync(appDir, { recursive: true });
    const appImagePath = path.join(appDir, 'Muify.AppImage');
    fs.writeFileSync(appImagePath, 'OLD-APPIMAGE');
    fs.chmodSync(appImagePath, 0o644);

    const { fetchImpl } = makeFetch();
    const manager = new UpdateManager({ userDataDir: userData, currentVersion: '1.0.0', appImagePath, fetchImpl, pid: 4242 });
    await manager.checkLatest();
    await manager.downloadLatest();
    const state = await manager.installDownloaded();
    expect(state.install).toMatchObject({ action: 'replaced', kind: 'appimage', filePath: appImagePath, instructions: null });
    expect(fs.readFileSync(appImagePath, 'utf8')).toBe(NEW_APPIMAGE);
    expect(fs.statSync(appImagePath).mode & 0o111).not.toBe(0);
    expect(fs.readdirSync(appDir)).toEqual(['Muify.AppImage']);
    expect(fs.existsSync(path.join(userData, 'updates', APP_NAME))).toBe(true);
    expect(snapshotFiles(userData, fileNames)).toEqual(before);
  });

  it('fails install cleanly when there is nothing downloaded', async () => {
    const root = tempDir();
    const manager = new UpdateManager({ userDataDir: root, currentVersion: '1.0.0', fetchImpl: makeFetch().fetchImpl });
    await expect(manager.installDownloaded()).rejects.toThrow(/no downloaded update/i);
  });
});
