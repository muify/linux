import { useEffect, useMemo, useState } from 'react';
import { albumIdFor, artistIdFor, formatDate, formatDuration } from '../../../shared/library';
import type { Track } from '../../../shared/types';
import { useActivity } from '../state/activity';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { usePlayer } from '../state/player';
import type { RecentInput } from '../state/player-logic';
import { useToast } from '../state/toast';
import { cx } from '../utils';
import { CoverArt } from './CoverArt';
import { AlertIcon, ClockIcon, DownloadIcon, GripIcon, MoreIcon, PauseIcon, PlayIcon } from './Icons';
import { useTrackMenu } from './menus';

const TRACK_PAGE_SIZE = 200;

export interface TrackListProps {
  tracks: Track[];
  /** Ordered ids that form the playback context (defaults to `tracks`). */
  contextIds?: string[];
  recent?: RecentInput;
  playlistId?: string;
  showAlbum?: boolean;
  showDateAdded?: boolean;
  showCover?: boolean;
  showHeader?: boolean;
  numberMode?: 'index' | 'track';
  label: string;
  className?: string;
  reorderable?: boolean;
  onReorder?: (fromIndex: number, toIndex: number) => void;
}

export function TrackList({
  tracks,
  contextIds,
  recent,
  playlistId,
  showAlbum = false,
  showDateAdded = false,
  showCover = true,
  numberMode = 'index',
  label,
  className,
  showHeader = true,
  reorderable = false,
  onReorder
}: TrackListProps) {
  const { currentEntry, state, playContext, togglePlay, playTrack } = usePlayer();
  const { isTrackPlayable, smartDownload, enqueueTrackDownload } = useLibrary();
  const { downloadTaskFor, smartStateFor } = useActivity();
  const { navigate } = useNavigation();
  const { toast } = useToast();
  const { openTrackMenuAt, openTrackMenuFromButton } = useTrackMenu();
  const [visibleCount, setVisibleCount] = useState(TRACK_PAGE_SIZE);
  const [draggedIndex, setDraggedIndex] = useState<number | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);

  useEffect(() => {
    setVisibleCount(TRACK_PAGE_SIZE);
  }, [tracks, label]);

  const visibleTracks = tracks.length > visibleCount ? tracks.slice(0, visibleCount) : tracks;
  const remaining = tracks.length - visibleTracks.length;

  const listIds = useMemo(() => contextIds ?? tracks.map((track) => track.id), [contextIds, tracks]);
  const menuOptions = useMemo(() => ({ listIds, recent, playlistId }), [listIds, recent, playlistId]);
  const currentTrackId = currentEntry?.trackId ?? null;
  const reordering = reorderable && Boolean(onReorder);
  const dragging = draggedIndex !== null && reordering;

  const tableClass = cx(
    'track-list',
    showAlbum && 'track-list--album',
    showDateAdded && 'track-list--date',
    showCover && 'track-list--covers',
    reordering && 'track-list--reordering',
    className
  );

  const activateTrack = (track: Track) => {
    if (currentTrackId === track.id && isTrackPlayable(track)) {
      togglePlay();
      return;
    }
    const playable = isTrackPlayable(track);
    if (playable) {
      playContext(listIds, { startTrackId: track.id, recent });
      return;
    }
    const task = downloadTaskFor(track.id);
    if (task && (task.status === 'queued' || task.status === 'downloading' || task.status === 'paused')) {
      toast(
        task.status === 'paused'
          ? `“${track.title}” is paused in Downloads. Resume it there to continue.`
          : `“${track.title}” is ${task.status === 'queued' ? 'waiting' : 'downloading'} in Downloads.`,
        'info'
      );
      return;
    }
    const smart = smartStateFor(track.id);
    if (smart && (smart.phase === 'queued' || smart.phase === 'searching' || smart.phase === 'downloading')) {
      toast(smart.message || 'Looking for a licensed source…', 'info');
      return;
    }
    if (track.downloadUrl) {
      void enqueueTrackDownload(track.id);
    } else {
      void smartDownload(track.id);
    }
  };

  const statusFor = (track: Track): { label: string; kind: 'downloading' | 'queued' | 'paused' | 'failed' | 'remote' } | null => {
    const task = downloadTaskFor(track.id);
    if (task) {
      if (task.status === 'downloading') return { label: task.totalBytes > 0 ? `Downloading ${Math.round((task.bytesDownloaded / task.totalBytes) * 100)}%` : 'Downloading…', kind: 'downloading' };
      if (task.status === 'queued') return { label: 'Waiting to download', kind: 'queued' };
      if (task.status === 'paused') return { label: 'Download paused', kind: 'paused' };
      if (task.status === 'failed') return { label: task.error || 'Download failed', kind: 'failed' };
    }
    const smart = smartStateFor(track.id);
    if (smart) {
      if (smart.phase === 'searching' || smart.phase === 'queued') return { label: smart.message || 'Finding a licensed source…', kind: 'queued' };
      if (smart.phase === 'downloading') return { label: smart.message || `Downloading ${smart.sourceLabel || ''}…`.trim(), kind: 'downloading' };
      if (smart.phase === 'paused') return { label: smart.message || 'Download paused', kind: 'paused' };
      if (smart.phase === 'failed') return { label: smart.message || 'Download failed', kind: 'failed' };
    }
    if (!isTrackPlayable(track)) return { label: 'Not on this computer — activate to download', kind: 'remote' };
    return null;
  };

  return (
    <div className={tableClass} role="table" aria-label={label}>
      {showHeader ? (
        <div className="track-list__head" role="row">
          <div className="track-list__cell track-list__cell--index" role="columnheader" aria-label="Track number">
            #
          </div>
          <div className="track-list__cell track-list__cell--title" role="columnheader">
            Title
          </div>
          {showAlbum ? (
            <div className="track-list__cell track-list__cell--album" role="columnheader">
              Album
            </div>
          ) : null}
          {showDateAdded ? (
            <div className="track-list__cell track-list__cell--date" role="columnheader">
              Date added
            </div>
          ) : null}
          <div className="track-list__cell track-list__cell--duration" role="columnheader" aria-label="Duration" title="Duration">
            <ClockIcon size={16} />
          </div>
          <div className="track-list__cell track-list__cell--more" role="columnheader" aria-label="Options" />
        </div>
      ) : null}

      <div className="track-list__body" role="rowgroup">
        {visibleTracks.map((track, index) => {
          const isCurrent = currentTrackId === track.id;
          const isPlayingThis = isCurrent && state.isPlaying;
          const status = statusFor(track);
          const displayNumber = numberMode === 'track' && track.trackNumber ? track.trackNumber : index + 1;
          const statusTitle = status?.label;
          const handlePlay = () => activateTrack(track);
          return (
            <div
              key={`${track.id}-${index}`}
              className={cx(
                'track-row',
                isCurrent && 'is-current',
                status && `track-row--${status.kind}`,
                dragging && draggedIndex === index && 'is-dragging',
                dragging && overIndex === index && draggedIndex !== index && 'is-drop-target'
              )}
              role="row"
              draggable={Boolean(reorderable && onReorder)}
              onDragStart={(event) => {
                if (!reorderable || !onReorder) return;
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', String(index));
                setDraggedIndex(index);
              }}
              onDragEnd={() => {
                setDraggedIndex(null);
                setOverIndex(null);
              }}
              onDragOver={(event) => {
                if (!dragging) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                if (overIndex !== index) setOverIndex(index);
              }}
              onDragLeave={() => {
                if (overIndex === index) setOverIndex(null);
              }}
              onDrop={(event) => {
                if (!dragging || !onReorder) return;
                event.preventDefault();
                const from = draggedIndex;
                setDraggedIndex(null);
                setOverIndex(null);
                if (from !== null && from !== index) onReorder(from, index);
              }}
              onDoubleClick={(event) => {
                if ((event.target as HTMLElement).closest('button, a, input')) return;
                activateTrack(track);
              }}
              onContextMenu={(event) => openTrackMenuAt(event, track, menuOptions)}
            >
              <div className="track-list__cell track-list__cell--index track-row__index" role="cell">
                {reorderable && onReorder ? (
                  <span className="track-row__grip" aria-hidden="true" title="Drag to reorder">
                    <GripIcon size={14} />
                  </span>
                ) : null}
                <span className="track-row__num" aria-hidden="true">
                  {displayNumber}
                </span>
                {isCurrent ? (
                  <span className={cx('eq', isPlayingThis && 'eq--playing')} aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                ) : null}
                <button
                  type="button"
                  className="track-row__index-btn"
                  onClick={handlePlay}
                  aria-label={
                    isPlayingThis
                      ? `Pause ${track.title}`
                      : status?.kind === 'remote'
                        ? `Download ${track.title}`
                        : `Play ${track.title}`
                  }
                  title={isPlayingThis ? 'Pause' : status?.kind === 'remote' ? 'Download missing audio' : 'Play'}
                >
                  {isPlayingThis ? (
                    <PauseIcon size={16} />
                  ) : status && (status.kind === 'downloading' || status.kind === 'queued' || status.kind === 'paused') ? (
                    <DownloadIcon size={16} />
                  ) : status?.kind === 'remote' ? (
                    <DownloadIcon size={16} />
                  ) : status?.kind === 'failed' ? (
                    <AlertIcon size={16} />
                  ) : (
                    <PlayIcon size={16} />
                  )}
                </button>
              </div>

              <div className="track-list__cell track-list__cell--title track-row__title-cell" role="cell">
                {showCover ? (
                  <CoverArt
                    kind="track"
                    coverId={track.coverId}
                    coverUrl={track.coverUrl}
                    seed={track.album}
                    className="track-row__cover"
                  />
                ) : null}
                <div className="track-row__text">
                  <button
                    type="button"
                    className="track-row__title"
                    onClick={handlePlay}
                    title={statusTitle ?? `${isPlayingThis ? 'Pause' : 'Play'} ${track.title}`}
                  >
                    {track.title}
                    {track.explicit ? <span className="track-row__explicit" aria-label="Explicit">E</span> : null}
                  </button>
                  <div className="track-row__sub">
                    <button
                      type="button"
                      className="text-link track-row__artist"
                      onClick={(event) => {
                        event.stopPropagation();
                        navigate({ name: 'artist', id: artistIdFor(track.artist) });
                      }}
                      title={`Go to artist: ${track.artist}`}
                    >
                      {track.artist}
                    </button>
                    {status ? (
                      <span className={cx('track-row__status', `track-row__status--${status.kind}`)} title={status.label}>
                        {status.kind === 'failed' ? <AlertIcon size={12} /> : status.kind === 'remote' ? <DownloadIcon size={12} /> : null}
                        {status.kind === 'remote'
                          ? 'Not downloaded'
                          : status.kind === 'queued'
                            ? 'Finding source…'
                            : status.kind === 'paused'
                              ? 'Paused'
                              : status.kind === 'failed'
                                ? 'Failed'
                                : status.label}
                      </span>
                    ) : null}
                  </div>
                </div>
              </div>

              {showAlbum ? (
                <div className="track-list__cell track-list__cell--album" role="cell">
                  <button
                    type="button"
                    className="text-link track-row__album"
                    onClick={(event) => {
                      event.stopPropagation();
                      navigate({ name: 'album', id: albumIdFor(track.albumArtist, track.album) });
                    }}
                    title={`Go to album: ${track.album}`}
                  >
                    {track.album}
                  </button>
                </div>
              ) : null}

              {showDateAdded ? (
                <div className="track-list__cell track-list__cell--date track-row__date" role="cell">
                  {formatDate(track.addedAt)}
                </div>
              ) : null}

              <div className="track-list__cell track-list__cell--duration track-row__duration" role="cell">
                {formatDuration(track.durationMs)}
              </div>

              <div className="track-list__cell track-list__cell--more" role="cell">
                <button
                  type="button"
                  className="icon-btn track-row__more"
                  aria-label={`More options for ${track.title}`}
                  title="More options"
                  onClick={(event) => {
                    event.stopPropagation();
                    openTrackMenuFromButton(event.currentTarget, track, menuOptions);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                      event.preventDefault();
                      event.stopPropagation();
                      openTrackMenuFromButton(event.currentTarget, track, menuOptions);
                    }
                  }}
                >
                  <MoreIcon size={18} />
                </button>
              </div>
            </div>
          );
        })}
      </div>
      {remaining > 0 ? (
        <div className="track-list__more">
          <button
            type="button"
            className="btn btn--outline btn--sm"
            onClick={() => setVisibleCount((count) => count + TRACK_PAGE_SIZE)}
          >
            Show {Math.min(TRACK_PAGE_SIZE, remaining)} more of {remaining.toLocaleString()} remaining
          </button>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => setVisibleCount(tracks.length)}>
            Show all {tracks.length.toLocaleString()}
          </button>
        </div>
      ) : null}
    </div>
  );
}
