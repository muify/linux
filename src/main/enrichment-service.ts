import {
  allowedAlbumPinFields,
  allowedArtistPinFields,
  applyAlbumTracklist,
  applyTrackEnrichment,
  hasMeaningfulAlbumData,
  hasMeaningfulArtistData,
  mergeAlbumProfile,
  mergeArtistProfile,
  mergeCloudAlbumProfile,
  mergeCloudArtistProfile
} from '../shared/enrichment';
import type { CloudMergeProfiles } from '../shared/cloud-merge';
import {
  materializeCatalogTrackHit
} from '../shared/enrichment';
import type {
  AlbumProfile,
  AlbumTracklistResult,
  ArtistProfile,
  EnrichmentProgress,
  EnrichmentState,
  EnrichmentSummary
} from '../shared/enrichment';
import { albumIdFor, albumIdentityKey, artistIdFor, canonicalizeStoredAlbumKey, getAlbums, getArtists } from '../shared/library';
import type { CatalogAlbum, CatalogArtist, CatalogSearchResult, CatalogTrackHit, LyricsResult, TrackEnrichment } from '../shared/catalog';
import type { JsonStore } from './store';
import type { LibraryService } from './library';
import type { Track } from '../shared/types';

export interface CatalogSource {
  search(query: string): Promise<CatalogSearchResult>;
  fetchAlbumTracklist(input: {
    title: string;
    artist: string;
    year?: number | null;
    externalIds?: Record<string, string>;
  }): Promise<CatalogAlbum | null>;
  enrichTrack(input: { title: string; artist: string; album: string; durationMs: number }): Promise<TrackEnrichment | null>;
  enrichArtist(input: { artistId?: string; name: string; mbid?: string | null }): Promise<ArtistProfile | null>;
  fetchLyrics(input: { title: string; artist: string; album: string; durationMs: number }): Promise<LyricsResult | null>;
}

export interface EnrichmentServiceDeps {
  store: JsonStore<EnrichmentState>;
  libraryService: LibraryService;
  client: CatalogSource;
  onState?: (state: EnrichmentState) => void;
  onProgress?: (progress: EnrichmentProgress) => void;
  now?: () => number;
  freshMs?: number;
}

const FRESH_MS = 7 * 24 * 60 * 60 * 1000;
const FLUSH_BATCH = 10;

function emptyProgress(): EnrichmentProgress {
  return { running: false, phase: '', currentLabel: '', processed: 0, total: 0, summary: null };
}

function trackNeedsEnrichment(track: Track): boolean {
  const coverAlbumKey = track.coverAlbumKey ? canonicalizeStoredAlbumKey(track.coverAlbumKey) : null;
  const coverMismatch = Boolean(
    track.coverId &&
      !track.coverPinned &&
      coverAlbumKey &&
      coverAlbumKey !== albumIdentityKey(track.albumArtist, track.album)
  );
  return !track.enrichedAt || track.durationMs <= 0 || !track.coverId || coverMismatch;
}

export class EnrichmentService {
  private progress: EnrichmentProgress = emptyProgress();
  private cancelled = false;
  private now: () => number;
  private freshMs: number;

  constructor(private readonly deps: EnrichmentServiceDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.freshMs = deps.freshMs ?? FRESH_MS;
  }

  getState(): EnrichmentState {
    return this.deps.store.get();
  }

  status(): EnrichmentProgress {
    return { ...this.progress };
  }

  private emitState(): void {
    this.deps.onState?.(this.getState());
  }

  private emitProgress(next: EnrichmentProgress): void {
    this.progress = next;
    this.deps.onProgress?.(next);
  }

  private isStale(timestamp: number | null | undefined): boolean {
    if (!timestamp || timestamp <= 0) return true;
    return this.now() - timestamp > this.freshMs;
  }

  private async saveState(next: EnrichmentState): Promise<void> {
    await this.deps.store.save(next);
    this.emitState();
  }

  albumNeedsTracklist(albumId: string): boolean {
    const library = this.deps.libraryService.getLibrary();
    const album = getAlbums(library).find((entry) => entry.id === albumId);
    if (!album) {
      const profile = this.getState().albums[albumId];
      return Boolean(profile && (this.isStale(profile.tracklistUpdatedAt) || profile.tracklist.length === 0));
    }
    const profile = this.getState().albums[albumId];
    if (!profile || profile.tracklist.length === 0) return true;
    if (this.isStale(profile.tracklistUpdatedAt)) return true;
    if (profile.trackCount && album.trackIds.length < profile.trackCount) return true;
    return false;
  }

  artistNeedsEnrichment(artistId: string): boolean {
    const profile = this.getState().artists[artistId];
    if (!profile) return true;
    if (this.isStale(profile.enrichedAt)) return true;
    if (!profile.bio && !profile.imageUrl && profile.discography.length === 0) return true;
    return false;
  }

  async ensureAlbumTracklist(albumId: string, force = false): Promise<AlbumTracklistResult> {
    const existingProfile = this.getState().albums[albumId] ?? null;
    if (!force && !this.albumNeedsTracklist(albumId)) {
      return { albumId, added: 0, updated: 0, profile: existingProfile };
    }
    const library = this.deps.libraryService.getLibrary();
    const album = getAlbums(library).find((entry) => entry.id === albumId);
    if (!album) {
      const fallbackProfile = existingProfile;
      if (!fallbackProfile?.title || !fallbackProfile.artistName) {
        throw new Error('That album was not found in your library.');
      }
    }
    this.emitProgress({
      running: true,
      phase: 'Loading complete tracklist',
      currentLabel: album?.title ?? existingProfile?.title ?? '',
      processed: 0,
      total: 1,
      summary: null
    });
    const startedAt = this.now();
    try {
      const catalog = await this.deps.client.fetchAlbumTracklist({
        title: album?.title ?? existingProfile!.title!,
        artist: album?.albumArtist || album?.artist || existingProfile?.artistName || '',
        year: album?.year ?? existingProfile?.year ?? null,
        externalIds: existingProfile?.externalIds ?? {}
      });
      if (!catalog || catalog.tracks.length === 0) {
        throw new Error("Couldn't load the complete tracklist. Check your connection and try again.");
      }
      let added = 0;
      let updated = 0;
      let resultProfile: AlbumProfile | null = null;
      await this.deps.libraryService.mutateLibrary((current) => {
        const applied = applyAlbumTracklist(current, albumId, catalog, this.now());
        added = applied.added;
        updated = applied.updated;
        resultProfile = applied.profile;
        return applied.library;
      });
      const currentState = this.getState();
      const baseProfile = currentState.albums[albumId] ?? existingProfile ?? undefined;
      const merged = mergeAlbumProfile(baseProfile, resultProfile!);
      await this.saveState({
        ...currentState,
        albums: { ...currentState.albums, [albumId]: merged },
        updatedAt: this.now()
      });
      const summary: EnrichmentSummary = {
        requested: 1,
        tracksUpdated: updated,
        failures: 0,
        elapsedMs: this.now() - startedAt,
        note: ''
      };
      this.emitProgress({
        running: false,
        phase: 'Complete',
        currentLabel: merged.title ?? '',
        processed: 1,
        total: 1,
        summary
      });
      return { albumId, added, updated, profile: merged };
    } catch (error) {
      const summary: EnrichmentSummary = {
        requested: 1,
        tracksUpdated: 0,
        failures: 1,
        elapsedMs: this.now() - startedAt,
        note: error instanceof Error ? error.message : 'Tracklist failed.'
      };
      this.emitProgress({ ...this.progress, running: false, phase: 'Failed', summary });
      throw error instanceof Error ? error : new Error('Tracklist failed.');
    }
  }

  async enrichArtist(
    artistId: string,
    force = false,
    nameHint?: string | null,
    mbidHint?: string | null
  ): Promise<ArtistProfile | null> {
    const existing = this.getState().artists[artistId];
    if (!force && !this.artistNeedsEnrichment(artistId)) return existing ?? null;
    const library = this.deps.libraryService.getLibrary();
    const artist = getArtists(library).find((entry) => entry.id === artistId);
    const name = artist?.name ?? existing?.name ?? nameHint?.trim() ?? '';
    if (!name) throw new Error('That artist was not found in your library.');
    this.emitProgress({ running: true, phase: 'Enriching artist', currentLabel: name, processed: 0, total: 1, summary: null });
    const startedAt = this.now();
    try {
      const profile = await this.deps.client.enrichArtist({ artistId, name, mbid: existing?.mbid ?? mbidHint ?? null });
      if (!profile) {
        const summary: EnrichmentSummary = {
          requested: 1,
          tracksUpdated: 0,
          failures: 1,
          elapsedMs: this.now() - startedAt,
          note: 'No encyclopedia match was found.'
        };
        this.emitProgress({ running: false, phase: 'Complete', currentLabel: name, processed: 1, total: 1, summary });
        return existing ?? null;
      }
      const state = this.getState();
      const baseProfile = state.artists[artistId] ?? existing ?? undefined;
      const merged = mergeArtistProfile(baseProfile, { ...profile, artistId });
      await this.saveState({
        ...state,
        artists: { ...state.artists, [artistId]: merged },
        updatedAt: this.now()
      });
      const summary: EnrichmentSummary = {
        requested: 1,
        tracksUpdated: 0,
        failures: 0,
        elapsedMs: this.now() - startedAt,
        note: ''
      };
      this.emitProgress({ running: false, phase: 'Complete', currentLabel: name, processed: 1, total: 1, summary });
      return merged;
    } catch (error) {
      const summary: EnrichmentSummary = {
        requested: 1,
        tracksUpdated: 0,
        failures: 1,
        elapsedMs: this.now() - startedAt,
        note: error instanceof Error ? error.message : 'Artist enrichment failed.'
      };
      this.emitProgress({ ...this.progress, running: false, phase: 'Failed', summary });
      throw error instanceof Error ? error : new Error('Artist enrichment failed.');
    }
  }

  async enrichTrack(trackId: string, force = false): Promise<Track> {
    const library = this.deps.libraryService.getLibrary();
    const track = library.tracks[trackId];
    if (!track) throw new Error('That track was not found in your library.');
    if (!force && !trackNeedsEnrichment(track)) return track;
    const enrichment = await this.deps.client.enrichTrack({
      title: track.title,
      artist: track.artist,
      album: track.album === 'Unknown Album' ? '' : track.album,
      durationMs: track.durationMs
    });
    if (!enrichment) return track;
    let updated = track;
    await this.deps.libraryService.mutateLibrary((current) => {
      const latest = current.tracks[trackId];
      if (!latest) return current;
      const next = applyTrackEnrichment(latest, enrichment, this.now());
      if (next === latest) return current;
      updated = next;
      return { ...current, tracks: { ...current.tracks, [trackId]: next } };
    });
    return updated;
  }

  private async flushEnrichments(pending: Map<string, TrackEnrichment>): Promise<number> {
    if (pending.size === 0) return 0;
    let changedCount = 0;
    await this.deps.libraryService.mutateLibrary((current) => {
      const tracks = { ...current.tracks };
      let changed = false;
      for (const [trackId, enrichment] of pending) {
        const track = current.tracks[trackId];
        if (!track) continue;
        const next = applyTrackEnrichment(track, enrichment, this.now());
        if (next !== track) {
          tracks[trackId] = next;
          changed = true;
          changedCount += 1;
        }
      }
      return changed ? { ...current, tracks } : current;
    });
    pending.clear();
    return changedCount;
  }

  async enrichMissing(options: { force?: boolean; limit?: number } = {}): Promise<EnrichmentSummary> {
    if (this.progress.running) throw new Error('Enrichment is already running.');
    const startedAt = this.now();
    this.cancelled = false;
    const force = options.force === true;
    const library = this.deps.libraryService.getLibrary();
    let selected = Object.values(library.tracks).filter((track) => force || trackNeedsEnrichment(track));
    if (typeof options.limit === 'number' && options.limit >= 0) selected = selected.slice(0, options.limit);
    const total = selected.length;
    let processed = 0;
    let failures = 0;
    let tracksUpdated = 0;
    const pending = new Map<string, TrackEnrichment>();
    this.emitProgress({
      running: true,
      phase: total === 0 ? 'Nothing to enrich' : 'Enriching library',
      currentLabel: '',
      processed: 0,
      total,
      summary: null
    });
    for (const track of selected) {
      if (this.cancelled) break;
      this.emitProgress({ ...this.progress, running: true, currentLabel: track.title, processed, total });
      try {
        const enrichment = await this.deps.client.enrichTrack({
          title: track.title,
          artist: track.artist,
          album: track.album === 'Unknown Album' ? '' : track.album,
          durationMs: track.durationMs
        });
        if (enrichment) pending.set(track.id, enrichment);
        else failures += 1;
      } catch {
        failures += 1;
      }
      processed += 1;
      if (pending.size >= FLUSH_BATCH) {
        tracksUpdated += await this.flushEnrichments(pending);
        this.emitProgress({ ...this.progress, processed, total });
      }
    }
    tracksUpdated += await this.flushEnrichments(pending);
    const summary: EnrichmentSummary = {
      requested: total,
      tracksUpdated,
      failures,
      elapsedMs: this.now() - startedAt,
      note: this.cancelled ? 'Cancelled' : ''
    };
    this.emitProgress({
      running: false,
      phase: this.cancelled ? 'Cancelled' : 'Complete',
      currentLabel: '',
      processed,
      total,
      summary
    });
    return summary;
  }

  cancel(): void {
    if (this.progress.running) this.cancelled = true;
  }

  async materializeCatalogTrack(hit: CatalogTrackHit): Promise<string> {
    let trackId = '';
    await this.deps.libraryService.mutateLibrary((library) => {
      const result = materializeCatalogTrackHit(library, hit, this.now());
      trackId = result.trackId;
      return result.library;
    });
    return trackId;
  }

  async ensureCatalogAlbum(album: CatalogAlbum): Promise<string> {
    const albumId = albumIdFor(album.artistName, album.title);
    let catalog = album;
    if (!catalog.tracks || catalog.tracks.length === 0) {
      const existingProfile = this.getState().albums[albumId];
      const fetched = await this.deps.client.fetchAlbumTracklist({
        title: album.title,
        artist: album.artistName,
        year: album.year ?? null,
        externalIds: album.externalIds ?? {}
      });
      if (fetched && fetched.tracks.length > 0) {
        catalog = { ...album, ...fetched, tracks: fetched.tracks, externalIds: { ...(album.externalIds ?? {}), ...(fetched.externalIds ?? {}) } };
      } else if (existingProfile?.tracklist.length) {
        return albumId;
      } else {
        throw new Error("Couldn't load the complete tracklist. Check your connection and try again.");
      }
    }
    this.emitProgress({ running: true, phase: 'Loading complete tracklist', currentLabel: album.title, processed: 0, total: 1, summary: null });
    let added = 0;
    let updated = 0;
    let resultProfile: AlbumProfile | null = null;
    await this.deps.libraryService.mutateLibrary((library) => {
      const applied = applyAlbumTracklist(library, albumId, catalog, this.now());
      added = applied.added;
      updated = applied.updated;
      resultProfile = applied.profile;
      return applied.library;
    });
    const state = this.getState();
    const merged = mergeAlbumProfile(state.albums[albumId], resultProfile!);
    await this.saveState({ ...state, albums: { ...state.albums, [albumId]: merged }, updatedAt: this.now() });
    this.emitProgress({
      running: false,
      phase: 'Complete',
      currentLabel: album.title,
      processed: 1,
      total: 1,
      summary: { requested: 1, tracksUpdated: updated, failures: 0, elapsedMs: 0, note: '' }
    });
    void added;
    return albumId;
  }

  async ensureCatalogArtist(artist: CatalogArtist): Promise<string> {
    const artistId = artistIdFor(artist.name);
    await this.enrichArtist(artistId, false, artist.name, artist.mbid ?? null);
    return artistId;
  }

  /**
   * Merge cloud archive album/artist metadata seeds into the local enrichment
   * state. Archive-hosted artwork and album metadata refresh from the manifest,
   * while locally enriched tracklists, biographies and discographies survive.
   */
  async applyCloudProfiles(profiles: CloudMergeProfiles): Promise<void> {
    const albumSeeds = (profiles.albums ?? []).filter(hasMeaningfulAlbumData);
    const artistSeeds = (profiles.artists ?? []).filter(hasMeaningfulArtistData);
    if (albumSeeds.length === 0 && artistSeeds.length === 0) return;
    const state = this.getState();
    let albums: Record<string, AlbumProfile> | null = null;
    for (const incoming of albumSeeds) {
      const existing = (albums ?? state.albums)[incoming.albumId];
      const merged = mergeCloudAlbumProfile(existing, incoming);
      if (existing && JSON.stringify(existing) === JSON.stringify(merged)) continue;
      if (!albums) albums = { ...state.albums };
      albums[incoming.albumId] = merged;
    }
    let artists: Record<string, ArtistProfile> | null = null;
    for (const incoming of artistSeeds) {
      const existing = (artists ?? state.artists)[incoming.artistId];
      const merged = mergeCloudArtistProfile(existing, incoming);
      if (existing && JSON.stringify(existing) === JSON.stringify(merged)) continue;
      if (!artists) artists = { ...state.artists };
      artists[incoming.artistId] = merged;
    }
    if (!albums && !artists) return;
    await this.saveState({
      ...state,
      albums: albums ?? state.albums,
      artists: artists ?? state.artists,
      updatedAt: this.now()
    });
  }

  /** Pin or unpin a metadata field so automated merges never overwrite it. */
  async setPinnedField(kind: 'album' | 'artist', entityId: string, field: string, pinned: boolean): Promise<void> {
    const allowed = kind === 'album' ? allowedAlbumPinFields() : allowedArtistPinFields();
    if (!allowed.includes(field)) throw new Error('That metadata field cannot be pinned.');
    const state = this.getState();
    const profile = kind === 'album' ? state.albums[entityId] : state.artists[entityId];
    if (!profile) throw new Error('Load the metadata first, then pin it.');
    const nextFields = new Set(profile.pinnedFields ?? []);
    if (pinned) nextFields.add(field);
    else nextFields.delete(field);
    const updated = { ...profile, pinnedFields: [...nextFields] } as AlbumProfile | ArtistProfile;
    await this.saveState({
      ...state,
      albums: kind === 'album' ? { ...state.albums, [entityId]: updated as AlbumProfile } : state.albums,
      artists: kind === 'artist' ? { ...state.artists, [entityId]: updated as ArtistProfile } : state.artists,
      updatedAt: this.now()
    });
  }

  searchCatalog(query: string): Promise<CatalogSearchResult> {
    return this.deps.client.search(query);
  }
}
