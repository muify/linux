import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountService } from '../src/main/account-service';
import type { SafeStorageAdapter } from '../src/main/account-service';
import { CloudService } from '../src/main/cloud-service';
import { CloudClientError } from '../src/main/cloud-client';
import { LibraryService } from '../src/main/library';
import { PlaylistService } from '../src/main/playlists';
import { JsonStore } from '../src/main/store';
import { sanitizeLibraryData, sanitizePlaylistsForSave } from '../src/main/validation';
import { defaultAccountStore, sanitizeAccountStore } from '../src/shared/account';
import type { AccountStoreData } from '../src/shared/account';
import { DEFAULT_CLOUD_BASE_URL, defaultCloudState, sanitizeCloudState } from '../src/shared/cloud';
import type { CloudState } from '../src/shared/cloud';
import { emptyLibrary } from '../src/shared/types';
import type { LibraryData, PlaylistsData } from '../src/shared/types';
import { makeTempDir } from './helpers';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const BASE = DEFAULT_CLOUD_BASE_URL;
const ACCOUNT_TOKEN = 'mfs_account_session_token_123';

function statsJson() {
  return {
    updatedAt: 50,
    artists: { total: 1, followed: 1, saved: 0, metadataDone: 1, metadataPending: 0, metadataError: 0, verified: 0, autoVerified: 1, needsReview: 0, unverified: 0 },
    albums: { total: 1 },
    tracks: { total: 1, withAudio: 1, queued: 0, downloading: 0, failed: 0, needsSource: 0, noAudio: 0 },
    audio: { bytes: 12345 },
    archive: { completionPercent: 100, metadataPercent: 100 },
    jobs: { queued: 0, running: 0, done: 1, failed: 0, needsSource: 0 }
  };
}

function fakeSafeStorage(): SafeStorageAdapter {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plainText: string) => Buffer.from(`enc:${plainText}`, 'utf8'),
    decryptString: (buffer: Buffer) => {
      const value = buffer.toString('utf8');
      if (!value.startsWith('enc:')) throw new Error('bad payload');
      return value.slice(4);
    },
    getSelectedStorageBackend: () => 'gnome_libsecret'
  };
}

async function createIntegrationHarness() {
  const root = makeTempDir('muify-cloud-account-');
  temps.push(root);
  const libraryStore = new JsonStore<LibraryData>(
    path.join(root, 'library.json'),
    emptyLibrary,
    (raw) => sanitizeLibraryData(raw)
  );
  const playlistStore = new JsonStore<PlaylistsData>(
    path.join(root, 'playlists.json'),
    () => ({ version: 1, likedTrackIds: [], likedUpdatedAt: 0, playlists: [] }),
    (raw) => {
      try {
        return sanitizePlaylistsForSave(raw);
      } catch {
        return null;
      }
    }
  );
  const cloudStore = new JsonStore<CloudState>(
    path.join(root, 'cloud.json'),
    defaultCloudState,
    (raw) => sanitizeCloudState(raw)
  );
  const accountStore = new JsonStore<AccountStoreData>(
    path.join(root, 'account.json'),
    defaultAccountStore,
    (raw) => sanitizeAccountStore(raw)
  );
  await Promise.all([libraryStore.load(), playlistStore.load(), cloudStore.load(), accountStore.load()]);
  await cloudStore.save({ ...defaultCloudState(), baseUrl: BASE });

  const libraryService = new LibraryService(libraryStore, path.join(root, 'covers'));
  const playlistService = new PlaylistService(playlistStore, {});
  const calls: Array<{ url: string; method: string; authorization: string; body: string | null }> = [];
  let rejectCloud = false;
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const href = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const authorization =
      Object.entries(headers).find(([key]) => key.toLowerCase() === 'authorization')?.[1] ?? '';
    calls.push({
      url: href,
      method: init?.method ?? 'GET',
      authorization,
      body: typeof init?.body === 'string' ? init.body : null
    });
    const pathname = new URL(href).pathname;
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

    if (pathname === '/v1/auth/config') {
      return json({ googleEnabled: false, minPasswordLength: 10, captchaRequired: true });
    }
    if (pathname === '/v1/auth/captcha') return json({ id: 'cap-1', prompt: '7 + 5 = ?' });
    if (pathname === '/v1/auth/register') {
      return json({
        token: ACCOUNT_TOKEN,
        user: {
          id: 'user-1',
          email: null,
          username: 'listener',
          displayName: 'listener',
          plan: 'free',
          status: 'active'
        },
        usage: {
          day: '2026-12-29',
          resetsInMs: 3_600_000,
          plan: 'free',
          streams: { used: 1, limit: 100 },
          downloads: { used: 0, limit: 2 },
          downloadBytes: 0,
          downloadQuotaBytes: null
        }
      });
    }
    if (pathname === '/v1/auth/me') {
      if (authorization !== `Bearer ${ACCOUNT_TOKEN}`) {
        return json({ error: { code: 'unauthorized', message: 'Missing or invalid bearer token' } }, 401);
      }
      return json({
        kind: 'user',
        plan: 'free',
        user: { id: 'user-1', email: null, username: 'listener', displayName: 'listener', plan: 'free', status: 'active' },
        usage: {
          day: '2026-12-29',
          resetsInMs: 3_600_000,
          plan: 'free',
          streams: { used: 1, limit: 100 },
          downloads: { used: 0, limit: 2 },
          downloadBytes: 0,
          downloadQuotaBytes: null
        },
        sessions: []
      });
    }
    if (pathname === '/v1/stats') {
      if (authorization !== `Bearer ${ACCOUNT_TOKEN}`) {
        return json({ error: { code: 'unauthorized', message: 'Missing or invalid bearer token' } }, 401);
      }
      return json(statsJson());
    }
    if (pathname === '/v1/tracks/status') {
      if (rejectCloud || authorization !== `Bearer ${ACCOUNT_TOKEN}`) {
        return json({ error: { code: 'unauthorized', message: 'Missing or invalid bearer token' } }, 401);
      }
      return json({ items: [], serverTime: 1000 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const accountStates: unknown[] = [];
  const cloudStates: unknown[] = [];
  const accountService = new AccountService({
    store: accountStore,
    cloudStore,
    safeStorage: fakeSafeStorage(),
    fetchImpl: fakeFetch,
    platform: 'linux',
    onState: (status) => accountStates.push(status),
    onSignedIn: async ({ baseUrl }) => {
      await cloudService.configure({ baseUrl });
    },
    onAuthChanged: () => {
      cloudService.notifyAuthChanged();
    }
  });
  const cloudService = new CloudService({
    store: cloudStore,
    libraryService,
    playlistService,
    userDataDir: root,
    fetchImpl: fakeFetch,
    onState: (status) => cloudStates.push(status),
    tokenProvider: () => accountService.getActiveToken(),
    onUnauthorized: () => accountService.markExpired()
  });

  return {
    root,
    accountStore,
    cloudStore,
    libraryService,
    playlistService,
    accountService,
    cloudService,
    calls,
    accountStates,
    cloudStates,
    setRejectCloud: (value: boolean) => {
      rejectCloud = value;
    }
  };
}

describe('CloudService + account session token', () => {
  it('configures the cloud with the account token without persisting it in CloudState', async () => {
    const h = await createIntegrationHarness();
    const tokenProvider = vi.fn(() => 'mfs_provider_token');
    const onUnauthorized = vi.fn();
    const cloudService = new CloudService({
      store: h.cloudStore,
      libraryService: h.libraryService,
      playlistService: h.playlistService,
      userDataDir: h.root,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const pathname = new URL(String(input)).pathname;
        if (pathname === '/v1/stats') {
          return new Response(JSON.stringify(statsJson()), { status: 200 });
        }
        if (pathname === '/v1/tracks/status') {
          const headers = (init?.headers ?? {}) as Record<string, string>;
          expect(headers.Authorization).toBe('Bearer mfs_provider_token');
          return new Response(JSON.stringify({ items: [], serverTime: 1000 }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch,
      tokenProvider,
      onUnauthorized
    });
    const status = await cloudService.configure({ baseUrl: BASE });
    expect(status).toMatchObject({ enabled: true, hasToken: true });
    expect(cloudService.isCloudConfigured()).toBe(true);
    expect(cloudService.getState().token).toBe('');
    expect(h.cloudStore.get().token).toBe('');
    await expect(cloudService.fetchTrackStatuses(['tr-1'])).resolves.toEqual([]);

    const disconnected = await cloudService.disconnect();
    expect(disconnected).toMatchObject({ enabled: false, hasToken: false });
    expect(cloudService.isCloudConfigured()).toBe(false);
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('marks the account session expired when the cloud API returns 401', async () => {
    const h = await createIntegrationHarness();
    await h.accountService.init({ refresh: false });

    const captcha = await h.accountService.getCaptcha();
    expect(captcha.ok).toBe(true);
    const created = await h.accountService.register({
      username: 'listener',
      password: 'correct horse battery',
      captchaId: captcha.captcha!.id,
      captchaAnswer: '12'
    });
    expect(created.ok).toBe(true);
    expect(h.accountService.getActiveToken()).toBe(ACCOUNT_TOKEN);
    expect(h.cloudService.status()).toMatchObject({ enabled: true, hasToken: true, baseUrl: BASE });
    expect(h.cloudStore.get().token).toBe('');
    expect(h.calls.some((call) => call.url === `${BASE}/v1/stats` && call.authorization === `Bearer ${ACCOUNT_TOKEN}`)).toBe(
      true
    );
    await expect(h.cloudService.fetchTrackStatuses(['tr-1'])).resolves.toEqual([]);

    h.setRejectCloud(true);
    const error = await h.cloudService.fetchTrackStatuses(['tr-1']).catch((caught) => caught);
    expect(error).toBeInstanceOf(CloudClientError);
    expect(error).toMatchObject({ status: 401 });
    expect(h.accountService.getStatus()).toMatchObject({
      signedIn: false,
      expired: true,
      username: 'listener'
    });
    expect(h.accountService.getActiveToken()).toBeNull();
    expect(h.cloudService.status()).toMatchObject({ enabled: true, hasToken: false });
    const persistedAccount = JSON.parse(fs.readFileSync(path.join(h.root, 'account.json'), 'utf8'));
    expect(persistedAccount.session.expired).toBe(true);
    const lastAccountState = h.accountStates[h.accountStates.length - 1] as { expired: boolean; signedIn: boolean };
    expect(lastAccountState).toMatchObject({ expired: true, signedIn: false });
  });
});
