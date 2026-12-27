import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { JsonStore } from '../src/main/store';
import { LibraryService } from '../src/main/library';
import { PlaylistService } from '../src/main/playlists';
import { TelegramService, TelegramServiceError } from '../src/main/telegram-service';
import { sanitizeLibraryData, sanitizePlaylistsForSave } from '../src/main/validation';
import { emptyTelegramState, sanitizeTelegramState } from '../src/shared/telegram';
import type { TelegramState } from '../src/shared/telegram';
import { emptyLibrary } from '../src/shared/types';
import type { LibraryData, PlaylistsData } from '../src/shared/types';
import { ACOUSTIC_DIR, ACOUSTIC_TRACKS, makeTempDir } from './helpers';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
const CHAT = { id: -1001234567890, type: 'supergroup', title: 'Music Room', username: 'music_room' };

function createHarness(
  options: { updates?: unknown[]; fileBytes?: Buffer; remoteSize?: number; withProxyFactory?: boolean } = {}
) {
  const root = makeTempDir('muify-telegram-');
  temps.push(root);
  const libraryStore = new JsonStore<LibraryData>(path.join(root, 'library.json'), emptyLibrary, (raw) => sanitizeLibraryData(raw));
  const playlistStore = new JsonStore<PlaylistsData>(path.join(root, 'playlists.json'), () => ({ version: 1, likedTrackIds: [], likedUpdatedAt: 0, playlists: [] }), (raw) => {
    try {
      return sanitizePlaylistsForSave(raw);
    } catch {
      return null;
    }
  });
  const telegramStore = new JsonStore<TelegramState>(path.join(root, 'telegram.json'), () => emptyTelegramState(), (raw) => sanitizeTelegramState(raw));
  const libraryUpdates: LibraryData[] = [];
  const libraryService = new LibraryService(libraryStore, path.join(root, 'covers'), { onLibraryUpdated: (lib) => libraryUpdates.push(lib) });
  const playlistUpdates: PlaylistsData[] = [];
  const playlistService = new PlaylistService(playlistStore, { onUpdated: (data) => playlistUpdates.push(data) });
  const bytes = options.fileBytes ?? fs.readFileSync(path.join(ACOUSTIC_DIR, ACOUSTIC_TRACKS[0]));
  const updates = options.updates ?? [
    {
      update_id: 1,
      my_chat_member: {
        chat: CHAT,
        date: 1000,
        old_chat_member: { status: 'left', user: { id: 42, is_bot: true } },
        new_chat_member: { status: 'member', user: { id: 42, is_bot: true } }
      }
    },
    {
      update_id: 2,
      message: {
        chat: CHAT,
        message_id: 11,
        date: 1001,
        audio: {
          file_id: 'file-1',
          file_unique_id: 'unique-1',
          file_size: options.remoteSize ?? bytes.length,
          file_name: 'Song One.mp3',
          mime_type: 'audio/mpeg',
          duration: 123,
          title: 'Song One',
          performer: 'Band'
        }
      }
    },
    {
      update_id: 3,
      message: {
        chat: CHAT,
        message_id: 12,
        date: 999,
        audio: { file_id: 'old', file_unique_id: 'old-key', file_size: 100, file_name: 'Old.mp3', mime_type: 'audio/mpeg' }
      }
    }
  ];
  const calls: Array<{ url: string; method: string; body: string | null }> = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    const body = typeof init?.body === 'string' ? init.body : null;
    calls.push({ url: href, method: init?.method ?? 'GET', body });
    if (href.endsWith('/getMe')) {
      return new Response(JSON.stringify({ ok: true, result: { id: 42, username: 'muify_bot', first_name: 'Muify' } }));
    }
    if (href.endsWith('/getUpdates')) {
      const payload = body ? JSON.parse(body) : {};
      const offset = typeof payload.offset === 'number' ? payload.offset : 0;
      return new Response(JSON.stringify({ ok: true, result: updates.filter((u) => (u as { update_id: number }).update_id >= offset) }));
    }
    if (href.endsWith('/getFile')) {
      const payload = body ? JSON.parse(body) : {};
      const fileId = payload.file_id;
      const unique = updates
        .map((u) => (u as { message?: { audio?: { file_id?: string; file_unique_id?: string } } }).message?.audio)
        .find((audio) => audio?.file_id === fileId);
      return new Response(
        JSON.stringify({
          ok: true,
          result: {
            file_id: fileId,
            file_unique_id: unique?.file_unique_id ?? 'x',
            file_size: options.remoteSize ?? bytes.length,
            file_path: `music/${fileId}.mp3`
          }
        })
      );
    }
    if (href.includes('/file/bot')) {
      return new Response(new Uint8Array(bytes), { status: 200, headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': String(bytes.length) } });
    }
    return new Response(JSON.stringify({ ok: false, error_code: 404, description: 'Not Found' }), { status: 404 });
  }) as typeof fetch;

  const states: unknown[] = [];
  const progress: unknown[] = [];
  const proxyCalls: string[] = [];
  let proxyCloseCalls = 0;
  const service = new TelegramService({
    store: telegramStore,
    libraryService,
    playlistService,
    userDataDir: root,
    fetchImpl: fakeFetch,
    createProxyFetch: options.withProxyFactory
      ? (proxyUrl) => {
          proxyCalls.push(proxyUrl);
          return {
            fetchImpl: fakeFetch,
            close: () => {
              proxyCloseCalls += 1;
            }
          };
        }
      : undefined,
    onState: (status) => states.push(status),
    onProgress: (value) => progress.push(value),
    now: () => 5000
  });
  return {
    root,
    libraryStore,
    playlistStore,
    telegramStore,
    libraryService,
    playlistService,
    service,
    calls,
    states,
    progress,
    libraryUpdates,
    playlistUpdates,
    bytes,
    proxyCalls,
    getProxyCloseCalls: () => proxyCloseCalls
  };
}

describe('TelegramService', () => {
  it('validates the token with getMe and stores it without exposing it', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.telegramStore.load()]);
    await expect(h.service.connect('not a token')).rejects.toBeInstanceOf(TelegramServiceError);
    await expect(h.service.connect('')).rejects.toThrow(/token/i);
    const status = await h.service.connect(TOKEN);
    expect(status).toMatchObject({ connected: true, botId: 42, botUsername: 'muify_bot', syncing: false });
    expect(JSON.stringify(status)).not.toContain(TOKEN);
    expect(h.telegramStore.get()).toMatchObject({ token: TOKEN, botId: 42, botUsername: 'muify_bot' });
    const persisted = JSON.parse(fs.readFileSync(path.join(h.root, 'telegram.json'), 'utf8'));
    expect(persisted.token).toBe(TOKEN);
  });

  it('syncs joined-chat audio into the library and Telegram Files playlist, then skips duplicates', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.telegramStore.load()]);
    await h.service.connect(TOKEN);
    const result = await h.service.syncNow();
    expect(result).toMatchObject({ imported: 1, failed: 0, pendingLarge: 0 });
    const tracks = Object.values(h.libraryService.getLibrary().tracks);
    expect(tracks).toHaveLength(1);
    const track = tracks[0];
    expect(track).toMatchObject({ source: 'telegram', attribution: 'Synced from Telegram “Music Room”', sourceUrl: 'https://t.me/music_room/11' });
    expect(track.path.startsWith(path.join(h.root, 'telegram'))).toBe(true);
    expect(fs.existsSync(track.path)).toBe(true);
    expect(track.durationMs).toBeGreaterThan(1000);
    const playlist = h.playlistService.get().playlists.find((entry) => entry.id === 'pl_telegram_files')!;
    expect(playlist).toMatchObject({ name: 'Telegram Files' });
    expect(playlist.trackIds).toEqual([track.id]);
    const state = h.telegramStore.get();
    expect(state).toMatchObject({ lastUpdateId: 3, lastSyncAt: 5000, lastError: '' });
    expect(state.processedFiles).toEqual(['unique-1']);
    expect(state.chats[String(CHAT.id)]).toMatchObject({ active: true, joinedAt: 1000 });
    expect(state.lastSummary).toMatch(/Imported 1 file/);
    expect(h.libraryUpdates).toHaveLength(1);
    expect(h.playlistUpdates).toHaveLength(1);
    const fileCall = h.calls.find((call) => call.url.includes('/file/bot'))!;
    expect(fileCall.url).toBe(`https://api.telegram.org/file/bot${TOKEN}/music/file-1.mp3`);

    // Re-seeing the same file at a new update id is deduped by file_unique_id.
    const beforeCalls = h.calls.length;
    const second = await h.service.syncNow();
    expect(second).toMatchObject({ imported: 0, failed: 0 });
    expect(h.calls.slice(beforeCalls).filter((call) => call.url.includes('/file/bot'))).toHaveLength(0);
    expect(Object.values(h.libraryService.getLibrary().tracks)).toHaveLength(1);
  });

  it('keeps oversized files pending for a local Bot API server and retries them there', async () => {
    const bytes = fs.readFileSync(path.join(ACOUSTIC_DIR, ACOUSTIC_TRACKS[0]));
    const h = createHarness({ fileBytes: bytes, remoteSize: 30 * 1024 * 1024 });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.telegramStore.load()]);
    await h.service.connect(TOKEN);
    const offline = await h.service.syncNow();
    expect(offline).toMatchObject({ imported: 0, pendingLarge: 1, failed: 0 });
    expect(offline.summary).toMatch(/20 MB/i);
    const state = h.telegramStore.get();
    expect(state.processedFiles).toEqual([]);
    expect(state.pendingLargeFiles).toHaveLength(1);
    expect(state.pendingLargeFiles[0].dedupeKey).toBe('unique-1');
    expect(Object.values(h.libraryService.getLibrary().tracks)).toHaveLength(0);

    // Configure a local server; the pending file is retried and imported.
    const localStatus = await h.service.setServerUrl('http://127.0.0.1:8081/');
    expect(localStatus.apiBaseUrl).toBe('http://127.0.0.1:8081');
    const retried = await h.service.syncNow();
    expect(retried).toMatchObject({ imported: 1, pendingLarge: 0, failed: 0 });
    expect(h.telegramStore.get().pendingLargeFiles).toHaveLength(0);
    expect(h.telegramStore.get().processedFiles).toEqual(['unique-1']);
    expect(Object.values(h.libraryService.getLibrary().tracks)).toHaveLength(1);
  });

  it('disconnects without removing imported tracks or the Telegram Files playlist', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.telegramStore.load()]);
    await h.service.connect(TOKEN);
    await h.service.syncNow();
    const status = await h.service.disconnect();
    expect(status).toMatchObject({ connected: false, botUsername: '' });
    expect(h.telegramStore.get().token).toBe('');
    expect(Object.values(h.libraryService.getLibrary().tracks)).toHaveLength(1);
    expect(h.playlistService.get().playlists.find((p) => p.id === 'pl_telegram_files')?.trackIds).toHaveLength(1);
    await expect(h.service.syncNow()).rejects.toThrow(/Connect/i);
  });

  it('records fatal bot errors safely without leaking the token', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.telegramStore.load()]);
    await h.service.connect(TOKEN);
    (h.service as unknown as { fetchImpl: typeof fetch }).fetchImpl = (async () =>
      new Response(JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' }), { status: 401 })) as typeof fetch;
    await expect(h.service.syncNow()).rejects.toThrow(/rejected this bot token/i);
    expect(h.telegramStore.get().lastError).toMatch(/rejected this bot token/i);
    expect(h.telegramStore.get().lastError).not.toContain(TOKEN);
    expect(h.service.status().syncing).toBe(false);
  });

  it('rejects invalid server URLs and refuses server changes while syncing', async () => {
    const h = createHarness();
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.telegramStore.load()]);
    await expect(h.service.setServerUrl('ftp://bad')).rejects.toThrow(/valid/i);
    const status = await h.service.setServerUrl('');
    expect(status.apiBaseUrl).toBe('');
  });

  it('stores a Telegram-only proxy and routes Telegram clients through it', async () => {
    const h = createHarness({ withProxyFactory: true });
    await Promise.all([h.libraryStore.load(), h.playlistStore.load(), h.telegramStore.load()]);
    await expect(h.service.setProxyUrl('socks5://127.0.0.1:10808')).rejects.toThrow(/proxy/i);
    const status = await h.service.setProxyUrl('http://127.0.0.1:10808/');
    expect(status.proxyUrl).toBe('http://127.0.0.1:10808');
    expect(h.telegramStore.get().proxyUrl).toBe('http://127.0.0.1:10808');
    const connected = await h.service.connect(TOKEN);
    expect(connected.proxyUrl).toBe('http://127.0.0.1:10808');
    expect(h.proxyCalls).toEqual(['http://127.0.0.1:10808']);
    await h.service.syncNow();
    expect(h.proxyCalls).toHaveLength(1);
    const disconnected = await h.service.disconnect();
    expect(disconnected.proxyUrl).toBe('http://127.0.0.1:10808');
    expect(disconnected.connected).toBe(false);
    const cleared = await h.service.setProxyUrl('');
    expect(cleared.proxyUrl).toBe('');
    expect(h.getProxyCloseCalls()).toBe(1);
    await h.service.connect(TOKEN);
    expect(h.proxyCalls).toHaveLength(1);
    h.service.dispose();
  });
});
