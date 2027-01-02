import { createWriteStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  CLOUD_CATALOG_REVISION,
  DEFAULT_CLOUD_BASE_URL,
  MAX_PENDING_CLOUD_IDS,
  cleanCloudToken,
  cloudStatusFromState,
  defaultCloudState,
  idleCloudProgress,
  normalizeCloudBaseUrl
} from '../shared/cloud';
import type {
  CloudOfflineDownload,
  CloudOfflineDownloadResult,
  CloudSearchResult,
  CloudState,
  CloudStatus,
  CloudSyncProgress,
  CloudSyncResult
} from '../shared/cloud';
import { cloudDocAudioAvailable, mergeCloudArchive } from '../shared/cloud-merge';
import type { CloudMergeProfiles, CloudStats, CloudTrackDoc } from '../shared/cloud-merge';
import { cloudDocId } from '../shared/cloud-metadata';
import type { CloudAlbumDoc, CloudArtistDoc } from '../shared/cloud-metadata';
import { albumIdFor, artistIdFor, getAlbums, getArtists } from '../shared/library';
import type { CloudTrackLink, LibraryData, PlaylistsData, Track } from '../shared/types';
import type { JsonStore } from './store';
import type { LibraryService } from './library';
import type { PlaylistService } from './playlists';
import { CloudClient, CloudClientError } from './cloud-client';
import type { CloudDownloadRequestResult, CloudTrackStatus } from './cloud-client';

export class CloudServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CloudServiceError';
  }
}

export interface CloudServiceDeps {
  store: JsonStore<CloudState>;
  libraryService: LibraryService;
  playlistService: PlaylistService;
  userDataDir: string;
  fetchImpl?: typeof fetch;
  onState?: (status: CloudStatus) => void;
  onProgress?: (progress: CloudSyncProgress) => void;
  now?: () => number;
  /** Active session token (account first, then legacy stored token). */
  tokenProvider?: () => string | null;
  /** Called when the cloud API rejects the active token with 401. */
  onUnauthorized?: () => void | Promise<void>;
  /** Merge cloud album/artist metadata seeds into the local enrichment store. */
  applyCloudProfiles?: (profiles: CloudMergeProfiles) => Promise<void>;
}

export interface CloudConfigureInput {
  baseUrl: string;
  token?: string | null;
}

export interface CloudDownloadResult {
  track: Track;
  alreadyDownloaded: boolean;
}

export interface CloudStatusApplyResult {
  availableCloudIds: string[];
  terminalCloudIds: string[];
  updatedTrackIds: string[];
}

const SYNC_OVERLAP_MS = 60_000;
const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;
const TERMINAL_AUDIO_STATUSES = new Set(['failed', 'needs_source']);

function safeCloudStreamPath(status: CloudTrackStatus): string | null {
  const raw = status.streamUrl;
  if (!raw) return null;
  if (!raw.startsWith('/v1/') || raw.length > 2048 || raw.includes('..')) return null;
  return raw;
}

function extensionForContentType(contentType: string | null): string {
  const mime = (contentType ?? '').split(';')[0].trim().toLowerCase();
  switch (mime) {
    case 'audio/mpeg':
    case 'audio/mp3':
      return 'mp3';
    case 'audio/flac':
    case 'audio/x-flac':
      return 'flac';
    case 'audio/mp4':
    case 'audio/m4a':
    case 'audio/x-m4a':
      return 'm4a';
    case 'audio/ogg':
    case 'audio/opus':
      return 'ogg';
    case 'audio/wav':
    case 'audio/x-wav':
      return 'wav';
    case 'audio/webm':
      return 'webm';
    default:
      return 'mp3';
  }
}

function importText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function summarizeSync(
  summary: {
    tracksAdded: number;
    tracksUpdated: number;
    tracksRemoved?: number;
    cloudArtists: number;
    cloudAlbums: number;
  },
  downloaded: number
): string {
  const parts: string[] = [];
  if (summary.tracksAdded > 0 || summary.tracksUpdated > 0) {
    parts.push(
      `+${summary.tracksAdded} tracks, ${summary.tracksUpdated} updated, ${summary.cloudArtists} artists, ${summary.cloudAlbums} albums`
    );
  }
  const removed = summary.tracksRemoved ?? 0;
  if (removed > 0) parts.push(`removed ${removed} unavailable cloud ${removed === 1 ? 'track' : 'tracks'}`);
  const base = parts.length > 0 ? `Cloud archive merged: ${parts.join(' · ')}` : 'Cloud archive is up to date.';
  if (downloaded <= 0) return base;
  const suffix = `downloaded ${downloaded} cloud audio ${downloaded === 1 ? 'file' : 'files'}`;
  return `${base} · ${suffix}`;
}

export class CloudService {
  private syncing = false;
  private syncController: AbortController | null = null;
  private progress: CloudSyncProgress = idleCloudProgress();
  private now: () => number;
  private fetchImpl: typeof fetch;
  private readonly audioDir: string;
  private linkedCountCache: { library: unknown; count: number } | null = null;
  private offlineDownloads: Record<string, CloudOfflineDownload> = {};
  private pollingAuthError: string | null = null;
  private readonly downloadInFlight = new Map<string, Promise<CloudDownloadResult>>();
  private readonly offlineRequestInFlight = new Map<string, Promise<CloudOfflineDownloadResult>>();

  constructor(private readonly deps: CloudServiceDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.audioDir = path.join(deps.userDataDir, 'cloud-audio');
  }

  getState(): CloudState {
    return this.deps.store.get();
  }

  status(): CloudStatus {
    const library = this.deps.libraryService.getLibrary();
    this.pruneOfflineDownloads(library);
    let linkedTrackCount: number;
    if (this.linkedCountCache?.library === library) {
      linkedTrackCount = this.linkedCountCache.count;
    } else {
      linkedTrackCount = 0;
      for (const track of Object.values(library.tracks)) {
        if (track.cloud?.trackId) linkedTrackCount += 1;
      }
      this.linkedCountCache = { library, count: linkedTrackCount };
    }
    const status = cloudStatusFromState(
      this.getState(),
      linkedTrackCount,
      this.syncing,
      this.progress,
      this.offlineDownloads
    );
    const hasToken = this.getState().enabled && this.hasActiveToken();
    return status.hasToken === hasToken ? status : { ...status, hasToken };
  }

  private emitState(): void {
    this.deps.onState?.(this.status());
  }

  private pruneOfflineDownloads(library: { tracks: Record<string, Track> } = this.deps.libraryService.getLibrary()): void {
    for (const trackId of Object.keys(this.offlineDownloads)) {
      if (!library.tracks[trackId]) delete this.offlineDownloads[trackId];
    }
  }

  private setProgress(progress: CloudSyncProgress): void {
    this.progress = progress;
    this.deps.onProgress?.(progress);
    this.emitState();
  }

  private activeToken(state: CloudState = this.getState()): string {
    const provided = this.deps.tokenProvider?.() ?? '';
    return provided.length > 0 ? provided : state.token;
  }

  private hasActiveToken(state: CloudState = this.getState()): boolean {
    return this.activeToken(state).length > 0;
  }

  private client(state: CloudState, signal: AbortSignal | null = null): CloudClient {
    return new CloudClient(state.baseUrl, this.activeToken(state), this.fetchImpl, signal);
  }

  private async handleUnauthorized(): Promise<void> {
    try {
      await this.deps.onUnauthorized?.();
    } catch {
      // Expiring the account session is best-effort and must not mask the API error.
    }
    this.emitState();
  }

  /** Re-publishes status after the account session token changes (sign in/out/expiry). */
  notifyAuthChanged(): void {
    this.emitState();
  }

  isCloudConfigured(): boolean {
    const state = this.getState();
    return state.enabled && this.hasActiveToken(state);
  }

  pendingStatusIds(): string[] {
    return [...this.getState().pendingStatusTrackIds];
  }

  pendingOfflineIds(): string[] {
    return [...this.getState().pendingOfflineDownloadIds];
  }

  /**
   * Cloud ids the poller should watch: persisted pending status ids plus the cloud
   * ids of any local tracks still waiting for an explicit offline download, so a
   * crash between clearing the status set and finishing the device copy cannot
   * orphan the work.
   */
  pollingStatusIds(): string[] {
    const state = this.getState();
    const ids = new Set(state.pendingStatusTrackIds);
    if (state.pendingOfflineDownloadIds.length > 0) {
      const library = this.deps.libraryService.getLibrary();
      for (const localId of state.pendingOfflineDownloadIds) {
        const cloudId = library.tracks[localId]?.cloud?.trackId;
        if (cloudId) ids.add(cloudId);
      }
    }
    return [...ids];
  }

  /**
   * Seed poller/UI state from a persisted pending-offline set at startup:
   * - local tracks whose file is already present or that vanished are pruned;
   * - remaining tracks are re-added to pending status ids so the poller resumes;
   * - their in-memory offline state is restored to `queued` so rows show work.
   */
  async resumePendingWork(): Promise<void> {
    const before = this.getState();
    if (before.pendingOfflineDownloadIds.length === 0) return;
    const library = this.deps.libraryService.getLibrary();
    const addStatus: string[] = [];
    const removeOffline: string[] = [];
    let offlineChanged = false;
    for (const localId of before.pendingOfflineDownloadIds) {
      const track = library.tracks[localId];
      if (!track?.cloud?.trackId || (await this.hasLocalFile(track))) {
        removeOffline.push(localId);
        if (this.offlineDownloads[localId]) {
          delete this.offlineDownloads[localId];
          offlineChanged = true;
        }
        continue;
      }
      addStatus.push(track.cloud.trackId);
      if (!this.offlineDownloads[localId]) {
        this.offlineDownloads[localId] = { phase: 'queued', progress: null };
        offlineChanged = true;
      }
    }
    if (addStatus.length > 0 || removeOffline.length > 0) {
      await this.updatePending(
        addStatus.length > 0 ? { status: addStatus } : undefined,
        removeOffline.length > 0 ? { offline: removeOffline } : undefined
      );
    }
    const after = this.getState();
    const arraysEqual = (a: string[], b: string[]): boolean =>
      a.length === b.length && a.every((value, index) => value === b[index]);
    const pendingChanged =
      !arraysEqual(before.pendingStatusTrackIds, after.pendingStatusTrackIds) ||
      !arraysEqual(before.pendingOfflineDownloadIds, after.pendingOfflineDownloadIds);
    if (offlineChanged || pendingChanged) this.emitState();
  }

  /**
   * Persist a 401 from status polling as the visible connection error and notify
   * the renderer. Only a later successful poll (or reconnect) clears this error,
   * so unrelated sync failures are left untouched.
   */
  async recordPollingAuthError(message: string): Promise<void> {
    const trimmed = typeof message === 'string' ? message.trim().slice(0, 600) : '';
    const text = trimmed.length > 0 ? trimmed : 'The cloud archive rejected the API token. Reconnect your cloud archive.';
    this.pollingAuthError = text;
    const current = this.getState();
    if (current.lastError === text) return;
    await this.deps.store.save({ ...current, lastError: text });
    this.emitState();
  }

  async clearPollingAuthError(): Promise<void> {
    if (this.pollingAuthError === null) return;
    const previous = this.pollingAuthError;
    this.pollingAuthError = null;
    const current = this.getState();
    if (current.lastError !== previous) return;
    await this.deps.store.save({ ...current, lastError: '' });
    this.emitState();
  }

  async fetchTrackStatuses(ids: string[]): Promise<CloudTrackStatus[]> {
    const state = this.getState();
    if (!state.enabled || !this.hasActiveToken(state)) throw new CloudServiceError('Connect your cloud archive first.');
    if (ids.length === 0) return [];
    try {
      return await this.client(state).fetchTrackStatuses(ids);
    } catch (error) {
      if (error instanceof CloudClientError && error.status === 401) await this.handleUnauthorized();
      throw error;
    }
  }

  private async updatePending(
    add: { status?: string[]; offline?: string[] } = {},
    remove: { status?: string[]; offline?: string[] } = {}
  ): Promise<void> {
    const current = this.getState();
    const nextStatus = new Set(current.pendingStatusTrackIds);
    for (const id of remove.status ?? []) nextStatus.delete(id);
    for (const id of add.status ?? []) if (id) nextStatus.add(id);
    const nextOffline = new Set(current.pendingOfflineDownloadIds);
    for (const id of remove.offline ?? []) nextOffline.delete(id);
    for (const id of add.offline ?? []) if (id) nextOffline.add(id);
    const pendingStatusTrackIds = [...nextStatus].slice(0, MAX_PENDING_CLOUD_IDS);
    const pendingOfflineDownloadIds = [...nextOffline].slice(0, MAX_PENDING_CLOUD_IDS);
    const statusUnchanged =
      pendingStatusTrackIds.length === current.pendingStatusTrackIds.length &&
      pendingStatusTrackIds.every((id, index) => id === current.pendingStatusTrackIds[index]);
    const offlineUnchanged =
      pendingOfflineDownloadIds.length === current.pendingOfflineDownloadIds.length &&
      pendingOfflineDownloadIds.every((id, index) => id === current.pendingOfflineDownloadIds[index]);
    if (statusUnchanged && offlineUnchanged) return;
    await this.deps.store.save({ ...current, pendingStatusTrackIds, pendingOfflineDownloadIds });
  }

  async applyStatusResults(statuses: CloudTrackStatus[]): Promise<CloudStatusApplyResult> {
    const foundStatuses = new Map<string, CloudTrackStatus>();
    const missingCloudIds: string[] = [];
    const missingSeen = new Set<string>();
    for (const status of statuses) {
      if (!status.id) continue;
      if (status.found !== true) {
        if (!missingSeen.has(status.id)) {
          missingSeen.add(status.id);
          missingCloudIds.push(status.id);
        }
        continue;
      }
      foundStatuses.set(status.id, status);
    }
    const availableCloudIds: string[] = [];
    const terminalCloudIds: string[] = [];
    for (const [id, status] of foundStatuses) {
      const available = status.audioAvailable === true || status.audioStatus?.toLowerCase() === 'available';
      if (available) availableCloudIds.push(id);
      else if (TERMINAL_AUDIO_STATUSES.has(status.audioStatus?.toLowerCase() ?? '')) terminalCloudIds.push(id);
    }
    const updatedTrackIds: string[] = [];
    if (foundStatuses.size > 0) {
      await this.deps.libraryService.mutateLibrary((library) => {
        let nextTracks: Record<string, Track> | null = null;
        for (const track of Object.values(library.tracks)) {
          const existing = track.cloud;
          if (!existing?.trackId) continue;
          const status = foundStatuses.get(existing.trackId);
          if (!status) continue;
          const available = status.audioAvailable === true || status.audioStatus?.toLowerCase() === 'available';
          const streamPath = available
            ? safeCloudStreamPath(status) ?? `/v1/tracks/${encodeURIComponent(existing.trackId)}/audio`
            : null;
          const nextCloud: CloudTrackLink = {
            ...existing,
            audioStatus: status.audioStatus,
            audioAvailable: available,
            streamPath,
            sha256: status.audioSha256,
            sizeBytes: status.audioSizeBytes,
            downloadedAt: status.audioDownloadedAt,
            contentType: status.audioContentType,
            updatedAt: Math.max(existing.updatedAt, status.updatedAt)
          };
          if (
            nextCloud.audioStatus === existing.audioStatus &&
            nextCloud.audioAvailable === existing.audioAvailable &&
            nextCloud.streamPath === existing.streamPath &&
            nextCloud.sha256 === existing.sha256 &&
            nextCloud.sizeBytes === existing.sizeBytes &&
            nextCloud.downloadedAt === existing.downloadedAt &&
            nextCloud.contentType === existing.contentType &&
            nextCloud.updatedAt === existing.updatedAt
          ) {
            continue;
          }
          if (!nextTracks) nextTracks = { ...library.tracks };
          nextTracks[track.id] = { ...track, cloud: nextCloud };
          updatedTrackIds.push(track.id);
        }
        return nextTracks ? { ...library, tracks: nextTracks } : library;
      });
    }

    const library = this.deps.libraryService.getLibrary();
    const state = this.getState();
    const pendingStatus = new Set(state.pendingStatusTrackIds);
    const pendingOfflineSet = new Set(state.pendingOfflineDownloadIds);
    const offlineCandidates = new Set<string>([
      ...state.pendingOfflineDownloadIds,
      ...Object.keys(this.offlineDownloads)
    ]);
    // A pending cloud id the archive no longer knows about is terminal for cleanup.
    const missingTerminalIds: string[] = [];
    if (missingCloudIds.length > 0) {
      const offlineLinked = new Set<string>();
      for (const localId of offlineCandidates) {
        const cloudId = library.tracks[localId]?.cloud?.trackId;
        if (cloudId) offlineLinked.add(cloudId);
      }
      for (const cloudId of missingCloudIds) {
        if (pendingStatus.has(cloudId) || offlineLinked.has(cloudId)) {
          terminalCloudIds.push(cloudId);
          missingTerminalIds.push(cloudId);
        }
      }
    }
    if (missingTerminalIds.length > 0) {
      // Clear any optimistic queued/available link state so the row shows the failure
      // instead of a stale "Queued in Cloud archive" (the poller has stopped).
      const missingTerminalSet = new Set(missingTerminalIds);
      await this.deps.libraryService.mutateLibrary((currentLibrary) => {
        let nextTracks: Record<string, Track> | null = null;
        for (const track of Object.values(currentLibrary.tracks)) {
          const existing = track.cloud;
          if (!existing?.trackId || !missingTerminalSet.has(existing.trackId)) continue;
          if (existing.audioStatus === 'failed' && existing.audioAvailable === false && existing.streamPath === null) {
            continue;
          }
          if (!nextTracks) nextTracks = { ...currentLibrary.tracks };
          nextTracks[track.id] = {
            ...track,
            cloud: { ...existing, audioStatus: 'failed', audioAvailable: false, streamPath: null }
          };
          updatedTrackIds.push(track.id);
        }
        return nextTracks ? { ...currentLibrary, tracks: nextTracks } : currentLibrary;
      });
    }
    const terminalSet = new Set(terminalCloudIds);
    const removeStatus: string[] = [];
    for (const id of availableCloudIds) if (pendingStatus.has(id)) removeStatus.push(id);
    for (const id of terminalCloudIds) if (pendingStatus.has(id)) removeStatus.push(id);
    const removeOffline: string[] = [];
    let offlineChanged = false;
    for (const localId of offlineCandidates) {
      const cloudId = library.tracks[localId]?.cloud?.trackId;
      if (!cloudId || !terminalSet.has(cloudId)) continue;
      if (pendingOfflineSet.has(localId)) removeOffline.push(localId);
      if (this.offlineDownloads[localId]?.phase !== 'failed') {
        this.offlineDownloads[localId] = { phase: 'failed', progress: null };
        offlineChanged = true;
      }
    }
    let pendingChanged = false;
    if (removeStatus.length > 0 || removeOffline.length > 0) {
      await this.updatePending(undefined, {
        ...(removeStatus.length > 0 ? { status: removeStatus } : {}),
        ...(removeOffline.length > 0 ? { offline: removeOffline } : {})
      });
      pendingChanged = true;
    }
    if (offlineChanged || pendingChanged || updatedTrackIds.length > 0) this.emitState();
    return { availableCloudIds, terminalCloudIds, updatedTrackIds };
  }

  async autoDownloadPendingOffline(availableCloudIds: string[]): Promise<void> {
    if (availableCloudIds.length === 0) return;
    const available = new Set(availableCloudIds);
    for (const trackId of this.pendingOfflineIds()) {
      const track = this.deps.libraryService.getLibrary().tracks[trackId];
      const cloudId = track?.cloud?.trackId;
      if (!cloudId || !available.has(cloudId)) continue;
      this.offlineDownloads[trackId] = { phase: 'downloading', progress: null };
      this.emitState();
      try {
        await this.downloadTrack(trackId);
        delete this.offlineDownloads[trackId];
        await this.updatePending(undefined, { offline: [trackId] });
      } catch {
        this.offlineDownloads[trackId] = { phase: 'failed', progress: null };
        await this.updatePending(undefined, { offline: [trackId] });
      }
      this.emitState();
    }
  }

  /** Stop an in-progress sync. Returns false when no sync is running. */
  cancelSync(): boolean {
    if (!this.syncing || !this.syncController) return false;
    this.syncController.abort();
    return true;
  }

  async configure(input: CloudConfigureInput): Promise<CloudStatus> {
    const baseUrl = normalizeCloudBaseUrl(input.baseUrl);
    if (!baseUrl) throw new CloudServiceError('Enter a valid http(s) cloud archive server URL.');
    const current = this.getState();
    let manualToken: string | null = null;
    const rawToken = typeof input.token === 'string' ? input.token : '';
    if (rawToken.trim().length > 0) {
      const cleaned = cleanCloudToken(rawToken);
      if (!cleaned) throw new CloudServiceError('That cloud API token contains invalid characters.');
      manualToken = cleaned;
    }
    const providerToken = manualToken ? null : this.deps.tokenProvider?.() ?? null;
    const effectiveToken = manualToken ?? providerToken ?? (current.token.length > 0 ? current.token : null);
    if (!effectiveToken) throw new CloudServiceError('Paste your cloud API token first.');
    const client = new CloudClient(baseUrl, effectiveToken, this.fetchImpl);
    let stats;
    try {
      stats = await client.getStats();
    } catch (error) {
      if (providerToken && error instanceof CloudClientError && error.status === 401) await this.handleUnauthorized();
      throw error;
    }
    const baseChanged = current.baseUrl !== baseUrl;
    if (baseChanged) this.offlineDownloads = {};
    this.pollingAuthError = null;
    const next: CloudState = {
      ...current,
      enabled: true,
      baseUrl,
      // Never persist an account session token in cloud.json; clear any stale legacy token.
      token: manualToken ?? (providerToken ? '' : current.token),
      stats,
      lastError: '',
      catalogRevision: baseChanged ? 0 : current.catalogRevision,
      lastSyncAt: baseChanged ? null : current.lastSyncAt,
      lastSummary: baseChanged ? '' : current.lastSummary,
      pendingStatusTrackIds: baseChanged ? [] : current.pendingStatusTrackIds,
      pendingOfflineDownloadIds: baseChanged ? [] : current.pendingOfflineDownloadIds
    };
    await this.deps.store.save(next);
    this.emitState();
    return this.status();
  }

  async setIncludeUnavailableTracks(value: boolean): Promise<CloudStatus> {
    if (typeof value !== 'boolean') throw new CloudServiceError('Invalid setting value.');
    if (this.syncing) throw new CloudServiceError('Stop the current sync before changing this setting.');
    const current = this.getState();
    if (current.includeUnavailableTracks === value) return this.status();
    await this.deps.store.save({
      ...current,
      includeUnavailableTracks: value,
      // Enabling needs a full manifest so older unavailable archive tracks are seen.
      lastSyncAt: value ? null : current.lastSyncAt
    });
    if (!value) await this.pruneUnavailableTracks();
    this.emitState();
    return this.status();
  }

  /** Remove metadata-only cloud placeholders that have no archive audio. */
  async pruneUnavailableTracks(): Promise<{ removed: number }> {
    if (this.getState().includeUnavailableTracks) return { removed: 0 };
    const now = this.now();
    const playlistsBefore = this.deps.playlistService.get();
    let removed = 0;
    let mergedPlaylists: PlaylistsData | null = null;
    await this.deps.libraryService.mutateLibrary((library) => {
      const merged = mergeCloudArchive(library, playlistsBefore, {
        artists: [],
        albums: [],
        tracks: [],
        now,
        includeUnavailableTracks: false
      });
      removed = merged.summary.tracksRemoved;
      mergedPlaylists = merged.playlists;
      return merged.library;
    });
    if (removed > 0 && mergedPlaylists) {
      const snapshot = mergedPlaylists;
      await this.deps.playlistService.mutate((playlists) => {
        if (playlists === playlistsBefore) return snapshot;
        return mergeCloudArchive(this.deps.libraryService.getLibrary(), playlists, {
          artists: [],
          albums: [],
          tracks: [],
          now,
          includeUnavailableTracks: false
        }).playlists;
      });
    }
    return { removed };
  }

  async disconnect(): Promise<CloudStatus> {
    const current = this.getState();
    await this.deps.store.save({
      ...defaultCloudState(),
      baseUrl: current.baseUrl
    });
    this.offlineDownloads = {};
    this.pollingAuthError = null;
    this.progress = idleCloudProgress();
    this.emitState();
    return this.status();
  }

  async syncNow(): Promise<CloudSyncResult> {
    if (this.syncing) throw new CloudServiceError('A cloud sync is already running.');
    const current = this.getState();
    if (!current.enabled || !this.hasActiveToken(current)) throw new CloudServiceError('Connect your cloud archive first.');
    this.syncing = true;
    const controller = new AbortController();
    this.syncController = controller;
    let lastPageProgressAt = 0;
    const reportPage = (update: Partial<CloudSyncProgress>): void => {
      const nowMs = Date.now();
      if (nowMs - lastPageProgressAt < 350) return;
      lastPageProgressAt = nowMs;
      this.setProgress({ ...this.progress, ...update });
    };
    this.setProgress({
      running: true,
      phase: 'Checking archive',
      message: 'Contacting the cloud archive…',
      artistsFetched: 0,
      albumsFetched: 0,
      tracksFetched: 0,
      downloaded: 0
    });
    try {
      const client = this.client(current, controller.signal);
      const stats: CloudStats = await client.getStats();
      const since = current.lastSyncAt !== null ? Math.max(0, current.lastSyncAt - SYNC_OVERLAP_MS) : 0;
      // Album/artist manifest updates (artwork re-hosting, metadata fills) can
      // land without any track doc changing. After a merge change, re-read the
      // full catalog once so existing libraries pick up missed album/artist data.
      const catalogSince = current.catalogRevision < CLOUD_CATALOG_REVISION ? 0 : since;

      this.setProgress({
        running: true,
        phase: 'Fetching artists',
        message: 'Fetching archive artists…',
        artistsFetched: 0,
        albumsFetched: 0,
        tracksFetched: 0,
        downloaded: 0
      });
      const artists = await client.fetchManifest('artists', catalogSince, (fetched) => {
        reportPage({
          message: `Fetching archive artists… ${fetched.toLocaleString()}${stats.artists.total > 0 ? ` of ${stats.artists.total.toLocaleString()}` : ''}`,
          artistsFetched: fetched
        });
      });
      this.setProgress({ ...this.progress, phase: 'Fetching albums', message: 'Fetching archive albums…', artistsFetched: artists.items.length });
      const albums = await client.fetchManifest('albums', catalogSince, (fetched) => {
        reportPage({
          message: `Fetching archive albums… ${fetched.toLocaleString()}${stats.albums.total > 0 ? ` of ${stats.albums.total.toLocaleString()}` : ''}`,
          albumsFetched: fetched
        });
      });
      this.setProgress({ ...this.progress, phase: 'Fetching tracks', message: 'Fetching archive tracks…', albumsFetched: albums.items.length });
      const tracks = await client.fetchManifest<CloudTrackDoc>(
        'tracks',
        since,
        (fetched) => {
          reportPage({
            message: `Fetching archive tracks… ${fetched.toLocaleString()}${stats.tracks.total > 0 ? ` of ${stats.tracks.total.toLocaleString()}` : ''}`,
            tracksFetched: fetched
          });
        },
        current.includeUnavailableTracks ? undefined : { keep: (doc) => cloudDocAudioAvailable(doc) }
      );
      this.setProgress({
        ...this.progress,
        phase: 'Merging',
        message: `Merging ${tracks.items.length.toLocaleString()} tracks into your library…`,
        tracksFetched: tracks.items.length
      });

      const manifest = {
        artists: artists.items,
        albums: albums.items,
        tracks: tracks.items,
        now: this.now(),
        includeUnavailableTracks: current.includeUnavailableTracks
      };
      let mergeSummary = {
        tracksAdded: 0,
        tracksUpdated: 0,
        tracksMatched: 0,
        cloudTracks: 0,
        cloudArtists: 0,
        cloudAlbums: 0,
        cloudAudioAvailable: 0,
        playlistTracks: 0,
        tracksRemoved: 0
      };
      const playlistsBeforeMerge = this.deps.playlistService.get();
      let mergedPlaylists: PlaylistsData | null = null;
      let mergeProfiles: CloudMergeProfiles = { albums: [], artists: [] };
      await this.deps.libraryService.mutateLibrary((library) => {
        const merged = mergeCloudArchive(library, playlistsBeforeMerge, manifest);
        mergeSummary = merged.summary;
        mergedPlaylists = merged.playlists;
        mergeProfiles = merged.profiles;
        return merged.library;
      });
      await this.deps.playlistService.mutate((playlists) => {
        if (playlists === playlistsBeforeMerge && mergedPlaylists) return mergedPlaylists;
        return mergeCloudArchive(this.deps.libraryService.getLibrary(), playlists, manifest).playlists;
      });
      await this.deps.applyCloudProfiles?.(mergeProfiles);

      const serverTime = Math.max(artists.serverTime, albums.serverTime, tracks.serverTime);
      const summaryText = summarizeSync(mergeSummary, 0);
      const latest = this.getState();
      await this.deps.store.save({
        ...latest,
        stats,
        catalogRevision: CLOUD_CATALOG_REVISION,
        lastSyncAt: serverTime > 0 ? serverTime : this.now(),
        lastSummary: summaryText,
        lastError: ''
      });
      return {
        summary: summaryText,
        downloaded: 0,
        failed: 0,
        stats,
        tracksAdded: mergeSummary.tracksAdded,
        tracksUpdated: mergeSummary.tracksUpdated,
        tracksRemoved: mergeSummary.tracksRemoved
      };
    } catch (error) {
      const stopped = controller.signal.aborted;
      if (!stopped && error instanceof CloudClientError && error.status === 401) await this.handleUnauthorized();
      const message = stopped ? 'Cloud sync stopped.' : error instanceof Error ? error.message : 'Cloud archive sync failed.';
      const latest = this.getState();
      await this.deps.store.save({ ...latest, lastError: stopped ? '' : message });
      throw new CloudServiceError(message);
    } finally {
      if (this.syncController === controller) this.syncController = null;
      this.syncing = false;
      this.progress = idleCloudProgress();
      this.deps.onProgress?.(this.progress);
      this.emitState();
    }
  }

  private readonly staleStatusCheckedAt = new Map<string, number>();

  /** Reconciles linked tracks whose cached status still looks unavailable via `POST /v1/tracks/status`. */
  async refreshStaleTrackStatuses(candidateCloudIds?: string[]): Promise<number> {
    const state = this.getState();
    if (!state.enabled || !this.hasActiveToken(state)) return 0;
    const now = this.now();
    const cooldownMs = 60_000;
    const seen = new Set<string>();
    const ids: string[] = [];
    if (candidateCloudIds) {
      for (const raw of candidateCloudIds) {
        const id = raw?.trim();
        if (!id || seen.has(id)) continue;
        const last = this.staleStatusCheckedAt.get(id) ?? 0;
        if (now - last < cooldownMs) continue;
        seen.add(id);
        ids.push(id);
      }
    } else {
      for (const track of Object.values(this.deps.libraryService.getLibrary().tracks)) {
        const cloud = track.cloud;
        if (!cloud?.trackId || track.path) continue;
        if (cloud.audioAvailable || cloud.audioStatus?.toLowerCase() === 'available') continue;
        if (seen.has(cloud.trackId)) continue;
        const last = this.staleStatusCheckedAt.get(cloud.trackId) ?? 0;
        if (now - last < cooldownMs) continue;
        seen.add(cloud.trackId);
        ids.push(cloud.trackId);
      }
    }
    if (ids.length === 0) return 0;
    let updated = 0;
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      for (const id of chunk) this.staleStatusCheckedAt.set(id, now);
      try {
        const statuses = await this.fetchTrackStatuses(chunk);
        const applied = await this.applyStatusResults(statuses);
        updated += applied.availableCloudIds.length;
      } catch {
        break;
      }
    }
    return updated;
  }

  async openCloudAudio(
    track: Track,
    options: { range?: string | null; method?: 'GET' | 'HEAD'; signal?: AbortSignal | null } = {}
  ): Promise<Response | null> {
    const state = this.getState();
    if (!state.enabled || !this.hasActiveToken(state)) return null;
    if (!track.cloud?.trackId || !track.cloud.audioAvailable) return null;
    const streamPath =
      track.cloud.streamPath && track.cloud.streamPath.startsWith('/v1/')
        ? track.cloud.streamPath
        : `/v1/tracks/${encodeURIComponent(track.cloud.trackId)}/audio`;
    const response = await this.client(state).fetchAudioPath(streamPath, options);
    if (response.status === 401) await this.handleUnauthorized();
    return response;
  }

  async downloadTrack(trackId: string): Promise<CloudDownloadResult> {
    const existing = this.downloadInFlight.get(trackId);
    if (existing) return existing;
    const operation = (async () => {
      const state = this.getState();
      if (!state.enabled || !this.hasActiveToken(state)) throw new CloudServiceError('Connect your cloud archive first.');
      const track = this.deps.libraryService.getLibrary().tracks[trackId];
      if (!track) throw new CloudServiceError('That track is no longer in your library.');
      return await this.downloadCloudAudioForTrack(track, state);
    })();
    this.downloadInFlight.set(trackId, operation);
    try {
      return await operation;
    } finally {
      if (this.downloadInFlight.get(trackId) === operation) this.downloadInFlight.delete(trackId);
    }
  }

  private mergeDownloadedTrack(existing: Track, destination: string, analyzed: Track, now: number): Track {
    return {
      ...existing,
      path: destination,
      source: 'cloud',
      format: analyzed.format,
      bitrate: analyzed.bitrate ?? existing.bitrate,
      sampleRate: analyzed.sampleRate ?? existing.sampleRate,
      size: analyzed.size,
      mtimeMs: analyzed.mtimeMs,
      durationMs: analyzed.durationMs > 0 ? analyzed.durationMs : existing.durationMs,
      lyrics: existing.lyrics ?? analyzed.lyrics,
      coverId: existing.coverId ?? analyzed.coverId,
      updatedAt: now
    };
  }

  private async downloadCloudAudioForTrack(track: Track, state: CloudState): Promise<CloudDownloadResult> {
    if (!track.cloud?.trackId || !track.cloud.audioAvailable) {
      throw new CloudServiceError('Cloud audio is not available for this track yet.');
    }
    if (track.path) {
      try {
        const stat = await fs.stat(track.path);
        if (stat.isFile() && stat.size > 0) return { track, alreadyDownloaded: true };
      } catch {
        // fall through and re-download
      }
    }
    const { destination, analyzed } = await this.downloadCloudAudioFile(track, state);
    let updatedTrack: Track = { ...track, path: destination };
    await this.deps.libraryService.mutateLibrary((library) => {
      const existing = library.tracks[track.id];
      if (!existing) return library;
      const merged = this.mergeDownloadedTrack(existing, destination, analyzed, this.now());
      updatedTrack = merged;
      return { ...library, tracks: { ...library.tracks, [track.id]: merged } };
    });
    return { track: updatedTrack, alreadyDownloaded: false };
  }

  private async downloadCloudAudioFile(track: Track, state: CloudState): Promise<{ destination: string; analyzed: Track }> {
    if (!track.cloud?.trackId || !track.cloud.audioAvailable) {
      throw new CloudServiceError('Cloud audio is not available for this track yet.');
    }
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(track.cloud.trackId)) {
      throw new CloudServiceError('The cloud track id is invalid.');
    }
    const client = this.client(state);
    let response: Response;
    try {
      response = await client.fetchAudio(track.cloud.trackId);
    } catch (error) {
      throw new CloudServiceError(error instanceof Error ? error.message : "Couldn't reach the cloud archive.");
    }
    if (response.status === 404) throw new CloudServiceError('Cloud audio is not available for this track yet.');
    if (response.status === 401) {
      await this.handleUnauthorized();
      throw new CloudServiceError('That cloud API token was rejected. Reconnect your cloud archive.');
    }
    if (!response.ok) throw new CloudServiceError(`Cloud audio download failed (${response.status}).`);
    const body = response.body;
    if (!body) throw new CloudServiceError('The cloud archive returned an empty audio file.');
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
      throw new CloudServiceError('That cloud audio file is too large to download.');
    }
    const ext = extensionForContentType(response.headers.get('content-type'));
    await fs.mkdir(this.audioDir, { recursive: true, mode: 0o700 });
    const destination = path.join(this.audioDir, `${track.cloud.trackId}.${ext}`);
    const tmpPath = path.join(
      this.audioDir,
      `.tmp-${track.cloud.trackId}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    let written = 0;
    try {
      const source = Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]);
      const sink = createWriteStream(tmpPath, { mode: 0o600 });
      source.on('data', (chunk: Buffer | string) => {
        written += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
        if (written > MAX_DOWNLOAD_BYTES) source.destroy(new Error('Cloud audio file is too large.'));
      });
      await pipeline(source, sink);
      if (written <= 0) throw new Error('Cloud audio file was empty.');
      await fs.rename(tmpPath, destination);
    } catch (error) {
      try {
        await fs.unlink(tmpPath);
      } catch {
        // temp file may not exist
      }
      throw new CloudServiceError(error instanceof Error ? error.message : 'Cloud audio download failed.');
    }
    const analyzed = await this.deps.libraryService.analyzeAudioFile(destination, {
      source: 'cloud',
      fallbackAlbum: track.album
    });
    return { destination, analyzed };
  }

  private async submitRequest(body: {
    kind: 'track' | 'album' | 'artist';
    artist?: string;
    album?: string;
    title?: string;
    artistId?: string;
    albumId?: string;
    trackId?: string;
    isrc?: string;
    durationMs?: number;
    artists?: string[];
  }): Promise<CloudDownloadRequestResult> {
    const state = this.getState();
    if (!state.enabled || !this.hasActiveToken(state)) throw new CloudServiceError('Connect your cloud archive first.');
    try {
      return await this.client(state).requestDownload(body);
    } catch (error) {
      if (error instanceof CloudClientError && error.status === 401) await this.handleUnauthorized();
      throw new CloudServiceError(error instanceof Error ? error.message : 'Cloud request failed.');
    }
  }

  private async markQueuedAndPending(
    result: CloudDownloadRequestResult,
    targets: string[] = [],
    linkTarget?: { trackId: string; cloudTrackId: string; artistId: string | null; albumId: string | null }
  ): Promise<CloudDownloadRequestResult> {
    const rawIds: string[] = [];
    if (typeof result.trackId === 'string' && result.trackId.length > 0) rawIds.push(result.trackId);
    if (Array.isArray(result.trackIds)) {
      for (const id of result.trackIds) {
        if (typeof id === 'string' && id.length > 0) rawIds.push(id);
      }
    }
    const resultIds = [...new Set(rawIds)];
    const resultIdSet = new Set(resultIds);
    const targetSet = new Set(targets);
    // A track request that the server resolved to already-archived audio returns
    // immediately playable instead of waiting for a poll.
    const requestTrackId =
      typeof result.trackId === 'string' && result.trackId.length > 0
        ? result.trackId
        : result.kind === 'track' && resultIds.length === 1
          ? resultIds[0]
          : null;
    const allAvailable =
      result.kind === 'track' &&
      requestTrackId !== null &&
      (result.audioAvailable === true ||
        (result.alreadyAvailable > 0 && result.queued === 0 && result.alreadyQueued === 0));
    const availableIds = new Set<string>(allAvailable && requestTrackId ? [requestTrackId] : []);
    const pendingAdd: string[] = [];
    const pendingSeen = new Set<string>();
    for (const id of resultIds) {
      if (pendingSeen.has(id) || availableIds.has(id)) continue;
      pendingSeen.add(id);
      pendingAdd.push(id);
    }
    await this.deps.libraryService.mutateLibrary((library) => {
      let nextTracks: Record<string, Track> | null = null;
      const now = this.now();
      for (const track of Object.values(library.tracks)) {
        const existing = track.cloud;
        if (!existing?.trackId) {
          if (!linkTarget || linkTarget.trackId !== track.id) continue;
          const available = availableIds.has(linkTarget.cloudTrackId);
          if (!available && !pendingSeen.has(linkTarget.cloudTrackId)) {
            pendingSeen.add(linkTarget.cloudTrackId);
            pendingAdd.push(linkTarget.cloudTrackId);
          }
          if (!nextTracks) nextTracks = { ...library.tracks };
          nextTracks[track.id] = {
            ...track,
            cloud: {
              trackId: linkTarget.cloudTrackId,
              artistId: linkTarget.artistId,
              albumId: linkTarget.albumId,
              streamPath: available
                ? `/v1/tracks/${encodeURIComponent(linkTarget.cloudTrackId)}/audio`
                : null,
              audioAvailable: available,
              audioStatus: available ? 'available' : 'queued',
              sha256: null,
              sizeBytes: 0,
              downloadedAt: null,
              contentType: null,
              provider: null,
              license: null,
              sourceUrl: null,
              updatedAt: now
            }
          };
          continue;
        }
        if (!resultIdSet.has(existing.trackId) && !targetSet.has(track.id)) continue;
        const available = availableIds.has(existing.trackId);
        if (!available && !pendingSeen.has(existing.trackId)) {
          pendingSeen.add(existing.trackId);
          pendingAdd.push(existing.trackId);
        }
        if (available) {
          if (existing.audioAvailable === true && existing.audioStatus === 'available' && existing.streamPath) {
            continue;
          }
          if (!nextTracks) nextTracks = { ...library.tracks };
          nextTracks[track.id] = {
            ...track,
            cloud: {
              ...existing,
              streamPath: `/v1/tracks/${encodeURIComponent(existing.trackId)}/audio`,
              audioAvailable: true,
              audioStatus: 'available',
              updatedAt: now
            }
          };
          continue;
        }
        if (existing.audioAvailable === true || existing.audioStatus === 'available') continue;
        if (existing.audioStatus === 'queued' && existing.audioAvailable === false && existing.streamPath === null) {
          continue;
        }
        if (!nextTracks) nextTracks = { ...library.tracks };
        nextTracks[track.id] = {
          ...track,
          cloud: { ...existing, audioStatus: 'queued', audioAvailable: false, streamPath: null }
        };
      }
      return nextTracks ? { ...library, tracks: nextTracks } : library;
    });
    await this.updatePending({ status: pendingAdd });
    this.emitState();
    return result;
  }

  private async hasLocalFile(track: Track): Promise<boolean> {
    if (!track.path) return false;
    try {
      const stat = await fs.stat(track.path);
      return stat.isFile() && stat.size > 0;
    } catch {
      return false;
    }
  }

  async requestOfflineDownload(trackId: string): Promise<CloudOfflineDownloadResult> {
    const existing = this.offlineRequestInFlight.get(trackId);
    if (existing) return existing;
    const operation = this.requestOfflineDownloadInternal(trackId);
    this.offlineRequestInFlight.set(trackId, operation);
    try {
      return await operation;
    } finally {
      if (this.offlineRequestInFlight.get(trackId) === operation) this.offlineRequestInFlight.delete(trackId);
    }
  }

  private async requestOfflineDownloadInternal(trackId: string): Promise<CloudOfflineDownloadResult> {
    const track = this.deps.libraryService.getLibrary().tracks[trackId];
    if (!track) throw new CloudServiceError('That track is no longer in your library.');
    if (await this.hasLocalFile(track)) return { status: 'already', track };
    const state = this.getState();
    const cloudReady =
      state.enabled &&
      this.hasActiveToken(state) &&
      Boolean(track.cloud?.trackId) &&
      (track.cloud!.audioAvailable || track.cloud!.audioStatus === 'available');
    if (cloudReady) {
      this.offlineDownloads[trackId] = { phase: 'downloading', progress: null };
      await this.updatePending({ offline: [trackId] });
      this.emitState();
      try {
        const downloaded = await this.downloadTrack(trackId);
        delete this.offlineDownloads[trackId];
        await this.updatePending(undefined, { offline: [trackId] });
        this.emitState();
        return { status: 'downloaded', track: downloaded.track };
      } catch (error) {
        this.offlineDownloads[trackId] = { phase: 'failed', progress: null };
        await this.updatePending(undefined, { offline: [trackId] });
        this.emitState();
        throw error instanceof CloudServiceError
          ? error
          : new CloudServiceError(error instanceof Error ? error.message : 'Cloud audio download failed.');
      }
    }
    await this.requestTrack(trackId);
    const refreshed = this.deps.libraryService.getLibrary().tracks[trackId];
    if (
      refreshed?.cloud?.trackId &&
      (refreshed.cloud.audioAvailable || refreshed.cloud.audioStatus === 'available')
    ) {
      // The cloud already had this recording: download it right away instead of
      // leaving it queued for a future poll.
      return await this.requestOfflineDownloadInternal(trackId);
    }
    this.offlineDownloads[trackId] = { phase: 'queued', progress: null };
    await this.updatePending({ offline: [trackId] });
    this.emitState();
    return { status: 'queued' };
  }

  async requestTrack(trackId: string): Promise<CloudDownloadRequestResult> {
    const track = this.deps.libraryService.getLibrary().tracks[trackId];
    if (!track) throw new CloudServiceError('That track is no longer in your library.');
    const body: {
      kind: 'track';
      artist: string;
      album: string;
      title: string;
      artistId?: string;
      albumId?: string;
      trackId?: string;
      isrc?: string;
      durationMs?: number;
    } = {
      kind: 'track',
      artist: track.artist,
      album: track.album === 'Unknown Album' ? '' : track.album,
      title: track.title
    };
    if (track.cloud?.artistId) body.artistId = track.cloud.artistId;
    if (track.cloud?.albumId) body.albumId = track.cloud.albumId;
    if (track.cloud?.trackId) body.trackId = track.cloud.trackId;
    const isrc = typeof track.isrc === 'string' ? track.isrc.trim() : '';
    if (isrc) body.isrc = isrc;
    if (typeof track.durationMs === 'number' && Number.isFinite(track.durationMs) && track.durationMs > 0) {
      body.durationMs = Math.round(track.durationMs);
    }
    const result = await this.submitRequest(body);
    const cloudTrackId =
      (typeof result.trackId === 'string' && result.trackId.length > 0 ? result.trackId : undefined) ??
      (Array.isArray(result.trackIds)
        ? result.trackIds.find((id): id is string => typeof id === 'string' && id.length > 0)
        : undefined);
    const linkTarget = cloudTrackId
      ? {
          trackId,
          cloudTrackId,
          artistId: typeof result.artistId === 'string' && result.artistId.length > 0 ? result.artistId : null,
          albumId: typeof result.albumId === 'string' && result.albumId.length > 0 ? result.albumId : null
        }
      : undefined;
    return this.markQueuedAndPending(result, [trackId], linkTarget);
  }

  /** Called after a local Spotify backup import/restore to link restored
   * tracks to already-archived cloud audio without waiting for the next sync. */
  notifyLibraryImported(): void {
    const state = this.getState();
    if (!state.enabled || !this.hasActiveToken(state) || this.syncing) return;
    void this.syncNow().catch(() => undefined);
  }

  /**
   * Queue artist names discovered through client search / local imports for a
   * unified cloud archive metadata refresh (artists, albums, songs, artwork).
   * Never queues audio downloads — those stay explicit per song/album request.
   */
  async queueArtistsForMetadata(names: Iterable<string>): Promise<boolean> {
    const cleaned = Array.from(
      new Set(
        Array.from(names ?? [], (value) => String(value ?? '').trim())
          .filter((value) => value.length > 0 && value.length <= 200)
      )
    ).slice(0, 200);
    if (cleaned.length === 0) return false;
    const state = this.getState();
    if (!state.enabled || !this.hasActiveToken(state)) return false;
    try {
      await this.client(state).discoverArtists(cleaned);
      return true;
    } catch (error) {
      if (error instanceof CloudClientError && error.status === 401) await this.handleUnauthorized();
      return false;
    }
  }

  private publicClient(state: CloudState = this.getState(), tokenOverride?: string): CloudClient {
    const baseUrl = normalizeCloudBaseUrl(state.baseUrl) ?? DEFAULT_CLOUD_BASE_URL;
    const token = tokenOverride !== undefined ? tokenOverride : this.activeToken(state);
    return new CloudClient(baseUrl, token, this.fetchImpl);
  }

  /** Live search against the cloud archive's public `/v1/search` endpoint.
   * Always available to members even if initial `/v1/stats` sync configuration failed.
   */
  async searchCatalog(query: string): Promise<CloudSearchResult | null> {
    const state = this.getState();
    const trimmed = String(query ?? '').replace(/\s+/g, ' ').trim();
    if (trimmed.length < 2) return { query: '', artists: [], albums: [], tracks: [] };
    try {
      return await this.publicClient(state).search(trimmed, 10);
    } catch (error) {
      // Search is public metadata: if a stale bearer token ever triggers 401, retry
      // anonymously instead of blocking search or signing the member out.
      if (error instanceof CloudClientError && error.status === 401 && this.activeToken(state)) {
        return await this.publicClient(state, '').search(trimmed, 10);
      }
      throw error;
    }
  }

  private async cloudImportClient(): Promise<CloudClient> {
    // Artist/album/track metadata detail endpoints are public so any member can browse
    // and open search results even before a full sync completes.
    return this.publicClient(this.getState());
  }

  private async withCloudImportErrors<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof CloudClientError && error.status === 401 && this.activeToken()) {
        await this.handleUnauthorized();
      }
      throw error;
    }
  }

  /**
   * Merge explicitly imported cloud archive docs into the local library even
   * when the global "include unavailable tracks" setting is off. Imported
   * metadata-only tracks are pinned so later syncs/prunes keep them.
   */
  private async mergeCloudImport(input: {
    artists: CloudArtistDoc[];
    albums: CloudAlbumDoc[];
    tracks: CloudTrackDoc[];
    pinTrackIds: string[];
  }): Promise<LibraryData> {
    const now = this.now();
    const mergeInput = {
      artists: input.artists,
      albums: input.albums,
      tracks: input.tracks,
      now,
      includeUnavailableTracks: true
    };
    const playlistsBeforeMerge = this.deps.playlistService.get();
    let mergedPlaylists: PlaylistsData | null = null;
    let mergeProfiles: CloudMergeProfiles = { albums: [], artists: [] };
    let resultLibrary: LibraryData = this.deps.libraryService.getLibrary();
    const pinIds = new Set(input.pinTrackIds);
    await this.deps.libraryService.mutateLibrary((library) => {
      const merged = mergeCloudArchive(library, playlistsBeforeMerge, mergeInput);
      mergedPlaylists = merged.playlists;
      mergeProfiles = merged.profiles;
      let nextLibrary = merged.library;
      if (pinIds.size > 0) {
        let changed = false;
        const tracks = { ...nextLibrary.tracks };
        for (const [localId, track] of Object.entries(tracks)) {
          const cloudId = track.cloud?.trackId;
          if (cloudId && pinIds.has(cloudId) && track.cloud?.pinned !== true) {
            tracks[localId] = { ...track, cloud: { ...track.cloud!, pinned: true } };
            changed = true;
          }
        }
        if (changed) nextLibrary = { ...nextLibrary, tracks };
      }
      resultLibrary = nextLibrary;
      return nextLibrary;
    });
    await this.deps.playlistService.mutate((playlists) => {
      if (playlists === playlistsBeforeMerge && mergedPlaylists) return mergedPlaylists;
      return mergeCloudArchive(this.deps.libraryService.getLibrary(), playlists, mergeInput).playlists;
    });
    await this.deps.applyCloudProfiles?.(mergeProfiles);
    this.linkedCountCache = null;
    this.emitState();
    return resultLibrary;
  }

  async importCloudArtist(artistId: string, name?: string): Promise<string> {
    const id = String(artistId ?? '').trim();
    if (!id) throw new CloudServiceError('Invalid artist id.');
    const client = await this.cloudImportClient();
    const detail = await this.withCloudImportErrors(() => client.fetchArtistDetail(id, name));
    const resolvedId = cloudDocId(detail.artist) || id;
    const tracks = await this.withCloudImportErrors(() =>
      client.fetchArtistTracks(resolvedId).catch(() => [] as CloudTrackDoc[])
    );
    const artistName = importText(detail.artist.name, 200);
    if (!artistName) throw new CloudServiceError('That artist is no longer in the cloud archive.');
    const trackIds = tracks
      .map((track) => cloudDocId(track))
      .filter((value): value is string => value.length > 0);
    await this.mergeCloudImport({
      artists: [detail.artist],
      albums: detail.albums,
      tracks,
      pinTrackIds: trackIds
    });
    return artistIdFor(artistName);
  }

  async importCloudAlbum(artistId: string, albumId: string, artistNameHint?: string): Promise<string> {
    const artistKey = String(artistId ?? '').trim();
    const albumKey = String(albumId ?? '').trim();
    if (!artistKey || !albumKey) throw new CloudServiceError('Invalid album id.');
    const client = await this.cloudImportClient();
    const detail = await this.withCloudImportErrors(() => client.fetchArtistDetail(artistKey, artistNameHint));
    const resolvedArtistId = cloudDocId(detail.artist) || artistKey;
    const tracks = await this.withCloudImportErrors(() =>
      client.fetchArtistTracks(resolvedArtistId).catch(() => [] as CloudTrackDoc[])
    );
    const artistName = importText(detail.artist.name, 200);
    if (!artistName) throw new CloudServiceError('That album is no longer in the cloud archive.');
    const album = detail.albums.find((doc) => cloudDocId(doc) === albumKey);
    const albumTitle = importText(album?.title, 300);
    if (!album || !albumTitle) throw new CloudServiceError('That album is no longer in the cloud archive.');
    const albumTracks = tracks.filter((track) => (typeof track.albumId === 'string' ? track.albumId.trim() : '') === albumKey);
    const trackIds = albumTracks
      .map((track) => cloudDocId(track))
      .filter((value): value is string => value.length > 0);
    await this.mergeCloudImport({
      artists: [detail.artist],
      albums: [album],
      tracks: albumTracks,
      pinTrackIds: trackIds
    });
    return albumIdFor(artistName, albumTitle);
  }

  async importCloudTrack(artistId: string, trackId: string): Promise<string> {
    const artistKey = String(artistId ?? '').trim();
    const trackKey = String(trackId ?? '').trim();
    if (!artistKey || !trackKey) throw new CloudServiceError('Invalid track id.');
    const client = await this.cloudImportClient();
    const detail = await this.withCloudImportErrors(() => client.fetchArtistDetail(artistKey));
    const tracks = await this.withCloudImportErrors(() => client.fetchArtistTracks(artistKey));
    const artistName = importText(detail.artist.name, 200);
    if (!artistName) throw new CloudServiceError('That track is no longer in the cloud archive.');
    const track = tracks.find((doc) => cloudDocId(doc) === trackKey);
    if (!track) throw new CloudServiceError('That track is no longer in the cloud archive.');
    const albumId = typeof track.albumId === 'string' ? track.albumId.trim() : '';
    const album = albumId ? detail.albums.find((doc) => cloudDocId(doc) === albumId) : undefined;
    const library = await this.mergeCloudImport({
      artists: [detail.artist],
      albums: album ? [album] : [],
      tracks: [track],
      pinTrackIds: [trackKey]
    });
    const localTrack = Object.values(library.tracks).find((entry) => entry.cloud?.trackId === trackKey);
    if (!localTrack) throw new CloudServiceError('That track could not be added. Try again.');
    return localTrack.id;
  }

  async requestAlbum(albumId: string): Promise<CloudDownloadRequestResult> {
    const library = this.deps.libraryService.getLibrary();
    const album = getAlbums(library).find((entry) => entry.id === albumId);
    if (!album) throw new CloudServiceError('That album was not found in your library.');
    const linked = album.trackIds
      .map((id) => library.tracks[id])
      .find((track) => Boolean(track?.cloud?.albumId))?.cloud;
    const result = await this.submitRequest({
      kind: 'album',
      artist: album.artist,
      album: album.title,
      ...(linked?.artistId ? { artistId: linked.artistId } : {}),
      ...(linked?.albumId ? { albumId: linked.albumId } : {})
    });
    return this.markQueuedAndPending(result, album.trackIds);
  }

  async requestArtist(artistId: string): Promise<CloudDownloadRequestResult> {
    const library = this.deps.libraryService.getLibrary();
    const artist = getArtists(library).find((entry) => entry.id === artistId);
    if (!artist) throw new CloudServiceError('That artist was not found in your library.');
    const linked = artist.trackIds
      .map((id) => library.tracks[id])
      .find((track) => Boolean(track?.cloud?.artistId))?.cloud;
    const result = await this.submitRequest({
      kind: 'artist',
      artist: artist.name,
      ...(linked?.artistId ? { artistId: linked.artistId } : {})
    });
    return this.markQueuedAndPending(result, artist.trackIds);
  }
}
