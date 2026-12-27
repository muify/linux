import { useMemo } from 'react';
import { albumIdFor, artistIdFor, formatDate, formatDuration } from '../../../shared/library';
import type { Track } from '../../../shared/types';
import { useNavigation } from '../state/navigation';
import { usePlayer } from '../state/player';
import type { RecentInput } from '../state/player-logic';
import { cx } from '../utils';
import { CoverArt } from './CoverArt';
import { ClockIcon, MoreIcon, PauseIcon, PlayIcon } from './Icons';
import { useTrackMenu } from './menus';

export interface TrackListProps {
  tracks: Track[];
  /** Ordered ids that form the playback context (defaults to `tracks`). */
  contextIds?: string[];
  recent?: RecentInput;
  playlistId?: string;
  showAlbum?: boolean;
  showDateAdded?: boolean;
  showCover?: boolean;
  numberMode?: 'index' | 'track';
  label: string;
  className?: string;
  showHeader?: boolean;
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
  showHeader = true
}: TrackListProps) {
  const { currentEntry, state, playContext, togglePlay, playTrack } = usePlayer();
  const { navigate } = useNavigation();
  const { openTrackMenuAt, openTrackMenuFromButton } = useTrackMenu();

  const listIds = useMemo(() => contextIds ?? tracks.map((track) => track.id), [contextIds, tracks]);
  const menuOptions = useMemo(() => ({ listIds, recent, playlistId }), [listIds, recent, playlistId]);
  const currentTrackId = currentEntry?.trackId ?? null;

  const tableClass = cx(
    'track-list',
    showAlbum && 'track-list--album',
    showDateAdded && 'track-list--date',
    showCover && 'track-list--covers',
    className
  );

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
        {tracks.map((track, index) => {
          const isCurrent = currentTrackId === track.id;
          const isPlayingThis = isCurrent && state.isPlaying;
          const displayNumber = numberMode === 'track' && track.trackNumber ? track.trackNumber : index + 1;
          const handlePlay = () => {
            if (isCurrent) {
              togglePlay();
            } else {
              playContext(listIds, { startTrackId: track.id, recent });
            }
          };
          return (
            <div
              key={`${track.id}-${index}`}
              className={cx('track-row', isCurrent && 'is-current')}
              role="row"
              onDoubleClick={(event) => {
                if ((event.target as HTMLElement).closest('button, a, input')) return;
                if (isCurrent) togglePlay();
                else playTrack(track.id, { listIds, recent });
              }}
              onContextMenu={(event) => openTrackMenuAt(event, track, menuOptions)}
            >
              <div className="track-list__cell track-list__cell--index track-row__index" role="cell">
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
                  aria-label={isPlayingThis ? `Pause ${track.title}` : `Play ${track.title}`}
                  title={isPlayingThis ? 'Pause' : 'Play'}
                >
                  {isPlayingThis ? <PauseIcon size={16} /> : <PlayIcon size={16} />}
                </button>
              </div>

              <div className="track-list__cell track-list__cell--title track-row__title-cell" role="cell">
                {showCover ? (
                  <CoverArt kind="track" coverId={track.coverId} seed={track.album} className="track-row__cover" />
                ) : null}
                <div className="track-row__text">
                  <button
                    type="button"
                    className="track-row__title"
                    onClick={handlePlay}
                    title={`${isPlayingThis ? 'Pause' : 'Play'} ${track.title}`}
                  >
                    {track.title}
                  </button>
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
    </div>
  );
}
