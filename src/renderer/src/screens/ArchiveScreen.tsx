import { useCallback, useEffect, useMemo, useState } from 'react';
import { formatBytes, formatDuration } from '../../../shared/library';
import type { ArchiveItem, ArchiveTrack } from '../../../shared/archive';
import { CoverArt } from '../components/CoverArt';
import { ExternalLinkIcon, DownloadIcon, PlayIcon, AlertIcon, CheckCircleIcon, RefreshIcon, ShieldIcon } from '../components/Icons';
import { useActivity } from '../state/activity';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { usePlayer } from '../state/player';
import { useToast } from '../state/toast';
import { cleanErrorMessage, cx, safeWebLink } from '../utils';

type RowState = 'playable' | 'downloading' | 'paused' | 'failed' | 'remote';

export function ArchiveScreen({ identifier }: { identifier: string }) {
  const { tracksById, isTrackPlayable } = useLibrary();
  const { downloads } = useActivity();
  const { playContext } = usePlayer();
  const { navigate } = useNavigation();
  const { toast } = useToast();
  const [item, setItem] = useState<ArchiveItem | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyTrack, setBusyTrack] = useState<string | null>(null);
  const [downloadingRelease, setDownloadingRelease] = useState(false);

  const load = useCallback(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    window.muify
      .getArchiveItem(identifier)
      .then((result) => {
        if (!alive) return;
        setItem(result);
        setLoading(false);
      })
      .catch((reason: unknown) => {
        if (!alive) return;
        setError(cleanErrorMessage(reason, 'That Internet Archive release could not be loaded.'));
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [identifier]);

  useEffect(() => load(), [load]);

  useEffect(() => {
    if (item) document.title = `${item.title} • Internet Archive • Muify`;
    else document.title = 'Internet Archive • Muify';
  }, [item]);

  const taskFor = useCallback(
    (trackId: string) => downloads.find((task) => task.trackId === trackId) ?? null,
    [downloads]
  );

  const rowState = (track: ArchiveTrack): RowState => {
    const local = tracksById[track.id];
    if (local && isTrackPlayable(local)) return 'playable';
    const task = taskFor(track.id);
    if (task) {
      if (task.status === 'failed' || task.status === 'cancelled') return 'failed';
      if (task.status === 'paused') return 'paused';
      if (task.status === 'queued' || task.status === 'downloading') return 'downloading';
      if (task.status === 'completed') return local && isTrackPlayable(local) ? 'playable' : 'remote';
    }
    return 'remote';
  };

  const playableIds = useMemo(() => {
    if (!item) return [];
    return item.tracks
      .filter((track) => {
        const local = tracksById[track.id];
        return Boolean(local && isTrackPlayable(local));
      })
      .map((track) => track.id);
  }, [item, isTrackPlayable, tracksById]);

  const downloadTrack = async (track: ArchiveTrack) => {
    if (busyTrack) return;
    setBusyTrack(track.id);
    try {
      await window.muify.archiveDownloadTrack(identifier, track.fileName);
      toast(`Downloading “${track.title}” from Internet Archive…`, 'success');
    } catch (reason) {
      toast(cleanErrorMessage(reason, 'That release track could not be downloaded.'), 'error');
    } finally {
      setBusyTrack(null);
    }
  };

  const downloadRelease = async () => {
    if (downloadingRelease || !item) return;
    setDownloadingRelease(true);
    try {
      const result = await window.muify.archiveDownloadRelease(identifier);
      toast(
        result.queued > 0
          ? `Queued ${result.queued} of ${result.tracks} tracks from “${item.title}”.`
          : 'Every track in this release is already on this computer.',
        result.queued > 0 ? 'success' : 'info'
      );
    } catch (reason) {
      toast(cleanErrorMessage(reason, 'That release could not be downloaded.'), 'error');
    } finally {
      setDownloadingRelease(false);
    }
  };

  if (loading) {
    return (
      <div className="screen archive-screen">
        <div className="source-loading" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          Loading release from Internet Archive…
        </div>
      </div>
    );
  }

  if (error || !item) {
    return (
      <div className="screen archive-screen">
        <div className="settings-callout settings-callout--error" role="alert">
          <span className="settings-callout__icon" aria-hidden="true">
            <AlertIcon size={22} />
          </span>
          <div>
            <strong>Couldn’t load this release</strong>
            <p>{error ?? 'The release was not found.'}</p>
          </div>
        </div>
        <div className="source-actions">
          <button type="button" className="btn btn--outline" onClick={() => navigate({ name: 'search' })}>
            Back to search
          </button>
        </div>
      </div>
    );
  }

  const remoteCount = item.tracks.filter((track) => rowState(track) === 'remote').length;

  return (
    <div className="screen detail-screen archive-screen">
      <header className="detail-hero">
        <CoverArt kind="album" coverUrl={item.coverUrl || null} seed={item.identifier} className="detail-hero__art" alt={`${item.title} cover`} />
        <div className="detail-hero__info">
          <p className="detail-hero__type">Internet Archive release</p>
          <h1 className="detail-hero__title">{item.title}</h1>
          <p className="detail-hero__meta">
            <span>{item.creator || 'Unknown creator'}</span>
            {item.year ? (
              <>
                <span className="dot" aria-hidden="true">•</span>
                <span>{item.year}</span>
              </>
            ) : null}
            <span className="dot" aria-hidden="true">•</span>
            <span>{item.tracks.length} {item.tracks.length === 1 ? 'track' : 'tracks'}</span>
            <span className="dot" aria-hidden="true">•</span>
            <span>{item.licenseLabel}</span>
          </p>
          {item.description ? <p className="detail-hero__desc archive-description">{item.description}</p> : null}
          <div className="archive-links">
            <button type="button" className="btn btn--outline btn--sm" onClick={() => safeWebLink(item.pageUrl)}>
              <ExternalLinkIcon size={15} />
              View on Internet Archive
            </button>
            {item.licenseUrl ? (
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => safeWebLink(item.licenseUrl)}>
                <ShieldIcon size={15} />
                Licence details
              </button>
            ) : null}
          </div>
        </div>
      </header>

      <div className="detail-actions">
        <button
          type="button"
          className="btn btn--primary"
          disabled={playableIds.length === 0}
          onClick={() => {
            if (playableIds.length > 0) playContext(playableIds, { recent: { type: 'album', id: `archive:${item.identifier}` } });
          }}
        >
          <PlayIcon size={18} />
          Play downloaded tracks
        </button>
        <button
          type="button"
          className="btn btn--outline"
          disabled={downloadingRelease || item.tracks.length === 0}
          onClick={() => void downloadRelease()}
        >
          <DownloadIcon size={18} />
          {downloadingRelease ? 'Queueing release…' : remoteCount > 0 ? `Download release (${remoteCount})` : 'Download release'}
        </button>
      </div>

      <div className="detail-body">
        {item.tracks.length === 0 ? (
          <div className="panel-empty">
            <span className="panel-empty__icon" aria-hidden="true">
              <AlertIcon size={24} />
            </span>
            <p className="panel-empty__title">No downloadable audio tracks</p>
            <p className="panel-empty__text">
              This release does not include permissively licensed audio files that Muify can download. Try another result or
              enable permissive filtering in Settings → Music sources.
            </p>
          </div>
        ) : (
          <ol className="archive-tracks" aria-label={`Tracks on ${item.title}`}>
            {item.tracks.map((track, index) => {
              const state = rowState(track);
              const local = tracksById[track.id];
              const task = taskFor(track.id);
              return (
                <li key={track.fileName} className={cx('archive-track', `archive-track--${state}`)}>
                  <span className="archive-track__index">{index + 1}</span>
                  <div className="archive-track__text">
                    <strong>{track.title}</strong>
                    <span>
                      {track.artists.join(', ') || item.creator || 'Unknown artist'}
                      {track.durationMs > 0 ? ` · ${formatDuration(track.durationMs)}` : ''}
                      {track.sizeBytes > 0 ? ` · ${formatBytes(track.sizeBytes)}` : ''}
                    </span>
                    <span className="archive-track__license">{track.license}{track.attribution ? ` · ${track.attribution}` : ''}</span>
                  </div>
                  <div className="archive-track__actions">
                    {state === 'playable' ? (
                      <button
                        type="button"
                        className="btn btn--primary btn--sm"
                        onClick={() => playContext(playableIds, { startTrackId: local?.id ?? track.id, recent: { type: 'album', id: `archive:${item.identifier}` } })}
                      >
                        <PlayIcon size={14} /> Play
                      </button>
                    ) : state === 'downloading' ? (
                      <span className="archive-track__state archive-track__state--downloading" role="status">
                        <DownloadIcon size={15} />
                        {task && task.totalBytes > 0
                          ? `${Math.round((task.bytesDownloaded / task.totalBytes) * 100)}%`
                          : task?.status === 'queued'
                            ? 'Queued'
                            : 'Downloading…'}
                      </span>
                    ) : state === 'paused' ? (
                      <span className="archive-track__state">
                        <button type="button" className="btn btn--outline btn--sm" onClick={() => navigate({ name: 'downloads' })}>
                          Paused — open Downloads
                        </button>
                      </span>
                    ) : state === 'failed' ? (
                      <button
                        type="button"
                        className="btn btn--outline btn--sm"
                        disabled={busyTrack === track.id}
                        onClick={() => void downloadTrack(track)}
                      >
                        <RefreshIcon size={14} /> Retry
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn--outline btn--sm"
                        disabled={busyTrack === track.id}
                        onClick={() => void downloadTrack(track)}
                      >
                        <DownloadIcon size={14} />
                        {busyTrack === track.id ? 'Starting…' : 'Download'}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        )}

        {item.truncated ? (
          <p className="settings-note">This release has more than 80 tracks; Muify lists the first 80 eligible tracks.</p>
        ) : null}

        <footer className="archive-credit">
          <CheckCircleIcon size={16} />
          <div>
            <strong>Licence &amp; attribution</strong>
            <p>
              {item.licenseLabel}. {item.creator ? `Credit: ${item.creator}. ` : ''}
              Downloaded tracks keep this credit and link to the original release. Verify the licence before redistributing.
            </p>
          </div>
        </footer>
      </div>
    </div>
  );
}
