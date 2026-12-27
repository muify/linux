import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  TELEGRAM_FILES_PLAYLIST_DESCRIPTION,
  TELEGRAM_FILES_PLAYLIST_ID,
  TELEGRAM_FILES_PLAYLIST_NAME,
  TELEGRAM_MAX_PENDING_LARGE_FILES,
  TELEGRAM_MAX_PROCESSED_KEYS,
  TELEGRAM_MAX_UPDATE_BATCHES_PER_SYNC,
  TELEGRAM_DEFAULT_UPDATE_LIMIT,
  emptyTelegramState,
  invalidTelegramTokenMessage,
  idleTelegramProgress,
  normalizeTelegramProxyUrl,
  normalizeTelegramServerUrl,
  normalizeTelegramToken,
  pendingFileToPlanned,
  planTelegramUpdates,
  plannedToPendingFile,
  requestOffset,
  safeTelegramFileName,
  telegramServerConfig
} from '../shared/telegram';
import type {
  TelegramPendingFile,
  TelegramPlannedDownload,
  TelegramProgress,
  TelegramState,
  TelegramStatus,
  TelegramSyncResult
} from '../shared/telegram';
import type { JsonStore } from './store';
import type { LibraryService } from './library';
import type { PlaylistService } from './playlists';
import { TelegramBotClient, TelegramClientError, createTelegramProxyFetch } from './telegram-client';
import type { TelegramProxyFetchHandle } from './telegram-client';

export class TelegramServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TelegramServiceError';
  }
}

export interface TelegramServiceDeps {
  store: JsonStore<TelegramState>;
  libraryService: LibraryService;
  playlistService: PlaylistService;
  userDataDir: string;
  fetchImpl?: typeof fetch;
  /** Test/injection seam for Telegram-only proxying. */
  createProxyFetch?: (proxyUrl: string) => TelegramProxyFetchHandle | null;
  onState?: (status: TelegramStatus) => void;
  onProgress?: (progress: TelegramProgress) => void;
  now?: () => number;
}

type DownloadOutcome =
  | { outcome: 'imported' }
  | { outcome: 'pending_large' }
  | { outcome: 'failed'; error: string };

function isFatalTelegramError(error: TelegramClientError): boolean {
  return (
    error.reason === 'invalid_token' ||
    error.reason === 'webhook_active' ||
    error.reason === 'polling_conflict' ||
    error.reason === 'rate_limited'
  );
}

function buildSummary(
  imported: number,
  pendingLarge: number,
  failed: number,
  morePending: boolean,
  localServer: boolean
): string {
  const importedText = imported > 0 ? `Imported ${imported} ${imported === 1 ? 'file' : 'files'}` : '';
  const extras: string[] = [];
  if (pendingLarge > 0) {
    extras.push(
      localServer
        ? `${pendingLarge} above the 2 GB Bot API limit`
        : `${pendingLarge} over 20 MB waiting — add a local Bot API server`
    );
  }
  if (failed > 0) extras.push(`${failed} failed`);
  let head: string;
  if (importedText && extras.length > 0) head = `${importedText} · ${extras.join(' · ')}`;
  else if (importedText) head = `${importedText} to Telegram Files`;
  else if (extras.length > 0) {
    const joined = extras.join(' · ');
    head = joined.charAt(0).toUpperCase() + joined.slice(1);
  } else head = 'Up to date — no new audio';
  return morePending ? `${head} · more updates pending — sync again` : head;
}

function summarizeErrors(errors: string[]): string {
  const unique: string[] = [];
  for (const raw of errors) {
    const text = raw.trim();
    if (text && !unique.includes(text)) unique.push(text);
  }
  if (unique.length === 0) return '';
  const shown = unique.slice(0, 3).join(' · ');
  const text = unique.length > 3 ? `${shown} · +${unique.length - 3} more` : shown;
  return text.slice(0, 600);
}

function boundTail<T>(items: T[], max: number): T[] {
  return items.length > max ? items.slice(items.length - max) : items;
}

export class TelegramService {
  private syncing = false;
  private progress: TelegramProgress = idleTelegramProgress();
  private fetchImpl: typeof fetch;
  private now: () => number;
  private readonly telegramDir: string;
  private readonly tempDir: string;
  private proxyCache: { url: string; fetchImpl: typeof fetch; close?: () => void } | null = null;

  constructor(private readonly deps: TelegramServiceDeps) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.now = deps.now ?? (() => Date.now());
    this.telegramDir = path.join(deps.userDataDir, 'telegram');
    this.tempDir = path.join(deps.userDataDir, 'tmp');
  }

  getState(): TelegramState {
    return this.deps.store.get();
  }

  status(): TelegramStatus {
    const state = this.getState();
    return {
      connected: state.token.length > 0,
      botId: state.botId,
      botUsername: state.botUsername,
      apiBaseUrl: state.apiBaseUrl,
      proxyUrl: state.proxyUrl ?? '',
      lastSyncAt: state.lastSyncAt,
      lastSummary: state.lastSummary,
      lastError: state.lastError,
      chatsActive: Object.values(state.chats).filter((chat) => chat.active).length,
      processedCount: state.processedFiles.length,
      pendingLarge: state.pendingLargeFiles.length,
      syncing: this.syncing,
      progress: { ...this.progress }
    };
  }

  private emitState(): void {
    this.deps.onState?.(this.status());
  }

  private setProgress(progress: TelegramProgress): void {
    this.progress = progress;
    this.deps.onProgress?.(progress);
    this.emitState();
  }

  private assertNotSyncing(reason: string): void {
    if (this.syncing) throw new TelegramServiceError(`Wait for the current Telegram sync to finish before ${reason}.`);
  }

  private clearProxyCache(): void {
    try {
      this.proxyCache?.close?.();
    } catch {
      // ignore proxy close failures
    }
    this.proxyCache = null;
  }

  private fetchForProxy(proxyUrl: string): typeof fetch {
    if (!proxyUrl) {
      this.clearProxyCache();
      return this.fetchImpl;
    }
    if (this.proxyCache?.url === proxyUrl) return this.proxyCache.fetchImpl;
    this.clearProxyCache();
    const factory = this.deps.createProxyFetch ?? createTelegramProxyFetch;
    const created = factory(proxyUrl);
    if (!created) return this.fetchImpl;
    this.proxyCache = { url: proxyUrl, fetchImpl: created.fetchImpl, close: created.close };
    return created.fetchImpl;
  }

  private clientFor(state: TelegramState): TelegramBotClient {
    return new TelegramBotClient(state.apiBaseUrl, this.fetchForProxy(state.proxyUrl ?? ''));
  }

  /** Close proxy sockets/agents when the app quits. */
  dispose(): void {
    this.clearProxyCache();
  }

  async connect(rawToken: string): Promise<TelegramStatus> {
    const token = normalizeTelegramToken(rawToken);
    if (!token) throw new TelegramServiceError(invalidTelegramTokenMessage(rawToken));
    this.assertNotSyncing('changing the token');
    const current = this.getState();
    const client = this.clientFor(current);
    let bot;
    try {
      bot = await client.getMe(token);
    } catch (error) {
      throw new TelegramServiceError(error instanceof Error ? error.message : 'Could not connect to Telegram.');
    }
    this.assertNotSyncing('changing the token');
    const latest = this.getState();
    const sameToken = latest.token === token && latest.botId === bot.id;
    const next: TelegramState = sameToken
      ? { ...latest, botId: bot.id, botUsername: bot.username ?? '', lastError: '' }
      : {
          ...emptyTelegramState(latest.apiBaseUrl, latest.proxyUrl ?? ''),
          token,
          botId: bot.id,
          botUsername: bot.username ?? ''
        };
    await this.deps.store.save(next);
    this.emitState();
    return this.status();
  }

  async setServerUrl(rawUrl: string): Promise<TelegramStatus> {
    const normalized = normalizeTelegramServerUrl(rawUrl);
    if (normalized === null) {
      throw new TelegramServiceError('Enter a valid http(s) Bot API server URL, for example http://192.168.1.10:8081.');
    }
    this.assertNotSyncing('changing the server');
    const current = this.getState();
    if (current.apiBaseUrl === normalized) return this.status();
    await this.deps.store.save({ ...current, apiBaseUrl: normalized });
    this.emitState();
    return this.status();
  }

  async setProxyUrl(rawUrl: string): Promise<TelegramStatus> {
    const normalized = normalizeTelegramProxyUrl(rawUrl);
    if (normalized === null) {
      throw new TelegramServiceError('Enter a valid HTTP(S) proxy URL, for example http://127.0.0.1:10808, or leave it blank.');
    }
    this.assertNotSyncing('changing the proxy');
    const current = this.getState();
    if ((current.proxyUrl ?? '') === normalized) return this.status();
    if (normalized !== (current.proxyUrl ?? '')) this.clearProxyCache();
    await this.deps.store.save({ ...current, proxyUrl: normalized, lastError: '' });
    this.emitState();
    return this.status();
  }

  async disconnect(): Promise<TelegramStatus> {
    this.assertNotSyncing('disconnecting the bot');
    const current = this.getState();
    await this.deps.store.save(emptyTelegramState(current.apiBaseUrl, current.proxyUrl ?? ''));
    this.progress = idleTelegramProgress();
    this.emitState();
    return this.status();
  }

  async syncNow(): Promise<TelegramSyncResult> {
    if (this.syncing) throw new TelegramServiceError('Telegram sync is already running.');
    const initial = this.getState();
    const token = initial.token;
    if (!token) throw new TelegramServiceError('Connect your Telegram bot first.');
    this.syncing = true;
    const server = telegramServerConfig(initial.apiBaseUrl);
    const client = this.clientFor(initial);
    const maxBytes = server.maxDownloadBytes;
    const localServer = server.isLocal;
    let state = initial;
    let imported = 0;
    let failed = 0;
    let found = 0;
    let morePending = false;
    const errors: string[] = [];
    const baseProgress: TelegramProgress = {
      running: true,
      phase: 'Checking bot',
      message: 'Connecting to Telegram…',
      chats: Object.values(state.chats).filter((chat) => chat.active).length,
      found: 0,
      imported: 0,
      pendingLarge: state.pendingLargeFiles.length,
      failed: 0,
      currentFile: '',
      error: null
    };
    this.setProgress(baseProgress);

    try {
      let botId = state.botId;
      let botUsername = state.botUsername;
      if (botId <= 0) {
        const bot = await client.getMe(token);
        botId = bot.id;
        botUsername = bot.username ?? '';
        state = { ...state, botId, botUsername };
      }

      // Retry files kept pending once a local Bot API server can fetch them.
      if (localServer && state.pendingLargeFiles.length > 0) {
        const pendingSnapshot = state.pendingLargeFiles.map(pendingFileToPlanned);
        const importedKeys: string[] = [];
        for (const planned of pendingSnapshot) {
          found += 1;
          this.setProgress({
            ...this.progress,
            phase: 'Downloading',
            message: `Retrying “${safeTelegramFileName(planned.file)}”…`,
            currentFile: safeTelegramFileName(planned.file),
            found,
            imported,
            failed,
            chats: Object.values(state.chats).filter((chat) => chat.active).length
          });
          const result = await this.downloadAndImport(client, token, planned, maxBytes);
          if (result.outcome === 'imported') {
            imported += 1;
            importedKeys.push(planned.dedupeKey);
            this.setProgress({ ...this.progress, phase: 'Importing', message: `Imported “${safeTelegramFileName(planned.file)}”`, currentFile: '' });
          } else if (result.outcome === 'failed') {
            failed += 1;
            errors.push(`${safeTelegramFileName(planned.file)}: ${result.error}`);
            this.setProgress({ ...this.progress, phase: 'Importing', message: `Couldn't import “${safeTelegramFileName(planned.file)}”`, currentFile: '' });
          } else {
            this.setProgress({
              ...this.progress,
              phase: 'Importing',
              message: `“${safeTelegramFileName(planned.file)}” is above the 2 GB Bot API limit`,
              currentFile: ''
            });
          }
          this.progress = { ...this.progress, found, imported, failed };
        }
        if (importedKeys.length > 0) {
          const importedSet = new Set(importedKeys);
          const processed = new Set(state.processedFiles);
          for (const key of importedKeys) processed.add(key);
          state = {
            ...state,
            processedFiles: boundTail([...processed], TELEGRAM_MAX_PROCESSED_KEYS),
            pendingLargeFiles: state.pendingLargeFiles.filter((entry) => !importedSet.has(entry.dedupeKey)),
            lastError: errors[0] ?? state.lastError
          };
          await this.deps.store.save(state);
          this.emitState();
        }
      }

      let batches = 0;
      let lastBatchFull = false;
      while (true) {
        if (batches >= TELEGRAM_MAX_UPDATE_BATCHES_PER_SYNC) {
          morePending = lastBatchFull;
          break;
        }
        const chatsActive = Object.values(state.chats).filter((chat) => chat.active).length;
        this.setProgress({
          ...this.progress,
          running: true,
          phase: batches === 0 ? 'Reading updates' : 'Reading more updates',
          message: batches === 0 ? 'Checking for new Telegram files…' : 'Checking more Telegram updates…',
          chats: chatsActive,
          found,
          imported,
          failed,
          currentFile: ''
        });
        const updates = await client.getUpdates(token, requestOffset(state.lastUpdateId), TELEGRAM_DEFAULT_UPDATE_LIMIT);
        if (updates.length === 0) break;
        batches += 1;
        lastBatchFull = updates.length >= TELEGRAM_DEFAULT_UPDATE_LIMIT;
        const plan = planTelegramUpdates(state, updates, botId, maxBytes);
        if (plan.state.lastUpdateId === state.lastUpdateId) break;
        found += plan.downloads.length + plan.pendingLarge.length;
        const activeChats = Object.values(plan.state.chats).filter((chat) => chat.active).length;
        this.progress = {
          ...this.progress,
          chats: activeChats,
          found,
          pendingLarge: Math.max(this.progress.pendingLarge, plan.state.pendingLargeFiles.length)
        };
        this.emitState();

        const processedSet = new Set(plan.state.processedFiles);
        const pendingMap = new Map<string, TelegramPendingFile>(
          plan.state.pendingLargeFiles.map((entry) => [entry.dedupeKey, entry])
        );
        for (const planned of plan.downloads) {
          const provisionalName = safeTelegramFileName(planned.file);
          this.setProgress({
            ...this.progress,
            running: true,
            phase: 'Downloading',
            message: `Downloading “${provisionalName}”…`,
            currentFile: provisionalName,
            chats: activeChats,
            found,
            imported,
            failed
          });
          const result = await this.downloadAndImport(client, token, planned, maxBytes);
          if (result.outcome === 'imported') {
            imported += 1;
            this.progress = { ...this.progress, phase: 'Importing', message: `Imported “${provisionalName}”`, currentFile: '' };
          } else if (result.outcome === 'pending_large') {
            processedSet.delete(planned.dedupeKey);
            pendingMap.set(planned.dedupeKey, plannedToPendingFile(planned));
            this.progress = {
              ...this.progress,
              phase: 'Importing',
              message: localServer ? `“${provisionalName}” is above the 2 GB Bot API limit` : `Kept “${provisionalName}” pending — over 20 MB`,
              currentFile: ''
            };
          } else {
            failed += 1;
            errors.push(`${provisionalName}: ${result.error}`);
            this.progress = { ...this.progress, phase: 'Importing', message: `Couldn't import “${provisionalName}”`, currentFile: '' };
          }
          this.progress = {
            ...this.progress,
            chats: activeChats,
            found,
            imported,
            failed,
            pendingLarge: pendingMap.size
          };
          this.emitState();
        }

        state = {
          ...plan.state,
          botId,
          botUsername,
          processedFiles: boundTail([...processedSet], TELEGRAM_MAX_PROCESSED_KEYS),
          pendingLargeFiles: boundTail([...pendingMap.values()], TELEGRAM_MAX_PENDING_LARGE_FILES),
          lastError: errors[0] ?? plan.state.lastError
        };
        await this.deps.store.save(state);
        this.emitState();
      }

      const summary = buildSummary(imported, state.pendingLargeFiles.length, failed, morePending, localServer);
      const lastError = summarizeErrors(errors);
      state = { ...state, lastSyncAt: this.now(), lastSummary: summary, lastError };
      await this.deps.store.save(state);
      return {
        summary,
        imported,
        pendingLarge: state.pendingLargeFiles.length,
        failed,
        morePending
      };
    } catch (error) {
      const message =
        error instanceof TelegramClientError || error instanceof TelegramServiceError
          ? error.message
          : 'Telegram sync failed. Check your connection and try again.';
      const latest = this.getState();
      await this.deps.store.save({
        ...latest,
        lastSyncAt: this.now(),
        lastSummary: "Sync didn't finish",
        lastError: message
      });
      throw new TelegramServiceError(message);
    } finally {
      this.syncing = false;
      this.progress = idleTelegramProgress();
      this.deps.onProgress?.(this.progress);
      this.emitState();
    }
  }

  private async downloadAndImport(
    client: TelegramBotClient,
    token: string,
    planned: TelegramPlannedDownload,
    maxBytes: number
  ): Promise<DownloadOutcome> {
    const tempRoot = path.join(
      this.tempDir,
      `telegram-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    );
    try {
      const remote = await client.getFile(token, planned.file.fileId);
      const remoteSize = Math.max(remote.fileSize, planned.file.fileSize);
      if (remoteSize > maxBytes) return { outcome: 'pending_large' };
      const remotePath = remote.filePath?.trim();
      if (!remotePath) return { outcome: 'failed', error: "Telegram didn't return a download path" };
      const safeName = safeTelegramFileName(planned.file, remotePath);
      await fs.mkdir(tempRoot, { recursive: true, mode: 0o700 });
      const tempFile = path.join(tempRoot, safeName);
      await client.downloadFile(token, remotePath, tempFile, maxBytes);

      await fs.mkdir(this.telegramDir, { recursive: true, mode: 0o700 });
      const prefix = planned.dedupeKey.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40) || 'telegram';
      let destination = path.join(this.telegramDir, `${prefix}-${safeName}`);
      let suffix = 1;
      while (true) {
        try {
          await fs.access(destination);
          destination = path.join(this.telegramDir, `${prefix}-${suffix++}-${safeName}`);
        } catch {
          break;
        }
      }
      await fs.rename(tempFile, destination);
      let track;
      try {
        track = await this.deps.libraryService.analyzeAudioFile(destination, {
          source: 'telegram',
          sourceUrl: planned.messageLink,
          attribution: `Synced from Telegram “${planned.chatTitle}”`,
          fallbackAlbum: 'Telegram',
          now: this.now()
        });
      } catch {
        await fs.unlink(destination).catch(() => undefined);
        return { outcome: 'failed', error: "couldn't read it as audio" };
      }
      await this.deps.libraryService.mutateLibrary((library) => {
        if (library.tracks[track.id]) return library;
        return { ...library, tracks: { ...library.tracks, [track.id]: track } };
      });
      const now = this.now();
      await this.deps.playlistService.mutate((current) => {
        const existing = current.playlists.find((playlist) => playlist.id === TELEGRAM_FILES_PLAYLIST_ID);
        if (!existing) {
          return {
            ...current,
            playlists: [
              ...current.playlists,
              {
                id: TELEGRAM_FILES_PLAYLIST_ID,
                name: TELEGRAM_FILES_PLAYLIST_NAME,
                description: TELEGRAM_FILES_PLAYLIST_DESCRIPTION,
                trackIds: [track.id],
                createdAt: now,
                updatedAt: now
              }
            ]
          };
        }
        if (existing.trackIds.includes(track.id)) return current;
        return {
          ...current,
          playlists: current.playlists.map((playlist) =>
            playlist.id === TELEGRAM_FILES_PLAYLIST_ID
              ? { ...playlist, trackIds: [...playlist.trackIds, track.id], updatedAt: now }
              : playlist
          )
        };
      });
      return { outcome: 'imported' };
    } catch (error) {
      if (error instanceof TelegramClientError) {
        if (isFatalTelegramError(error)) throw error;
        if (error.reason === 'too_large') return { outcome: 'pending_large' };
        return { outcome: 'failed', error: error.message };
      }
      if (error instanceof TelegramServiceError) throw error;
      return { outcome: 'failed', error: "couldn't download or read this file" };
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
