import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  IMPORT_BACKUP_KIND,
  IMPORT_BACKUP_VERSION,
  IMPORT_BACKUPS_DIR,
  IMPORT_HISTORY_FILE,
  IMPORT_TRANSACTION_FILE,
  IMPORT_TRANSACTION_VERSION,
  batchCountsFromReport,
  batchMatchesReport,
  buildRemovalTotals,
  emptyImportHistory,
  importReportKey,
  isManagedImportKind,
  latestBatchSummaryForReportKey,
  playlistMatchesSnapshot,
  playlistSnapshot,
  reportFromBatch,
  sanitizeImportHistory,
  toImportManagementState
} from '../shared/import-management';
import type {
  ImportAmbiguousEvidence,
  ImportBatch,
  ImportBatchCounts,
  ImportBatchRemovalSummary,
  ImportHistoryData,
  ImportLikePreviewItem,
  ImportManagementState,
  ImportPlaylistPreviewItem,
  ImportProtectionReason,
  ImportRemovalPreview,
  ImportRemovalResult,
  ImportRestorePreview,
  ImportRestoreResult,
  ImportSelectedBatch,
  ImportTrackPreviewItem,
  LikeProvenance,
  MembershipProvenance,
  PlaylistProvenance,
  PlaylistSnapshot,
  TrackProvenance
} from '../shared/import-management';
import type {
  BackupApplyDetail,
  ImportBackupReport,
  ImportStatus,
  ParsedBackup,
  SpotifyBackupKind
} from '../shared/spotify-import';
import { readImportSource } from './import-service';
import { applyImportedBackups, parseSpotifyBackupFiles } from '../shared/spotify-import';
import type { HistoryState } from '../shared/history';
import type { JsonStore } from './store';
import { atomicWriteFile } from './store';
import type { LibraryService } from './library';
import type { PlaylistService } from './playlists';
import { emptyLibrary, emptyPlaylists } from '../shared/types';
import type {
  LibraryData,
  PersistedPlaybackState,
  Playlist,
  PlaylistsData,
  Track
} from '../shared/types';
import { sanitizePlaylistsForSave } from './validation';

const MAX_RESTORE_BACKUP_BYTES = 256 * 1024 * 1024;
const MAX_HISTORY_BATCHES = 200;
const STALE_PREVIEW_MESSAGE = 'The library changed after the preview. Refresh the preview and try again.';

export class ImportManagementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImportManagementError';
  }
}

/** Test-only crash simulation signal: leave the prepared journal for startup recovery. */
export class ImportSimulatedCrashError extends Error {
  readonly simulateCrash = true;
  constructor(message = 'Simulated crash') {
    super(message);
    this.name = 'ImportSimulatedCrashError';
  }
}

export type ImportTransactionStep =
  | 'journal-prepared'
  | 'library-written'
  | 'playlists-written'
  | 'imports-written'
  | 'history-written'
  | 'stores-written'
  | 'journal-committed';

export interface ImportManagementDeps {
  profileDir: string;
  libraryService: LibraryService;
  playlistService: PlaylistService;
  importStore: JsonStore<ImportStatus>;
  historyStore: JsonStore<ImportHistoryData>;
  getHistoryState: () => HistoryState;
  getPlaybackState: () => PersistedPlaybackState | null;
  onHistoryUpdated?: (state: ImportManagementState) => void;
  onImportState?: (status: ImportStatus) => void;
  now?: () => number;
  idFactory?: () => string;
  /** Optional hook used by transaction failure-injection tests. */
  onTransactionStep?: (step: ImportTransactionStep) => void | Promise<void>;
}

interface StoreStateHashes {
  library: string;
  playlists: string;
  imports: string;
  history: string;
}

interface PlanStateHashes extends StoreStateHashes {
  historyState: string;
  playback: string;
}

interface HistoryUndo {
  batches: Record<string, ImportBatch | null>;
  tracks: Record<string, TrackProvenance | null>;
  playlists: Record<string, PlaylistProvenance | null>;
  likes: Record<string, LikeProvenance | null>;
  historyTruncated: boolean;
}

interface RemovalBackupPayload {
  version: 1;
  kind: typeof IMPORT_BACKUP_KIND;
  backupId: string;
  groupId: string;
  operation: 'removal' | 'legacy-cleanup';
  createdAt: number;
  batchIds: string[];
  exportLabels: string[];
  trackOrderBefore: string[];
  removedTracks: Array<{ id: string; index: number; track: Track }>;
  playlistOrderBefore: string[];
  removedPlaylists: Array<{ id: string; index: number; playlist: Playlist }>;
  removedMemberships: Array<{ playlistId: string; trackId: string; index: number }>;
  affectedPlaylistTrackIdsBefore: Record<string, string[]>;
  affectedPlaylistUpdatedAtBefore: Record<string, number>;
  likedOrderBefore: string[];
  likedUpdatedAtBefore: number;
  removedLikes: Array<{ trackId: string; index: number }>;
  importsBefore: ImportStatus;
  historyUndo: HistoryUndo;
}

interface BackupFile {
  version: typeof IMPORT_BACKUP_VERSION;
  kind: typeof IMPORT_BACKUP_KIND;
  integrity: { algorithm: 'sha256'; digest: string };
  payload: RemovalBackupPayload;
}

interface RestoreUndo {
  addedTrackIds: string[];
  trackOrderBefore: string[];
  addedPlaylistIds: string[];
  playlistOrderBefore: string[];
  affectedPlaylistTrackIdsBefore: Record<string, string[]>;
  affectedPlaylistUpdatedAtBefore: Record<string, number>;
  addedMemberships: Array<{ playlistId: string; trackId: string; index: number }>;
  addedLikeIds: string[];
  likedOrderBefore: string[];
  likedUpdatedAtBefore: number;
  importsBefore: ImportStatus;
  historyUndo: HistoryUndo;
}

interface ImportStateSnapshot {
  library: LibraryData;
  playlists: PlaylistsData;
  imports: ImportStatus;
  history: ImportHistoryData;
}

interface TransactionJournal {
  version: typeof IMPORT_TRANSACTION_VERSION;
  status: 'prepared' | 'committed';
  operation: 'removal' | 'legacy-cleanup' | 'restore' | 'import';
  operationId: string;
  groupId: string;
  batchIds: string[];
  backupId: string;
  backupSha256: string;
  createdAt: number;
  preState: StoreStateHashes;
  restoreUndo?: RestoreUndo;
  importUndo?: ImportStateSnapshot;
}

interface HistoryEditor {
  next: ImportHistoryData;
  undo: HistoryUndo;
  touchBatch: (id: string) => void;
  touchTrack: (id: string) => void;
  touchPlaylist: (id: string) => void;
  touchLike: (id: string) => void;
  setHistoryTruncated: (value: boolean) => void;
}

interface RemovalComputation {
  mode: 'batch-removal' | 'legacy-cleanup';
  core: Omit<ImportRemovalPreview, 'planHash'>;
  hashes: PlanStateHashes;
  selectedBatches: ImportBatch[];
  removedPlaylistItems: Array<{ playlist: Playlist; index: number }>;
  membershipRemovals: Map<string, Set<string>>;
  removedTrackItems: Array<{ id: string; index: number; track: Track }>;
  removedLikeItems: Array<{ trackId: string; index: number }>;
  nextLibrary: LibraryData;
  historySnapshot: ImportHistoryData;
}

interface RemovalForward {
  backup: RemovalBackupPayload;
  nextLibrary: LibraryData;
  nextPlaylists: PlaylistsData;
  nextImports: ImportStatus;
  nextHistory: ImportHistoryData;
  counts: {
    playlistsRemoved: number;
    tracksRemoved: number;
    likesRemoved: number;
    membershipsRemoved: number;
    playlistsKept: number;
    tracksKept: number;
    likesKept: number;
    ambiguousTracksRemoved?: number;
    ambiguousTracksKept?: number;
  };
}

interface RestoreComputation {
  backup: RemovalBackupPayload;
  backupId: string;
  backupFileSha256: string;
  backupPath: string;
  batches: ImportBatch[];
  core: Omit<ImportRestorePreview, 'planHash'>;
  hashes: PlanStateHashes;
  nextLibrary: LibraryData;
  nextPlaylists: PlaylistsData;
  nextImports: ImportStatus;
  nextHistory: ImportHistoryData;
  undo: RestoreUndo;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function sha256Text(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalStringify(entry)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalStringify(record[key])}`).join(',')}}`;
}

export function canonicalHash(value: unknown): string {
  return sha256Text(canonicalStringify(value));
}

function rawFileSha256(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function normalizeBatchIdList(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 64) {
    throw new ImportManagementError('Select at least one import batch.');
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (typeof value !== 'string' || value.length < 6 || value.length > 96 || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  if (out.length === 0) throw new ImportManagementError('Select at least one import batch.');
  return out;
}

function makeBatchId(now: number, idFactory?: () => string): string {
  const suffix = idFactory ? idFactory() : crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  return `imp_${now.toString(36)}_${suffix}`;
}

function legacyBatchId(kind: string, backupName: string, sourceLabel: string, importedAt: number): string {
  return `imp_legacy_${sha256Text(`${kind}\u0000${backupName}\u0000${sourceLabel}\u0000${importedAt}`).slice(0, 20)}`;
}

function addUnique<T>(list: T[], value: T): boolean {
  if (list.includes(value)) return false;
  list.push(value);
  return true;
}

function uniqueReasons(reasons: ImportProtectionReason[]): ImportProtectionReason[] {
  const out: ImportProtectionReason[] = [];
  for (const reason of reasons) addUnique(out, reason);
  return out;
}

function batchView(batch: ImportBatch): ImportSelectedBatch {
  return {
    id: batch.id,
    kind: batch.kind,
    backupName: batch.backupName,
    sourceLabel: batch.sourceLabel,
    importedAt: batch.importedAt,
    provenance: batch.provenanceVersion === null ? 'legacy' : 'tracked'
  };
}

function sameOrderedIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function legacyAmbiguousMetadataMatches(actual: Track, expected: Track): boolean {
  return (
    actual.title === expected.title &&
    actual.artist === expected.artist &&
    actual.album === expected.album &&
    actual.albumArtist === expected.albumArtist &&
    actual.durationMs === expected.durationMs &&
    actual.trackNumber === expected.trackNumber &&
    actual.discNumber === expected.discNumber &&
    actual.explicit === expected.explicit &&
    actual.format === expected.format &&
    actual.source === expected.source &&
    actual.path === expected.path
  );
}

function normalizeLegacyPreviewOptions(raw: unknown): { includeAmbiguousTracks: boolean } {
  if (raw === undefined || raw === null) return { includeAmbiguousTracks: false };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ImportManagementError('Invalid legacy removal options.');
  }
  const value = (raw as Record<string, unknown>).includeAmbiguousTracks;
  if (value !== undefined && typeof value !== 'boolean') {
    throw new ImportManagementError('Invalid legacy removal options.');
  }
  return { includeAmbiguousTracks: value === true };
}

function normalizeLegacyApplyOptions(raw: unknown): { includeAmbiguousTracks: boolean; confirmSelectedScope: true } {
  if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ImportManagementError('Confirm the selected removal scope before applying.');
  }
  if ((raw as Record<string, unknown>).confirmSelectedScope !== true) {
    throw new ImportManagementError('Confirm the selected removal scope before applying.');
  }
  const parsed = normalizeLegacyPreviewOptions(raw);
  return { ...parsed, confirmSelectedScope: true };
}

function insertIdsByOriginalOrder(current: string[], missing: string[], originalOrder: string[]): string[] {
  const orderLength = originalOrder.length;
  const firstOriginalIndex = new Map<string, number>();
  const positionsById = new Map<string, number[]>();
  for (let i = 0; i < orderLength; i += 1) {
    const id = originalOrder[i];
    if (!firstOriginalIndex.has(id)) firstOriginalIndex.set(id, i);
    let positions = positionsById.get(id);
    if (!positions) {
      positions = [];
      positionsById.set(id, positions);
    }
    positions.push(i);
  }

  // Fenwick tree of positions in originalOrder that are currently present,
  // supporting O(log n) successor lookups while building the restored order.
  const tree = new Int32Array(orderLength + 1);
  const marked = new Uint8Array(orderLength);
  const addTree = (index: number): void => {
    for (let i = index + 1; i <= orderLength; i += i & -i) tree[i] += 1;
  };
  const prefixCount = (count: number): number => {
    let total = 0;
    for (let i = count; i > 0; i -= i & -i) total += tree[i];
    return total;
  };
  const markPosition = (index: number): void => {
    if (marked[index]) return;
    marked[index] = 1;
    addTree(index);
  };
  const highestPowerOfTwo = orderLength > 0 ? 1 << Math.floor(Math.log2(orderLength)) : 0;
  const findKth = (target: number): number => {
    let index = 0;
    let remaining = target;
    for (let step = highestPowerOfTwo; step > 0; step >>= 1) {
      const next = index + step;
      if (next <= orderLength && tree[next] < remaining) {
        index = next;
        remaining -= tree[next];
      }
    }
    return index;
  };

  const present = new Set(current);
  for (let i = 0; i < orderLength; i += 1) {
    if (present.has(originalOrder[i])) markPosition(i);
  }

  interface LinkNode {
    id: string;
    prev: LinkNode | null;
    next: LinkNode | null;
  }
  const list: { head: LinkNode | null; tail: LinkNode | null } = { head: null, tail: null };
  const firstNodeById = new Map<string, LinkNode>();
  const append = (id: string): LinkNode => {
    const node: LinkNode = { id, prev: list.tail, next: null };
    if (list.tail) list.tail.next = node;
    else list.head = node;
    list.tail = node;
    if (!firstNodeById.has(id)) firstNodeById.set(id, node);
    return node;
  };
  const insertBefore = (anchor: LinkNode, id: string): LinkNode => {
    const node: LinkNode = { id, prev: anchor.prev, next: anchor };
    if (anchor.prev) anchor.prev.next = node;
    else list.head = node;
    anchor.prev = node;
    if (!firstNodeById.has(id)) firstNodeById.set(id, node);
    return node;
  };
  for (const id of current) append(id);

  for (const id of missing) {
    if (present.has(id)) continue;
    const originalIndex = firstOriginalIndex.get(id);
    if (originalIndex === undefined) {
      append(id);
      present.add(id);
      continue;
    }
    const presentThroughOriginal = prefixCount(originalIndex + 1);
    const totalPresent = prefixCount(orderLength);
    let anchor: LinkNode | null = null;
    if (presentThroughOriginal < totalPresent) {
      const anchorPosition = findKth(presentThroughOriginal + 1);
      anchor = firstNodeById.get(originalOrder[anchorPosition]) ?? null;
    }
    if (anchor) insertBefore(anchor, id);
    else append(id);
    present.add(id);
    const positions = positionsById.get(id);
    if (positions) {
      for (const position of positions) markPosition(position);
    }
  }

  const result: string[] = [];
  for (let node = list.head; node; node = node.next) result.push(node.id);
  return result;
}

function createHistoryEditor(history: ImportHistoryData): HistoryEditor {
  const original = history;
  const next = cloneJson(history);
  const undo: HistoryUndo = {
    batches: {},
    tracks: {},
    playlists: {},
    likes: {},
    historyTruncated: Boolean(original.historyTruncated)
  };
  const batchById = new Map(original.batches.map((batch) => [batch.id, batch]));
  return {
    next,
    undo,
    touchBatch(id: string) {
      if (!(id in undo.batches)) undo.batches[id] = batchById.has(id) ? cloneJson(batchById.get(id)!) : null;
    },
    touchTrack(id: string) {
      if (!(id in undo.tracks)) {
        undo.tracks[id] = original.provenance.tracks[id] ? cloneJson(original.provenance.tracks[id]) : null;
      }
    },
    touchPlaylist(id: string) {
      if (!(id in undo.playlists)) {
        undo.playlists[id] = original.provenance.playlists[id] ? cloneJson(original.provenance.playlists[id]) : null;
      }
    },
    touchLike(id: string) {
      if (!(id in undo.likes)) {
        undo.likes[id] = original.provenance.likes[id] ? cloneJson(original.provenance.likes[id]) : null;
      }
    },
    setHistoryTruncated(value: boolean) {
      next.historyTruncated = value;
    }
  };
}

function applyHistoryUndo(
  current: ImportHistoryData,
  undo: HistoryUndo
): ImportHistoryData {
  const next = cloneJson(current);
  const batchIndexById = new Map(next.batches.map((batch, index) => [batch.id, index]));
  for (const [id, value] of Object.entries(undo.batches)) {
    if (value === null) {
      const index = batchIndexById.get(id);
      if (index !== undefined) {
        next.batches.splice(index, 1);
        batchIndexById.clear();
        next.batches.forEach((batch, i) => batchIndexById.set(batch.id, i));
      }
    } else {
      const index = batchIndexById.get(id);
      if (index !== undefined) next.batches[index] = cloneJson(value);
      else next.batches.push(cloneJson(value));
    }
  }
  for (const [id, value] of Object.entries(undo.tracks)) {
    if (value === null) delete next.provenance.tracks[id];
    else next.provenance.tracks[id] = cloneJson(value);
  }
  for (const [id, value] of Object.entries(undo.playlists)) {
    if (value === null) delete next.provenance.playlists[id];
    else next.provenance.playlists[id] = cloneJson(value);
  }
  for (const [id, value] of Object.entries(undo.likes)) {
    if (value === null) delete next.provenance.likes[id];
    else next.provenance.likes[id] = cloneJson(value);
  }
  if (undo.historyTruncated) next.historyTruncated = true;
  else delete next.historyTruncated;
  return next;
}

function sortImportReports(reports: ImportBackupReport[]): ImportBackupReport[] {
  return reports
    .slice()
    .sort((a, b) => b.importedAt - a.importedAt || a.backupName.localeCompare(b.backupName) || a.sourceLabel.localeCompare(b.sourceLabel));
}

function mergeImportReports(reports: ImportBackupReport[]): ImportBackupReport[] {
  const map = new Map<string, ImportBackupReport>();
  for (const report of sortImportReports(reports)) {
    const key = importReportKey(report);
    if (!map.has(key)) map.set(key, report);
  }
  return [...map.values()].slice(0, 12);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateBackupPayload(payload: unknown): RemovalBackupPayload {
  if (!isRecord(payload)) throw new ImportManagementError('The removal backup has an invalid shape.');
  if (payload.version !== 1 || payload.kind !== IMPORT_BACKUP_KIND) {
    throw new ImportManagementError('The removal backup has an unsupported format.');
  }
  if (
    typeof payload.backupId !== 'string' ||
    typeof payload.groupId !== 'string' ||
    (payload.operation !== 'removal' && payload.operation !== 'legacy-cleanup') ||
    !Array.isArray(payload.batchIds) ||
    !Array.isArray(payload.removedTracks) ||
    !Array.isArray(payload.removedPlaylists) ||
    !Array.isArray(payload.removedMemberships) ||
    !Array.isArray(payload.removedLikes) ||
    !Array.isArray(payload.trackOrderBefore) ||
    !Array.isArray(payload.playlistOrderBefore) ||
    !Array.isArray(payload.likedOrderBefore) ||
    !isRecord(payload.affectedPlaylistTrackIdsBefore) ||
    !isRecord(payload.affectedPlaylistUpdatedAtBefore) ||
    !isRecord(payload.importsBefore) ||
    !isRecord(payload.historyUndo)
  ) {
    throw new ImportManagementError('The removal backup has an invalid shape.');
  }
  return payload as unknown as RemovalBackupPayload;
}

function verifyBackupWrapper(raw: unknown): RemovalBackupPayload {
  if (!isRecord(raw)) throw new ImportManagementError('The removal backup is not valid JSON data.');
  if (raw.version !== IMPORT_BACKUP_VERSION || raw.kind !== IMPORT_BACKUP_KIND) {
    throw new ImportManagementError('The removal backup has an unsupported format.');
  }
  if (
    !isRecord(raw.integrity) ||
    raw.integrity.algorithm !== 'sha256' ||
    typeof raw.integrity.digest !== 'string'
  ) {
    throw new ImportManagementError('The removal backup is missing its integrity checksum.');
  }
  const digest = canonicalHash(raw.payload);
  if (digest !== raw.integrity.digest) {
    throw new ImportManagementError('The removal backup failed integrity verification.');
  }
  return validateBackupPayload(raw.payload);
}

function validateImportSnapshot(raw: unknown): ImportStateSnapshot {
  if (
    !isRecord(raw) ||
    !isRecord(raw.library) ||
    !isRecord(raw.playlists) ||
    !isRecord(raw.imports) ||
    !isRecord(raw.history)
  ) {
    throw new ImportManagementError('The import transaction journal is missing its rollback snapshot.');
  }
  return {
    library: raw.library as unknown as LibraryData,
    playlists: raw.playlists as unknown as PlaylistsData,
    imports: raw.imports as unknown as ImportStatus,
    history: raw.history as unknown as ImportHistoryData
  };
}

export class ImportManagementService {
  private readonly profileDir: string;
  private readonly transactionPath: string;
  private readonly backupsDir: string;
  private readonly historyPath: string;
  private chain: Promise<void> = Promise.resolve();
  private readonly now: () => number;
  private readonly idFactory?: () => string;

  constructor(private readonly deps: ImportManagementDeps) {
    this.profileDir = path.resolve(deps.profileDir);
    this.transactionPath = path.join(this.profileDir, IMPORT_TRANSACTION_FILE);
    this.backupsDir = path.join(this.profileDir, IMPORT_BACKUPS_DIR);
    this.historyPath = path.join(this.profileDir, IMPORT_HISTORY_FILE);
    this.now = deps.now ?? (() => Date.now());
    this.idFactory = deps.idFactory;
  }

  runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const job = this.chain.then(task, task);
    this.chain = job.then(
      () => undefined,
      () => undefined
    );
    return job;
  }

  getState(): ImportManagementState {
    return toImportManagementState(this.deps.historyStore.get(), this.deps.importStore.get().lastImportAt);
  }

  getHistory(): ImportHistoryData {
    return this.deps.historyStore.get();
  }

  private emitHistory(state = this.getState()): void {
    this.deps.onHistoryUpdated?.(state);
  }

  private emitImports(status = this.deps.importStore.get()): void {
    this.deps.onImportState?.(status);
  }

  private planHashes(): PlanStateHashes {
    return {
      library: canonicalHash(this.deps.libraryService.getLibrary()),
      playlists: canonicalHash(this.deps.playlistService.get()),
      imports: canonicalHash(this.deps.importStore.get()),
      history: canonicalHash(this.deps.historyStore.get()),
      historyState: canonicalHash(this.deps.getHistoryState()),
      playback: canonicalHash(this.deps.getPlaybackState())
    };
  }

  private storeHashesFromPlan(plan: PlanStateHashes): StoreStateHashes {
    return {
      library: plan.library,
      playlists: plan.playlists,
      imports: plan.imports,
      history: plan.history
    };
  }

  async init(): Promise<void> {
    await this.runExclusive(async () => {
      await this.recoverPendingTransactionInternal();
      await this.reconcileHistoryInternal(true);
    });
  }

  private captureStoreSnapshot(): ImportStateSnapshot {
    return {
      library: cloneJson(this.deps.libraryService.getLibrary()),
      playlists: cloneJson(this.deps.playlistService.get()),
      imports: cloneJson(this.deps.importStore.get()),
      history: cloneJson(this.deps.historyStore.get())
    };
  }

  private restorePreStateFromImportSnapshot(raw: unknown): ImportStateSnapshot {
    const snapshot = validateImportSnapshot(raw);
    return {
      library: cloneJson(snapshot.library),
      playlists: cloneJson(snapshot.playlists),
      imports: cloneJson(snapshot.imports),
      history: cloneJson(snapshot.history)
    };
  }

  /**
   * Run an import as a crash-safe transaction. A prepared journal holds an exact
   * pre-import snapshot so any checkpoint/history-write failure rolls back all
   * stores, and startup can recover an interrupted import before committing.
   */
  async runImportTransaction<T>(
    task: (notifyStep: (step: ImportTransactionStep) => Promise<void>) => Promise<T>
  ): Promise<T> {
    return await this.runExclusive(async () => {
      await this.recoverPendingTransactionInternal();
      const snapshot = this.captureStoreSnapshot();
      const now = this.now();
      const suffix = this.idFactory ? this.idFactory() : crypto.randomUUID().replace(/-/g, '').slice(0, 8);
      const prepared: TransactionJournal = {
        version: IMPORT_TRANSACTION_VERSION,
        status: 'prepared',
        operation: 'import',
        operationId: `tx_${now.toString(36)}_${suffix}`,
        groupId: '',
        batchIds: [],
        backupId: '',
        backupSha256: '',
        createdAt: now,
        preState: {
          library: canonicalHash(snapshot.library),
          playlists: canonicalHash(snapshot.playlists),
          imports: canonicalHash(snapshot.imports),
          history: canonicalHash(snapshot.history)
        },
        importUndo: snapshot
      };
      await this.writeJournal(prepared);
      try {
        await this.notifyStep('journal-prepared');
        const result = await task((step) => this.notifyStep(step));
        const committed: TransactionJournal = { ...prepared, status: 'committed' };
        await this.writeJournal(committed);
        await this.notifyStep('journal-committed');
        await this.deleteJournal().catch(() => undefined);
        return result;
      } catch (error) {
        if ((error as { simulateCrash?: boolean }).simulateCrash === true) {
          throw error;
        }
        try {
          await this.replaceStores(snapshot, null, false);
          await this.deleteJournal();
        } catch (rollbackError) {
          throw new ImportManagementError(
            `Import transaction failed and rollback could not complete: ${
              rollbackError instanceof Error ? rollbackError.message : 'unknown rollback error'
            }`
          );
        }
        throw error;
      }
    });
  }

  private backupPathFor(backupId: string): string {
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(backupId)) {
      throw new ImportManagementError('Invalid removal backup identifier.');
    }
    return path.join(this.backupsDir, `${backupId}.json`);
  }

  private async writeBackupFile(payload: RemovalBackupPayload): Promise<{ path: string; sha256: string }> {
    const file: BackupFile = {
      version: IMPORT_BACKUP_VERSION,
      kind: IMPORT_BACKUP_KIND,
      integrity: { algorithm: 'sha256', digest: canonicalHash(payload) },
      payload
    };
    await fs.mkdir(this.backupsDir, { recursive: true, mode: 0o700 });
    const filePath = this.backupPathFor(payload.backupId);
    const text = JSON.stringify(file);
    await atomicWriteFile(filePath, text);
    const digest = rawFileSha256(Buffer.from(text, 'utf8'));
    const verified = await this.readBackupFile(payload.backupId);
    if (verified.sha256 !== digest) {
      throw new ImportManagementError('The removal backup failed integrity verification after writing.');
    }
    return { path: filePath, sha256: digest };
  }

  private async readBackupFile(backupId: string): Promise<{ payload: RemovalBackupPayload; path: string; sha256: string }> {
    const filePath = this.backupPathFor(backupId);
    let buffer: Buffer;
    try {
      const stat = await fs.stat(filePath);
      if (!stat.isFile() || stat.size > MAX_RESTORE_BACKUP_BYTES) {
        throw new ImportManagementError('The removal backup is missing or too large.');
      }
      buffer = await fs.readFile(filePath);
    } catch (error) {
      if (error instanceof ImportManagementError) throw error;
      throw new ImportManagementError('The removal backup could not be found.');
    }
    let raw: unknown;
    try {
      raw = JSON.parse(buffer.toString('utf8'));
    } catch {
      throw new ImportManagementError('The removal backup is not valid JSON.');
    }
    const payload = verifyBackupWrapper(raw);
    if (payload.backupId !== backupId) {
      throw new ImportManagementError('The removal backup identifier does not match its filename.');
    }
    return { payload, path: filePath, sha256: rawFileSha256(buffer) };
  }

  private async writeJournal(journal: TransactionJournal): Promise<void> {
    await atomicWriteFile(this.transactionPath, JSON.stringify(journal));
  }

  private async deleteJournal(): Promise<void> {
    try {
      await fs.unlink(this.transactionPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  private async notifyStep(step: ImportTransactionStep): Promise<void> {
    await this.deps.onTransactionStep?.(step);
  }

  private async loadJournalFromDisk(): Promise<TransactionJournal | null> {
    let text: string;
    try {
      text = await fs.readFile(this.transactionPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new ImportManagementError('Could not read the pending import transaction journal.');
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new ImportManagementError('The pending import transaction journal is not valid JSON.');
    }
    if (!isRecord(raw) || raw.version !== IMPORT_TRANSACTION_VERSION) {
      throw new ImportManagementError('The pending import transaction journal has an unsupported format.');
    }
    if (
      (raw.status !== 'prepared' && raw.status !== 'committed') ||
      (raw.operation !== 'removal' &&
        raw.operation !== 'legacy-cleanup' &&
        raw.operation !== 'restore' &&
        raw.operation !== 'import') ||
      typeof raw.operationId !== 'string' ||
      typeof raw.groupId !== 'string' ||
      !Array.isArray(raw.batchIds) ||
      typeof raw.backupId !== 'string' ||
      typeof raw.backupSha256 !== 'string' ||
      !isRecord(raw.preState)
    ) {
      throw new ImportManagementError('The pending import transaction journal is invalid.');
    }
    if (raw.operation === 'import') {
      const undo = raw.importUndo;
      if (
        !isRecord(undo) ||
        !isRecord(undo.library) ||
        !isRecord(undo.playlists) ||
        !isRecord(undo.imports) ||
        !isRecord(undo.history)
      ) {
        throw new ImportManagementError('The pending import transaction journal is missing its rollback snapshot.');
      }
    }
    const preState = raw.preState as Record<string, unknown>;
    if (
      typeof preState.library !== 'string' ||
      typeof preState.playlists !== 'string' ||
      typeof preState.imports !== 'string' ||
      typeof preState.history !== 'string'
    ) {
      throw new ImportManagementError('The pending import transaction journal is missing pre-state hashes.');
    }
    return raw as unknown as TransactionJournal;
  }

  async recoverPendingTransaction(): Promise<boolean> {
    return await this.runExclusive(() => this.recoverPendingTransactionInternal());
  }

  private async recoverPendingTransactionInternal(): Promise<boolean> {
    const journal = await this.loadJournalFromDisk();
    if (!journal) return false;
    if (journal.status === 'committed') {
      await this.deleteJournal();
      return true;
    }
    let restored: ImportStateSnapshot;
    if (journal.operation === 'import') {
      restored = this.restorePreStateFromImportSnapshot(journal.importUndo);
    } else {
      const backup = await this.readBackupFile(journal.backupId);
      if (journal.backupSha256 && backup.sha256 !== journal.backupSha256) {
        throw new ImportManagementError('The removal backup changed after the transaction was prepared.');
      }
      restored =
        journal.operation === 'restore'
          ? await this.restorePreStateFromRestoreUndo(journal.restoreUndo)
          : await this.restorePreStateFromRemovalBackup(backup.payload);
    }
    if (
      canonicalHash(restored.library) !== journal.preState.library ||
      canonicalHash(restored.playlists) !== journal.preState.playlists ||
      canonicalHash(restored.imports) !== journal.preState.imports ||
      canonicalHash(restored.history) !== journal.preState.history
    ) {
      // The inverse should be exact; if not, leave the journal in place so nothing
      // is silently lost and report the inconsistency.
      throw new ImportManagementError('Could not restore the pre-transaction state from the pending journal.');
    }
    await this.replaceStores(restored, null, false);
    await this.deleteJournal();
    return true;
  }

  private async replaceStores(
    next: {
      library: LibraryData;
      playlists: PlaylistsData;
      imports: ImportStatus;
      history: ImportHistoryData;
    },
    expectedPre: StoreStateHashes | null,
    notifySteps = true
  ): Promise<void> {
    const currentLibrary = this.deps.libraryService.getLibrary();
    if (canonicalHash(currentLibrary) !== canonicalHash(next.library)) {
      if (expectedPre && canonicalHash(currentLibrary) !== expectedPre.library) throw new ImportManagementError(STALE_PREVIEW_MESSAGE);
      await this.deps.libraryService.mutateLibrary((current) => {
        if (expectedPre && canonicalHash(current) !== expectedPre.library) {
          throw new ImportManagementError(STALE_PREVIEW_MESSAGE);
        }
        return next.library;
      });
    } else if (expectedPre && canonicalHash(currentLibrary) !== expectedPre.library) {
      throw new ImportManagementError(STALE_PREVIEW_MESSAGE);
    }
    if (notifySteps) await this.notifyStep('library-written');

    const currentPlaylists = this.deps.playlistService.get();
    if (canonicalHash(currentPlaylists) !== canonicalHash(next.playlists)) {
      if (expectedPre && canonicalHash(currentPlaylists) !== expectedPre.playlists) throw new ImportManagementError(STALE_PREVIEW_MESSAGE);
      await this.deps.playlistService.mutate(
        (current) => {
          if (expectedPre && canonicalHash(current) !== expectedPre.playlists) {
            throw new ImportManagementError(STALE_PREVIEW_MESSAGE);
          }
          return next.playlists;
        },
        { internal: true }
      );
    } else if (expectedPre && canonicalHash(currentPlaylists) !== expectedPre.playlists) {
      throw new ImportManagementError(STALE_PREVIEW_MESSAGE);
    }
    if (notifySteps) await this.notifyStep('playlists-written');

    const currentImports = this.deps.importStore.get();
    if (canonicalHash(currentImports) !== canonicalHash(next.imports)) {
      if (expectedPre && canonicalHash(currentImports) !== expectedPre.imports) throw new ImportManagementError(STALE_PREVIEW_MESSAGE);
      await this.deps.importStore.save(next.imports);
    } else if (expectedPre && canonicalHash(currentImports) !== expectedPre.imports) {
      throw new ImportManagementError(STALE_PREVIEW_MESSAGE);
    }
    if (notifySteps) await this.notifyStep('imports-written');

    const currentHistory = this.deps.historyStore.get();
    if (canonicalHash(currentHistory) !== canonicalHash(next.history)) {
      if (expectedPre && canonicalHash(currentHistory) !== expectedPre.history) throw new ImportManagementError(STALE_PREVIEW_MESSAGE);
      await this.deps.historyStore.save(next.history);
    } else if (expectedPre && canonicalHash(currentHistory) !== expectedPre.history) {
      throw new ImportManagementError(STALE_PREVIEW_MESSAGE);
    }
    if (notifySteps) await this.notifyStep('history-written');
    if (notifySteps) await this.notifyStep('stores-written');
    this.emitImports(next.imports);
    this.emitHistory(toImportManagementState(next.history, next.imports.lastImportAt));
  }

  private async executePreparedTransaction(
    journalBase: Omit<TransactionJournal, 'version' | 'status'>,
    next: {
      library: LibraryData;
      playlists: PlaylistsData;
      imports: ImportStatus;
      history: ImportHistoryData;
    },
    rollback: () => Promise<void>
  ): Promise<void> {
    const prepared: TransactionJournal = {
      version: IMPORT_TRANSACTION_VERSION,
      status: 'prepared',
      ...journalBase
    };
    await this.writeJournal(prepared);
    try {
      await this.notifyStep('journal-prepared');
      await this.replaceStores(next, journalBase.preState);
      const committed: TransactionJournal = { ...prepared, status: 'committed' };
      await this.writeJournal(committed);
      await this.notifyStep('journal-committed');
      await this.deleteJournal().catch(() => undefined);
    } catch (error) {
      if ((error as { simulateCrash?: boolean }).simulateCrash === true) {
        // Simulate a process crash: leave the prepared journal behind for startup recovery.
        throw error;
      }
      try {
        await rollback();
        await this.deleteJournal();
      } catch (rollbackError) {
        throw new ImportManagementError(
          `Import transaction failed and rollback could not complete: ${
            rollbackError instanceof Error ? rollbackError.message : 'unknown rollback error'
          }`
        );
      }
      throw error;
    }
  }

  private async restorePreStateFromRemovalBackup(
    payload: RemovalBackupPayload
  ): Promise<{
    library: LibraryData;
    playlists: PlaylistsData;
    imports: ImportStatus;
    history: ImportHistoryData;
  }> {
    const currentLibrary = this.deps.libraryService.getLibrary();
    const currentPlaylists = this.deps.playlistService.get();
    const currentHistory = this.deps.historyStore.get();
    const removedTrackById = new Map(payload.removedTracks.map((entry) => [entry.id, entry.track]));
    const nextTracks: Record<string, Track> = {};
    const seenTrackIds = new Set<string>();
    for (const id of payload.trackOrderBefore) {
      const track = currentLibrary.tracks[id] ?? removedTrackById.get(id);
      if (track && !seenTrackIds.has(id)) {
        nextTracks[id] = track;
        seenTrackIds.add(id);
      }
    }
    for (const [id, track] of Object.entries(currentLibrary.tracks)) {
      if (!seenTrackIds.has(id)) {
        nextTracks[id] = track;
        seenTrackIds.add(id);
      }
    }
    for (const entry of payload.removedTracks) {
      if (!seenTrackIds.has(entry.id)) {
        nextTracks[entry.id] = entry.track;
        seenTrackIds.add(entry.id);
      }
    }
    const nextLibrary: LibraryData = { ...currentLibrary, tracks: nextTracks };

    const removedPlaylistById = new Map(payload.removedPlaylists.map((entry) => [entry.id, entry.playlist]));
    const currentPlaylistById = new Map(currentPlaylists.playlists.map((playlist) => [playlist.id, playlist]));
    const nextPlaylistList: Playlist[] = [];
    const seenPlaylistIds = new Set<string>();
    for (const id of payload.playlistOrderBefore) {
      const base = currentPlaylistById.get(id) ?? removedPlaylistById.get(id);
      if (!base || seenPlaylistIds.has(id)) continue;
      let restored = base;
      const trackIdsBefore = payload.affectedPlaylistTrackIdsBefore[id];
      if (trackIdsBefore) {
        restored = {
          ...restored,
          trackIds: trackIdsBefore.slice(),
          updatedAt: payload.affectedPlaylistUpdatedAtBefore[id] ?? restored.updatedAt
        };
      }
      nextPlaylistList.push(restored);
      seenPlaylistIds.add(id);
    }
    for (const playlist of currentPlaylists.playlists) {
      if (!seenPlaylistIds.has(playlist.id)) {
        nextPlaylistList.push(playlist);
        seenPlaylistIds.add(playlist.id);
      }
    }
    for (const entry of payload.removedPlaylists) {
      if (!seenPlaylistIds.has(entry.playlist.id)) {
        nextPlaylistList.push(entry.playlist);
        seenPlaylistIds.add(entry.playlist.id);
      }
    }
    const nextPlaylists: PlaylistsData = {
      ...currentPlaylists,
      likedTrackIds: payload.likedOrderBefore.slice(),
      likedUpdatedAt: payload.likedUpdatedAtBefore,
      playlists: nextPlaylistList
    };
    const nextImports = cloneJson(payload.importsBefore);
    const nextHistory = applyHistoryUndo(currentHistory, payload.historyUndo);
    return { library: nextLibrary, playlists: nextPlaylists, imports: nextImports, history: nextHistory };
  }

  private async restorePreStateFromRestoreUndo(
    undo: RestoreUndo | undefined
  ): Promise<{
    library: LibraryData;
    playlists: PlaylistsData;
    imports: ImportStatus;
    history: ImportHistoryData;
  }> {
    if (!undo || !isRecord(undo)) throw new ImportManagementError('The restore transaction journal is missing its undo data.');
    const currentLibrary = this.deps.libraryService.getLibrary();
    const currentPlaylists = this.deps.playlistService.get();
    const currentHistory = this.deps.historyStore.get();
    const addedTrackIds = new Set(undo.addedTrackIds);
    const nextTracks: Record<string, Track> = {};
    const seenTracks = new Set<string>();
    for (const id of undo.trackOrderBefore) {
      const track = currentLibrary.tracks[id];
      if (track && !seenTracks.has(id)) {
        nextTracks[id] = track;
        seenTracks.add(id);
      }
    }
    for (const [id, track] of Object.entries(currentLibrary.tracks)) {
      if (!seenTracks.has(id) && !addedTrackIds.has(id)) {
        nextTracks[id] = track;
        seenTracks.add(id);
      }
    }
    const addedPlaylistIds = new Set(undo.addedPlaylistIds);
    const currentPlaylistById = new Map(currentPlaylists.playlists.map((playlist) => [playlist.id, playlist]));
    const nextPlaylistList: Playlist[] = [];
    const seenPlaylists = new Set<string>();
    for (const id of undo.playlistOrderBefore) {
      const playlist = currentPlaylistById.get(id);
      if (playlist && !seenPlaylists.has(id)) {
        nextPlaylistList.push(this.restorePlaylistBeforeState(playlist, undo));
        seenPlaylists.add(id);
      }
    }
    for (const playlist of currentPlaylists.playlists) {
      if (!seenPlaylists.has(playlist.id) && !addedPlaylistIds.has(playlist.id)) {
        nextPlaylistList.push(this.restorePlaylistBeforeState(playlist, undo));
        seenPlaylists.add(playlist.id);
      }
    }
    const addedLikeIds = new Set(undo.addedLikeIds);
    const nextLikes = undo.likedOrderBefore.filter((id) => !addedLikeIds.has(id));
    const nextPlaylists: PlaylistsData = {
      ...currentPlaylists,
      likedTrackIds: nextLikes,
      likedUpdatedAt: undo.likedUpdatedAtBefore,
      playlists: nextPlaylistList
    };
    const nextLibrary: LibraryData = { ...currentLibrary, tracks: nextTracks };
    const nextImports = cloneJson(undo.importsBefore);
    const nextHistory = applyHistoryUndo(currentHistory, undo.historyUndo);
    return { library: nextLibrary, playlists: nextPlaylists, imports: nextImports, history: nextHistory };
  }

  private restorePlaylistBeforeState(playlist: Playlist, undo: RestoreUndo): Playlist {
    const beforeTrackIds = undo.affectedPlaylistTrackIdsBefore[playlist.id];
    const beforeUpdatedAt = undo.affectedPlaylistUpdatedAtBefore[playlist.id];
    if (!beforeTrackIds && beforeUpdatedAt === undefined) return playlist;
    return {
      ...playlist,
      trackIds: beforeTrackIds ? beforeTrackIds.slice() : playlist.trackIds,
      updatedAt: beforeUpdatedAt ?? playlist.updatedAt
    };
  }

  private async rollbackPreparedJournal(journal: TransactionJournal): Promise<void> {
    const backup = await this.readBackupFile(journal.backupId);
    if (backup.sha256 !== journal.backupSha256) {
      throw new ImportManagementError('The removal backup changed after the transaction was prepared.');
    }
    const restored = journal.operation === 'restore'
      ? await this.restorePreStateFromRestoreUndo(journal.restoreUndo)
      : await this.restorePreStateFromRemovalBackup(backup.payload);
    await this.replaceStores(restored, null, false);
  }

  async reconcileManualPlaylistSave(before: PlaylistsData, after: PlaylistsData): Promise<void> {
    await this.runExclusive(() => this.reconcileManualPlaylistSaveInternal(before, after));
  }

  async savePlaylistsWithReconcile(save: () => Promise<PlaylistsData>): Promise<PlaylistsData> {
    return await this.runExclusive(async () => {
      const before = this.deps.playlistService.get();
      const saved = await save();
      await this.reconcileManualPlaylistSaveInternal(before, saved);
      return saved;
    });
  }

  private async reconcileManualPlaylistSaveInternal(before: PlaylistsData, after: PlaylistsData): Promise<void> {
    const history = this.deps.historyStore.get();
    const editor = createHistoryEditor(history);
    let changed = false;
    const afterLiked = new Set(after.likedTrackIds);
    const beforeLiked = new Set(before.likedTrackIds);
    for (const id of after.likedTrackIds) {
      if (beforeLiked.has(id)) continue;
      const prov = editor.next.provenance.likes[id];
      if (prov) {
        editor.touchLike(id);
        prov.manual = true;
        changed = true;
      }
    }
    for (const id of before.likedTrackIds) {
      if (afterLiked.has(id)) continue;
      const prov = editor.next.provenance.likes[id];
      if (prov) {
        editor.touchLike(id);
        prov.manual = true;
        changed = true;
      }
    }
    const afterPlaylistById = new Map(after.playlists.map((playlist) => [playlist.id, playlist]));
    for (const playlist of before.playlists) {
      if (afterPlaylistById.has(playlist.id)) continue;
      if (editor.next.provenance.playlists[playlist.id]) {
        editor.touchPlaylist(playlist.id);
        delete editor.next.provenance.playlists[playlist.id];
        changed = true;
      }
    }
    for (const playlist of after.playlists) {
      const prov = editor.next.provenance.playlists[playlist.id];
      if (!prov) continue;
      const beforePlaylist = before.playlists.find((item) => item.id === playlist.id);
      if (!beforePlaylist) continue;
      const playlistChanged =
        beforePlaylist.name !== playlist.name ||
        beforePlaylist.description !== playlist.description ||
        Boolean(beforePlaylist.pinned) !== Boolean(playlist.pinned) ||
        !sameOrderedIds(beforePlaylist.trackIds, playlist.trackIds);
      if (!playlistChanged) continue;
      editor.touchPlaylist(playlist.id);
      const updatedProv = editor.next.provenance.playlists[playlist.id];
      if (!updatedProv) continue;
      const present = new Set(playlist.trackIds);
      for (const trackId of Object.keys(updatedProv.memberships)) {
        if (!present.has(trackId)) delete updatedProv.memberships[trackId];
      }
      if (!playlistMatchesSnapshot(playlist, updatedProv.snapshot)) {
        updatedProv.manualEdited = true;
      }
      updatedProv.updatedAt = this.now();
      changed = true;
    }
    if (changed) {
      await this.deps.historyStore.save(editor.next);
      this.emitHistory();
    }
  }

  async recordImport(input: {
    entries: Array<{ report: ImportBackupReport; detail: BackupApplyDetail }>;
    playlistsBefore: PlaylistsData;
  }): Promise<ImportBatch[]> {
    const managedEntries = input.entries.filter((entry) => isManagedImportKind(entry.report.kind));
    const nativeEntries = input.entries.filter((entry) => !isManagedImportKind(entry.report.kind));
    if (managedEntries.length === 0 && nativeEntries.length === 0) return [];
    const history = this.deps.historyStore.get();
    const editor = createHistoryEditor(history);
    const created: ImportBatch[] = [];
    const beforePlaylistById = new Map(input.playlistsBefore.playlists.map((playlist) => [playlist.id, playlist]));
    for (const entry of managedEntries) {
      const batchId = makeBatchId(entry.report.importedAt || this.now(), this.idFactory);
      const batch: ImportBatch = {
        id: batchId,
        kind: entry.report.kind,
        backupName: entry.report.backupName,
        sourceLabel: entry.report.sourceLabel,
        importedAt: entry.report.importedAt,
        status: 'active',
        removedAt: null,
        restoredAt: null,
        removalGroupId: null,
        restoreBackupId: null,
        provenanceVersion: 1,
        counts: batchCountsFromReport(entry.report)
      };
      editor.touchBatch(batch.id);
      editor.next.batches.push(batch);
      created.push(batch);

      const detail = entry.detail;
      for (const trackId of detail.referencedTrackIds) {
        editor.touchTrack(trackId);
        let prov = editor.next.provenance.tracks[trackId];
        if (!prov) {
          prov = { createdBy: null, claimedBy: [] };
          editor.next.provenance.tracks[trackId] = prov;
        }
        if (detail.createdTrackIds.includes(trackId) && !prov.createdBy) prov.createdBy = batch.id;
        addUnique(prov.claimedBy, batch.id);
      }

      for (const playlistDetail of detail.playlists) {
        const playlistId = playlistDetail.playlistId;
        editor.touchPlaylist(playlistId);
        let prov = editor.next.provenance.playlists[playlistId];
        if (!prov) {
          prov = {
            createdBy: playlistDetail.created ? batch.id : null,
            claimedBy: [],
            memberships: {},
            snapshot: null,
            manualEdited: false,
            updatedAt: entry.report.importedAt
          };
          editor.next.provenance.playlists[playlistId] = prov;
        }
        if (playlistDetail.created && !prov.createdBy) prov.createdBy = batch.id;
        addUnique(prov.claimedBy, batch.id);
        const beforePlaylist = beforePlaylistById.get(playlistId);
        if (
          prov.snapshot &&
          !prov.manualEdited &&
          beforePlaylist &&
          !playlistMatchesSnapshot(beforePlaylist, prov.snapshot)
        ) {
          prov.manualEdited = true;
        }
        if (!prov.manualEdited) {
          prov.snapshot = playlistSnapshot(playlistDetail.playlistAfter);
        }
        prov.updatedAt = entry.report.importedAt;
        const added = new Set(playlistDetail.membershipsAdded);
        for (const trackId of playlistDetail.membershipsReferenced) {
          const existingMembership = prov.memberships[trackId];
          if (existingMembership) {
            addUnique(existingMembership.claimedBy, batch.id);
          } else if (added.has(trackId)) {
            prov.memberships[trackId] = { addedBy: batch.id, claimedBy: [batch.id] };
          }
        }
        for (const trackId of playlistDetail.membershipsAdded) {
          const existingMembership = prov.memberships[trackId];
          if (existingMembership) addUnique(existingMembership.claimedBy, batch.id);
          else prov.memberships[trackId] = { addedBy: batch.id, claimedBy: [batch.id] };
        }
      }

      const addedLikes = new Set(detail.likedAddedIds);
      for (const trackId of detail.likedReferencedIds) {
        editor.touchLike(trackId);
        let prov = editor.next.provenance.likes[trackId];
        if (addedLikes.has(trackId)) {
          if (!prov) prov = { addedBy: batch.id, claimedBy: [] };
          if (!prov.addedBy) prov.addedBy = batch.id;
          addUnique(prov.claimedBy, batch.id);
          editor.next.provenance.likes[trackId] = prov;
        } else if (prov && !prov.manual) {
          addUnique(prov.claimedBy, batch.id);
        }
      }
    }
    let nativeChanged = false;
    if (nativeEntries.length > 0) {
      const shared = editor.next.nativeShared ?? { tracks: [], playlists: [], likes: [] };
      const sharedTracks = new Set(shared.tracks);
      const sharedPlaylists = new Set(shared.playlists);
      const sharedLikes = new Set(shared.likes);
      for (const entry of nativeEntries) {
        for (const trackId of entry.detail.referencedTrackIds) {
          if (trackId && !sharedTracks.has(trackId)) {
            sharedTracks.add(trackId);
            shared.tracks.push(trackId);
            nativeChanged = true;
          }
        }
        for (const playlistDetail of entry.detail.playlists) {
          const playlistId = playlistDetail.playlistId;
          if (playlistId && !sharedPlaylists.has(playlistId)) {
            sharedPlaylists.add(playlistId);
            shared.playlists.push(playlistId);
            nativeChanged = true;
          }
        }
        for (const trackId of entry.detail.likedReferencedIds) {
          if (trackId && !sharedLikes.has(trackId)) {
            sharedLikes.add(trackId);
            shared.likes.push(trackId);
            nativeChanged = true;
          }
        }
      }
      if (nativeChanged) editor.next.nativeShared = shared;
    }
    if (created.length === 0 && !nativeChanged) return [];
    if (editor.next.batches.length > MAX_HISTORY_BATCHES) {
      const activeIds = new Set(
        editor.next.batches.filter((batch) => batch.status === 'active').map((batch) => batch.id)
      );
      const removable = editor.next.batches
        .filter((batch) => !activeIds.has(batch.id))
        .sort((a, b) => a.importedAt - b.importedAt);
      while (editor.next.batches.length > MAX_HISTORY_BATCHES && removable.length > 0) {
        const victim = removable.shift()!;
        editor.touchBatch(victim.id);
        editor.next.batches = editor.next.batches.filter((batch) => batch.id !== victim.id);
        for (const map of [
          editor.next.provenance.tracks,
          editor.next.provenance.playlists,
          editor.next.provenance.likes
        ] as Array<Record<string, { claimedBy?: string[] }>>) {
          for (const prov of Object.values(map)) {
            if (prov.claimedBy) prov.claimedBy = prov.claimedBy.filter((id) => id !== victim.id);
          }
        }
        editor.setHistoryTruncated(true);
      }
    }
    await this.deps.historyStore.save(editor.next);
    this.emitHistory();
    return created;
  }

  private async reconcileHistoryInternal(emit: boolean): Promise<void> {
    const history = this.deps.historyStore.get();
    const editor = createHistoryEditor(history);
    const library = this.deps.libraryService.getLibrary();
    const playlists = this.deps.playlistService.get();
    const imports = this.deps.importStore.get();
    const batchById = new Map(history.batches.map((batch) => [batch.id, batch]));
    const activeIds = new Set(history.batches.filter((batch) => batch.status === 'active').map((batch) => batch.id));
    const playlistById = new Map(playlists.playlists.map((playlist) => [playlist.id, playlist]));
    const likedSet = new Set(playlists.likedTrackIds);
    let changed = false;

    for (const [trackId, prov] of Object.entries(editor.next.provenance.tracks)) {
      const original = prov;
      let next = original;
      if (!library.tracks[trackId]) {
        editor.touchTrack(trackId);
        delete editor.next.provenance.tracks[trackId];
        changed = true;
        continue;
      }
      const createdBy = original.createdBy && batchById.has(original.createdBy) ? original.createdBy : null;
      const claimedBy = original.claimedBy.filter((id) => activeIds.has(id));
      if (createdBy !== original.createdBy || !sameOrderedIds(claimedBy, original.claimedBy)) {
        next = { ...original, createdBy, claimedBy };
      }
      if (!next.createdBy && next.claimedBy.length === 0) {
        editor.touchTrack(trackId);
        delete editor.next.provenance.tracks[trackId];
        changed = true;
      } else if (next !== original) {
        editor.touchTrack(trackId);
        editor.next.provenance.tracks[trackId] = next;
        changed = true;
      }
    }

    for (const [playlistId, prov] of Object.entries(editor.next.provenance.playlists)) {
      const playlist = playlistById.get(playlistId);
      if (!playlist) {
        editor.touchPlaylist(playlistId);
        delete editor.next.provenance.playlists[playlistId];
        changed = true;
        continue;
      }
      let next = prov;
      const createdBy = prov.createdBy && batchById.has(prov.createdBy) ? prov.createdBy : null;
      const claimedBy = prov.claimedBy.filter((id) => activeIds.has(id));
      let membershipsChanged = false;
      const nextMemberships: Record<string, MembershipProvenance> = {};
      const presentTrackIds = new Set(playlist.trackIds);
      for (const [trackId, membership] of Object.entries(prov.memberships)) {
        if (!presentTrackIds.has(trackId)) {
          membershipsChanged = true;
          continue;
        }
        if (!batchById.has(membership.addedBy)) {
          membershipsChanged = true;
          continue;
        }
        const membershipClaims = membership.claimedBy.filter((id) => activeIds.has(id));
        if (!sameOrderedIds(membershipClaims, membership.claimedBy)) membershipsChanged = true;
        nextMemberships[trackId] = { addedBy: membership.addedBy, claimedBy: membershipClaims };
      }
      if (membershipsChanged) {
        next = { ...next, memberships: nextMemberships };
      }
      if (createdBy !== prov.createdBy || !sameOrderedIds(claimedBy, prov.claimedBy)) {
        next = { ...next, createdBy, claimedBy };
      }
      if (!next.createdBy && next.claimedBy.length === 0 && Object.keys(next.memberships).length === 0) {
        editor.touchPlaylist(playlistId);
        delete editor.next.provenance.playlists[playlistId];
        changed = true;
      } else if (next !== prov) {
        editor.touchPlaylist(playlistId);
        editor.next.provenance.playlists[playlistId] = next;
        changed = true;
      }
    }

    for (const [trackId, prov] of Object.entries(editor.next.provenance.likes)) {
      if (!likedSet.has(trackId) && !prov.manual) {
        editor.touchLike(trackId);
        delete editor.next.provenance.likes[trackId];
        changed = true;
        continue;
      }
      const addedBy = prov.addedBy && batchById.has(prov.addedBy) ? prov.addedBy : null;
      const claimedBy = prov.claimedBy.filter((id) => activeIds.has(id));
      if (!addedBy && claimedBy.length === 0 && !prov.manual) {
        editor.touchLike(trackId);
        delete editor.next.provenance.likes[trackId];
        changed = true;
      } else if (addedBy !== prov.addedBy || !sameOrderedIds(claimedBy, prov.claimedBy)) {
        editor.touchLike(trackId);
        editor.next.provenance.likes[trackId] = { ...prov, addedBy, claimedBy };
        changed = true;
      }
    }

    for (const report of imports.backups) {
      if (!isManagedImportKind(report.kind)) continue;
      if (editor.next.batches.some((batch) => batchMatchesReport(batch, report))) continue;
      const id = legacyBatchId(report.kind, report.backupName, report.sourceLabel, report.importedAt);
      if (editor.next.batches.some((batch) => batch.id === id)) continue;
      editor.touchBatch(id);
      editor.next.batches.push({
        id,
        kind: report.kind,
        backupName: report.backupName,
        sourceLabel: report.sourceLabel,
        importedAt: report.importedAt,
        status: 'active',
        removedAt: null,
        restoredAt: null,
        removalGroupId: null,
        restoreBackupId: null,
        provenanceVersion: null,
        counts: batchCountsFromReport(report)
      });
      changed = true;
    }

    if (changed) {
      await this.deps.historyStore.save(editor.next);
      if (emit) this.emitHistory();
    } else if (emit) {
      this.emitHistory();
    }
  }

  private createBatchRemovalComputation(rawBatchIds: unknown): RemovalComputation {
    const selectedIds = normalizeBatchIdList(rawBatchIds);
    const history = this.deps.historyStore.get();
    const library = this.deps.libraryService.getLibrary();
    const playlistsData = this.deps.playlistService.get();
    const batchById = new Map(history.batches.map((batch) => [batch.id, batch]));
    const selectedBatches = selectedIds.map((id) => batchById.get(id) ?? null);
    if (selectedBatches.some((batch) => batch === null)) {
      throw new ImportManagementError('One or more selected imports no longer exist. Refresh import history.');
    }
    const resolvedSelected = selectedBatches as ImportBatch[];
    for (const batch of resolvedSelected) {
      if (!isManagedImportKind(batch.kind)) {
        throw new ImportManagementError(
          'Only Spotify Account Data, Extended Streaming History and Spotify Web API imports can be removed here.'
        );
      }
      if (batch.status !== 'active') {
        throw new ImportManagementError('Only active imports can be removed. Refresh import history.');
      }
      if (batch.provenanceVersion === null) {
        throw new ImportManagementError('Legacy imports require cleanup with the original Spotify export.');
      }
    }
    const selectedSet = new Set(selectedIds);
    const activeIds = new Set(history.batches.filter((batch) => batch.status === 'active').map((batch) => batch.id));
    const remainingActive = new Set([...activeIds].filter((id) => !selectedSet.has(id)));
    const historyState = this.deps.getHistoryState();
    const playback = this.deps.getPlaybackState();
    const hashes = this.planHashes();
    const nativeSharedTracks = new Set(history.nativeShared?.tracks ?? []);
    const nativeSharedPlaylists = new Set(history.nativeShared?.playlists ?? []);
    const nativeSharedLikes = new Set(history.nativeShared?.likes ?? []);

    const playlistRemove: ImportPlaylistPreviewItem[] = [];
    const playlistKeep: ImportPlaylistPreviewItem[] = [];
    const removedPlaylistItems: Array<{ playlist: Playlist; index: number }> = [];
    const membershipRemovals = new Map<string, Set<string>>();
    const finalPlaylistTrackIds = new Map<string, string[]>();

    for (let index = 0; index < playlistsData.playlists.length; index += 1) {
      const playlist = playlistsData.playlists[index];
      const prov = history.provenance.playlists[playlist.id];
      const membershipInScope = prov
        ? Object.values(prov.memberships).some(
            (membership) =>
              selectedSet.has(membership.addedBy) || membership.claimedBy.some((id) => selectedSet.has(id))
          )
        : false;
      const inScope = Boolean(
        prov &&
          ((prov.createdBy && selectedSet.has(prov.createdBy)) ||
            prov.claimedBy.some((id) => selectedSet.has(id)) ||
            membershipInScope)
      );
      if (!prov || !inScope) {
        finalPlaylistTrackIds.set(playlist.id, playlist.trackIds.slice());
        continue;
      }

      const reasons: ImportProtectionReason[] = [];
      let unmodified = false;
      if (playlist.system) reasons.push('system-playlist');
      if (!prov.createdBy) reasons.push('not-import-created');
      if (nativeSharedPlaylists.has(playlist.id)) reasons.push('shared-with-another-import');
      const originBatch = prov.createdBy ? batchById.get(prov.createdBy) ?? null : null;
      if (prov.createdBy && !originBatch) reasons.push('missing-provenance');
      if (
        prov.createdBy &&
        originBatch &&
        originBatch.status === 'active' &&
        !selectedSet.has(prov.createdBy)
      ) {
        reasons.push('shared-with-another-import');
      }
      if (prov.claimedBy.some((id) => remainingActive.has(id))) {
        reasons.push('shared-with-another-import');
      }
      if (prov.manualEdited) {
        reasons.push('edited-after-import');
      } else if (!prov.snapshot) {
        reasons.push('modified');
      } else {
        const snapshot = prov.snapshot;
        const metadataMatches =
          playlist.name === snapshot.name &&
          playlist.description === snapshot.description &&
          sameOrderedIds(playlist.trackIds, snapshot.trackIds);
        if (!metadataMatches) reasons.push('edited-after-import');
        if (Boolean(playlist.pinned) !== Boolean(snapshot.pinned)) {
          reasons.push(playlist.pinned ? 'pinned' : 'edited-after-import');
        }
        unmodified = metadataMatches && Boolean(playlist.pinned) === Boolean(snapshot.pinned);
      }
      const originEligible = Boolean(
        prov.createdBy &&
          (selectedSet.has(prov.createdBy) || originBatch?.status === 'removed')
      );
      if (prov.createdBy && originBatch && !originEligible) {
        if (!reasons.includes('shared-with-another-import')) reasons.push('shared-with-another-import');
      }
      const unique = uniqueReasons(reasons);
      const canRemove = Boolean(prov.createdBy && originEligible && unmodified && unique.length === 0);
      if (canRemove) {
        removedPlaylistItems.push({ playlist, index });
        playlistRemove.push({
          id: playlist.id,
          name: playlist.name,
          trackCount: playlist.trackIds.length,
          reasons: ['unmodified']
        });
        continue;
      }

      playlistKeep.push({
        id: playlist.id,
        name: playlist.name,
        trackCount: playlist.trackIds.length,
        reasons: unique.length > 0 ? unique : ['modified']
      });

      const removableMemberships = new Set<string>();
      const onlyManualKeep = unique.length === 1 && unique[0] === 'not-import-created';
      if (!playlist.system && unmodified && !prov.createdBy && onlyManualKeep) {
        for (const trackId of playlist.trackIds) {
          const membership = prov.memberships[trackId];
          if (!membership) continue;
          const membershipOriginBatch = batchById.get(membership.addedBy);
          const membershipOriginEligible =
            selectedSet.has(membership.addedBy) || membershipOriginBatch?.status === 'removed';
          if (!membershipOriginEligible) continue;
          if (membership.claimedBy.some((id) => remainingActive.has(id))) continue;
          removableMemberships.add(trackId);
        }
      }
      if (removableMemberships.size > 0) {
        membershipRemovals.set(playlist.id, removableMemberships);
        finalPlaylistTrackIds.set(
          playlist.id,
          playlist.trackIds.filter((trackId) => !removableMemberships.has(trackId))
        );
      } else {
        finalPlaylistTrackIds.set(playlist.id, playlist.trackIds.slice());
      }
    }

    const likeRemove: ImportLikePreviewItem[] = [];
    const likeKeep: ImportLikePreviewItem[] = [];
    const removedLikeItems: Array<{ trackId: string; index: number }> = [];
    const finalLikedSet = new Set(playlistsData.likedTrackIds);
    for (let index = 0; index < playlistsData.likedTrackIds.length; index += 1) {
      const trackId = playlistsData.likedTrackIds[index];
      const track = library.tracks[trackId];
      const prov = history.provenance.likes[trackId];
      if (!track || !prov) continue;
      const inScope =
        prov.claimedBy.some((id) => selectedSet.has(id)) ||
        (prov.addedBy !== null && selectedSet.has(prov.addedBy));
      if (!inScope) continue;
      const reasons: ImportProtectionReason[] = [];
      if (prov.manual) reasons.push('manual-like');
      if (nativeSharedLikes.has(trackId)) reasons.push('shared-with-another-import');
      if (prov.addedBy && selectedSet.has(prov.addedBy)) {
        // selected origin
      } else if (prov.addedBy) {
        const origin = batchById.get(prov.addedBy);
        if (origin?.status === 'active') reasons.push('shared-with-another-import');
        else if (!origin) reasons.push('missing-provenance');
      } else {
        reasons.push('missing-provenance');
      }
      if (prov.claimedBy.some((id) => remainingActive.has(id))) {
        reasons.push('shared-with-another-import');
      }
      const unique = uniqueReasons(reasons);
      if (unique.length === 0) {
        removedLikeItems.push({ trackId, index });
        finalLikedSet.delete(trackId);
        likeRemove.push({
          id: track.id,
          title: track.title,
          artist: track.artist,
          album: track.album,
          reasons: ['unmodified']
        });
      } else {
        likeKeep.push({ id: track.id, title: track.title, artist: track.artist, album: track.album, reasons: unique });
      }
    }

    const playlistRefs = new Map<string, { manual: boolean }>();
    const playlistById = new Map(playlistsData.playlists.map((playlist) => [playlist.id, playlist]));
    const removedPlaylistIds = new Set(removedPlaylistItems.map((entry) => entry.playlist.id));
    for (const playlist of playlistsData.playlists) {
      if (removedPlaylistIds.has(playlist.id)) continue;
      const finalIds = finalPlaylistTrackIds.get(playlist.id) ?? playlist.trackIds;
      const playlistProv = history.provenance.playlists[playlist.id];
      const manual = !playlist.system && (!playlistProv || !playlistProv.createdBy);
      for (const trackId of new Set(finalIds)) {
        const entry = playlistRefs.get(trackId) ?? { manual: false };
        if (manual) entry.manual = true;
        playlistRefs.set(trackId, entry);
      }
    }

    const recentTracks = new Set(historyState.recentTrackIds);
    const downloadedTracks = new Set(historyState.downloadedTrackIds);
    const queueTrackIds = new Set((playback?.queue ?? []).map((entry) => entry.trackId));
    const playedTrackIds = new Set([
      ...Object.keys(historyState.playCounts),
      ...Object.keys(historyState.lastPlayedAt)
    ]);

    const trackRemove: ImportTrackPreviewItem[] = [];
    const trackKeep: ImportTrackPreviewItem[] = [];
    const removedTrackItems: Array<{ id: string; index: number; track: Track }> = [];
    let trackIndex = 0;
    for (const track of Object.values(library.tracks)) {
      const index = trackIndex;
      trackIndex += 1;
      const prov = history.provenance.tracks[track.id];
      if (!prov) continue;
      const inScope = Boolean(
        (prov.createdBy && selectedSet.has(prov.createdBy)) ||
          prov.claimedBy.some((id) => selectedSet.has(id))
      );
      if (!inScope) continue;
      const reasons: ImportProtectionReason[] = [];
      const originBatch = prov.createdBy ? batchById.get(prov.createdBy) ?? null : null;
      if (track.path.length > 0 || track.cloud || track.downloadUrl) reasons.push('local-or-downloaded-file');
      if (track.source !== 'spotify') reasons.push('non-spotify-source');
      if (nativeSharedTracks.has(track.id)) reasons.push('shared-with-another-import');
      if (downloadedTracks.has(track.id)) reasons.push('downloaded');
      if (!prov.createdBy) reasons.push('not-import-created');
      else if (!originBatch) reasons.push('missing-provenance');
      else if (originBatch.status === 'active' && !selectedSet.has(prov.createdBy)) {
        reasons.push('shared-with-another-import');
      }
      if (prov.claimedBy.some((id) => remainingActive.has(id))) {
        reasons.push('shared-with-another-import');
      }
      const originEligible = Boolean(
        prov.createdBy && (selectedSet.has(prov.createdBy) || originBatch?.status === 'removed')
      );
      if (prov.createdBy && originBatch && !originEligible && !reasons.includes('shared-with-another-import')) {
        reasons.push('shared-with-another-import');
      }
      const ref = playlistRefs.get(track.id);
      if (ref) reasons.push(ref.manual ? 'used-in-manual-playlist' : 'used-in-playlist');
      if (finalLikedSet.has(track.id)) reasons.push('in-liked-songs');
      if (
        recentTracks.has(track.id) ||
        (historyState.playCounts[track.id] ?? 0) > 0 ||
        Boolean(historyState.lastPlayedAt[track.id])
      ) {
        reasons.push('in-playback-history');
      }
      if (queueTrackIds.has(track.id)) reasons.push('in-queue');
      const unique = uniqueReasons(reasons);
      if (unique.length === 0 && originEligible) {
        removedTrackItems.push({ id: track.id, index, track });
        trackRemove.push({
          id: track.id,
          title: track.title,
          artist: track.artist,
          album: track.album,
          reasons: ['unmodified']
        });
      } else {
        trackKeep.push({
          id: track.id,
          title: track.title,
          artist: track.artist,
          album: track.album,
          reasons: unique.length > 0 ? unique : ['modified']
        });
      }
    }

    const libraryNext = buildLibraryAfterTrackRemoval(library, new Set(removedTrackItems.map((entry) => entry.id)));
    const totals = buildRemovalTotals(
      playlistRemove.length,
      playlistKeep.length,
      trackRemove.length,
      trackKeep.length,
      likeRemove.length,
      likeKeep.length,
      [...playlistKeep.map((item) => item.reasons), ...trackKeep.map((item) => item.reasons), ...likeKeep.map((item) => item.reasons)]
    );
    const core: Omit<ImportRemovalPreview, 'planHash'> = {
      mode: 'batch-removal',
      batchIds: selectedIds,
      batches: resolvedSelected.map(batchView),
      exportLabels: [],
      playlists: { remove: playlistRemove, keep: playlistKeep },
      tracks: { remove: trackRemove, keep: trackKeep },
      likes: { remove: likeRemove, keep: likeKeep },
      totals
    };
    return {
      mode: 'batch-removal',
      core,
      hashes,
      selectedBatches: resolvedSelected,
      removedPlaylistItems,
      membershipRemovals,
      removedTrackItems,
      removedLikeItems,
      nextLibrary: libraryNext,
      historySnapshot: history
    };
  }

  private planHashForRemoval(
    mode: 'batch-removal' | 'legacy-cleanup',
    core: Omit<ImportRemovalPreview, 'planHash'>,
    _hashes: PlanStateHashes,
    exportDigest?: string
  ): string {
    return canonicalHash({
      mode,
      batchIds: core.batchIds,
      batches: core.batches,
      exportLabels: core.exportLabels,
      exportDigest: exportDigest ?? null,
      playlists: core.playlists,
      tracks: core.tracks,
      likes: core.likes,
      totals: core.totals
    });
  }

  async previewRemoval(rawBatchIds: unknown): Promise<ImportRemovalPreview> {
    const comp = this.createBatchRemovalComputation(rawBatchIds);
    return {
      ...comp.core,
      planHash: this.planHashForRemoval(comp.mode, comp.core, comp.hashes)
    };
  }

  private computeImportsAfterRemoval(
    selectedBatches: ImportBatch[],
    allBatchesAfter: ImportBatch[]
  ): ImportStatus {
    const current = this.deps.importStore.get();
    const selectedKeys = new Set(selectedBatches.map((batch) => importReportKey(batch)));
    const filtered = current.backups.filter(
      (report) => !selectedBatches.some((batch) => batchMatchesReport(batch, report))
    );
    const withoutSelectedKeys = filtered.filter((report) => !selectedKeys.has(importReportKey(report)));
    const added: ImportBackupReport[] = [];
    for (const key of selectedKeys) {
      const candidates = allBatchesAfter.filter(
        (batch) => batch.provenanceVersion === 1 && batch.status === 'active' && importReportKey(batch) === key
      );
      if (candidates.length === 0) continue;
      const latest = candidates.sort((a, b) => b.importedAt - a.importedAt)[0];
      added.push(reportFromBatch(latest));
    }
    return {
      version: 1,
      lastImportAt: current.lastImportAt,
      backups: mergeImportReports([...added, ...withoutSelectedKeys])
    };
  }

  private buildRemovalForward(
    comp: RemovalComputation,
    now: number,
    groupId: string,
    backupId: string
  ): RemovalForward {
    const history = comp.historySnapshot;
    const library = this.deps.libraryService.getLibrary();
    const playlistsData = this.deps.playlistService.get();
    const imports = this.deps.importStore.get();
    const selectedSet = new Set(comp.selectedBatches.map((batch) => batch.id));
    const selectedBatchIds = comp.selectedBatches.map((batch) => batch.id);
    const editor = createHistoryEditor(history);
    const removedTrackSet = new Set(comp.removedTrackItems.map((entry) => entry.id));
    const removedPlaylistSet = new Set(comp.removedPlaylistItems.map((entry) => entry.playlist.id));
    const removedLikeSet = new Set(comp.removedLikeItems.map((entry) => entry.trackId));

    const removedMemberships: Array<{ playlistId: string; trackId: string; index: number }> = [];
    const affectedPlaylistTrackIdsBefore: Record<string, string[]> = {};
    const affectedPlaylistUpdatedAtBefore: Record<string, number> = {};
    for (const playlist of playlistsData.playlists) {
      if (removedPlaylistSet.has(playlist.id)) continue;
      const removeMembers = comp.membershipRemovals.get(playlist.id);
      if (!removeMembers || removeMembers.size === 0) continue;
      affectedPlaylistTrackIdsBefore[playlist.id] = playlist.trackIds.slice();
      affectedPlaylistUpdatedAtBefore[playlist.id] = playlist.updatedAt;
      playlist.trackIds.forEach((trackId, index) => {
        if (removeMembers.has(trackId)) removedMemberships.push({ playlistId: playlist.id, trackId, index });
      });
    }

    const removedPlaylistOrder = new Set(removedPlaylistSet);
    const nextPlaylistList: Playlist[] = [];
    for (const playlist of playlistsData.playlists) {
      if (removedPlaylistOrder.has(playlist.id)) continue;
      const removeSet = comp.membershipRemovals.get(playlist.id);
      if (removeSet && removeSet.size > 0) {
        nextPlaylistList.push({
          ...playlist,
          trackIds: playlist.trackIds.filter((trackId) => !removeSet.has(trackId)),
          updatedAt: now
        });
      } else {
        nextPlaylistList.push(playlist);
      }
    }
    const nextPlaylists: PlaylistsData = {
      ...playlistsData,
      playlists: nextPlaylistList,
      likedTrackIds: playlistsData.likedTrackIds.filter((id) => !removedLikeSet.has(id)),
      likedUpdatedAt: comp.removedLikeItems.length > 0 ? now : playlistsData.likedUpdatedAt
    };
    const nextPlaylistById = new Map(nextPlaylistList.map((playlist) => [playlist.id, playlist]));

    const ambiguousTotal = comp.core.ambiguous?.total ?? 0;
    const ambiguousSelected = comp.core.ambiguous?.selectedCount ?? 0;
    for (const batch of comp.selectedBatches) {
      editor.touchBatch(batch.id);
      const target = editor.next.batches.find((item) => item.id === batch.id);
      if (!target) continue;
      target.status = 'removed';
      target.removedAt = now;
      target.removalGroupId = groupId;
      target.restoreBackupId = backupId;
      target.restoredAt = null;
      target.lastRemoval = {
        groupId,
        backupId,
        removedAt: now,
        playlistsRemoved: comp.core.totals.playlists.removed,
        tracksRemoved: comp.core.totals.tracks.removed,
        likesRemoved: comp.core.totals.likes.removed,
        itemsKept: comp.core.totals.protected.unique,
        ...(comp.mode === 'legacy-cleanup' && comp.core.ambiguous
          ? {
              ambiguousTracksRemoved: ambiguousSelected,
              ambiguousTracksKept: ambiguousTotal - ambiguousSelected
            }
          : {})
      } satisfies ImportBatchRemovalSummary;
    }

    for (const playlistId of Object.keys(editor.next.provenance.playlists)) {
      if (removedPlaylistSet.has(playlistId)) {
        editor.touchPlaylist(playlistId);
        delete editor.next.provenance.playlists[playlistId];
        continue;
      }
      const prov = editor.next.provenance.playlists[playlistId];
      if (!prov) continue;
      const removeMembers = comp.membershipRemovals.get(playlistId);
      let changed = prov.claimedBy.some((id) => selectedSet.has(id));
      const nextClaims = prov.claimedBy.filter((id) => !selectedSet.has(id));
      let nextMemberships = prov.memberships;
      let membershipsChanged = false;
      for (const [trackId, membership] of Object.entries(prov.memberships)) {
        if (removedTrackSet.has(trackId) || removeMembers?.has(trackId)) {
          membershipsChanged = true;
          continue;
        }
        const filtered = membership.claimedBy.filter((id) => !selectedSet.has(id));
        if (!sameOrderedIds(filtered, membership.claimedBy)) {
          membershipsChanged = true;
          nextMemberships = nextMemberships === prov.memberships ? { ...prov.memberships } : nextMemberships;
          nextMemberships[trackId] = { ...membership, claimedBy: filtered };
        }
      }
      if (membershipsChanged) {
        if (nextMemberships === prov.memberships) nextMemberships = { ...prov.memberships };
        for (const trackId of Object.keys(nextMemberships)) {
          if (removedTrackSet.has(trackId) || removeMembers?.has(trackId)) delete nextMemberships[trackId];
        }
        changed = true;
      }
      const finalPlaylist = nextPlaylistById.get(playlistId);
      const membershipsActuallyRemoved = Boolean(removeMembers && removeMembers.size > 0);
      if (changed || membershipsChanged) {
        editor.touchPlaylist(playlistId);
        editor.next.provenance.playlists[playlistId] = {
          ...prov,
          claimedBy: nextClaims,
          memberships: nextMemberships,
          snapshot:
            membershipsActuallyRemoved && finalPlaylist ? playlistSnapshot(finalPlaylist) : prov.snapshot,
          updatedAt: now
        };
      }
    }

    for (const [trackId, prov] of Object.entries(editor.next.provenance.tracks)) {
      if (removedTrackSet.has(trackId)) {
        editor.touchTrack(trackId);
        delete editor.next.provenance.tracks[trackId];
        continue;
      }
      if (!prov.claimedBy.some((id) => selectedSet.has(id))) continue;
      editor.touchTrack(trackId);
      editor.next.provenance.tracks[trackId] = {
        ...prov,
        claimedBy: prov.claimedBy.filter((id) => !selectedSet.has(id))
      };
    }

    for (const [trackId, prov] of Object.entries(editor.next.provenance.likes)) {
      if (removedLikeSet.has(trackId)) {
        editor.touchLike(trackId);
        delete editor.next.provenance.likes[trackId];
        continue;
      }
      if (!prov.claimedBy.some((id) => selectedSet.has(id))) continue;
      editor.touchLike(trackId);
      editor.next.provenance.likes[trackId] = {
        ...prov,
        claimedBy: prov.claimedBy.filter((id) => !selectedSet.has(id))
      };
    }

    const nextBatches = editor.next.batches;
    const nextImports = this.computeImportsAfterRemoval(comp.selectedBatches, nextBatches);
    const counts = {
      playlistsRemoved: comp.core.totals.playlists.removed,
      tracksRemoved: comp.core.totals.tracks.removed,
      likesRemoved: comp.core.totals.likes.removed,
      membershipsRemoved: removedMemberships.length,
      playlistsKept: comp.core.totals.playlists.kept,
      tracksKept: comp.core.totals.tracks.kept,
      likesKept: comp.core.totals.likes.kept,
      ...(comp.mode === 'legacy-cleanup' && comp.core.ambiguous
        ? {
            ambiguousTracksRemoved: ambiguousSelected,
            ambiguousTracksKept: ambiguousTotal - ambiguousSelected
          }
        : {})
    };
    const backup: RemovalBackupPayload = {
      version: 1,
      kind: IMPORT_BACKUP_KIND,
      backupId,
      groupId,
      operation: comp.mode === 'legacy-cleanup' ? 'legacy-cleanup' : 'removal',
      createdAt: now,
      batchIds: selectedBatchIds,
      exportLabels: comp.core.exportLabels.slice(),
      trackOrderBefore: Object.keys(library.tracks),
      removedTracks: comp.removedTrackItems.map((entry) => ({ ...entry })),
      playlistOrderBefore: playlistsData.playlists.map((playlist) => playlist.id),
      removedPlaylists: comp.removedPlaylistItems.map((entry) => ({ id: entry.playlist.id, index: entry.index, playlist: entry.playlist })),
      removedMemberships,
      affectedPlaylistTrackIdsBefore,
      affectedPlaylistUpdatedAtBefore,
      likedOrderBefore: playlistsData.likedTrackIds.slice(),
      likedUpdatedAtBefore: playlistsData.likedUpdatedAt,
      removedLikes: comp.removedLikeItems.map((entry) => ({ ...entry })),
      importsBefore: cloneJson(imports),
      historyUndo: editor.undo
    };
    return {
      backup,
      nextLibrary: comp.nextLibrary,
      nextPlaylists,
      nextImports,
      nextHistory: editor.next,
      counts
    };
  }

  async applyRemoval(rawBatchIds: unknown, planHash: string): Promise<ImportRemovalResult> {
    return await this.runExclusive(async () => {
      await this.recoverPendingTransactionInternal();
      const comp = this.createBatchRemovalComputation(rawBatchIds);
      const expectedPlanHash = this.planHashForRemoval(comp.mode, comp.core, comp.hashes);
      if (typeof planHash !== 'string' || planHash !== expectedPlanHash) {
        throw new ImportManagementError(STALE_PREVIEW_MESSAGE);
      }
      const now = this.now();
      const suffix = this.idFactory ? this.idFactory() : crypto.randomUUID().replace(/-/g, '').slice(0, 8);
      const groupId = `grp_${now.toString(36)}_${suffix}`;
      const backupId = `${groupId}-${now}`;
      const forward = this.buildRemovalForward(comp, now, groupId, backupId);
      const preState = this.storeHashesFromPlan(comp.hashes);
      const backupFile = await this.writeBackupFile(forward.backup);
      const journalBase: Omit<TransactionJournal, 'version' | 'status'> = {
        operation: 'removal',
        operationId: `tx_${now.toString(36)}_${suffix}`,
        groupId,
        batchIds: comp.selectedBatches.map((batch) => batch.id),
        backupId,
        backupSha256: backupFile.sha256,
        createdAt: now,
        preState
      };
      const rollback = async (): Promise<void> => {
        const journal = await this.loadJournalFromDisk();
        if (journal) await this.rollbackPreparedJournal(journal);
      };
      await this.executePreparedTransaction(
        journalBase,
        {
          library: forward.nextLibrary,
          playlists: forward.nextPlaylists,
          imports: forward.nextImports,
          history: forward.nextHistory
        },
        rollback
      );
      const state = this.getState();
      return {
        mode: 'batch-removal',
        groupId,
        backupId,
        batchIds: comp.selectedBatches.map((batch) => batch.id),
        counts: forward.counts,
        batches: state.batches,
        lastImportAt: state.lastImportAt,
        historyTruncated: state.historyTruncated
      };
    });
  }

  private async parseLegacyExport(
    batch: ImportBatch,
    rawPaths: unknown
  ): Promise<{
    labels: string[];
    backups: ParsedBackup[];
    expectedTracks: Record<string, Track>;
    expectedPlaylists: Playlist[];
    expectedLiked: string[];
    digest: string;
  }> {
    if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > 32) {
      throw new ImportManagementError('Choose up to 32 original Spotify export files or folders.');
    }
    const labels: string[] = [];
    const backups: ParsedBackup[] = [];
    for (const raw of rawPaths) {
      if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) {
        throw new ImportManagementError('Invalid Spotify export path.');
      }
      const { label, inputs } = await readImportSource(raw);
      labels.push(label);
      const parsed = parseSpotifyBackupFiles(inputs).filter((backup) => backup.kind === batch.kind);
      if (parsed.length === 0) {
        throw new ImportManagementError(`No ${batch.backupName} data was found in “${label}”.`);
      }
      backups.push(...parsed);
    }
    const simulated = applyImportedBackups(emptyLibrary(), emptyPlaylists(), backups, 0);
    return {
      labels,
      backups,
      expectedTracks: simulated.library.tracks,
      expectedPlaylists: simulated.playlists.playlists,
      expectedLiked: simulated.playlists.likedTrackIds,
      digest: canonicalHash(backups)
    };
  }

  private async createLegacyCleanupComputation(
    rawBatchId: unknown,
    rawExportPaths: unknown,
    rawOptions?: unknown
  ): Promise<{ comp: RemovalComputation; planHash: string }> {
    if (typeof rawBatchId !== 'string' || rawBatchId.length === 0) {
      throw new ImportManagementError('Choose a legacy import to clean up.');
    }
    const options = normalizeLegacyPreviewOptions(rawOptions);
    const includeAmbiguousTracks = options.includeAmbiguousTracks;
    const history = this.deps.historyStore.get();
    const batch = history.batches.find((item) => item.id === rawBatchId);
    if (!batch) throw new ImportManagementError('That legacy import no longer exists.');
    if (!isManagedImportKind(batch.kind)) {
      throw new ImportManagementError(
        'Only Spotify Account Data, Extended Streaming History and Spotify Web API imports can be removed here.'
      );
    }
    if (batch.provenanceVersion !== null) {
      throw new ImportManagementError('This import has item-level history and can be removed from import history directly.');
    }
    if (batch.status !== 'active') {
      throw new ImportManagementError('This legacy import was already removed or cleaned up.');
    }
    const library = this.deps.libraryService.getLibrary();
    const playlistsData = this.deps.playlistService.get();
    const imports = this.deps.importStore.get();
    const historyState = this.deps.getHistoryState();
    const playback = this.deps.getPlaybackState();
    const hashes = this.planHashes();
    const parsed = await this.parseLegacyExport(batch, rawExportPaths);
    const expectedPlaylistById = new Map(parsed.expectedPlaylists.map((playlist) => [playlist.id, playlist]));
    const expectedLiked = parsed.expectedLiked;
    const expectedLikedSet = new Set(expectedLiked);

    // The summary timestamp may come from a later repeated import. Establish the
    // initial import epoch from objects that were created by the legacy import.
    const timestampCounts = new Map<number, number>();
    const addTimestamp = (value: number): void => {
      if (!Number.isFinite(value) || value <= 0 || value > batch.importedAt) return;
      timestampCounts.set(value, (timestampCounts.get(value) ?? 0) + 1);
    };
    const currentPlaylistById = new Map(playlistsData.playlists.map((playlist) => [playlist.id, playlist]));
    for (const expected of parsed.expectedPlaylists) {
      const current = currentPlaylistById.get(expected.id);
      if (current) addTimestamp(current.createdAt);
    }
    for (const id of Object.keys(parsed.expectedTracks)) {
      const current = library.tracks[id];
      if (current) addTimestamp(current.addedAt);
    }
    let initialTimestamp: number | null = null;
    let bestTimestampCount = 0;
    for (const [timestamp, count] of timestampCounts) {
      if (
        count > bestTimestampCount ||
        (count === bestTimestampCount && (initialTimestamp === null || timestamp < initialTimestamp))
      ) {
        initialTimestamp = timestamp;
        bestTimestampCount = count;
      }
    }
    if (bestTimestampCount === 0) initialTimestamp = null;

    const knownImportTimestamps = new Set<number>();
    if (initialTimestamp !== null) knownImportTimestamps.add(initialTimestamp);
    if (batch.importedAt > 0) knownImportTimestamps.add(batch.importedAt);
    for (const item of history.batches) {
      if (
        item.provenanceVersion === null &&
        item.kind === batch.kind &&
        item.backupName === batch.backupName &&
        item.sourceLabel === batch.sourceLabel &&
        item.importedAt > 0
      ) {
        knownImportTimestamps.add(item.importedAt);
      }
    }
    for (const report of imports.backups) {
      if (report.kind === batch.kind && report.backupName === batch.backupName && report.sourceLabel === batch.sourceLabel) {
        knownImportTimestamps.add(report.importedAt);
      }
    }

    const otherActiveTrackedIds = new Set(
      history.batches
        .filter((item) => item.id !== batch.id && item.status === 'active' && item.provenanceVersion !== null)
        .map((item) => item.id)
    );
    const claimedByOtherActiveImport = (kind: 'tracks' | 'playlists' | 'likes', id: string): boolean => {
      const prov =
        kind === 'tracks'
          ? history.provenance.tracks[id]
          : kind === 'playlists'
            ? history.provenance.playlists[id]
            : history.provenance.likes[id];
      if (!prov) return false;
      if ('createdBy' in prov && prov.createdBy && otherActiveTrackedIds.has(prov.createdBy)) return true;
      return prov.claimedBy.some((batchId) => otherActiveTrackedIds.has(batchId));
    };
    const nativeSharedTracks = new Set(history.nativeShared?.tracks ?? []);
    const nativeSharedPlaylists = new Set(history.nativeShared?.playlists ?? []);
    const nativeSharedLikes = new Set(history.nativeShared?.likes ?? []);

    const playlistRemove: ImportPlaylistPreviewItem[] = [];
    const playlistKeep: ImportPlaylistPreviewItem[] = [];
    const removedPlaylistItems: Array<{ playlist: Playlist; index: number }> = [];
    const seenPlaylistIds = new Set<string>();
    for (let index = 0; index < playlistsData.playlists.length; index += 1) {
      const playlist = playlistsData.playlists[index];
      const expected = expectedPlaylistById.get(playlist.id);
      if (!expected) continue;
      seenPlaylistIds.add(playlist.id);
      const reasons: ImportProtectionReason[] = [];
      if (playlist.name !== expected.name || playlist.description !== expected.description) reasons.push('modified');
      if (!sameOrderedIds(playlist.trackIds, expected.trackIds)) reasons.push('modified');
      if (playlist.pinned) reasons.push('pinned');
      if (playlist.system) reasons.push('system-playlist');
      if (initialTimestamp === null || playlist.createdAt !== initialTimestamp) reasons.push('provenance-mismatch');
      if (playlist.updatedAt !== playlist.createdAt) reasons.push('edited-after-import');
      if (claimedByOtherActiveImport('playlists', playlist.id) || nativeSharedPlaylists.has(playlist.id)) {
        reasons.push('shared-with-another-import');
      }
      const unique = uniqueReasons(reasons);
      if (unique.length === 0) {
        removedPlaylistItems.push({ playlist, index });
        playlistRemove.push({
          id: playlist.id,
          name: playlist.name,
          trackCount: playlist.trackIds.length,
          reasons: ['verified']
        });
      } else {
        playlistKeep.push({
          id: playlist.id,
          name: playlist.name,
          trackCount: playlist.trackIds.length,
          reasons: unique
        });
      }
    }
    for (const expected of parsed.expectedPlaylists) {
      if (seenPlaylistIds.has(expected.id)) continue;
      playlistKeep.push({
        id: expected.id,
        name: expected.name,
        trackCount: expected.trackIds.length,
        reasons: ['not-found']
      });
    }
    const removedPlaylistIds = new Set(removedPlaylistItems.map((entry) => entry.playlist.id));
    const retainedPlaylistRefs = new Map<string, { manual: boolean }>();
    for (const playlist of playlistsData.playlists) {
      if (removedPlaylistIds.has(playlist.id)) continue;
      const manual =
        !playlist.system &&
        !expectedPlaylistById.has(playlist.id) &&
        !history.provenance.playlists[playlist.id]?.createdBy;
      for (const trackId of new Set(playlist.trackIds)) {
        const entry = retainedPlaylistRefs.get(trackId) ?? { manual: false };
        if (manual) entry.manual = true;
        retainedPlaylistRefs.set(trackId, entry);
      }
    }

    const downloadedIds = new Set(historyState.downloadedTrackIds);
    const recentTrackIds = new Set(historyState.recentTrackIds);
    const playedTrackIds = new Set([
      ...Object.keys(historyState.playCounts),
      ...Object.keys(historyState.lastPlayedAt)
    ]);
    const queueTrackIds = new Set((playback?.queue ?? []).map((entry) => entry.trackId));
    const libraryEntries = Object.entries(library.tracks).map(([id, track], index) => ({ id, track, index }));
    const entryById = new Map(libraryEntries.map((entry) => [entry.id, entry]));

    const verifiedTrackIds = new Set<string>();
    const ambiguousCandidates = new Map<
      string,
      { track: Track; expected: Track; evidence: ImportAmbiguousEvidence[] }
    >();
    const protectedTrackMap = new Map<
      string,
      { track: Track | null; expected: Track | null; reasons: ImportProtectionReason[] }
    >();

    for (const id of Object.keys(parsed.expectedTracks)) {
      const expected = parsed.expectedTracks[id];
      const entry = entryById.get(id);
      if (!entry) {
        protectedTrackMap.set(id, { track: null, expected, reasons: ['not-found'] });
        continue;
      }
      const { track } = entry;
      const baseReasons: ImportProtectionReason[] = [];
      if (track.path || track.cloud || track.downloadUrl) baseReasons.push('local-or-downloaded-file');
      if (track.source !== 'spotify') baseReasons.push('non-spotify-source');
      if (downloadedIds.has(id)) baseReasons.push('downloaded');
      if (recentTrackIds.has(id) || playedTrackIds.has(id)) baseReasons.push('in-playback-history');
      if (queueTrackIds.has(id)) baseReasons.push('in-queue');
      const ref = retainedPlaylistRefs.get(id);
      if (ref) baseReasons.push(ref.manual ? 'used-in-manual-playlist' : 'used-in-playlist');
      if (claimedByOtherActiveImport('tracks', id) || nativeSharedTracks.has(id)) {
        baseReasons.push('shared-with-another-import');
      }
      if (initialTimestamp === null) baseReasons.push('missing-provenance');
      else if (track.addedAt !== initialTimestamp) baseReasons.push('provenance-mismatch');
      if (baseReasons.length > 0) {
        protectedTrackMap.set(id, { track, expected, reasons: uniqueReasons(baseReasons) });
        continue;
      }

      if (expected.spotifyUri || expected.spotifyId) {
        if (
          (track.spotifyUri ?? null) !== (expected.spotifyUri ?? null) ||
          (track.spotifyId ?? null) !== (expected.spotifyId ?? null)
        ) {
          protectedTrackMap.set(id, { track, expected, reasons: ['modified'] });
        } else {
          verifiedTrackIds.add(id);
        }
        continue;
      }

      const candidateReasons: ImportProtectionReason[] = [];
      if (track.spotifyUri || track.spotifyId) candidateReasons.push('modified');
      if (track.format !== expected.format) candidateReasons.push('modified');
      if (initialTimestamp === null || track.updatedAt !== initialTimestamp) {
        if (initialTimestamp === null || !knownImportTimestamps.has(track.updatedAt)) {
          candidateReasons.push('edited-after-import');
        }
      }
      if (!legacyAmbiguousMetadataMatches(track, expected)) candidateReasons.push('edited-after-import');
      const unique = uniqueReasons(candidateReasons);
      if (unique.length > 0) {
        protectedTrackMap.set(id, { track, expected, reasons: unique });
        continue;
      }
      const evidence: ImportAmbiguousEvidence[] = [
        'spotify-source',
        'metadata-only',
        'no-spotify-uri',
        'deterministic-export-id',
        'export-metadata',
        'initial-import-timestamp'
      ];
      if (track.updatedAt !== initialTimestamp) evidence.push('recorded-reimport-timestamp');
      ambiguousCandidates.set(id, { track, expected, evidence });
    }

    const likedSnapshotExact =
      initialTimestamp !== null &&
      playlistsData.likedUpdatedAt === initialTimestamp &&
      sameOrderedIds(playlistsData.likedTrackIds, expectedLiked);
    const likeRemove: ImportLikePreviewItem[] = [];
    const likeKeep: ImportLikePreviewItem[] = [];
    const removedLikeItems: Array<{ trackId: string; index: number }> = [];
    const removedLikeIds = new Set<string>();
    for (let index = 0; index < playlistsData.likedTrackIds.length; index += 1) {
      const id = playlistsData.likedTrackIds[index];
      const track = library.tracks[id];
      const reasons: ImportProtectionReason[] = [];
      if (claimedByOtherActiveImport('likes', id) || nativeSharedLikes.has(id)) {
        reasons.push('shared-with-another-import');
      }
      if (likedSnapshotExact && expectedLikedSet.has(id)) {
        if (verifiedTrackIds.has(id) && reasons.length === 0) {
          removedLikeIds.add(id);
          removedLikeItems.push({ trackId: id, index });
          likeRemove.push({
            id,
            title: track?.title ?? id,
            artist: track?.artist ?? '',
            album: track?.album ?? '',
            reasons: ['verified']
          });
          continue;
        }
        if (ambiguousCandidates.has(id)) {
          reasons.push('ambiguous-ownership');
        } else if (protectedTrackMap.has(id)) {
          const protectedEntry = protectedTrackMap.get(id)!;
          reasons.push(...protectedEntry.reasons);
          if (protectedEntry.track === null) reasons.push('not-found');
        } else if (!track) {
          reasons.push('not-found');
        } else if (!verifiedTrackIds.has(id)) {
          reasons.push('ambiguous-ownership');
        }
      } else if (!expectedLikedSet.has(id)) {
        reasons.push('not-in-export');
      } else {
        reasons.push('ambiguous-ownership');
      }
      const unique = uniqueReasons(reasons);
      likeKeep.push({
        id,
        title: track?.title ?? id,
        artist: track?.artist ?? '',
        album: track?.album ?? '',
        reasons: unique.length > 0 ? unique : ['ambiguous-ownership']
      });
    }

    const finalLikedSet = new Set(playlistsData.likedTrackIds.filter((id) => !removedLikeIds.has(id)));
    for (const id of [...verifiedTrackIds]) {
      if (!finalLikedSet.has(id)) continue;
      verifiedTrackIds.delete(id);
      const entry = entryById.get(id);
      if (!entry) continue;
      const existing = protectedTrackMap.get(id);
      if (existing) existing.reasons = uniqueReasons([...existing.reasons, 'in-liked-songs']);
      else protectedTrackMap.set(id, { track: entry.track, expected: parsed.expectedTracks[id], reasons: ['in-liked-songs'] });
    }
    for (const id of [...ambiguousCandidates.keys()]) {
      if (!finalLikedSet.has(id)) continue;
      const candidate = ambiguousCandidates.get(id)!;
      ambiguousCandidates.delete(id);
      const existing = protectedTrackMap.get(id);
      if (existing) existing.reasons = uniqueReasons([...existing.reasons, 'in-liked-songs']);
      else protectedTrackMap.set(id, { track: candidate.track, expected: candidate.expected, reasons: ['in-liked-songs'] });
    }
    for (const [id, entry] of protectedTrackMap) {
      if (finalLikedSet.has(id) && !entry.reasons.includes('in-liked-songs')) {
        entry.reasons = uniqueReasons([...entry.reasons, 'in-liked-songs']);
      }
    }

    const trackRemove: ImportTrackPreviewItem[] = [];
    const trackKeep: ImportTrackPreviewItem[] = [];
    const removedTrackItems: Array<{ id: string; index: number; track: Track }> = [];
    for (const id of verifiedTrackIds) {
      const entry = entryById.get(id);
      if (!entry) continue;
      trackRemove.push({
        id,
        title: entry.track.title,
        artist: entry.track.artist,
        album: entry.track.album,
        reasons: ['verified']
      });
      removedTrackItems.push({ id, index: entry.index, track: entry.track });
    }
    const ambiguousItems: ImportTrackPreviewItem[] = [];
    for (const [id, candidate] of ambiguousCandidates) {
      const evidence = candidate.evidence.includes('protected-reference-clear')
        ? candidate.evidence.slice()
        : [...candidate.evidence, 'protected-reference-clear' as const];
      const item: ImportTrackPreviewItem = {
        id,
        title: candidate.track.title,
        artist: candidate.track.artist,
        album: candidate.track.album,
        reasons: ['ambiguous-ownership'],
        ambiguous: true,
        evidence
      };
      ambiguousItems.push(item);
      if (includeAmbiguousTracks) {
        trackRemove.push({ ...item, evidence: evidence.slice() });
        const entry = entryById.get(id);
        if (entry) removedTrackItems.push({ id, index: entry.index, track: entry.track });
      }
    }
    removedTrackItems.sort((a, b) => a.index - b.index);
    for (const [id, entry] of protectedTrackMap) {
      const unique = uniqueReasons(entry.reasons);
      trackKeep.push({
        id,
        title: entry.track?.title ?? entry.expected?.title ?? id,
        artist: entry.track?.artist ?? entry.expected?.artist ?? '',
        album: entry.track?.album ?? entry.expected?.album ?? '',
        reasons: unique.length > 0 ? unique : ['ambiguous-ownership']
      });
    }

    const removedTrackIds = new Set(removedTrackItems.map((entry) => entry.id));
    const nextLibrary = buildLibraryAfterTrackRemoval(library, removedTrackIds);

    const totals = buildRemovalTotals(
      playlistRemove.length,
      playlistKeep.length,
      trackRemove.length,
      trackKeep.length,
      likeRemove.length,
      likeKeep.length,
      [
        ...playlistKeep.map((item) => item.reasons),
        ...trackKeep.map((item) => item.reasons),
        ...likeKeep.map((item) => item.reasons)
      ]
    );
    totals.tracks = {
      scope: Object.keys(parsed.expectedTracks).length,
      removed: trackRemove.length,
      kept: trackKeep.length,
      ambiguous: ambiguousItems.length,
      ambiguousSelected: includeAmbiguousTracks ? ambiguousItems.length : 0
    };
    const core: Omit<ImportRemovalPreview, 'planHash'> = {
      mode: 'legacy-cleanup',
      batchIds: [batch.id],
      batches: [batchView(batch)],
      exportLabels: parsed.labels,
      playlists: { remove: playlistRemove, keep: playlistKeep },
      tracks: { remove: trackRemove, keep: trackKeep },
      likes: { remove: likeRemove, keep: likeKeep },
      totals,
      options: { includeAmbiguousTracks },
      ambiguous: {
        tracks: ambiguousItems,
        total: ambiguousItems.length,
        selectedCount: includeAmbiguousTracks ? ambiguousItems.length : 0
      }
    };
    const comp: RemovalComputation = {
      mode: 'legacy-cleanup',
      core,
      hashes,
      selectedBatches: [batch],
      removedPlaylistItems,
      membershipRemovals: new Map(),
      removedTrackItems,
      removedLikeItems,
      nextLibrary,
      historySnapshot: history
    };
    return {
      comp,
      planHash: this.planHashForRemoval('legacy-cleanup', core, hashes, parsed.digest)
    };
  }

  async previewLegacyCleanup(
    rawBatchId: unknown,
    rawExportPaths: unknown,
    rawOptions?: unknown
  ): Promise<ImportRemovalPreview> {
    const { comp, planHash } = await this.createLegacyCleanupComputation(rawBatchId, rawExportPaths, rawOptions);
    return { ...comp.core, planHash };
  }

  async applyLegacyCleanup(
    rawBatchId: unknown,
    rawExportPaths: unknown,
    planHash: string,
    rawOptions?: unknown
  ): Promise<ImportRemovalResult> {
    return await this.runExclusive(async () => {
      await this.recoverPendingTransactionInternal();
      const options = normalizeLegacyApplyOptions(rawOptions);
      const { comp, planHash: expectedPlanHash } = await this.createLegacyCleanupComputation(
        rawBatchId,
        rawExportPaths,
        options
      );
      if (typeof planHash !== 'string' || planHash !== expectedPlanHash) {
        throw new ImportManagementError(STALE_PREVIEW_MESSAGE);
      }
      if (
        comp.removedPlaylistItems.length === 0 &&
        comp.removedTrackItems.length === 0 &&
        comp.removedLikeItems.length === 0
      ) {
        throw new ImportManagementError('No verified legacy items were found to remove.');
      }
      const now = this.now();
      const suffix = this.idFactory ? this.idFactory() : crypto.randomUUID().replace(/-/g, '').slice(0, 8);
      const groupId = `grp_${now.toString(36)}_${suffix}`;
      const backupId = `${groupId}-${now}`;
      const forward = this.buildRemovalForward(comp, now, groupId, backupId);
      const preState = this.storeHashesFromPlan(comp.hashes);
      const backupFile = await this.writeBackupFile(forward.backup);
      const journalBase: Omit<TransactionJournal, 'version' | 'status'> = {
        operation: 'legacy-cleanup',
        operationId: `tx_${now.toString(36)}_${suffix}`,
        groupId,
        batchIds: comp.selectedBatches.map((batch) => batch.id),
        backupId,
        backupSha256: backupFile.sha256,
        createdAt: now,
        preState
      };
      const rollback = async (): Promise<void> => {
        const journal = await this.loadJournalFromDisk();
        if (journal) await this.rollbackPreparedJournal(journal);
      };
      await this.executePreparedTransaction(
        journalBase,
        {
          library: forward.nextLibrary,
          playlists: forward.nextPlaylists,
          imports: forward.nextImports,
          history: forward.nextHistory
        },
        rollback
      );
      const state = this.getState();
      return {
        mode: 'legacy-cleanup',
        groupId,
        backupId,
        batchIds: comp.selectedBatches.map((batch) => batch.id),
        counts: forward.counts,
        batches: state.batches,
        lastImportAt: state.lastImportAt,
        historyTruncated: state.historyTruncated
      };
    });
  }

  private buildRestoreComputation(
    backupId: string,
    backup: RemovalBackupPayload,
    backupFileSha256: string,
    backupPath: string
  ): RestoreComputation {
    const history = this.deps.historyStore.get();
    const library = this.deps.libraryService.getLibrary();
    const playlistsData = this.deps.playlistService.get();
    const imports = this.deps.importStore.get();
    const hashes = this.planHashes();
    const batchById = new Map(history.batches.map((batch) => [batch.id, batch]));
    const restoreBatches: ImportBatch[] = [];
    for (const id of backup.batchIds) {
      const batch = batchById.get(id);
      if (!batch) throw new ImportManagementError('One or more batches in this removal backup no longer exist.');
      restoreBatches.push(batch);
    }
    const currentTracks = library.tracks;
    const removedTrackById = new Map(backup.removedTracks.map((entry) => [entry.id, entry]));
    const tracksToAdd = backup.removedTracks.filter((entry) => !currentTracks[entry.id]);
    const trackIdsAfter = new Set(Object.keys(currentTracks));
    for (const entry of tracksToAdd) trackIdsAfter.add(entry.id);
    const nextTracks: Record<string, Track> = {};
    const trackOrderToUse = backup.trackOrderBefore.length > 0 ? backup.trackOrderBefore : Object.keys(currentTracks);
    const seenTrackIds = new Set<string>();
    for (const id of trackOrderToUse) {
      const track = currentTracks[id] ?? removedTrackById.get(id)?.track;
      if (track && trackIdsAfter.has(id) && !seenTrackIds.has(id)) {
        nextTracks[id] = track;
        seenTrackIds.add(id);
      }
    }
    for (const [id, track] of Object.entries(currentTracks)) {
      if (!seenTrackIds.has(id)) {
        nextTracks[id] = track;
        seenTrackIds.add(id);
      }
    }
    const nextLibrary: LibraryData =
      tracksToAdd.length > 0 ? { ...library, tracks: nextTracks } : library;

    const currentPlaylistById = new Map(playlistsData.playlists.map((playlist) => [playlist.id, playlist]));
    const removedPlaylistById = new Map(backup.removedPlaylists.map((entry) => [entry.id, entry]));
    const playlistsToAdd = backup.removedPlaylists.filter((entry) => !currentPlaylistById.has(entry.playlist.id));
    const playlistOrderAfter = new Set(playlistsData.playlists.map((playlist) => playlist.id));
    for (const entry of playlistsToAdd) playlistOrderAfter.add(entry.playlist.id);
    const nextPlaylistById = new Map(playlistsData.playlists.map((playlist) => [playlist.id, playlist]));
    for (const entry of playlistsToAdd) nextPlaylistById.set(entry.playlist.id, entry.playlist);

    const affectedPlaylistTrackIdsBefore: Record<string, string[]> = {};
    const affectedPlaylistUpdatedAtBefore: Record<string, number> = {};
    const addedMemberships: Array<{ playlistId: string; trackId: string; index: number }> = [];
    const membershipAdditionsByPlaylist = new Map<string, Array<{ trackId: string; index: number }>>();
    for (const entry of backup.removedMemberships) {
      const playlist = nextPlaylistById.get(entry.playlistId);
      if (!playlist) continue;
      if (!trackIdsAfter.has(entry.trackId)) continue;
      if (playlist.trackIds.includes(entry.trackId)) continue;
      const list = membershipAdditionsByPlaylist.get(entry.playlistId) ?? [];
      list.push({ trackId: entry.trackId, index: entry.index });
      membershipAdditionsByPlaylist.set(entry.playlistId, list);
    }
    for (const [playlistId, additions] of membershipAdditionsByPlaylist) {
      const playlist = nextPlaylistById.get(playlistId);
      if (!playlist) continue;
      const originalOrder = backup.affectedPlaylistTrackIdsBefore[playlistId] ?? playlist.trackIds;
      additions.sort((a, b) => a.index - b.index);
      const newTrackIds = insertIdsByOriginalOrder(
        playlist.trackIds,
        additions.map((entry) => entry.trackId),
        originalOrder
      );
      if (!sameOrderedIds(newTrackIds, playlist.trackIds)) {
        affectedPlaylistTrackIdsBefore[playlistId] = playlist.trackIds.slice();
        affectedPlaylistUpdatedAtBefore[playlistId] = playlist.updatedAt;
        nextPlaylistById.set(playlistId, { ...playlist, trackIds: newTrackIds, updatedAt: this.now() });
        for (const entry of additions) {
          addedMemberships.push({ playlistId, trackId: entry.trackId, index: entry.index });
        }
      }
    }
    const nextPlaylistList: Playlist[] = [];
    const originalPlaylistOrder = backup.playlistOrderBefore.length > 0
      ? backup.playlistOrderBefore
      : playlistsData.playlists.map((playlist) => playlist.id);
    const missingPlaylistIds = playlistsToAdd.map((entry) => entry.playlist.id);
    const orderedPlaylistIds = insertIdsByOriginalOrder(
      playlistsData.playlists.map((playlist) => playlist.id).filter((id) => !missingPlaylistIds.includes(id)),
      missingPlaylistIds,
      originalPlaylistOrder
    );
    for (const id of orderedPlaylistIds) {
      const playlist = nextPlaylistById.get(id);
      if (playlist && playlistOrderAfter.has(id)) nextPlaylistList.push(playlist);
    }
    for (const entry of playlistsToAdd) {
      if (!nextPlaylistList.some((playlist) => playlist.id === entry.playlist.id)) {
        nextPlaylistList.push(entry.playlist);
      }
    }
    const playlistsChanged = playlistsToAdd.length > 0 || Object.keys(affectedPlaylistTrackIdsBefore).length > 0;

    const currentLikedSet = new Set(playlistsData.likedTrackIds);
    const likesToAdd = backup.removedLikes
      .filter((entry) => trackIdsAfter.has(entry.trackId) && !currentLikedSet.has(entry.trackId))
      .sort((a, b) => a.index - b.index);
    const nextLiked = likesToAdd.length > 0
      ? insertIdsByOriginalOrder(
          playlistsData.likedTrackIds,
          likesToAdd.map((entry) => entry.trackId),
          backup.likedOrderBefore
        )
      : playlistsData.likedTrackIds.slice();
    const nextPlaylists: PlaylistsData =
      playlistsChanged || likesToAdd.length > 0
        ? {
            ...playlistsData,
            playlists: nextPlaylistList,
            likedTrackIds: nextLiked,
            likedUpdatedAt:
              likesToAdd.length > 0
                ? playlistsData.likedTrackIds.length === 0
                  ? backup.likedUpdatedAtBefore
                  : this.now()
                : playlistsData.likedUpdatedAt
          }
        : playlistsData;

    const editor = createHistoryEditor(history);
    const activeBatchIdsAfter = new Set(
      history.batches
        .map((batch) => (backup.batchIds.includes(batch.id) ? { ...batch, status: 'active' as const } : batch))
        .filter((batch) => batch.status === 'active')
        .map((batch) => batch.id)
    );
    for (const batch of restoreBatches) {
      editor.touchBatch(batch.id);
      const target = editor.next.batches.find((item) => item.id === batch.id);
      if (!target) continue;
      target.status = 'active';
      target.removedAt = null;
      target.removalGroupId = null;
      target.restoreBackupId = null;
      target.restoredAt = this.now();
    }

    const mergeTrackProv = (id: string, previous: TrackProvenance): void => {
      if (!nextLibrary.tracks[id]) return;
      editor.touchTrack(id);
      const current = editor.next.provenance.tracks[id];
      const previousClaims = previous.claimedBy.filter((batchId) => activeBatchIdsAfter.has(batchId));
      if (!current) {
        editor.next.provenance.tracks[id] = {
          createdBy: previous.createdBy,
          claimedBy: previousClaims
        };
      } else {
        const claims = current.claimedBy.slice();
        for (const batchId of previousClaims) addUnique(claims, batchId);
        editor.next.provenance.tracks[id] = {
          createdBy: current.createdBy ?? previous.createdBy,
          claimedBy: claims
        };
      }
    };
    for (const [trackId, previous] of Object.entries(backup.historyUndo.tracks)) {
      if (!previous) continue;
      mergeTrackProv(trackId, previous);
    }

    const mergePlaylistProv = (id: string, previous: PlaylistProvenance): void => {
      const targetPlaylist = nextPlaylistById.get(id);
      if (!targetPlaylist) return;
      editor.touchPlaylist(id);
      const current = editor.next.provenance.playlists[id];
      const previousClaims = previous.claimedBy.filter((batchId) => activeBatchIdsAfter.has(batchId));
      if (!current) {
        const memberships: Record<string, MembershipProvenance> = {};
        for (const [trackId, membership] of Object.entries(previous.memberships)) {
          if (!nextLibrary.tracks[trackId] || !targetPlaylist.trackIds.includes(trackId)) continue;
          memberships[trackId] = {
            addedBy: membership.addedBy,
            claimedBy: membership.claimedBy.filter((batchId) => activeBatchIdsAfter.has(batchId))
          };
        }
        editor.next.provenance.playlists[id] = {
          ...cloneJson(previous),
          claimedBy: previousClaims,
          memberships
        };
      } else {
        const claims = current.claimedBy.slice();
        for (const batchId of previousClaims) addUnique(claims, batchId);
        const memberships: Record<string, MembershipProvenance> = { ...current.memberships };
        for (const [trackId, membership] of Object.entries(previous.memberships)) {
          if (!nextLibrary.tracks[trackId] || !targetPlaylist.trackIds.includes(trackId)) continue;
          const existingMembership = memberships[trackId];
          if (!existingMembership) {
            memberships[trackId] = {
              addedBy: membership.addedBy,
              claimedBy: membership.claimedBy.filter((batchId) => activeBatchIdsAfter.has(batchId))
            };
          } else {
            const membershipClaims = existingMembership.claimedBy.slice();
            for (const batchId of membership.claimedBy) {
              if (activeBatchIdsAfter.has(batchId)) addUnique(membershipClaims, batchId);
            }
            memberships[trackId] = { addedBy: existingMembership.addedBy, claimedBy: membershipClaims };
          }
        }
        let manualEdited = current.manualEdited;
        let snapshot = current.snapshot;
        if (!manualEdited) {
          if (previous.snapshot && playlistMatchesSnapshot(targetPlaylist, previous.snapshot)) {
            snapshot = previous.snapshot;
          } else if (snapshot && playlistMatchesSnapshot(targetPlaylist, snapshot)) {
            // Keep the existing snapshot for an unchanged/re-imported playlist.
          } else if (!snapshot) {
            snapshot = playlistSnapshot(targetPlaylist);
          } else {
            manualEdited = true;
          }
        }
        editor.next.provenance.playlists[id] = {
          ...current,
          createdBy: current.createdBy ?? previous.createdBy,
          claimedBy: claims,
          memberships,
          manualEdited,
          snapshot,
          updatedAt: this.now()
        };
      }
    };
    for (const [playlistId, previous] of Object.entries(backup.historyUndo.playlists)) {
      if (previous) mergePlaylistProv(playlistId, previous);
    }
    for (const entry of backup.removedPlaylists) {
      const previous = backup.historyUndo.playlists[entry.playlist.id];
      if (previous && nextPlaylistById.has(entry.playlist.id)) {
        mergePlaylistProv(entry.playlist.id, previous);
      }
    }

    const mergeLikeProv = (id: string, previous: LikeProvenance): void => {
      if (!nextLiked.includes(id)) return;
      editor.touchLike(id);
      const current = editor.next.provenance.likes[id];
      const previousClaims = previous.claimedBy.filter((batchId) => activeBatchIdsAfter.has(batchId));
      if (!current) {
        editor.next.provenance.likes[id] = {
          addedBy: previous.addedBy,
          claimedBy: previousClaims,
          ...(previous.manual ? { manual: true } : {})
        };
      } else {
        const claims = current.claimedBy.slice();
        for (const batchId of previousClaims) addUnique(claims, batchId);
        editor.next.provenance.likes[id] = {
          addedBy: current.addedBy ?? previous.addedBy,
          claimedBy: claims,
          ...(current.manual || previous.manual ? { manual: true } : {})
        };
      }
    };
    for (const [trackId, previous] of Object.entries(backup.historyUndo.likes)) {
      if (previous) mergeLikeProv(trackId, previous);
    }

    const restoredReports = restoreBatches.map(reportFromBatch);
    const nextImports: ImportStatus = {
      version: 1,
      lastImportAt:
        imports.lastImportAt ??
        (restoredReports.length > 0 ? Math.max(...restoredReports.map((report) => report.importedAt)) : null),
      backups: mergeImportReports([...restoredReports, ...imports.backups])
    };

    const undo: RestoreUndo = {
      addedTrackIds: tracksToAdd.map((entry) => entry.id),
      trackOrderBefore: Object.keys(library.tracks),
      addedPlaylistIds: playlistsToAdd.map((entry) => entry.playlist.id),
      playlistOrderBefore: playlistsData.playlists.map((playlist) => playlist.id),
      affectedPlaylistTrackIdsBefore,
      affectedPlaylistUpdatedAtBefore,
      addedMemberships,
      addedLikeIds: likesToAdd.map((entry) => entry.trackId),
      likedOrderBefore: playlistsData.likedTrackIds.slice(),
      likedUpdatedAtBefore: playlistsData.likedUpdatedAt,
      importsBefore: cloneJson(imports),
      historyUndo: editor.undo
    };

    const core: Omit<ImportRestorePreview, 'planHash'> = {
      backupId,
      batches: restoreBatches.map(batchView),
      tracksToRestore: tracksToAdd.length,
      playlistsToRestore: playlistsToAdd.length,
      likesToRestore: likesToAdd.length,
      membershipsToRestore: addedMemberships.length,
      alreadyPresent: {
        tracks: backup.removedTracks.length - tracksToAdd.length,
        playlists: backup.removedPlaylists.length - playlistsToAdd.length,
        likes: backup.removedLikes.length - likesToAdd.length
      }
    };
    return {
      backup,
      backupId,
      backupFileSha256,
      backupPath,
      batches: restoreBatches,
      core,
      hashes,
      nextLibrary,
      nextPlaylists,
      nextImports,
      nextHistory: editor.next,
      undo
    };
  }

  private planHashForRestore(core: Omit<ImportRestorePreview, 'planHash'>, _hashes: PlanStateHashes): string {
    return canonicalHash({ core });
  }

  private async loadRestoreComputation(rawBackupId: unknown): Promise<RestoreComputation> {
    if (typeof rawBackupId !== 'string' || rawBackupId.length === 0) {
      throw new ImportManagementError('Invalid removal backup identifier.');
    }
    const backupFile = await this.readBackupFile(rawBackupId);
    return this.buildRestoreComputation(
      rawBackupId,
      backupFile.payload,
      backupFile.sha256,
      backupFile.path
    );
  }

  async previewRestore(rawBackupId: unknown): Promise<ImportRestorePreview> {
    const comp = await this.loadRestoreComputation(rawBackupId);
    return { ...comp.core, planHash: this.planHashForRestore(comp.core, comp.hashes) };
  }

  async applyRestore(rawBackupId: unknown, planHash: string): Promise<ImportRestoreResult> {
    return await this.runExclusive(async () => {
      await this.recoverPendingTransactionInternal();
      const comp = await this.loadRestoreComputation(rawBackupId);
      const expectedPlanHash = this.planHashForRestore(comp.core, comp.hashes);
      if (typeof planHash !== 'string' || planHash !== expectedPlanHash) {
        throw new ImportManagementError(STALE_PREVIEW_MESSAGE);
      }
      const now = this.now();
      const suffix = this.idFactory ? this.idFactory() : crypto.randomUUID().replace(/-/g, '').slice(0, 8);
      const preState = this.storeHashesFromPlan(comp.hashes);
      const journalBase: Omit<TransactionJournal, 'version' | 'status'> = {
        operation: 'restore',
        operationId: `tx_${now.toString(36)}_${suffix}`,
        groupId: comp.backup.groupId,
        batchIds: comp.batches.map((batch) => batch.id),
        backupId: comp.backupId,
        backupSha256: comp.backupFileSha256,
        createdAt: now,
        preState,
        restoreUndo: comp.undo
      };
      const rollback = async (): Promise<void> => {
        const journal = await this.loadJournalFromDisk();
        if (journal) await this.rollbackPreparedJournal(journal);
      };
      await this.executePreparedTransaction(
        journalBase,
        {
          library: comp.nextLibrary,
          playlists: comp.nextPlaylists,
          imports: comp.nextImports,
          history: comp.nextHistory
        },
        rollback
      );
      const state = this.getState();
      return {
        backupId: comp.backupId,
        batchIds: comp.batches.map((batch) => batch.id),
        tracksRestored: comp.core.tracksToRestore,
        playlistsRestored: comp.core.playlistsToRestore,
        likesRestored: comp.core.likesToRestore,
        membershipsRestored: comp.core.membershipsToRestore,
        alreadyPresent: comp.core.alreadyPresent,
        batches: state.batches,
        lastImportAt: state.lastImportAt,
        historyTruncated: state.historyTruncated
      };
    });
  }
}

function buildLibraryAfterTrackRemoval(library: LibraryData, removedTrackIds: Set<string>): LibraryData {
  if (removedTrackIds.size === 0) return library;
  const tracks: Record<string, Track> = {};
  for (const [id, track] of Object.entries(library.tracks)) {
    if (!removedTrackIds.has(id)) tracks[id] = track;
  }
  return { ...library, tracks };
}

export { emptyImportHistory, sanitizeImportHistory };
