import type { Playlist, Track } from './types';
import type { SpotifyBackupKind, ImportBackupReport } from './spotify-import';

export const IMPORT_HISTORY_VERSION = 1;
export const IMPORT_HISTORY_FILE = 'import-history.json';
export const IMPORT_TRANSACTION_FILE = 'import-transaction.json';
export const IMPORT_BACKUPS_DIR = 'import-backups';
export const IMPORT_BACKUP_VERSION = 1;
export const IMPORT_BACKUP_KIND = 'muify-import-removal-backup';
export const IMPORT_TRANSACTION_VERSION = 1;

export type ImportBatchStatus = 'active' | 'removed';

export interface ImportBatchCounts {
  tracksAdded: number;
  tracksUpdated: number;
  playlistsCreated: number;
  playlistsUpdated: number;
  playlistsSkipped: number;
  likedAdded: number;
  totalTracks: number;
  totalPlaylists: number;
}

export interface ImportBatchRemovalSummary {
  groupId: string;
  backupId: string;
  removedAt: number;
  playlistsRemoved: number;
  tracksRemoved: number;
  likesRemoved: number;
  itemsKept: number;
  ambiguousTracksRemoved?: number;
  ambiguousTracksKept?: number;
}

export interface ImportBatch {
  id: string;
  kind: SpotifyBackupKind;
  backupName: string;
  sourceLabel: string;
  importedAt: number;
  status: ImportBatchStatus;
  removedAt: number | null;
  restoredAt: number | null;
  removalGroupId: string | null;
  restoreBackupId: string | null;
  /** 1 for imports recorded with item-level provenance; null for legacy summary-only imports. */
  provenanceVersion: number | null;
  counts: ImportBatchCounts;
  lastRemoval?: ImportBatchRemovalSummary | null;
}

export interface PlaylistSnapshot {
  name: string;
  description: string;
  pinned: boolean;
  trackIds: string[];
}

export interface TrackProvenance {
  createdBy: string | null;
  claimedBy: string[];
}

export interface MembershipProvenance {
  addedBy: string;
  claimedBy: string[];
}

export interface PlaylistProvenance {
  createdBy: string | null;
  claimedBy: string[];
  memberships: Record<string, MembershipProvenance>;
  snapshot: PlaylistSnapshot | null;
  manualEdited: boolean;
  updatedAt: number;
}

export interface LikeProvenance {
  addedBy: string | null;
  claimedBy: string[];
  manual?: boolean;
}

export interface ImportProvenance {
  tracks: Record<string, TrackProvenance>;
  playlists: Record<string, PlaylistProvenance>;
  likes: Record<string, LikeProvenance>;
}

/** Items referenced by native Muify import bundles, which are outside Manage Imports removal. */
export interface NativeImportProtection {
  tracks: string[];
  playlists: string[];
  likes: string[];
}

export interface ImportHistoryData {
  version: 1;
  batches: ImportBatch[];
  provenance: ImportProvenance;
  nativeShared?: NativeImportProtection;
  historyTruncated?: boolean;
}

export interface ImportBatchView extends ImportBatch {}

export interface ImportManagementState {
  version: 1;
  batches: ImportBatchView[];
  lastImportAt: number | null;
  historyTruncated: boolean;
}

export type ImportProtectionReason =
  | 'unmodified'
  | 'verified'
  | 'modified'
  | 'edited-after-import'
  | 'pinned'
  | 'system-playlist'
  | 'not-import-created'
  | 'shared-with-another-import'
  | 'manual-like'
  | 'local-or-downloaded-file'
  | 'downloaded'
  | 'used-in-manual-playlist'
  | 'used-in-playlist'
  | 'in-liked-songs'
  | 'in-playback-history'
  | 'in-queue'
  | 'missing-provenance'
  | 'provenance-mismatch'
  | 'legacy-import'
  | 'not-found'
  | 'non-spotify-source'
  | 'ambiguous-ownership'
  | 'not-in-export';

export interface ImportPlaylistPreviewItem {
  id: string;
  name: string;
  trackCount: number;
  reasons: ImportProtectionReason[];
}

export type ImportAmbiguousEvidence =
  | 'spotify-source'
  | 'metadata-only'
  | 'no-spotify-uri'
  | 'deterministic-export-id'
  | 'export-metadata'
  | 'initial-import-timestamp'
  | 'recorded-reimport-timestamp'
  | 'protected-reference-clear';

export interface ImportTrackPreviewItem {
  id: string;
  title: string;
  artist: string;
  album: string;
  reasons: ImportProtectionReason[];
  /** True only for ambiguous metadata-only tracks; never label these as verified. */
  ambiguous?: boolean;
  /** Multi-signal evidence for ambiguous track candidates. */
  evidence?: ImportAmbiguousEvidence[];
}

export interface ImportLegacyCleanupOptions {
  includeAmbiguousTracks?: boolean;
}

export interface ImportLegacyCleanupApplyOptions extends ImportLegacyCleanupOptions {
  /** Explicit confirmation of the displayed selected removal scope. */
  confirmSelectedScope?: boolean;
}

export interface ImportLikePreviewItem {
  id: string;
  title: string;
  artist: string;
  album: string;
  reasons: ImportProtectionReason[];
}

export interface ImportScopeReconciliation {
  scope: number;
  removed: number;
  kept: number;
  /** Legacy previews: total eligible ambiguous candidates (never verified). */
  ambiguous?: number;
  /** Legacy previews: ambiguous candidates currently included by explicit opt-in. */
  ambiguousSelected?: number;
}

export interface ImportProtectedReconciliation {
  unique: number;
  reasonTags: number;
  overlapping: number;
}

export interface ImportRemovalTotals {
  playlists: ImportScopeReconciliation;
  tracks: ImportScopeReconciliation;
  likes: ImportScopeReconciliation;
  protected: ImportProtectedReconciliation;
}

export interface ImportSelectedBatch {
  id: string;
  kind: SpotifyBackupKind;
  backupName: string;
  sourceLabel: string;
  importedAt: number;
  provenance: 'tracked' | 'legacy';
}

export interface ImportRemovalPreview {
  mode: 'batch-removal' | 'legacy-cleanup';
  planHash: string;
  batchIds: string[];
  batches: ImportSelectedBatch[];
  exportLabels: string[];
  playlists: {
    remove: ImportPlaylistPreviewItem[];
    keep: ImportPlaylistPreviewItem[];
  };
  tracks: {
    remove: ImportTrackPreviewItem[];
    keep: ImportTrackPreviewItem[];
  };
  likes: {
    remove: ImportLikePreviewItem[];
    keep: ImportLikePreviewItem[];
  };
  totals: ImportRemovalTotals;
  /** Present on legacy previews. */
  options?: {
    includeAmbiguousTracks: boolean;
  };
  /** Present on legacy previews; never described as verified. */
  ambiguous?: {
    tracks: ImportTrackPreviewItem[];
    total: number;
    selectedCount: number;
  };
}

export interface ImportRemovalCounts {
  playlistsRemoved: number;
  tracksRemoved: number;
  likesRemoved: number;
  membershipsRemoved: number;
  playlistsKept: number;
  tracksKept: number;
  likesKept: number;
  ambiguousTracksRemoved?: number;
  ambiguousTracksKept?: number;
}

export interface ImportRemovalResult {
  mode: 'batch-removal' | 'legacy-cleanup';
  groupId: string;
  backupId: string;
  batchIds: string[];
  counts: ImportRemovalCounts;
  batches: ImportBatchView[];
  lastImportAt: number | null;
  historyTruncated: boolean;
}

export interface ImportRestorePreview {
  planHash: string;
  backupId: string;
  batches: ImportSelectedBatch[];
  tracksToRestore: number;
  playlistsToRestore: number;
  likesToRestore: number;
  membershipsToRestore: number;
  alreadyPresent: {
    tracks: number;
    playlists: number;
    likes: number;
  };
}

export interface ImportRestoreResult {
  backupId: string;
  batchIds: string[];
  tracksRestored: number;
  playlistsRestored: number;
  likesRestored: number;
  membershipsRestored: number;
  alreadyPresent: {
    tracks: number;
    playlists: number;
    likes: number;
  };
  batches: ImportBatchView[];
  lastImportAt: number | null;
  historyTruncated: boolean;
}

const TRACK_ID_RE = /^t_[A-Za-z0-9_-]{1,64}$/;
const PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const BATCH_ID_RE = /^[A-Za-z0-9_-]{6,96}$/;
const BACKUP_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
export const MANAGED_IMPORT_KINDS: readonly SpotifyBackupKind[] = ['account-data', 'extended-history', 'rich-backup'];

/** Manage Imports only removes approved Spotify-specific backup formats; native Muify bundles stay read-only/unmanaged. */
export function isManagedImportKind(kind: string): boolean {
  return (MANAGED_IMPORT_KINDS as readonly string[]).includes(kind);
}
const REASON_KEYS: readonly ImportProtectionReason[] = [
  'unmodified',
  'verified',
  'modified',
  'edited-after-import',
  'pinned',
  'system-playlist',
  'not-import-created',
  'shared-with-another-import',
  'manual-like',
  'local-or-downloaded-file',
  'downloaded',
  'used-in-manual-playlist',
  'used-in-playlist',
  'in-liked-songs',
  'in-playback-history',
  'in-queue',
  'missing-provenance',
  'provenance-mismatch',
  'legacy-import',
  'not-found',
  'non-spotify-source',
  'ambiguous-ownership',
  'not-in-export'
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function nullableTimestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
}

function cleanString(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/\u0000/g, '').slice(0, max) : '';
}

function isSafeKey(value: string): boolean {
  return value !== '__proto__' && value !== 'constructor' && value !== 'prototype';
}

export function playlistSnapshot(playlist: Playlist): PlaylistSnapshot {
  return {
    name: playlist.name,
    description: playlist.description,
    pinned: Boolean(playlist.pinned),
    trackIds: playlist.trackIds.slice()
  };
}

export function playlistMatchesSnapshot(playlist: Playlist, snapshot: PlaylistSnapshot | null): boolean {
  if (!snapshot) return false;
  return (
    playlist.name === snapshot.name &&
    playlist.description === snapshot.description &&
    Boolean(playlist.pinned) === Boolean(snapshot.pinned) &&
    playlist.trackIds.length === snapshot.trackIds.length &&
    playlist.trackIds.every((id, index) => id === snapshot.trackIds[index])
  );
}

export function isImportBatchId(value: string): boolean {
  return BATCH_ID_RE.test(value);
}

export function isImportBackupId(value: string): boolean {
  return BACKUP_ID_RE.test(value);
}

export function isValidProvenanceTrackId(value: string): boolean {
  return TRACK_ID_RE.test(value);
}

export function isValidProvenancePlaylistId(value: string): boolean {
  return PLAYLIST_ID_RE.test(value);
}

function sanitizeStringArray(value: unknown, maxEntries: number, allow: (entry: string) => boolean): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length > 120 || !allow(entry) || seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
    if (out.length >= maxEntries) break;
  }
  return out;
}

function sanitizeReasons(value: unknown): ImportProtectionReason[] {
  if (!Array.isArray(value)) return [];
  const out: ImportProtectionReason[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    if (!(REASON_KEYS as readonly string[]).includes(entry)) continue;
    if (!out.includes(entry as ImportProtectionReason)) out.push(entry as ImportProtectionReason);
  }
  return out;
}

function sanitizeCounts(raw: unknown): ImportBatchCounts {
  const item = isRecord(raw) ? raw : {};
  return {
    tracksAdded: finiteNonNegative(item.tracksAdded),
    tracksUpdated: finiteNonNegative(item.tracksUpdated),
    playlistsCreated: finiteNonNegative(item.playlistsCreated),
    playlistsUpdated: finiteNonNegative(item.playlistsUpdated),
    playlistsSkipped: finiteNonNegative(item.playlistsSkipped),
    likedAdded: finiteNonNegative(item.likedAdded),
    totalTracks: finiteNonNegative(item.totalTracks),
    totalPlaylists: finiteNonNegative(item.totalPlaylists)
  };
}

function sanitizeRemovalSummary(raw: unknown): ImportBatchRemovalSummary | null {
  if (!isRecord(raw)) return null;
  const groupId = cleanString(raw.groupId, 96);
  const backupId = cleanString(raw.backupId, 120);
  if (!groupId || !backupId || !isImportBatchId(groupId) || !isImportBackupId(backupId)) return null;
  return {
    groupId,
    backupId,
    removedAt: finiteNonNegative(raw.removedAt),
    playlistsRemoved: finiteNonNegative(raw.playlistsRemoved),
    tracksRemoved: finiteNonNegative(raw.tracksRemoved),
    likesRemoved: finiteNonNegative(raw.likesRemoved),
    itemsKept: finiteNonNegative(raw.itemsKept),
    ...(raw.ambiguousTracksRemoved !== undefined
      ? { ambiguousTracksRemoved: finiteNonNegative(raw.ambiguousTracksRemoved) }
      : {}),
    ...(raw.ambiguousTracksKept !== undefined
      ? { ambiguousTracksKept: finiteNonNegative(raw.ambiguousTracksKept) }
      : {})
  };
}

function sanitizeBatch(raw: unknown): ImportBatch | null {
  if (!isRecord(raw)) return null;
  const id = cleanString(raw.id, 96);
  if (!isImportBatchId(id)) return null;
  if (typeof raw.kind !== 'string' || !isManagedImportKind(raw.kind)) return null;
  const status = raw.status === 'removed' ? 'removed' : 'active';
  const provenanceVersion =
    raw.provenanceVersion === null || raw.provenanceVersion === undefined
      ? null
      : raw.provenanceVersion === 1
        ? 1
        : null;
  const removalGroupId = cleanString(raw.removalGroupId, 96) || null;
  const restoreBackupId = cleanString(raw.restoreBackupId, 120) || null;
  return {
    id,
    kind: raw.kind as SpotifyBackupKind,
    backupName: cleanString(raw.backupName, 120) || 'Spotify import',
    sourceLabel: cleanString(raw.sourceLabel, 240),
    importedAt: finiteNonNegative(raw.importedAt),
    status,
    removedAt: nullableTimestamp(raw.removedAt),
    restoredAt: nullableTimestamp(raw.restoredAt),
    removalGroupId: removalGroupId && isImportBatchId(removalGroupId) ? removalGroupId : null,
    restoreBackupId: restoreBackupId && isImportBackupId(restoreBackupId) ? restoreBackupId : null,
    provenanceVersion,
    counts: sanitizeCounts(raw.counts),
    lastRemoval: sanitizeRemovalSummary(raw.lastRemoval)
  };
}

function sanitizeSnapshot(raw: unknown): PlaylistSnapshot | null {
  if (!isRecord(raw)) return null;
  const trackIds = sanitizeStringArray(raw.trackIds, 250000, (id) => TRACK_ID_RE.test(id));
  return {
    name: cleanString(raw.name, 100),
    description: cleanString(raw.description, 300),
    pinned: raw.pinned === true,
    trackIds
  };
}

function sanitizeProvenance(raw: unknown): ImportProvenance {
  const provenance: ImportProvenance = { tracks: {}, playlists: {}, likes: {} };
  if (!isRecord(raw)) return provenance;
  if (isRecord(raw.tracks)) {
    for (const [trackId, value] of Object.entries(raw.tracks)) {
      if (!TRACK_ID_RE.test(trackId) || !isSafeKey(trackId) || !isRecord(value)) continue;
      const createdBy = cleanString(value.createdBy, 96) || null;
      const claimedBy = sanitizeStringArray(value.claimedBy, 200, (id) => isImportBatchId(id));
      if (!createdBy && claimedBy.length === 0) continue;
      provenance.tracks[trackId] = {
        createdBy: createdBy && isImportBatchId(createdBy) ? createdBy : null,
        claimedBy
      };
    }
  }
  if (isRecord(raw.playlists)) {
    for (const [playlistId, value] of Object.entries(raw.playlists)) {
      if (!PLAYLIST_ID_RE.test(playlistId) || !isSafeKey(playlistId) || !isRecord(value)) continue;
      const createdBy = cleanString(value.createdBy, 96) || null;
      const claimedBy = sanitizeStringArray(value.claimedBy, 200, (id) => isImportBatchId(id));
      const memberships: Record<string, MembershipProvenance> = {};
      if (isRecord(value.memberships)) {
        for (const [trackId, membershipRaw] of Object.entries(value.memberships)) {
          if (!TRACK_ID_RE.test(trackId) || !isSafeKey(trackId) || !isRecord(membershipRaw)) continue;
          const addedBy = cleanString(membershipRaw.addedBy, 96);
          if (!addedBy || !isImportBatchId(addedBy)) continue;
          memberships[trackId] = {
            addedBy,
            claimedBy: sanitizeStringArray(membershipRaw.claimedBy, 200, (id) => isImportBatchId(id))
          };
        }
      }
      provenance.playlists[playlistId] = {
        createdBy: createdBy && isImportBatchId(createdBy) ? createdBy : null,
        claimedBy,
        memberships,
        snapshot: sanitizeSnapshot(value.snapshot),
        manualEdited: value.manualEdited === true,
        updatedAt: finiteNonNegative(value.updatedAt)
      };
    }
  }
  if (isRecord(raw.likes)) {
    for (const [trackId, value] of Object.entries(raw.likes)) {
      if (!TRACK_ID_RE.test(trackId) || !isSafeKey(trackId) || !isRecord(value)) continue;
      const addedBy = cleanString(value.addedBy, 96) || null;
      const claimedBy = sanitizeStringArray(value.claimedBy, 200, (id) => isImportBatchId(id));
      if (!addedBy && claimedBy.length === 0) continue;
      provenance.likes[trackId] = {
        addedBy: addedBy && isImportBatchId(addedBy) ? addedBy : null,
        claimedBy,
        ...(value.manual === true ? { manual: true } : {})
      };
    }
  }
  return provenance;
}

function sanitizeNativeShared(raw: unknown): NativeImportProtection | null {
  if (!isRecord(raw)) return null;
  const tracks = sanitizeStringArray(raw.tracks, 500000, (id) => TRACK_ID_RE.test(id));
  const playlists = sanitizeStringArray(raw.playlists, 50000, (id) => PLAYLIST_ID_RE.test(id));
  const likes = sanitizeStringArray(raw.likes, 500000, (id) => TRACK_ID_RE.test(id));
  if (tracks.length === 0 && playlists.length === 0 && likes.length === 0) return null;
  return { tracks, playlists, likes };
}

export function sanitizeImportHistory(raw: unknown): ImportHistoryData | null {
  if (!isRecord(raw) || raw.version !== IMPORT_HISTORY_VERSION) return null;
  const batches: ImportBatch[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw.batches)) {
    for (const entry of raw.batches.slice(0, 500)) {
      const batch = sanitizeBatch(entry);
      if (!batch || seen.has(batch.id)) continue;
      seen.add(batch.id);
      batches.push(batch);
    }
  }
  const nativeShared = sanitizeNativeShared(raw.nativeShared);
  return {
    version: IMPORT_HISTORY_VERSION,
    batches,
    provenance: sanitizeProvenance(raw.provenance),
    ...(nativeShared ? { nativeShared } : {}),
    ...(raw.historyTruncated === true ? { historyTruncated: true } : {})
  };
}

export function emptyImportHistory(): ImportHistoryData {
  return {
    version: IMPORT_HISTORY_VERSION,
    batches: [],
    provenance: { tracks: {}, playlists: {}, likes: {} }
  };
}

export function batchCountsFromReport(report: ImportBackupReport): ImportBatchCounts {
  return {
    tracksAdded: report.tracksAdded,
    tracksUpdated: report.tracksUpdated,
    playlistsCreated: report.playlistsCreated,
    playlistsUpdated: report.playlistsUpdated,
    playlistsSkipped: report.playlistsSkipped,
    likedAdded: report.likedAdded,
    totalTracks: report.totalTracks,
    totalPlaylists: report.totalPlaylists
  };
}

export function reportFromBatch(batch: ImportBatch): ImportBackupReport {
  return {
    backupName: batch.backupName,
    kind: batch.kind,
    sourceLabel: batch.sourceLabel,
    tracksAdded: batch.counts.tracksAdded,
    tracksUpdated: batch.counts.tracksUpdated,
    playlistsCreated: batch.counts.playlistsCreated,
    playlistsUpdated: batch.counts.playlistsUpdated,
    playlistsSkipped: batch.counts.playlistsSkipped,
    likedAdded: batch.counts.likedAdded,
    totalTracks: batch.counts.totalTracks,
    totalPlaylists: batch.counts.totalPlaylists,
    importedAt: batch.importedAt
  };
}

export function importReportKey(report: Pick<ImportBackupReport, 'kind' | 'backupName' | 'sourceLabel'>): string {
  return `${report.kind}\u0000${report.backupName}\u0000${report.sourceLabel}`;
}

export function batchMatchesReport(batch: ImportBatch, report: ImportBackupReport): boolean {
  return (
    batch.kind === report.kind &&
    batch.backupName === report.backupName &&
    batch.sourceLabel === report.sourceLabel &&
    batch.importedAt === report.importedAt
  );
}

export function buildRemovalTotals(
  playlistsRemove: number,
  playlistsKeep: number,
  tracksRemove: number,
  tracksKeep: number,
  likesRemove: number,
  likesKeep: number,
  keptReasons: readonly ImportProtectionReason[][]
): ImportRemovalTotals {
  let reasonTags = 0;
  for (const reasons of keptReasons) {
    const unique = new Set(reasons.length > 0 ? reasons : (['missing-provenance'] as ImportProtectionReason[]));
    reasonTags += unique.size;
  }
  const unique = keptReasons.length;
  return {
    playlists: { scope: playlistsRemove + playlistsKeep, removed: playlistsRemove, kept: playlistsKeep },
    tracks: { scope: tracksRemove + tracksKeep, removed: tracksRemove, kept: tracksKeep },
    likes: { scope: likesRemove + likesKeep, removed: likesRemove, kept: likesKeep },
    protected: {
      unique,
      reasonTags,
      overlapping: Math.max(0, reasonTags - unique)
    }
  };
}

export function sanitizeTrackPreviewItem(raw: unknown): ImportTrackPreviewItem | null {
  if (!isRecord(raw)) return null;
  const id = cleanString(raw.id, 100);
  if (!TRACK_ID_RE.test(id)) return null;
  return {
    id,
    title: cleanString(raw.title, 300),
    artist: cleanString(raw.artist, 300),
    album: cleanString(raw.album, 300),
    reasons: sanitizeReasons(raw.reasons)
  };
}

export function sanitizeLikePreviewItem(raw: unknown): ImportLikePreviewItem | null {
  const item = sanitizeTrackPreviewItem(raw);
  if (!item) return null;
  return {
    id: item.id,
    title: item.title,
    artist: item.artist,
    album: item.album,
    reasons: item.reasons
  };
}

export function trackPreviewItem(track: Track, reasons: ImportProtectionReason[]): ImportTrackPreviewItem {
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    reasons
  };
}

export function emptyImportManagementState(lastImportAt: number | null = null): ImportManagementState {
  return { version: 1, batches: [], lastImportAt, historyTruncated: false };
}

export function toImportManagementState(history: ImportHistoryData, lastImportAt: number | null): ImportManagementState {
  const batches = history.batches
    .slice()
    .sort(
      (a, b) =>
        b.importedAt - a.importedAt ||
        (b.restoredAt ?? 0) - (a.restoredAt ?? 0) ||
        a.backupName.localeCompare(b.backupName) ||
        a.sourceLabel.localeCompare(b.sourceLabel)
    );
  return {
    version: 1,
    batches,
    lastImportAt,
    historyTruncated: history.historyTruncated === true
  };
}

export function batchKey(batch: ImportBatch): string {
  return `${batch.kind}\u0000${batch.backupName}\u0000${batch.sourceLabel}\u0000${batch.importedAt}`;
}

export function reportKeyMatchesBatch(report: ImportBackupReport, batch: ImportBatch): boolean {
  return batchMatchesReport(batch, report);
}

export function latestBatchSummaryForReportKey(
  batches: readonly ImportBatch[],
  report: Pick<ImportBackupReport, 'kind' | 'backupName' | 'sourceLabel'>
): ImportBatch | null {
  const key = importReportKey(report);
  let latest: ImportBatch | null = null;
  for (const batch of batches) {
    if (importReportKey(batch) !== key) continue;
    if (batch.provenanceVersion === null) continue;
    if (!latest || batch.importedAt > latest.importedAt) latest = batch;
  }
  return latest;
}
