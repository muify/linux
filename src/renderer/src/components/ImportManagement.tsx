import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type {
  ImportAmbiguousEvidence,
  ImportBatch,
  ImportLikePreviewItem,
  ImportPlaylistPreviewItem,
  ImportProtectionReason,
  ImportRemovalPreview,
  ImportRemovalResult,
  ImportRestorePreview,
  ImportRestoreResult,
  ImportTrackPreviewItem
} from '../../../shared/import-management';
import type { TranslationKey } from '../i18n';
import { useI18n } from '../i18n';
import { formatLocalDate, formatLocalRelative, formatNumber } from '../i18n/format';
import { useLibrary } from '../state/library';
import { useToast } from '../state/toast';
import { cleanErrorMessage } from '../utils';
import {
  AlertIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  FolderIcon,
  InfoIcon,
  MusicNoteIcon,
  RefreshIcon,
  ShieldIcon,
  TrashIcon
} from './Icons';
import { Modal } from './Modal';

type ImportStatusView = 'active' | 'removed' | 'restored' | 'legacy';

type ImportModalState =
  | { kind: 'details'; batchId: string }
  | { kind: 'removal-preview'; batchIds: string[]; preview: ImportRemovalPreview }
  | { kind: 'legacy'; batchId: string; paths?: string[]; preview?: ImportRemovalPreview }
  | { kind: 'restore-preview'; backupId: string; preview: ImportRestorePreview };

type BannerState =
  | { kind: 'removed'; result: ImportRemovalResult }
  | { kind: 'legacy'; result: ImportRemovalResult }
  | { kind: 'restored'; result: ImportRestoreResult };

const REASON_KEYS: Record<ImportProtectionReason, TranslationKey> = {
  unmodified: 'imports.reason.unmodified',
  verified: 'imports.reason.verified',
  modified: 'imports.reason.modified',
  'edited-after-import': 'imports.reason.edited-after-import',
  pinned: 'imports.reason.pinned',
  'system-playlist': 'imports.reason.system-playlist',
  'not-import-created': 'imports.reason.not-import-created',
  'shared-with-another-import': 'imports.reason.shared-with-another-import',
  'manual-like': 'imports.reason.manual-like',
  'local-or-downloaded-file': 'imports.reason.local-or-downloaded-file',
  downloaded: 'imports.reason.downloaded',
  'used-in-manual-playlist': 'imports.reason.used-in-manual-playlist',
  'used-in-playlist': 'imports.reason.used-in-playlist',
  'in-liked-songs': 'imports.reason.in-liked-songs',
  'in-playback-history': 'imports.reason.in-playback-history',
  'in-queue': 'imports.reason.in-queue',
  'missing-provenance': 'imports.reason.missing-provenance',
  'provenance-mismatch': 'imports.reason.provenance-mismatch',
  'legacy-import': 'imports.reason.legacy-import',
  'not-found': 'imports.reason.not-found',
  'non-spotify-source': 'imports.reason.non-spotify-source',
  'ambiguous-ownership': 'imports.reason.ambiguous-ownership',
  'not-in-export': 'imports.reason.not-in-export'
};

const EVIDENCE_KEYS: Record<ImportAmbiguousEvidence, TranslationKey> = {
  'spotify-source': 'imports.evidence.spotify-source',
  'metadata-only': 'imports.evidence.metadata-only',
  'no-spotify-uri': 'imports.evidence.no-spotify-uri',
  'deterministic-export-id': 'imports.evidence.deterministic-export-id',
  'export-metadata': 'imports.evidence.export-metadata',
  'initial-import-timestamp': 'imports.evidence.initial-import-timestamp',
  'recorded-reimport-timestamp': 'imports.evidence.recorded-reimport-timestamp',
  'protected-reference-clear': 'imports.evidence.protected-reference-clear'
};

function batchStatus(batch: ImportBatch): ImportStatusView {
  if (batch.provenanceVersion === null) {
    return batch.status === 'removed' ? 'removed' : 'legacy';
  }
  if (batch.status === 'removed') return 'removed';
  if (batch.restoredAt) return 'restored';
  return 'active';
}

function statusLabelKey(status: ImportStatusView): TranslationKey {
  switch (status) {
    case 'active':
      return 'imports.status.active';
    case 'removed':
      return 'imports.status.removed';
    case 'restored':
      return 'imports.status.restored';
    case 'legacy':
      return 'imports.status.legacy';
  }
}

const KIND_LABEL_KEYS: Record<string, TranslationKey> = {
  'account-data': 'imports.kind.account-data',
  'extended-history': 'imports.kind.extended-history',
  'rich-backup': 'imports.kind.rich-backup',
  'muify-import': 'imports.kind.muify-import'
};

function kindLabel(kind: string, t: (key: TranslationKey) => string): string {
  const key = KIND_LABEL_KEYS[kind];
  return key ? t(key) : kind.replace(/-/g, ' ').toUpperCase();
}

function Disclosure({
  title,
  count,
  children,
  defaultOpen = false
}: {
  title: string;
  count: string;
  children: ReactNode;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="import-disclosure">
      <button
        type="button"
        className="import-disclosure__toggle"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <ChevronDownIcon size={16} className={open ? 'import-disclosure__chevron is-open' : 'import-disclosure__chevron'} />
        <span className="import-disclosure__title">{title}</span>
        <span className="import-disclosure__count">{count}</span>
      </button>
      {open ? <div className="import-disclosure__body">{children}</div> : null}
    </div>
  );
}

function ReasonChips({ reasons }: { reasons: ImportProtectionReason[] }) {
  const { t } = useI18n();
  if (reasons.length === 0) return null;
  return (
    <span className="import-reasons">
      {reasons.map((reason) => (
        <span key={reason} className={`import-reason import-reason--${reason}`}>
          {t(REASON_KEYS[reason])}
        </span>
      ))}
    </span>
  );
}

function EvidenceChips({ evidence }: { evidence?: ImportAmbiguousEvidence[] }) {
  const { t } = useI18n();
  if (!evidence || evidence.length === 0) return null;
  return (
    <span className="import-evidence">
      {evidence.map((item) => (
        <span key={item} className={`import-evidence__chip import-evidence__chip--${item}`}>
          {t(EVIDENCE_KEYS[item])}
        </span>
      ))}
    </span>
  );
}

function PlaylistPreviewRows({ items }: { items: ImportPlaylistPreviewItem[] }) {
  const { t, language } = useI18n();
  const [limit, setLimit] = useState(50);
  if (items.length === 0) return null;
  const visible = items.slice(0, limit);
  return (
    <ul className="import-item-list">
      {visible.map((item) => (
        <li key={item.id} className="import-item-row">
          <span className="import-item-row__icon" aria-hidden="true">
            <MusicNoteIcon size={15} />
          </span>
          <span className="import-item-row__main">
            <strong>{item.name}</strong>
            <span>
              {t(item.trackCount === 1 ? 'common.trackCount.one' : 'common.trackCount.other', {
                count: formatNumber(language, item.trackCount)
              })}
            </span>
          </span>
          <ReasonChips reasons={item.reasons} />
        </li>
      ))}
      {items.length > limit ? (
        <li className="import-item-list__more">
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => setLimit((value) => value + 50)}>
            {t('imports.section.showMore', { count: formatNumber(language, items.length - limit) })}
          </button>
        </li>
      ) : null}
    </ul>
  );
}

function TrackPreviewRows({
  items
}: {
  items: Array<ImportTrackPreviewItem | ImportLikePreviewItem>;
}) {
  const { t, language } = useI18n();
  const [limit, setLimit] = useState(50);
  if (items.length === 0) return null;
  const visible = items.slice(0, limit);
  return (
    <ul className="import-item-list">
      {visible.map((item) => (
        <li key={item.id} className="import-item-row">
          <span className="import-item-row__icon" aria-hidden="true">
            <MusicNoteIcon size={15} />
          </span>
          <span className="import-item-row__main">
            <strong>{item.title || item.id}</strong>
            <span>
              {[item.artist, item.album].filter(Boolean).join(' • ') || item.id}
            </span>
            <EvidenceChips evidence={'evidence' in item ? item.evidence : undefined} />
          </span>
          <ReasonChips reasons={item.reasons} />
        </li>
      ))}
      {items.length > limit ? (
        <li className="import-item-list__more">
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => setLimit((value) => value + 50)}>
            {t('imports.section.showMore', { count: formatNumber(language, items.length - limit) })}
          </button>
        </li>
      ) : null}
    </ul>
  );
}

function RemovalTotalsGrid({ preview }: { preview: ImportRemovalPreview }) {
  const { t, language } = useI18n();
  const n = (value: number) => formatNumber(language, value);
  const ambiguous = preview.totals.tracks.ambiguous;
  const ambiguousSelected = preview.totals.tracks.ambiguousSelected ?? 0;
  const verifiedTracksRemoved = preview.totals.tracks.removed - ambiguousSelected;
  const ambiguousRemaining = (ambiguous ?? 0) - ambiguousSelected;
  return (
    <>
      <div
        className={`import-totals${ambiguous !== undefined ? ' import-totals--five' : ''}`}
        aria-label={t('imports.modal.reviewSubtitle', { count: n(preview.batchIds.length) })}
      >
        <div className="import-total import-total--remove">
          <span>{t('imports.totals.playlists')}</span>
          <strong>{n(preview.totals.playlists.removed)}</strong>
          <small>{t('imports.totals.toRemove')}</small>
        </div>
        <div className="import-total import-total--remove">
          <span>{t('imports.totals.tracks')}</span>
          <strong>{n(preview.totals.tracks.removed)}</strong>
          <small>{t('imports.totals.toRemove')}</small>
        </div>
        <div className="import-total import-total--remove">
          <span>{t('imports.totals.likes')}</span>
          <strong>{n(preview.totals.likes.removed)}</strong>
          <small>{t('imports.totals.toRemove')}</small>
        </div>
        <div className="import-total import-total--keep">
          <span>{t('imports.totals.protected')}</span>
          <strong>{n(preview.totals.protected.unique)}</strong>
          <small>{t('imports.totals.uniqueKept')}</small>
        </div>
        {ambiguous !== undefined ? (
          <div className="import-total import-total--ambiguous">
            <span>{t('imports.totals.ambiguous')}</span>
            <strong>{n(ambiguous)}</strong>
            <small>
              {ambiguousSelected > 0
                ? t('imports.totals.optedIn', { count: n(ambiguousSelected) })
                : t('imports.totals.notIncluded')}
            </small>
          </div>
        ) : null}
      </div>
      <div className="import-reconcile">
        <span className="import-reconcile__title">{t('imports.reconcile.title')}</span>
        <span className="import-reconcile__pill">
          {t('imports.reconcile.playlists', {
            scope: n(preview.totals.playlists.scope),
            removed: n(preview.totals.playlists.removed),
            kept: n(preview.totals.playlists.kept)
          })}
        </span>
        <span className="import-reconcile__pill">
          {ambiguous !== undefined
            ? ambiguousSelected > 0
              ? t('imports.reconcile.tracksLegacyOptIn', {
                  scope: n(preview.totals.tracks.scope),
                  verified: n(verifiedTracksRemoved),
                  ambiguous: n(ambiguousSelected),
                  kept: n(preview.totals.tracks.kept)
                })
              : t('imports.reconcile.tracksLegacyDefault', {
                  scope: n(preview.totals.tracks.scope),
                  verified: n(verifiedTracksRemoved),
                  kept: n(preview.totals.tracks.kept),
                  ambiguous: n(ambiguousRemaining)
                })
            : t('imports.reconcile.tracks', {
                scope: n(preview.totals.tracks.scope),
                removed: n(preview.totals.tracks.removed),
                kept: n(preview.totals.tracks.kept)
              })}
        </span>
        <span className="import-reconcile__pill">
          {t('imports.reconcile.likes', {
            scope: n(preview.totals.likes.scope),
            removed: n(preview.totals.likes.removed),
            kept: n(preview.totals.likes.kept)
          })}
        </span>
        <span className="import-reconcile__pill import-reconcile__pill--protected">
          {t('imports.reconcile.protected', {
            unique: n(preview.totals.protected.unique),
            reasonTags: n(preview.totals.protected.reasonTags),
            overlapping: n(preview.totals.protected.overlapping)
          })}
        </span>
      </div>
    </>
  );
}

function RemovalInspection({ preview }: { preview: ImportRemovalPreview }) {
  const { t, language } = useI18n();
  const n = (value: number) => formatNumber(language, value);
  const removeTotals = preview.totals.playlists.removed + preview.totals.tracks.removed + preview.totals.likes.removed;
  const keepTotals = preview.totals.playlists.kept + preview.totals.tracks.kept + preview.totals.likes.kept;
  return (
    <div className="import-inspect">
      <div className="import-inspect__head import-inspect__head--remove">
        <span className="import-inspect__icon" aria-hidden="true">
          <TrashIcon size={16} />
        </span>
        <strong>{t('imports.section.willRemove')}</strong>
        <span className="import-pill">{t('imports.section.combinedScope')}</span>
        <span className="import-inspect__hint">{t('imports.reconcile.expand')}</span>
      </div>
      {removeTotals > 0 ? (
        <>
          {preview.playlists.remove.length > 0 ? (
            <Disclosure
              title={t('imports.totals.playlists')}
              count={t('imports.section.unique', { count: n(preview.playlists.remove.length) })}
              defaultOpen
            >
              <PlaylistPreviewRows items={preview.playlists.remove} />
            </Disclosure>
          ) : null}
          {preview.tracks.remove.length > 0 ? (
            <Disclosure
              title={t('imports.totals.tracks')}
              count={t('imports.section.unique', { count: n(preview.tracks.remove.length) })}
            >
              <TrackPreviewRows items={preview.tracks.remove} />
            </Disclosure>
          ) : null}
          {preview.likes.remove.length > 0 ? (
            <Disclosure
              title={t('imports.totals.likes')}
              count={t('imports.section.unique', { count: n(preview.likes.remove.length) })}
            >
              <TrackPreviewRows items={preview.likes.remove} />
            </Disclosure>
          ) : null}
        </>
      ) : null}

      {keepTotals > 0 ? null : removeTotals > 0 ? null : (
        <p className="import-inspect__empty">{t('imports.inspect.empty')}</p>
      )}

      {keepTotals > 0 ? (
        <>
      <div className="import-inspect__head import-inspect__head--keep">
        <span className="import-inspect__icon" aria-hidden="true">
          <ShieldIcon size={16} />
        </span>
        <strong>{t('imports.section.willKeep')}</strong>
        <span className="import-pill import-pill--protected">{t('imports.section.protected')}</span>
        <span className="import-inspect__hint">
          {t('imports.reconcile.protected', {
            unique: n(preview.totals.protected.unique),
            reasonTags: n(preview.totals.protected.reasonTags),
            overlapping: n(preview.totals.protected.overlapping)
          })}
        </span>
      </div>
          {preview.playlists.keep.length > 0 ? (
            <Disclosure
              title={t('imports.totals.playlists')}
              count={t('imports.section.unique', { count: n(preview.playlists.keep.length) })}
              defaultOpen
            >
              <PlaylistPreviewRows items={preview.playlists.keep} />
            </Disclosure>
          ) : null}
          {preview.tracks.keep.length > 0 ? (
            <Disclosure
              title={t('imports.totals.tracks')}
              count={t('imports.section.unique', { count: n(preview.tracks.keep.length) })}
            >
              <TrackPreviewRows items={preview.tracks.keep} />
            </Disclosure>
          ) : null}
          {preview.likes.keep.length > 0 ? (
            <Disclosure
              title={t('imports.totals.likes')}
              count={t('imports.section.unique', { count: n(preview.likes.keep.length) })}
            >
              <TrackPreviewRows items={preview.likes.keep} />
            </Disclosure>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

export function ManageImportsCard() {
  const { t, language } = useI18n();
  const { imports, importManagement, importSpotifyBackups } = useLibrary();
  const { toast } = useToast();
  const [busyImport, setBusyImport] = useState<'files' | 'folder' | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [modal, setModal] = useState<ImportModalState | null>(null);
  const [modalBusy, setModalBusy] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [banner, setBanner] = useState<BannerState | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [confirmScope, setConfirmScope] = useState(false);

  const batches = importManagement.batches;
  const n = (value: number) => formatNumber(language, value);

  // Any change to the previewed modal scope requires a fresh explicit confirmation.
  useEffect(() => {
    setConfirmScope(false);
  }, [modal]);

  useEffect(() => {
    setSelectedIds((current) => {
      const next = current.filter((id) => {
        const batch = batches.find((item) => item.id === id);
        return batch && batch.status === 'active' && batch.provenanceVersion !== null;
      });
      return next.length === current.length && next.every((id, index) => id === current[index]) ? current : next;
    });
  }, [batches]);

  const selectedBatches = useMemo(
    () => selectedIds.map((id) => batches.find((batch) => batch.id === id)).filter((batch): batch is ImportBatch => Boolean(batch)),
    [selectedIds, batches]
  );

  const runImport = async (mode: 'files' | 'folder') => {
    if (busyImport) return;
    setImportError(null);
    setBusyImport(mode);
    const result = await importSpotifyBackups(mode);
    setBusyImport(null);
    if (!result.ok) setImportError(result.error ?? t('sources.spotify.importError'));
  };

  const toggleSelected = (batchId: string) => {
    setSelectedIds((current) =>
      current.includes(batchId) ? current.filter((id) => id !== batchId) : [...current, batchId]
    );
  };

  const openRemovalPreview = async (batchIds: string[]) => {
    if (previewLoading || batchIds.length === 0) return;
    setPreviewLoading(true);
    setModalError(null);
    try {
      const preview = await window.muify.importPreviewRemoval(batchIds);
      setModal({ kind: 'removal-preview', batchIds, preview });
    } catch (error) {
      toast(cleanErrorMessage(error, t('imports.modal.removeError')), 'error');
    } finally {
      setPreviewLoading(false);
    }
  };

  const openRestorePreview = async (backupId: string | null) => {
    if (!backupId || previewLoading) return;
    setPreviewLoading(true);
    setModalError(null);
    try {
      const preview = await window.muify.importPreviewRestore(backupId);
      setModal({ kind: 'restore-preview', backupId, preview });
    } catch (error) {
      toast(cleanErrorMessage(error, t('imports.restore.error')), 'error');
    } finally {
      setPreviewLoading(false);
    }
  };

  const applyRemoval = async (batchIds: string[], planHash: string) => {
    if (modalBusy) return;
    setModalBusy(true);
    setModalError(null);
    try {
      const result = await window.muify.importApplyRemoval(batchIds, planHash);
      setBanner({ kind: 'removed', result });
      setSelectedIds([]);
      setModal(null);
    } catch (error) {
      setModalError(cleanErrorMessage(error, t('imports.modal.removeError')));
    } finally {
      setModalBusy(false);
    }
  };

  const applyRestore = async (backupId: string, planHash: string) => {
    if (modalBusy) return;
    setModalBusy(true);
    setModalError(null);
    try {
      const result = await window.muify.importApplyRestore(backupId, planHash);
      setBanner({ kind: 'restored', result });
      setModal(null);
    } catch (error) {
      setModalError(cleanErrorMessage(error, t('imports.restore.error')));
    } finally {
      setModalBusy(false);
    }
  };

  const chooseLegacyExport = async (batchId: string, mode: 'files' | 'folder') => {
    if (modalBusy) return;
    setModalError(null);
    try {
      const paths = await window.muify.importPickSource(mode);
      if (!paths || paths.length === 0) return;
      setModalBusy(true);
      const preview = await window.muify.importPreviewLegacyCleanup(batchId, paths);
      setModal({ kind: 'legacy', batchId, paths, preview });
    } catch (error) {
      setModalError(cleanErrorMessage(error, t('imports.legacy.error')));
    } finally {
      setModalBusy(false);
    }
  };

  const recomputeLegacyPreview = async (
    batchId: string,
    paths: string[],
    includeAmbiguousTracks: boolean
  ) => {
    if (modalBusy) return;
    setModalBusy(true);
    setModalError(null);
    try {
      const preview = await window.muify.importPreviewLegacyCleanup(batchId, paths, {
        includeAmbiguousTracks
      });
      setModal({ kind: 'legacy', batchId, paths, preview });
    } catch (error) {
      setModalError(cleanErrorMessage(error, t('imports.legacy.error')));
    } finally {
      setModalBusy(false);
    }
  };

  const applyLegacyCleanup = async (
    batchId: string,
    paths: string[],
    planHash: string,
    includeAmbiguousTracks: boolean
  ) => {
    if (modalBusy) return;
    setModalBusy(true);
    setModalError(null);
    try {
      const result = await window.muify.importApplyLegacyCleanup(batchId, paths, planHash, {
        includeAmbiguousTracks,
        confirmSelectedScope: true
      });
      setBanner({ kind: 'legacy', result });
      setSelectedIds([]);
      setModal(null);
    } catch (error) {
      setModalError(cleanErrorMessage(error, t('imports.legacy.error')));
    } finally {
      setModalBusy(false);
    }
  };

  const closeModal = () => {
    if (modalBusy) return;
    setModal(null);
    setModalError(null);
  };

  const modalBatch = useMemo(() => {
    if (!modal) return null;
    if (modal.kind === 'details' || modal.kind === 'legacy') {
      return batches.find((batch) => batch.id === modal.batchId) ?? null;
    }
    return null;
  }, [modal, batches]);

  const lastImportAt = importManagement.lastImportAt ?? imports.lastImportAt;

  return (
    <>
      {banner ? (
        <div className={`import-banner import-banner--${banner.kind === 'restored' ? 'restored' : 'removed'}`} role="status">
          <span className="import-banner__icon" aria-hidden="true">
            <CheckCircleIcon size={20} />
          </span>
          <div className="import-banner__text">
            <strong>
              {banner.kind === 'legacy'
                ? t('imports.banner.legacyRemovedTitle')
                : banner.kind === 'restored'
                  ? t(banner.result.batchIds.length === 1 ? 'imports.banner.restoredTitleOne' : 'imports.banner.restoredTitleMany', {
                      count: n(banner.result.batchIds.length)
                    })
                  : t(banner.result.batchIds.length === 1 ? 'imports.banner.removedTitleOne' : 'imports.banner.removedTitleMany', {
                      count: n(banner.result.batchIds.length)
                    })}
            </strong>
            <span>
              {banner.kind === 'legacy'
                ? (banner.result.counts.ambiguousTracksRemoved ?? 0) > 0
                  ? t('imports.banner.legacyRemovedFullSummary', {
                      playlists: n(banner.result.counts.playlistsRemoved),
                      tracks: n(
                        banner.result.counts.tracksRemoved -
                          (banner.result.counts.ambiguousTracksRemoved ?? 0)
                      ),
                      likes: n(banner.result.counts.likesRemoved),
                      ambiguous: n(banner.result.counts.ambiguousTracksRemoved ?? 0)
                    })
                  : t('imports.banner.legacyRemovedVerifiedSummary', {
                      playlists: n(banner.result.counts.playlistsRemoved),
                      tracks: n(banner.result.counts.tracksRemoved),
                      likes: n(banner.result.counts.likesRemoved),
                      ambiguous: n(banner.result.counts.ambiguousTracksKept ?? 0)
                    })
                : banner.kind === 'restored'
                  ? banner.result.playlistsRestored +
                        banner.result.tracksRestored +
                        banner.result.likesRestored ===
                      0 &&
                    banner.result.alreadyPresent.playlists +
                      banner.result.alreadyPresent.tracks +
                      banner.result.alreadyPresent.likes >
                      0
                    ? t('imports.banner.restoredAlreadyPresent', {
                        playlists: n(banner.result.alreadyPresent.playlists),
                        tracks: n(banner.result.alreadyPresent.tracks),
                        likes: n(banner.result.alreadyPresent.likes)
                      })
                    : t('imports.banner.restoredSummary', {
                        playlists: n(banner.result.playlistsRestored),
                        tracks: n(banner.result.tracksRestored),
                        likes: n(banner.result.likesRestored)
                      })
                  : t('imports.banner.removedSummary', {
                      playlists: n(banner.result.counts.playlistsRemoved),
                      tracks: n(banner.result.counts.tracksRemoved),
                      likes: n(banner.result.counts.likesRemoved),
                      kept: n(
                        banner.result.counts.playlistsKept +
                          banner.result.counts.tracksKept +
                          banner.result.counts.likesKept
                      )
                    })}
            </span>
          </div>
          {banner.kind !== 'restored' ? (
            <button
              type="button"
              className="btn btn--outline btn--sm"
              onClick={() => void openRestorePreview(banner.result.backupId)}
              disabled={previewLoading}
            >
              <RefreshIcon size={16} />
              {t('imports.undoRemoval')}
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => setBanner(null)}
            aria-label={t('imports.banner.dismiss')}
          >
            {t('common.close')}
          </button>
        </div>
      ) : null}

      <section className="settings-card" id="settings-spotify-import" aria-labelledby="settings-spotify-import-title">
        <header className="settings-card__head">
          <span className="settings-card__icon" aria-hidden="true">
            <MusicNoteIcon size={22} />
          </span>
          <div>
            <h2 id="settings-spotify-import-title">{t('sources.spotify.title')}</h2>
            <p>
              {t('sources.spotify.descriptionIntro')}{' '}
              <strong>{t('sources.spotify.accountData')}</strong> {t('sources.spotify.accountFiles')}{' '}
              <strong>{t('sources.spotify.extended')}</strong> {t('sources.spotify.extendedFiles')}
            </p>
          </div>
        </header>
        <div className="settings-card__body">
          <div className="source-actions">
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => void runImport('files')}
              disabled={busyImport !== null}
            >
              <MusicNoteIcon size={18} />
              {busyImport === 'files' ? t('sources.spotify.importing') : t('sources.spotify.importFiles')}
            </button>
            <button
              type="button"
              className="btn btn--outline"
              onClick={() => void runImport('folder')}
              disabled={busyImport !== null}
            >
              {busyImport === 'folder' ? t('sources.spotify.importing') : t('sources.spotify.importFolder')}
            </button>
            <span className="settings-summary">{t('sources.spotify.hint')}</span>
          </div>

          {importError ? (
            <p className="form-error" role="alert">
              {importError}
            </p>
          ) : null}

          <div className="import-history">
            <div className="import-history__head">
              <div>
                <h3>{t('imports.history.title')}</h3>
                <span className="import-history__count">
                  {t(batches.length === 1 ? 'imports.history.countOne' : 'imports.history.count', { count: n(batches.length) })}
                </span>
              </div>
              <p>{t('imports.history.description')}</p>
            </div>

            {selectedIds.length > 0 ? (
              <div className="import-selection" role="region" aria-label={t('imports.selectedCount', { count: n(selectedIds.length) })}>
                <div className="import-selection__text">
                  <strong>{t('imports.selectedCount', { count: n(selectedIds.length) })}</strong>
                  <span>{t('imports.selectedHint')}</span>
                </div>
                <div className="import-selection__actions">
                  <button type="button" className="btn btn--ghost btn--sm" onClick={() => setSelectedIds([])}>
                    {t('imports.clear')}
                  </button>
                  <button
                    type="button"
                    className="btn btn--danger btn--sm"
                    onClick={() => void openRemovalPreview(selectedIds)}
                    disabled={previewLoading}
                  >
                    <TrashIcon size={16} />
                    {t('imports.previewCombined', { count: n(selectedIds.length) })}
                  </button>
                </div>
              </div>
            ) : null}

            {batches.length === 0 ? (
              <div className="settings-callout">
                <span className="settings-callout__icon" aria-hidden="true">
                  <MusicNoteIcon size={22} />
                </span>
                <div>
                  <strong>{t('sources.spotify.emptyTitle')}</strong>
                  <p>{t('sources.spotify.emptyDescription')}</p>
                </div>
              </div>
            ) : (
              <ul className="source-list import-history__list" aria-label={t('imports.history.aria')}>
                {batches.map((batch) => {
                  const status = batchStatus(batch);
                  const selectable = status === 'active' || status === 'restored';
                  const selected = selectedIds.includes(batch.id);
                  const restored = status === 'restored';
                  const isRemoved = batch.status === 'removed';
                  const backupId = batch.restoreBackupId ?? batch.lastRemoval?.backupId ?? null;
                  return (
                    <li
                      key={batch.id}
                      className={`source-list__item import-history__row${selected ? ' is-selected' : ''}${
                        isRemoved ? ' is-removed' : ''
                      }`}
                    >
                      {batch.provenanceVersion !== null ? (
                        <label className="import-history__check">
                          <input
                            type="checkbox"
                            checked={selected}
                            disabled={!selectable}
                            onChange={() => toggleSelected(batch.id)}
                            aria-label={t('imports.selectAria', {
                              name: batch.backupName,
                              date: formatLocalDate(language, batch.importedAt)
                            })}
                          />
                        </label>
                      ) : (
                        <span className="import-history__check-spacer" aria-hidden="true" />
                      )}
                      <div className="import-history__content">
                        <div className="import-history__title-row">
                          <div className="import-history__title">
                            <strong>{batch.backupName}</strong>
                            <span className={`import-badge import-badge--kind${batch.provenanceVersion === null ? ' is-legacy' : ''}`}>
                              {kindLabel(batch.kind, t)}
                            </span>
                            <span className={`import-badge import-badge--status is-${status}`}>
                              {t(statusLabelKey(status))}
                            </span>
                          </div>
                          <div className="import-history__actions">
                            <button
                              type="button"
                              className="btn btn--ghost btn--sm"
                              onClick={() => {
                                setModalError(null);
                                setModal({ kind: 'details', batchId: batch.id });
                              }}
                            >
                              {t('imports.details')}
                            </button>
                            {batch.status === 'active' ? (
                              batch.provenanceVersion === null ? (
                                <button
                                  type="button"
                                  className="btn btn--outline btn--sm"
                                  onClick={() => {
                                    setModalError(null);
                                    setModal({ kind: 'legacy', batchId: batch.id });
                                  }}
                                >
                                  <FolderIcon size={15} />
                                  {t('imports.cleanupWithExport')}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="btn btn--danger btn--sm"
                                  onClick={() => void openRemovalPreview([batch.id])}
                                  disabled={previewLoading}
                                >
                                  <TrashIcon size={15} />
                                  {t('imports.previewRemoval')}
                                </button>
                              )
                            ) : backupId ? (
                              <button
                                type="button"
                                className="btn btn--outline btn--sm"
                                onClick={() => void openRestorePreview(backupId)}
                                disabled={previewLoading}
                              >
                                <RefreshIcon size={15} />
                                {t('imports.undoRemoval')}
                              </button>
                            ) : null}
                          </div>
                        </div>
                        <div className="import-history__source selectable">
                          {batch.sourceLabel || batch.backupName}
                          <span className="import-history__dot">•</span>
                          <span>
                            {formatLocalDate(language, batch.importedAt)}
                            {formatLocalRelative(t, language, batch.importedAt) !==
                            formatLocalDate(language, batch.importedAt) ? (
                              <> • {formatLocalRelative(t, language, batch.importedAt)}</>
                            ) : null}
                          </span>
                          {isRemoved && batch.removedAt ? (
                            <>
                              <span className="import-history__dot">•</span>
                              <span>
                                {t('imports.dateRemoved', {
                                  time: formatLocalRelative(t, language, batch.removedAt)
                                })}
                              </span>
                            </>
                          ) : restored && batch.restoredAt ? (
                            <>
                              <span className="import-history__dot">•</span>
                              <span>
                                {t('imports.dateRestored', {
                                  time: formatLocalRelative(t, language, batch.restoredAt)
                                })}
                              </span>
                            </>
                          ) : null}
                        </div>
                        <div className="import-history__chips">
                          {isRemoved && batch.lastRemoval ? (
                            <>
                              <span>
                                {t('imports.meta.removedPlaylists', {
                                  count: n(batch.lastRemoval.playlistsRemoved)
                                })}
                              </span>
                              <span>
                                {t('imports.meta.removedTracks', {
                                  count: n(batch.lastRemoval.tracksRemoved)
                                })}
                              </span>
                              <span>
                                {t('imports.meta.removedLikes', {
                                  count: n(batch.lastRemoval.likesRemoved)
                                })}
                              </span>
                              <span>{t('imports.meta.kept', { count: n(batch.lastRemoval.itemsKept) })}</span>
                              {batch.lastRemoval.ambiguousTracksKept ? (
                                <span>
                                  {t('imports.meta.ambiguousKept', {
                                    count: n(batch.lastRemoval.ambiguousTracksKept)
                                  })}
                                </span>
                              ) : null}
                              {batch.lastRemoval.ambiguousTracksRemoved ? (
                                <span>
                                  {t('imports.meta.ambiguousRemoved', {
                                    count: n(batch.lastRemoval.ambiguousTracksRemoved)
                                  })}
                                </span>
                              ) : null}
                            </>
                          ) : (
                            <>
                              <span>{t('sources.spotify.metaTracks', { count: n(batch.counts.tracksAdded) })}</span>
                              {batch.counts.tracksUpdated ? (
                                <span>
                                  {t('sources.spotify.metaUpdated', { count: n(batch.counts.tracksUpdated) })}
                                </span>
                              ) : null}
                              <span>{t('sources.spotify.metaPlaylists', { count: n(batch.counts.playlistsCreated) })}</span>
                              {batch.counts.playlistsSkipped ? (
                                <span>
                                  {t('sources.spotify.metaSkipped', { count: n(batch.counts.playlistsSkipped) })}
                                </span>
                              ) : null}
                              {batch.counts.likedAdded ? (
                                <span>{t('sources.spotify.metaLiked', { count: n(batch.counts.likedAdded) })}</span>
                              ) : null}
                            </>
                          )}
                        </div>
                        {batch.provenanceVersion === null ? (
                          <p className="import-history__legacy-note">
                            <InfoIcon size={14} />
                            <span>{t('imports.note.legacy')}</span>
                          </p>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            <p className="import-history__footer">
              <ShieldIcon size={14} />
              <span>{t('imports.note.footer')}</span>
            </p>
          </div>

          {batches.some((batch) => batch.counts.playlistsSkipped > 0) ? (
            <p className="settings-callout settings-callout--inline">{t('sources.spotify.skippedNote')}</p>
          ) : null}

          <p className="settings-footnote settings-footnote--row">
            <span>
              {t('sources.spotify.lastImport', {
                value: lastImportAt ? formatLocalRelative(t, language, lastImportAt) : t('common.never')
              })}
            </span>
            <span>{t('sources.spotify.metadataOnly')}</span>
          </p>
        </div>
      </section>

      {modal?.kind === 'details' && modalBatch ? (
        <Modal
          title={t('imports.details.title')}
          description={`${modalBatch.backupName} • ${formatLocalDate(language, modalBatch.importedAt)}`}
          onClose={closeModal}
          size="md"
          footer={
            <button type="button" className="btn btn--ghost" onClick={closeModal}>
              {t('imports.details.close')}
            </button>
          }
        >
          <dl className="import-details">
            <div>
              <dt>{t('imports.details.source')}</dt>
              <dd className="selectable">{modalBatch.sourceLabel || '—'}</dd>
            </div>
            <div>
              <dt>{t('imports.details.type')}</dt>
              <dd>
                {modalBatch.provenanceVersion === null
                  ? t('imports.details.typeLegacy')
                  : kindLabel(modalBatch.kind, t)}
              </dd>
            </div>
            <div>
              <dt>{t('imports.details.status')}</dt>
              <dd>{t(statusLabelKey(batchStatus(modalBatch)))}</dd>
            </div>
            <div>
              <dt>{t('imports.details.imported')}</dt>
              <dd>{formatLocalDate(language, modalBatch.importedAt)}</dd>
            </div>
            <div>
              <dt>{t('imports.details.tracksAdded')}</dt>
              <dd>{n(modalBatch.counts.tracksAdded)}</dd>
            </div>
            <div>
              <dt>{t('imports.details.tracksUpdated')}</dt>
              <dd>{n(modalBatch.counts.tracksUpdated)}</dd>
            </div>
            <div>
              <dt>{t('imports.details.playlistsCreated')}</dt>
              <dd>{n(modalBatch.counts.playlistsCreated)}</dd>
            </div>
            <div>
              <dt>{t('imports.details.playlistsUpdated')}</dt>
              <dd>{n(modalBatch.counts.playlistsUpdated)}</dd>
            </div>
            <div>
              <dt>{t('imports.details.playlistsSkipped')}</dt>
              <dd>{n(modalBatch.counts.playlistsSkipped)}</dd>
            </div>
            <div>
              <dt>{t('imports.details.likesAdded')}</dt>
              <dd>{n(modalBatch.counts.likedAdded)}</dd>
            </div>
            <div>
              <dt>{t('imports.details.totalTracks')}</dt>
              <dd>{n(modalBatch.counts.totalTracks)}</dd>
            </div>
            <div>
              <dt>{t('imports.details.totalPlaylists')}</dt>
              <dd>{n(modalBatch.counts.totalPlaylists)}</dd>
            </div>
          </dl>
        </Modal>
      ) : null}

      {modal?.kind === 'removal-preview' ? (
        <Modal
          title={t(
            modal.batchIds.length > 1 ? 'imports.modal.reviewCombinedTitle' : 'imports.modal.reviewTitle'
          )}
          description={t(modal.batchIds.length === 1 ? 'imports.modal.reviewSubtitleOne' : 'imports.modal.reviewSubtitle', { count: n(modal.batchIds.length) })}
          onClose={closeModal}
          size="lg"
          className="import-modal"
          footer={
            <>
              <label className="import-confirm-toggle">
                <input
                  type="checkbox"
                  checked={confirmScope}
                  disabled={modalBusy}
                  onChange={(event) => setConfirmScope(event.target.checked)}
                />
                <span>{t('imports.confirmScope')}</span>
              </label>
              <button type="button" className="btn btn--ghost" onClick={closeModal} disabled={modalBusy}>
                {t('imports.modal.cancel')}
              </button>
              <button
                type="button"
                className="btn btn--danger"
                onClick={() => void applyRemoval(modal.batchIds, modal.preview.planHash)}
                disabled={modalBusy || !confirmScope}
              >
                <TrashIcon size={16} />
                {modalBusy
                  ? t('imports.modal.removing')
                  : modal.batchIds.length === 1
                    ? t('imports.modal.removeOne')
                    : t('imports.modal.removeMany', { count: n(modal.batchIds.length) })}
              </button>
            </>
          }
        >
          <div className="import-modal__stack">
            <div className="import-callout">
              <ShieldIcon size={17} />
              <span>{t('imports.modal.policy')}</span>
            </div>
            <RemovalTotalsGrid preview={modal.preview} />
            <RemovalInspection preview={modal.preview} />
            <div className="import-backup-note">
              <ShieldIcon size={17} />
              <span>{t('imports.modal.backupNotice')}</span>
            </div>
            {modalError ? (
              <p className="source-error" role="alert">
                <AlertIcon size={17} />
                <span>{modalError}</span>
              </p>
            ) : null}
          </div>
        </Modal>
      ) : null}

      {modal?.kind === 'legacy' && modalBatch ? (
        <Modal
          title={t('imports.legacy.title')}
          description={t('imports.legacy.subtitle', {
            name: modalBatch.backupName,
            source: modalBatch.sourceLabel || '—',
            date: formatLocalDate(language, modalBatch.importedAt)
          })}
          onClose={closeModal}
          size="lg"
          className="import-modal"
          footer={
            <>
              {modal.paths && modal.preview ? (
                <label className="import-confirm-toggle">
                  <input
                    type="checkbox"
                    checked={confirmScope}
                    disabled={modalBusy}
                    onChange={(event) => setConfirmScope(event.target.checked)}
                  />
                  <span>{t('imports.confirmScope')}</span>
                </label>
              ) : null}
              <button type="button" className="btn btn--ghost" onClick={closeModal} disabled={modalBusy}>
                {t('imports.modal.cancel')}
              </button>
              {modal.paths && modal.preview ? (
                <button
                  type="button"
                  className="btn btn--danger"
                  onClick={() =>
                    void applyLegacyCleanup(
                      modal.batchId,
                      modal.paths!,
                      modal.preview!.planHash,
                      modal.preview!.options?.includeAmbiguousTracks === true
                    )
                  }
                  disabled={
                    modalBusy ||
                    !confirmScope ||
                    modal.preview.playlists.remove.length +
                      modal.preview.tracks.remove.length +
                      modal.preview.likes.remove.length ===
                      0
                  }
                >
                  <TrashIcon size={16} />
                  {modalBusy
                    ? t('imports.legacy.removing')
                    : modal.preview.options?.includeAmbiguousTracks
                      ? t('imports.legacy.confirmButtonOptIn')
                      : t('imports.legacy.confirmButtonVerified')}
                </button>
              ) : null}
            </>
          }
        >
          <div className="import-modal__stack">
            <div className="import-callout import-callout--warning">
              <InfoIcon size={17} />
              <span>{t('imports.legacy.warning')}</span>
            </div>
            <div className="import-legacy-step">
              <div className="import-legacy-step__head">
                <strong>{t('imports.legacy.stepChoose')}</strong>
                <span className="import-pill">{t('imports.legacy.stepChooseBadge')}</span>
              </div>
              <div className="import-legacy-pick">
                <span className="import-legacy-pick__path selectable">
                  {modal.paths?.join(' • ') ?? t('imports.legacy.choosePlaceholder')}
                </span>
                <div className="import-legacy-pick__actions">
                  <button
                    type="button"
                    className="btn btn--outline btn--sm"
                    onClick={() => void chooseLegacyExport(modal.batchId, 'folder')}
                    disabled={modalBusy}
                  >
                    <FolderIcon size={15} />
                    {modalBusy
                      ? t(modal.preview ? 'imports.legacy.updating' : 'imports.legacy.busy')
                      : t('imports.legacy.chooseFolder')}
                  </button>
                  <button
                    type="button"
                    className="btn btn--outline btn--sm"
                    onClick={() => void chooseLegacyExport(modal.batchId, 'files')}
                    disabled={modalBusy}
                  >
                    {t('imports.legacy.chooseFiles')}
                  </button>
                </div>
              </div>
              <p className="import-modal__hint">{t('imports.legacy.chooseHint')}</p>
            </div>
            {modal.preview ? (
              <div className="import-legacy-step">
                <div className="import-legacy-step__head">
                  <strong>{t('imports.legacy.stepVerify')}</strong>
                  <span className="import-pill">{t('imports.legacy.stepVerifyBadge')}</span>
                  <span className="import-legacy-step__hint">
                    {modalBusy ? t('imports.legacy.updating') : t('imports.legacy.stepVerifyHint')}
                  </span>
                </div>
                <RemovalTotalsGrid preview={modal.preview} />
                {modal.preview.ambiguous && modal.preview.ambiguous.total > 0 ? (
                  <section className="import-ambiguous-card" aria-labelledby="import-ambiguous-title">
                    <div className="import-ambiguous-card__head">
                      <div className="import-ambiguous-card__title">
                        <strong id="import-ambiguous-title">
                          {t('imports.legacy.ambiguousTitle', {
                            count: n(modal.preview.ambiguous.total)
                          })}
                        </strong>
                        <span className="import-badge import-badge--ambiguous">
                          {t('imports.legacy.ambiguousBadge')}
                        </span>
                      </div>
                      <label className="import-ambiguous-optin">
                        <input
                          type="checkbox"
                          checked={modal.preview.options?.includeAmbiguousTracks === true}
                          disabled={modalBusy || !modal.paths}
                          onChange={(event) => {
                            if (!modal.paths) return;
                            void recomputeLegacyPreview(
                              modal.batchId,
                              modal.paths,
                              event.target.checked
                            );
                          }}
                        />
                        <span>
                          {t('imports.legacy.optInLabel', {
                            count: n(modal.preview.ambiguous.total)
                          })}
                        </span>
                      </label>
                    </div>
                    <p className="import-ambiguous-card__text">
                      {t('imports.legacy.ambiguousExplanation', {
                        count: n(modal.preview.ambiguous.total)
                      })}
                    </p>
                    <p className="import-modal__hint">{t('imports.legacy.optInHint')}</p>
                    <Disclosure
                      title={t('imports.legacy.ambiguousListTitle')}
                      count={t('imports.section.unique', {
                        count: n(modal.preview.ambiguous.total)
                      })}
                    >
                      <TrackPreviewRows items={modal.preview.ambiguous.tracks} />
                    </Disclosure>
                    {modal.preview.options?.includeAmbiguousTracks ? (
                      <p className="import-ambiguous-card__selected" role="status">
                        {t('imports.legacy.optInSelected', {
                          count: n(modal.preview.ambiguous.selectedCount)
                        })}
                      </p>
                    ) : null}
                  </section>
                ) : null}
                <RemovalInspection preview={modal.preview} />
                <div className="import-backup-note">
                  <ShieldIcon size={17} />
                  <span>{t('imports.legacy.protected')}</span>
                </div>
              </div>
            ) : null}
            {modalError ? (
              <p className="source-error" role="alert">
                <AlertIcon size={17} />
                <span>{modalError}</span>
              </p>
            ) : null}
          </div>
        </Modal>
      ) : null}

      {modal?.kind === 'restore-preview' ? (
        <Modal
          title={t(
            modal.preview.batches.length === 1 ? 'imports.restore.titleOne' : 'imports.restore.titleMany',
            { count: n(modal.preview.batches.length) }
          )}
          description={modal.preview.batches.map((batch) => batch.backupName).join(' • ')}
          onClose={closeModal}
          size="md"
          footer={
            <>
              <button type="button" className="btn btn--ghost" onClick={closeModal} disabled={modalBusy}>
                {t('imports.modal.cancel')}
              </button>
              <button
                type="button"
                className="btn btn--primary"
                onClick={() => void applyRestore(modal.backupId, modal.preview.planHash)}
                disabled={modalBusy}
              >
                <RefreshIcon size={16} />
                {modalBusy
                  ? t('imports.restore.busy')
                  : modal.preview.batches.length === 1
                    ? t('imports.restore.confirmOne')
                    : t('imports.restore.confirmMany', { count: n(modal.preview.batches.length) })}
              </button>
            </>
          }
        >
          <div className="import-modal__stack">
            <p className="modal-paragraph">{t('imports.restore.body')}</p>
            <div className="import-restore-counts">
              <span>{t('imports.restore.playlists', { count: n(modal.preview.playlistsToRestore) })}</span>
              <span>{t('imports.restore.tracks', { count: n(modal.preview.tracksToRestore) })}</span>
              <span>{t('imports.restore.likes', { count: n(modal.preview.likesToRestore) })}</span>
              {modal.preview.membershipsToRestore > 0 ? (
                <span>{t('imports.restore.memberships', { count: n(modal.preview.membershipsToRestore) })}</span>
              ) : null}
            </div>
            {modal.preview.alreadyPresent.tracks +
              modal.preview.alreadyPresent.playlists +
              modal.preview.alreadyPresent.likes >
            0 ? (
              <p className="modal-note">
                {t('imports.restore.alreadyPresent', {
                  tracks: n(modal.preview.alreadyPresent.tracks),
                  playlists: n(modal.preview.alreadyPresent.playlists),
                  likes: n(modal.preview.alreadyPresent.likes)
                })}
              </p>
            ) : null}
            <div className="import-backup-note">
              <ShieldIcon size={17} />
              <span>{t('imports.modal.backupNotice')}</span>
            </div>
            {modalError ? (
              <p className="source-error" role="alert">
                <AlertIcon size={17} />
                <span>{modalError}</span>
              </p>
            ) : null}
          </div>
        </Modal>
      ) : null}
    </>
  );
}
