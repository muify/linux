import { useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  albumIdFor,
  artistIdFor,
  formatBitrate,
  formatDuration,
  formatSampleRate
} from '../../../shared/library';
import type { Track } from '../../../shared/types';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { usePlayer } from '../state/player';
import { useUI } from '../state/ui';
import { cx } from '../utils';
import { CoverArt } from './CoverArt';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CloseIcon,
  GripIcon,
  HeadphonesIcon,
  MicIcon,
  MusicNoteIcon,
  PlayIcon,
  TrashIcon
} from './Icons';

export type NowPlayingTab = 'queue' | 'lyrics' | 'info';

interface NowPlayingPanelProps {
  tab: NowPlayingTab;
  onTabChange: (tab: NowPlayingTab) => void;
  onClose: () => void;
}

const TABS: Array<{ id: NowPlayingTab; label: string }> = [
  { id: 'queue', label: 'Queue' },
  { id: 'lyrics', label: 'Lyrics' },
  { id: 'info', label: 'Info' }
];

function fileNameOf(filePath: string): string {
  const parts = filePath.split('/');
  return parts[parts.length - 1] || filePath;
}

function Equalizer({ playing }: { playing: boolean }) {
  return (
    <span className={cx('eq eq--panel', playing && 'eq--playing')} aria-hidden="true">
      <i />
      <i />
      <i />
    </span>
  );
}

function QueueTab() {
  const {
    state,
    currentEntry,
    currentTrack,
    upcoming,
    playQueueIndex,
    moveUpcoming,
    removeFromQueue,
    clearUpcoming
  } = usePlayer();
  const { tracksById } = useLibrary();
  const { openContextMenu } = useUI();
  const [draggedUid, setDraggedUid] = useState<string | null>(null);
  const [overUid, setOverUid] = useState<string | null>(null);

  const upcomingRows = useMemo(() => {
    if (state.currentIndex < 0) return [];
    return upcoming
      .map((entry, offset) => ({ entry, index: state.currentIndex + 1 + offset, track: tracksById[entry.trackId] }))
      .filter((row): row is { entry: (typeof upcoming)[number]; index: number; track: Track } => Boolean(row.track));
  }, [upcoming, state.currentIndex, tracksById]);

  const removeRow = (uid: string, track: Track) => {
    removeFromQueue(uid);
  };

  return (
    <div className="queue-tab">
      {currentTrack ? (
        <section aria-label="Now playing">
          <h3 className="queue-heading">Now playing</h3>
          <div className="queue-row queue-row--current">
            <CoverArt kind="track" coverId={currentTrack.coverId} seed={currentTrack.album} className="queue-row__art" />
            <div className="queue-row__text">
              <span className="queue-row__title">{currentTrack.title}</span>
              <span className="queue-row__artist">{currentTrack.artist}</span>
            </div>
            <Equalizer playing={state.isPlaying} />
          </div>
        </section>
      ) : null}

      <section aria-label="Next up">
        <div className="queue-heading-row">
          <h3 className="queue-heading">
            Next up
            {upcomingRows.length > 0 ? <span className="queue-count">{upcomingRows.length}</span> : null}
          </h3>
          {upcomingRows.length > 0 ? (
            <button type="button" className="queue-clear" onClick={clearUpcoming} title="Remove all upcoming songs from the queue">
              Clear
            </button>
          ) : null}
        </div>

        {upcomingRows.length === 0 ? (
          <div className="panel-empty panel-empty--small">
            <span className="panel-empty__icon" aria-hidden="true">
              <MusicNoteIcon size={22} />
            </span>
            <p className="panel-empty__title">Nothing up next</p>
            <p className="panel-empty__text">
              Use the ⋯ menu on any song and choose “Add to queue” or “Play next” to line up what plays after this.
            </p>
          </div>
        ) : (
          <ol className="queue-list">
            {upcomingRows.map((row, position) => {
              const { entry, index, track } = row;
              const title = track.title;
              return (
                <li
                  key={entry.uid}
                  className={cx(
                    'queue-row',
                    'queue-row--upcoming',
                    draggedUid === entry.uid && 'is-dragging',
                    overUid === entry.uid && draggedUid && draggedUid !== entry.uid && 'is-drop-target'
                  )}
                  draggable
                  onDragStart={(event) => {
                    event.dataTransfer.effectAllowed = 'move';
                    event.dataTransfer.setData('text/plain', entry.uid);
                    setDraggedUid(entry.uid);
                  }}
                  onDragEnd={() => {
                    setDraggedUid(null);
                    setOverUid(null);
                  }}
                  onDragOver={(event) => {
                    if (!draggedUid) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'move';
                    if (overUid !== entry.uid) setOverUid(entry.uid);
                  }}
                  onDragLeave={() => {
                    if (overUid === entry.uid) setOverUid(null);
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    const sourceUid = draggedUid ?? event.dataTransfer.getData('text/plain');
                    const sourceIndex = state.queue.findIndex((item) => item.uid === sourceUid);
                    if (sourceIndex > state.currentIndex && sourceIndex !== index) {
                      moveUpcoming(sourceIndex, index);
                    }
                    setDraggedUid(null);
                    setOverUid(null);
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    openContextMenu(
                      { x: event.clientX, y: event.clientY },
                      [
                        {
                          label: 'Play now',
                          icon: <PlayIcon size={18} />,
                          onSelect: () => playQueueIndex(index)
                        },
                        {
                          label: 'Remove from queue',
                          icon: <TrashIcon size={18} />,
                          danger: true,
                          onSelect: () => removeRow(entry.uid, track)
                        }
                      ]
                    );
                  }}
                >
                  <span className="queue-row__grip" aria-hidden="true" title="Drag to reorder">
                    <GripIcon size={14} />
                  </span>
                  <button
                    type="button"
                    className="queue-row__main"
                    onClick={() => playQueueIndex(index)}
                    aria-label={`Play ${title} by ${track.artist} next`}
                    title={`Play ${title} now`}
                  >
                    <CoverArt kind="track" coverId={track.coverId} seed={track.album} className="queue-row__art" />
                    <span className="queue-row__text">
                      <span className="queue-row__title">{track.title}</span>
                      <span className="queue-row__artist">{track.artist}</span>
                    </span>
                  </button>
                  <span className="queue-row__duration">{formatDuration(track.durationMs)}</span>
                  <div className="queue-row__actions">
                    <button
                      type="button"
                      className="icon-btn icon-btn--small"
                      onClick={() => moveUpcoming(index, index - 1)}
                      disabled={position === 0}
                      aria-label={`Move ${title} up`}
                      title="Move up"
                    >
                      <ArrowUpIcon size={16} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn icon-btn--small"
                      onClick={() => moveUpcoming(index, index + 1)}
                      disabled={position === upcomingRows.length - 1}
                      aria-label={`Move ${title} down`}
                      title="Move down"
                    >
                      <ArrowDownIcon size={16} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn icon-btn--small"
                      onClick={() => removeRow(entry.uid, track)}
                      aria-label={`Remove ${title} from queue`}
                      title="Remove from queue"
                    >
                      <CloseIcon size={16} />
                    </button>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </section>
    </div>
  );
}

function LyricsTab({ track }: { track: Track }) {
  const lyrics = track.lyrics?.trim();
  if (!lyrics) {
    return (
      <div className="panel-empty">
        <span className="panel-empty__icon" aria-hidden="true">
          <MicIcon size={26} />
        </span>
        <p className="panel-empty__title">No lyrics in this file</p>
        <p className="panel-empty__text">
          Muify stays offline and never fetches lyrics from the internet. Lyrics embedded in a song’s tags will appear
          here automatically.
        </p>
      </div>
    );
  }
  return (
    <div className="lyrics-tab">
      <div className="lyrics-block selectable">{lyrics}</div>
      <p className="lyrics-source">Embedded lyrics from this file’s tags.</p>
    </div>
  );
}

function InfoTab({ track }: { track: Track }) {
  const rows: Array<[string, string]> = [
    ['Artist', track.artist],
    ['Album', track.album],
    ['Album artist', track.albumArtist],
    ['Year', track.year ? String(track.year) : '—'],
    ['Genre', track.genre ?? '—'],
    ['Format', track.format],
    ['Bitrate', formatBitrate(track.bitrate)],
    ['Sample rate', formatSampleRate(track.sampleRate)],
    ['File', fileNameOf(track.path)]
  ];
  return (
    <div className="info-tab">
      <dl className="info-list">
        {rows.map(([label, value]) => (
          <div key={label} className="info-list__row">
            <dt>{label}</dt>
            <dd className={label === 'File' ? 'selectable' : undefined} title={label === 'File' ? track.path : undefined}>
              {value}
            </dd>
          </div>
        ))}
      </dl>
      <p className="info-note">Played straight from your disk. Muify doesn’t upload or share your files.</p>
    </div>
  );
}

export function NowPlayingPanel({ tab, onTabChange, onClose }: NowPlayingPanelProps) {
  const { currentTrack, state } = usePlayer();
  const { navigate } = useNavigation();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const currentIndex = TABS.findIndex((item) => item.id === tab);
    let nextIndex = currentIndex;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % TABS.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + TABS.length) % TABS.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = TABS.length - 1;
    else return;
    event.preventDefault();
    onTabChange(TABS[nextIndex].id);
    tabRefs.current[nextIndex]?.focus();
  };

  return (
    <aside className="now-panel panel" aria-label="Now playing">
      <header className="now-panel__head">
        <span className="now-panel__eyebrow">Now playing</span>
        <button
          type="button"
          className="icon-btn now-panel__close"
          onClick={onClose}
          aria-label="Close now playing panel"
          title="Close now playing panel"
        >
          <CloseIcon size={20} />
        </button>
      </header>

      {currentTrack ? (
        <>
          <div className="now-panel__hero">
            <CoverArt
              kind="album"
              coverId={currentTrack.coverId}
              seed={currentTrack.album}
              className="now-panel__cover"
              alt={`${currentTrack.album} cover`}
            />
            <div className="now-panel__meta">
              <button
                type="button"
                className="now-panel__title"
                onClick={() => navigate({ name: 'album', id: albumIdFor(currentTrack.albumArtist, currentTrack.album) })}
                title={`${currentTrack.title} — go to album`}
              >
                {currentTrack.title}
              </button>
              <button
                type="button"
                className="text-link now-panel__artist"
                onClick={() => navigate({ name: 'artist', id: artistIdFor(currentTrack.artist) })}
                title={`Go to artist: ${currentTrack.artist}`}
              >
                {currentTrack.artist}
              </button>
              <button
                type="button"
                className="text-link now-panel__album"
                onClick={() => navigate({ name: 'album', id: albumIdFor(currentTrack.albumArtist, currentTrack.album) })}
                title={`Go to album: ${currentTrack.album}`}
              >
                {currentTrack.album}
                {currentTrack.year ? ` • ${currentTrack.year}` : ''}
              </button>
            </div>
          </div>

          <div className="now-panel__tabs" role="tablist" aria-label="Now playing details" onKeyDown={handleTabKeyDown}>
            {TABS.map((item, index) => (
              <button
                key={item.id}
                ref={(node) => {
                  tabRefs.current[index] = node;
                }}
                type="button"
                role="tab"
                id={`now-tab-${item.id}`}
                aria-selected={tab === item.id}
                aria-controls="now-tabpanel"
                tabIndex={tab === item.id ? 0 : -1}
                className={cx('now-panel__tab', tab === item.id && 'is-active')}
                onClick={() => onTabChange(item.id)}
              >
                {item.label}
                {item.id === 'queue' && state.queue.length - state.currentIndex - 1 > 0 ? (
                  <span className="now-panel__tab-count">{state.queue.length - state.currentIndex - 1}</span>
                ) : null}
              </button>
            ))}
          </div>

          <div
            className="now-panel__content"
            id="now-tabpanel"
            role="tabpanel"
            aria-labelledby={`now-tab-${tab}`}
            tabIndex={0}
          >
            {tab === 'queue' ? <QueueTab /> : null}
            {tab === 'lyrics' ? <LyricsTab track={currentTrack} /> : null}
            {tab === 'info' ? <InfoTab track={currentTrack} /> : null}
          </div>
        </>
      ) : (
        <div className="now-panel__empty">
          <span className="now-panel__empty-icon" aria-hidden="true">
            <HeadphonesIcon size={34} />
          </span>
          <p className="now-panel__empty-title">Nothing playing</p>
          <p className="now-panel__empty-text">
            Pick a song from your library and its artwork, queue, lyrics and file details will show up here.
          </p>
          <button type="button" className="btn btn--outline" onClick={() => navigate({ name: 'home' })}>
            Go to Home
          </button>
        </div>
      )}
    </aside>
  );
}
