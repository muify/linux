import { useCallback, useEffect, useMemo, useState } from 'react';
import { albumIdFor, formatBytes } from '../../../shared/library';
import type { DownloadTask, StorageSummary } from '../../../shared/downloads';
import type { TorrentTask } from '../../../shared/torrent';
import { EmptyState } from '../components/EmptyState';
import {
  DownloadIcon,
  PauseIcon,
  PlayIcon,
  RefreshIcon,
  SearchIcon,
  StopIcon,
  TrashIcon
} from '../components/Icons';
import { useActivity } from '../state/activity';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { useToast } from '../state/toast';
import { useUI } from '../state/ui';
import { cleanErrorMessage, cx } from '../utils';

function progressPercent(done: number, total: number): number | null {
  if (!Number.isFinite(total) || total <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
}

function taskProgressLabel(task: DownloadTask): string {
  const percent = progressPercent(task.bytesDownloaded, task.totalBytes);
  if (task.totalBytes > 0) {
    return `${formatBytes(task.bytesDownloaded)} of ${formatBytes(task.totalBytes)}${percent !== null ? ` · ${percent}%` : ''}`;
  }
  return task.bytesDownloaded > 0 ? `${formatBytes(task.bytesDownloaded)} downloaded` : 'Waiting for server…';
}

function torrentPercent(task: TorrentTask): number | null {
  return progressPercent(task.downloadedBytes, task.totalBytes);
}

export function DownloadsScreen() {
  const { settings, tracksById, isTrackPlayable } = useLibrary();
  const { downloads, torrents, smartDownloads } = useActivity();
  const { navigate } = useNavigation();
  const { openModal } = useUI();
  const { toast } = useToast();
  const [summary, setSummary] = useState<StorageSummary | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const refreshSummary = useCallback(async () => {
    try {
      const next = await window.muify.getStorageSummary();
      setSummary(next);
      setSummaryError(null);
    } catch (error) {
      setSummaryError(cleanErrorMessage(error, 'Storage usage could not be read.'));
    }
  }, []);

  useEffect(() => {
    void refreshSummary();
    const timer = window.setInterval(() => void refreshSummary(), 6000);
    return () => window.clearInterval(timer);
  }, [refreshSummary, downloads.length, torrents.length]);

  const activeTasks = useMemo(
    () => downloads.filter((task) => task.status === 'downloading' || task.status === 'queued'),
    [downloads]
  );
  const pausedTasks = useMemo(() => downloads.filter((task) => task.status === 'paused'), [downloads]);
  const failedTasks = useMemo(
    () => downloads.filter((task) => task.status === 'failed' || task.status === 'cancelled'),
    [downloads]
  );
  const completedTasks = useMemo(
    () =>
      downloads
        .filter((task) => task.status === 'completed')
        .sort((a, b) => (b.finishedAt ?? b.updatedAt) - (a.finishedAt ?? a.updatedAt))
        .slice(0, 50),
    [downloads]
  );
  const smartEntries = useMemo(() => Object.values(smartDownloads), [smartDownloads]);
  const smartActive = smartEntries.filter((entry) => entry.phase === 'queued' || entry.phase === 'searching' || entry.phase === 'downloading');
  const smartFailed = smartEntries.filter((entry) => entry.phase === 'failed');

  const runTaskAction = async (key: string, action: () => Promise<unknown>, successMessage?: string) => {
    if (busyAction) return;
    setBusyAction(key);
    try {
      await action();
      if (successMessage) toast(successMessage, 'success');
      await refreshSummary();
    } catch (error) {
      toast(cleanErrorMessage(error, 'The download action failed.'), 'error');
    } finally {
      setBusyAction(null);
    }
  };

  const runBulk = async (
    key: string,
    action: () => Promise<number>,
    verb: string
  ) => {
    if (busyAction) return;
    setBusyAction(key);
    try {
      const count = await action();
      toast(count > 0 ? `${verb} ${count} ${count === 1 ? 'task' : 'tasks'}.` : 'Nothing to update.', count > 0 ? 'success' : 'info');
      await refreshSummary();
    } catch (error) {
      toast(cleanErrorMessage(error, 'The download queue could not be updated.'), 'error');
    } finally {
      setBusyAction(null);
    }
  };

  const renderTask = (task: DownloadTask, section: 'active' | 'paused' | 'failed' | 'completed') => {
    const track = tracksById[task.trackId];
    const percent = progressPercent(task.bytesDownloaded, task.totalBytes);
    const busy = busyAction === `task-${task.trackId}`;
    const openAlbum = () => {
      if (!track) return;
      const albumId =
        (track.albumArtist || track.artist || '') && track.album
          ? albumIdFor(track.albumArtist || track.artist, track.album)
          : null;
      if (albumId) navigate({ name: 'album', id: albumId });
    };
    return (
      <li key={task.trackId} className={cx('download-row', `download-row--${section}`)}>
        <div className="download-row__main">
          <strong className="download-row__title">{task.title || track?.title || 'Downloading audio'}</strong>
          <span className="download-row__sub">
            {[task.artist || track?.artist, task.album || track?.album].filter(Boolean).join(' · ') || 'Audio download'}
          </span>
          <span className="download-row__meta">
            <span className="source-badge">{task.sourceLabel}</span>
            {task.status === 'downloading' ? taskProgressLabel(task) : null}
            {task.status === 'queued' ? 'Queued' : null}
            {task.status === 'paused' ? `${taskProgressLabel(task)} · Paused` : null}
            {task.status === 'failed' ? task.error || 'Download failed' : null}
            {task.status === 'cancelled' ? task.error || 'Stopped' : null}
            {task.status === 'completed'
              ? `Saved on this computer${task.finishedAt ? ` · ${formatBytes(track?.size ?? task.bytesDownloaded)}` : ''}`
              : null}
          </span>
        </div>
        {task.status === 'downloading' || task.status === 'paused' || task.status === 'queued' ? (
          <div
            className="progress-bar download-row__progress"
            role="progressbar"
            aria-label={`Download progress for ${task.title || 'track'}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent ?? undefined}
          >
            <span
              className={cx('progress-bar__fill', percent === null && task.status === 'downloading' && 'progress-bar__fill--indeterminate')}
              style={{ width: percent !== null ? `${Math.max(2, percent)}%` : '35%' }}
            />
          </div>
        ) : null}
        <div className="download-row__actions">
          {task.status === 'downloading' || task.status === 'queued' ? (
            <button
              type="button"
              className="btn btn--outline btn--sm"
              disabled={busy}
              onClick={() => void runTaskAction(`task-${task.trackId}`, () => window.muify.pauseDownload(task.trackId), 'Download paused.')}
            >
              <PauseIcon size={14} /> Pause
            </button>
          ) : null}
          {task.status === 'paused' ? (
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={busy}
              onClick={() => void runTaskAction(`task-${task.trackId}`, () => window.muify.resumeDownload(task.trackId), 'Download resumed.')}
            >
              <PlayIcon size={14} /> Resume
            </button>
          ) : null}
          {task.status === 'downloading' || task.status === 'queued' || task.status === 'paused' ? (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              disabled={busy}
              onClick={() => void runTaskAction(`task-${task.trackId}`, () => window.muify.cancelDownload(task.trackId), 'Download stopped.')}
            >
              <StopIcon size={14} /> Stop
            </button>
          ) : null}
          {task.status === 'failed' || task.status === 'cancelled' ? (
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={busy}
              onClick={() => void runTaskAction(`task-${task.trackId}`, () => window.muify.retryDownload(task.trackId), 'Retrying download.')}
            >
              <RefreshIcon size={14} /> Retry
            </button>
          ) : null}
          {task.status === 'completed' && track ? (
            <button type="button" className="btn btn--outline btn--sm" onClick={openAlbum}>
              Open album
            </button>
          ) : null}
          {task.status === 'completed' ? (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              disabled={busy}
              onClick={() => {
                void navigate({ name: 'playlist', id: 'pl_local_files' });
              }}
            >
              Local Files
            </button>
          ) : null}
          <button
            type="button"
            className="icon-btn icon-btn--small"
            title={task.status === 'completed' ? 'Remove from downloads list (file stays in your library)' : 'Remove task'}
            aria-label={`Remove ${task.title || 'download'} from the list`}
            disabled={busy}
            onClick={() => void runTaskAction(`task-${task.trackId}`, () => window.muify.removeDownload(task.trackId), 'Removed from downloads.')}
          >
            <TrashIcon size={16} />
          </button>
        </div>
      </li>
    );
  };

  const renderTorrent = (task: TorrentTask) => {
    const percent = torrentPercent(task);
    const busy = busyAction === `torrent-${task.id}`;
    const running = task.status === 'fetching' || task.status === 'downloading' || task.status === 'importing';
    return (
      <li key={task.id} className={cx('download-row', 'download-row--torrent')}>
        <div className="download-row__main">
          <strong className="download-row__title">{task.name}</strong>
          <span className="download-row__sub">
            {task.originLabel} · {task.selectedIndices.length} audio {task.selectedIndices.length === 1 ? 'file' : 'files'}
            {task.files.length > 0 ? ` of ${task.files.length}` : ''}
          </span>
          <span className="download-row__meta">
            <span className="source-badge source-badge--torrent">Torrent</span>
            {task.status === 'fetching' ? 'Fetching torrent metadata…' : null}
            {task.status === 'downloading'
              ? `${formatBytes(task.downloadedBytes)}${task.totalBytes > 0 ? ` of ${formatBytes(task.totalBytes)}` : ''}${
                  percent !== null ? ` · ${percent}%` : ''
                } · ${task.peers} peers · ${formatBytes(task.downloadSpeed)}/s`
              : null}
            {task.status === 'importing' ? 'Importing audio into Local Files…' : null}
            {task.status === 'paused' ? `${formatBytes(task.downloadedBytes)}${percent !== null ? ` · ${percent}%` : ''} · Paused` : null}
            {task.status === 'completed'
              ? `Imported ${task.importedTrackIds.length} ${task.importedTrackIds.length === 1 ? 'track' : 'tracks'} into Local Files`
              : null}
            {task.status === 'failed' ? task.error || 'Torrent failed' : null}
            {task.status === 'cancelled' ? task.error || 'Stopped' : null}
          </span>
        </div>
        {task.status === 'downloading' || task.status === 'fetching' || task.status === 'paused' || task.status === 'importing' ? (
          <div
            className="progress-bar download-row__progress"
            role="progressbar"
            aria-label={`Torrent progress for ${task.name}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent ?? undefined}
          >
            <span
              className={cx(
                'progress-bar__fill',
                (percent === null || task.status === 'importing' || task.status === 'fetching') && 'progress-bar__fill--indeterminate'
              )}
              style={{ width: percent !== null ? `${Math.max(2, percent)}%` : '35%' }}
            />
          </div>
        ) : null}
        <div className="download-row__actions">
          {task.status === 'downloading' || task.status === 'fetching' || task.status === 'importing' ? (
            <button
              type="button"
              className="btn btn--outline btn--sm"
              disabled={busy}
              onClick={() => void runTaskAction(`torrent-${task.id}`, () => window.muify.torrentPause(task.id), 'Torrent paused.')}
            >
              <PauseIcon size={14} /> Pause
            </button>
          ) : null}
          {task.status === 'paused' ? (
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={busy}
              onClick={() => void runTaskAction(`torrent-${task.id}`, () => window.muify.torrentResume(task.id), 'Torrent resumed.')}
            >
              <PlayIcon size={14} /> Resume
            </button>
          ) : null}
          {running || task.status === 'paused' ? (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              disabled={busy}
              onClick={() => void runTaskAction(`torrent-${task.id}`, () => window.muify.torrentCancel(task.id), 'Torrent stopped.')}
            >
              <StopIcon size={14} /> Stop
            </button>
          ) : null}
          <button
            type="button"
            className="icon-btn icon-btn--small"
            title="Remove torrent task"
            aria-label={`Remove torrent ${task.name}`}
            disabled={busy}
            onClick={() => void runTaskAction(`torrent-${task.id}`, () => window.muify.torrentRemove(task.id), 'Torrent removed.')}
          >
            <TrashIcon size={16} />
          </button>
        </div>
      </li>
    );
  };

  const hasAnything =
    downloads.length > 0 || torrents.length > 0 || smartActive.length > 0 || smartFailed.length > 0;
  const anyActive = activeTasks.length > 0;
  const anyPaused = pausedTasks.length > 0;
  const anyFailed = failedTasks.length > 0;
  const anyFinished = completedTasks.length > 0;
  const torrentActive = torrents.some((task) => task.status === 'fetching' || task.status === 'downloading' || task.status === 'importing');
  const torrentPaused = torrents.some((task) => task.status === 'paused');
  const torrentFinished = torrents.some((task) => task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled');

  return (
    <div className="screen downloads-screen">
      <header className="page-head">
        <div>
          <p className="eyebrow">Queue</p>
          <h1 className="page-title">Downloads</h1>
          <p className="page-sub">
            Track downloads, licensed source lookups and torrents. Completed audio is saved in Muify’s downloads folder and added to
            Local Files.
          </p>
        </div>
        <div className="detail-actions">
          <button type="button" className="btn btn--outline" onClick={() => openModal({ type: 'directUrl' })}>
            <DownloadIcon size={18} />
            Direct link
          </button>
          <button type="button" className="btn btn--outline" onClick={() => openModal({ type: 'torrents' })}>
            <SearchIcon size={18} />
            {settings.torrentsEnabled ? 'Torrent search' : 'Enable torrents'}
          </button>
        </div>
      </header>

      <section className="settings-card" aria-labelledby="downloads-summary-title">
        <header className="settings-card__head">
          <span className="settings-card__icon" aria-hidden="true">
            <DownloadIcon size={22} />
          </span>
          <div>
            <h2 id="downloads-summary-title">Storage & queue</h2>
            <p>Files downloaded by Muify are kept inside the app data folder; your original music folders are never modified.</p>
          </div>
        </header>
        <div className="settings-card__body">
          <dl className="stat-grid">
            <div className="stat-tile">
              <dt>Downloaded audio</dt>
              <dd>{summary ? formatBytes(summary.audioBytes) : '…'}</dd>
            </div>
            <div className="stat-tile">
              <dt>Library audio</dt>
              <dd>{summary ? formatBytes(Math.max(0, summary.totalBytes - summary.audioBytes)) : '…'}</dd>
            </div>
            <div className="stat-tile">
              <dt>Covers & data</dt>
              <dd>{summary ? formatBytes(summary.coverBytes + summary.databaseBytes) : '…'}</dd>
            </div>
            <div className="stat-tile">
              <dt>Total app data</dt>
              <dd>{summary ? formatBytes(summary.totalBytes) : '…'}</dd>
            </div>
            <div className="stat-tile">
              <dt>Free disk space</dt>
              <dd>{summary && summary.totalDiskBytes > 0 ? formatBytes(summary.freeBytes) : '—'}</dd>
            </div>
            <div className="stat-tile">
              <dt>Tracks</dt>
              <dd>{summary ? `${summary.downloadedTracks.toLocaleString()} downloaded / ${summary.totalTracks.toLocaleString()} total` : '…'}</dd>
            </div>
          </dl>
          {summaryError ? <p className="form-error">{summaryError}</p> : null}
          <div className="source-actions">
            <button
              type="button"
              className="btn btn--outline btn--sm"
              disabled={busyAction !== null || !anyActive}
              onClick={() => void runBulk('pause-all', () => window.muify.pauseAllDownloads(), 'Paused')}
            >
              <PauseIcon size={15} /> Pause all
            </button>
            <button
              type="button"
              className="btn btn--outline btn--sm"
              disabled={busyAction !== null || !anyPaused}
              onClick={() => void runBulk('resume-all', () => window.muify.resumeAllDownloads(), 'Resumed')}
            >
              <PlayIcon size={15} /> Resume all
            </button>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              disabled={busyAction !== null || (!anyActive && !anyPaused)}
              onClick={() => void runBulk('stop-all', () => window.muify.stopAllDownloads(), 'Stopped')}
            >
              <StopIcon size={15} /> Stop all
            </button>
            <button
              type="button"
              className="btn btn--outline btn--sm"
              disabled={busyAction !== null || !anyFailed}
              onClick={() => void runBulk('retry-all', () => window.muify.retryAllFailedDownloads(), 'Retried')}
            >
              <RefreshIcon size={15} /> Retry failed
            </button>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              disabled={busyAction !== null || !anyFinished}
              onClick={() => void runBulk('clear-finished', () => window.muify.clearFinishedDownloads(), 'Cleared')}
            >
              <TrashIcon size={15} /> Clear finished
            </button>
            {torrents.length > 0 ? (
              <>
                <button
                  type="button"
                  className="btn btn--outline btn--sm"
                  disabled={busyAction !== null || !torrentActive}
                  onClick={() => void runBulk('tpause-all', () => window.muify.torrentPauseAll(), 'Paused')}
                >
                  Pause torrents
                </button>
                <button
                  type="button"
                  className="btn btn--outline btn--sm"
                  disabled={busyAction !== null || !torrentPaused}
                  onClick={() => void runBulk('tresume-all', () => window.muify.torrentResumeAll(), 'Resumed')}
                >
                  Resume torrents
                </button>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  disabled={busyAction !== null}
                  onClick={() => void runBulk('tstop-all', () => window.muify.torrentStopAll(), 'Stopped')}
                >
                  Stop torrents
                </button>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  disabled={busyAction !== null || !torrentFinished}
                  onClick={() => void runBulk('tclear-finished', () => window.muify.torrentClearFinished(), 'Cleared')}
                >
                  Clear finished torrents
                </button>
              </>
            ) : null}
          </div>
        </div>
      </section>

      {!hasAnything ? (
        <EmptyState
          icon={<DownloadIcon size={28} />}
          title="No downloads yet"
          description="When you play or download a song that isn’t on this computer, Muify looks for a licensed source and tracks progress here. You can also add a direct link or search the Internet Archive."
          actions={
            <>
              <button type="button" className="btn btn--primary" onClick={() => navigate({ name: 'search' })}>
                <SearchIcon size={18} />
                Find music
              </button>
              <button type="button" className="btn btn--outline" onClick={() => openModal({ type: 'directUrl' })}>
                <DownloadIcon size={18} />
                Add from link
              </button>
            </>
          }
        />
      ) : null}

      {activeTasks.length > 0 || smartActive.length > 0 || torrents.some((task) => task.status === 'fetching' || task.status === 'downloading' || task.status === 'importing') ? (
        <section className="download-section" aria-label="Downloading">
          <h2 className="section-header__title">Downloading</h2>
          <ul className="download-list">
            {activeTasks.map((task) => renderTask(task, 'active'))}
            {torrents
              .filter((task) => task.status === 'fetching' || task.status === 'downloading' || task.status === 'importing')
              .map(renderTorrent)}
            {smartActive.map((entry) => {
              const track = tracksById[entry.trackId];
              return (
                <li key={`smart-${entry.trackId}`} className="download-row download-row--active">
                  <div className="download-row__main">
                    <strong className="download-row__title">{track?.title || 'Finding source'}</strong>
                    <span className="download-row__sub">{track?.artist || 'Smart download'}</span>
                    <span className="download-row__meta">
                      <span className="source-badge">{entry.sourceLabel || 'Smart download'}</span>
                      {entry.message || 'Looking for a licensed match…'}
                    </span>
                  </div>
                  <div className="progress-bar download-row__progress" role="progressbar" aria-label="Source lookup progress">
                    <span
                      className={cx(
                        'progress-bar__fill',
                        (entry.progress === null || entry.phase !== 'downloading') && 'progress-bar__fill--indeterminate'
                      )}
                      style={{ width: entry.progress !== null && entry.phase === 'downloading' ? `${Math.max(2, entry.progress * 100)}%` : '35%' }}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {torrents.some((task) => task.status === 'paused') ? (
        <section className="download-section" aria-label="Paused torrents">
          <h2 className="section-header__title">Paused torrents</h2>
          <ul className="download-list">{torrents.filter((task) => task.status === 'paused').map(renderTorrent)}</ul>
        </section>
      ) : null}

      {pausedTasks.length > 0 ? (
        <section className="download-section" aria-label="Paused downloads">
          <h2 className="section-header__title">Paused</h2>
          <ul className="download-list">{pausedTasks.map((task) => renderTask(task, 'paused'))}</ul>
        </section>
      ) : null}

      {failedTasks.length > 0 || smartFailed.length > 0 || torrents.some((task) => task.status === 'failed' || task.status === 'cancelled') ? (
        <section className="download-section" aria-label="Failed downloads">
          <h2 className="section-header__title">Failed & stopped</h2>
          <ul className="download-list">
            {failedTasks.map((task) => renderTask(task, 'failed'))}
            {torrents.filter((task) => task.status === 'failed' || task.status === 'cancelled').map(renderTorrent)}
            {smartFailed.map((entry) => {
              const track = tracksById[entry.trackId];
              return (
                <li key={`smart-failed-${entry.trackId}`} className="download-row download-row--failed">
                  <div className="download-row__main">
                    <strong className="download-row__title">{track?.title || 'Smart download failed'}</strong>
                    <span className="download-row__sub">{track?.artist || ''}</span>
                    <span className="download-row__meta">
                      <span className="source-badge">Smart download</span>
                      {entry.message || 'No licensed source was found.'}
                    </span>
                  </div>
                  {track ? (
                    <div className="download-row__actions">
                      <button
                        type="button"
                        className="btn btn--outline btn--sm"
                        onClick={() => {
                          if (isTrackPlayable(track)) {
                            const albumId =
                              (track.albumArtist || track.artist || '') && track.album
                                ? albumIdFor(track.albumArtist || track.artist, track.album)
                                : null;
                            if (albumId) navigate({ name: 'album', id: albumId });
                            else navigate({ name: 'search' });
                          } else {
                            openModal({ type: 'legalSources', trackId: track.id });
                          }
                        }}
                      >
                        Find source
                      </button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {completedTasks.length > 0 || torrents.some((task) => task.status === 'completed') ? (
        <section className="download-section" aria-label="Completed downloads">
          <h2 className="section-header__title">Recently downloaded</h2>
          <ul className="download-list">
            {completedTasks.map((task) => renderTask(task, 'completed'))}
            {torrents.filter((task) => task.status === 'completed').map(renderTorrent)}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
