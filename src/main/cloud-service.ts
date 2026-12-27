import { createWriteStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  cleanCloudToken,
  cloudStatusFromState,
  defaultCloudState,
  idleCloudProgress,
  normalizeCloudBaseUrl
} from '../shared/cloud';
import type { CloudState, CloudStatus, CloudSyncProgress, CloudSyncResult } from '../shared/cloud';
import { cloudDocAudioAvailable, mergeCloudArchive } from '../shared/cloud-merge';
import type { CloudStats, CloudTrackDoc } from '../shared/cloud-merge';
import { getAlbums, getArtists } from '../shared/library';
import type { PlaylistsData, Track } from '../shared/types';
import type { JsonStore } from './store';
import type { LibraryService } from './library';
import type { PlaylistService } from './playlists';
import { CloudClient, CloudClientError } from './cloud-client';
import type { CloudDownloadRequestResult } from './cloud-client';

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
  autoDownloadLimit?: number;
}

export interface CloudConfigureInput {
  baseUrl: string;
  token?: string | null;
  useForDownloads?: boolean;
}

export interface CloudDownloadResult {
  track: Track;
  alreadyDownloaded: boolean;
}

const AUTO_DOWNLOAD_DEFAULT = 25;
const SYNC_OVERLAP_MS = 60_000;
const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;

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
  private autoDownloadLimit: number;
  private fetchImpl: typeof fetch;
  private readonly audioDir: string;
  private linkedCountCache: { library: unknown; count: number } | null = null;

  constructor(private readonly deps: CloudServiceDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.autoDownloadLimit = deps.autoDownloadLimit ?? AUTO_DOWNLOAD_DEFAULT;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.audioDir = path.join(deps.userDataDir, 'cloud-audio');
  }

  getState(): CloudState {
    return this.deps.store.get();
  }

  status(): CloudStatus {
    const library = this.deps.libraryService.getLibrary();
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
    return cloudStatusFromState(this.getState(), linkedTrackCount, this.syncing, this.progress);
  }

  private emitState(): void {
    this.deps.onState?.(this.status());
  }

  private setProgress(progress: CloudSyncProgress): void {
    this.progress = progress;
    this.deps.onProgress?.(progress);
    this.emitState();
  }

  private client(state: CloudState, signal: AbortSignal | null = null): CloudClient {
    return new CloudClient(state.baseUrl, state.token, this.fetchImpl, signal);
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
    let token = current.token;
    const rawToken = typeof input.token === 'string' ? input.token : '';
    if (rawToken.trim().length > 0) {
      const cleaned = cleanCloudToken(rawToken);
      if (!cleaned) throw new CloudServiceError('That cloud API token contains invalid characters.');
      token = cleaned;
    }
    if (!token) throw new CloudServiceError('Paste your cloud API token first.');
    const client = new CloudClient(baseUrl, token, this.fetchImpl);
    const stats = await client.getStats();
    const baseChanged = current.baseUrl !== baseUrl;
    const next: CloudState = {
      ...current,
      enabled: true,
      baseUrl,
      token,
      stats,
      lastError: '',
      useForDownloads: input.useForDownloads ?? current.useForDownloads,
      lastSyncAt: baseChanged ? null : current.lastSyncAt,
      lastSummary: baseChanged ? '' : current.lastSummary
    };
    await this.deps.store.save(next);
    this.emitState();
    return this.status();
  }

  async setUseForDownloads(value: boolean): Promise<CloudStatus> {
    if (typeof value !== 'boolean') throw new CloudServiceError('Invalid setting value.');
    const current = this.getState();
    if (current.useForDownloads === value) return this.status();
    await this.deps.store.save({ ...current, useForDownloads: value });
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
      baseUrl: current.baseUrl,
      useForDownloads: current.useForDownloads
    });
    this.progress = idleCloudProgress();
    this.emitState();
    return this.status();
  }

  async syncNow(): Promise<CloudSyncResult> {
    if (this.syncing) throw new CloudServiceError('A cloud sync is already running.');
    const current = this.getState();
    if (!current.enabled || !current.token) throw new CloudServiceError('Connect your cloud archive first.');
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

      this.setProgress({
        running: true,
        phase: 'Fetching artists',
        message: 'Fetching archive artists…',
        artistsFetched: 0,
        albumsFetched: 0,
        tracksFetched: 0,
        downloaded: 0
      });
      const artists = await client.fetchManifest('artists', since, (fetched) => {
        reportPage({
          message: `Fetching archive artists… ${fetched.toLocaleString()}${stats.artists.total > 0 ? ` of ${stats.artists.total.toLocaleString()}` : ''}`,
          artistsFetched: fetched
        });
      });
      this.setProgress({ ...this.progress, phase: 'Fetching albums', message: 'Fetching archive albums…', artistsFetched: artists.items.length });
      const albums = await client.fetchManifest('albums', since, (fetched) => {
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
      await this.deps.libraryService.mutateLibrary((library) => {
        const merged = mergeCloudArchive(library, playlistsBeforeMerge, manifest);
        mergeSummary = merged.summary;
        mergedPlaylists = merged.playlists;
        return merged.library;
      });
      await this.deps.playlistService.mutate((playlists) => {
        if (playlists === playlistsBeforeMerge && mergedPlaylists) return mergedPlaylists;
        return mergeCloudArchive(this.deps.libraryService.getLibrary(), playlists, manifest).playlists;
      });

      const serverTime = Math.max(artists.serverTime, albums.serverTime, tracks.serverTime);
      let downloaded = 0;
      let failed = 0;
      let downloadError = '';
      if (current.useForDownloads) {
        this.setProgress({
          ...this.progress,
          phase: 'Downloading audio',
          message: 'Downloading available cloud audio…'
        });
        const outcome = await this.downloadPendingCloudAudio(this.autoDownloadLimit, current);
        downloaded = outcome.downloaded;
        failed = outcome.failed;
        downloadError = outcome.lastError;
      }

      const summaryText = summarizeSync(mergeSummary, downloaded);
      const latest = this.getState();
      await this.deps.store.save({
        ...latest,
        stats,
        lastSyncAt: serverTime > 0 ? serverTime : this.now(),
        lastSummary: summaryText,
        lastError: downloadError
      });
      return {
        summary: summaryText,
        downloaded,
        failed,
        stats,
        tracksAdded: mergeSummary.tracksAdded,
        tracksUpdated: mergeSummary.tracksUpdated,
        tracksRemoved: mergeSummary.tracksRemoved
      };
    } catch (error) {
      const stopped = controller.signal.aborted;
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

  private async downloadPendingCloudAudio(
    limit: number,
    state: CloudState
  ): Promise<{ downloaded: number; failed: number; lastError: string }> {
    const candidates = Object.values(this.deps.libraryService.getLibrary().tracks)
      .filter((track) => Boolean(track.cloud?.audioAvailable) && !track.path)
      .slice(0, Math.max(0, limit));
    const downloads: Array<{ track: Track; destination: string; analyzed: Track }> = [];
    let failed = 0;
    let lastError = '';
    for (const track of candidates) {
      try {
        const prepared = await this.downloadCloudAudioFile(track, state);
        downloads.push({ track, ...prepared });
        this.setProgress({
          ...this.progress,
          phase: 'Downloading audio',
          message: `Downloading cloud audio… ${downloads.length} of ${candidates.length}`,
          downloaded: downloads.length
        });
      } catch (error) {
        failed += 1;
        if (!lastError) lastError = error instanceof Error ? error.message : 'Cloud audio download failed.';
      }
    }
    if (downloads.length === 0) return { downloaded: 0, failed, lastError };
    const now = this.now();
    let applied = 0;
    await this.deps.libraryService.mutateLibrary((library) => {
      let changed = false;
      const tracks = { ...library.tracks };
      for (const item of downloads) {
        const existing = tracks[item.track.id];
        if (!existing) continue;
        tracks[item.track.id] = this.mergeDownloadedTrack(existing, item.destination, item.analyzed, now);
        changed = true;
        applied += 1;
      }
      return changed ? { ...library, tracks } : library;
    });
    return { downloaded: applied, failed, lastError };
  }

  async openCloudAudio(
    track: Track,
    options: { range?: string | null; method?: 'GET' | 'HEAD' } = {}
  ): Promise<Response | null> {
    const state = this.getState();
    if (!state.enabled || !state.token) return null;
    if (!track.cloud?.trackId || !track.cloud.audioAvailable) return null;
    const streamPath =
      track.cloud.streamPath && track.cloud.streamPath.startsWith('/v1/')
        ? track.cloud.streamPath
        : `/v1/tracks/${encodeURIComponent(track.cloud.trackId)}/audio`;
    return this.client(state).fetchAudioPath(streamPath, options);
  }

  async downloadTrack(trackId: string): Promise<CloudDownloadResult> {
    const state = this.getState();
    if (!state.enabled || !state.token) throw new CloudServiceError('Connect your cloud archive first.');
    const track = this.deps.libraryService.getLibrary().tracks[trackId];
    if (!track) throw new CloudServiceError('That track is no longer in your library.');
    return this.downloadCloudAudioForTrack(track, state);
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
    if (response.status === 401) throw new CloudServiceError('That cloud API token was rejected. Reconnect your cloud archive.');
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
  }): Promise<CloudDownloadRequestResult> {
    const state = this.getState();
    if (!state.enabled || !state.token) throw new CloudServiceError('Connect your cloud archive first.');
    try {
      return await this.client(state).requestDownload(body);
    } catch (error) {
      throw new CloudServiceError(error instanceof Error ? error.message : 'Cloud request failed.');
    }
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
    } = {
      kind: 'track',
      artist: track.artist,
      album: track.album === 'Unknown Album' ? '' : track.album,
      title: track.title
    };
    if (track.cloud?.artistId) body.artistId = track.cloud.artistId;
    if (track.cloud?.albumId) body.albumId = track.cloud.albumId;
    if (track.cloud?.trackId) body.trackId = track.cloud.trackId;
    return this.submitRequest(body);
  }

  async requestAlbum(albumId: string): Promise<CloudDownloadRequestResult> {
    const library = this.deps.libraryService.getLibrary();
    const album = getAlbums(library).find((entry) => entry.id === albumId);
    if (!album) throw new CloudServiceError('That album was not found in your library.');
    const linked = album.trackIds
      .map((id) => library.tracks[id])
      .find((track) => Boolean(track?.cloud?.albumId))?.cloud;
    return this.submitRequest({
      kind: 'album',
      artist: album.artist,
      album: album.title,
      ...(linked?.artistId ? { artistId: linked.artistId } : {}),
      ...(linked?.albumId ? { albumId: linked.albumId } : {})
    });
  }

  async requestArtist(artistId: string): Promise<CloudDownloadRequestResult> {
    const library = this.deps.libraryService.getLibrary();
    const artist = getArtists(library).find((entry) => entry.id === artistId);
    if (!artist) throw new CloudServiceError('That artist was not found in your library.');
    const linked = artist.trackIds
      .map((id) => library.tracks[id])
      .find((track) => Boolean(track?.cloud?.artistId))?.cloud;
    return this.submitRequest({
      kind: 'artist',
      artist: artist.name,
      ...(linked?.artistId ? { artistId: linked.artistId } : {})
    });
  }
}
