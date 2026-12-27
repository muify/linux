import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  albumIdFor,
  artistIdFor,
  formatBitrate,
  formatDuration,
  formatSampleRate
} from '../../../shared/library';
import { parseLrc } from '../../../shared/lyrics';
import type { LyricsResult } from '../../../shared/catalog';
import type { Track } from '../../../shared/types';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { usePlayer } from '../state/player';
import { useUI } from '../state/ui';
import { cx, safeWebLink } from '../utils';
import { CoverArt } from './CoverArt';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CloseIcon,
  ExternalLinkIcon,
  GripIcon,
  HeadphonesIcon,
  HeartIcon,
  MicIcon,
  MusicNoteIcon,
  PlayIcon,
  RefreshIcon,
  TrashIcon
} from './Icons';

export type NowPlayingTab = 'queue' | 'lyrics' | 'info';

const MAX_VISIBLE_UPCOMING = 200;
const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2];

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
  if (!filePath) return 'Not downloaded (metadata only)';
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
  const visibleUpcomingRows = upcomingRows.length > MAX_VISIBLE_UPCOMING ? upcomingRows.slice(0, MAX_VISIBLE_UPCOMING) : upcomingRows;

  return (
    <div className="queue-tab">
      {currentTrack ? (
        <section aria-label="Now playing">
          <h3 className="queue-heading">Playing now</h3>
          <div className="queue-row queue-row--current">
            <CoverArt kind="track" coverId={currentTrack.coverId} coverUrl={currentTrack.coverUrl} seed={currentTrack.album} className="queue-row__art" />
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
          <>
            <ol className="queue-list">
              {visibleUpcomingRows.map((row, position) => {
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
                            onSelect: () => removeFromQueue(entry.uid)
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
                      <CoverArt kind="track" coverId={track.coverId} coverUrl={track.coverUrl} seed={track.album} className="queue-row__art" />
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
                        onClick={() => removeFromQueue(entry.uid)}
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
            {upcomingRows.length > visibleUpcomingRows.length ? (
              <p className="queue-more">
                Showing the first {visibleUpcomingRows.length} of {upcomingRows.length.toLocaleString()} upcoming songs. They will
                all keep playing in order.
              </p>
            ) : null}
          </>
        )}
      </section>
    </div>
  );
}

function LyricsTab({ track }: { track: Track }) {
  const { state, seek } = usePlayer();
  const [remote, setRemote] = useState<LyricsResult | null | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const activeRef = useRef<HTMLButtonElement | null>(null);

  const embedded = track.lyrics?.trim() ?? '';
  const embeddedLines = useMemo(() => (embedded ? parseLrc(embedded) : []), [embedded]);

  useEffect(() => {
    if (embedded) return;
    let alive = true;
    setLoading(true);
    setError(null);
    setRemote(undefined);
    window.muify
      .fetchLyrics(track.id)
      .then((result) => {
        if (!alive) return;
        setRemote(result);
        setLoading(false);
      })
      .catch(() => {
        if (!alive) return;
        setError('Lyrics could not be fetched right now. Check your connection and try again.');
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [attempt, embedded, track.id]);

  const synced = embedded ? embeddedLines : remote?.synced ?? [];
  const plain = embedded ? (embeddedLines.length > 0 ? '' : embedded) : remote?.plain ?? '';
  const instrumental = Boolean(remote?.instrumental && !embedded);
  const activeIndex = useMemo(() => {
    if (synced.length === 0) return -1;
    let index = -1;
    for (let i = 0; i < synced.length; i += 1) {
      if (synced[i].timeMs <= state.positionMs + 150) index = i;
      else break;
    }
    return index;
  }, [state.positionMs, synced]);

  useEffect(() => {
    if (activeIndex < 0) return;
    activeRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [activeIndex]);

  if (embedded && synced.length === 0 && plain) {
    return (
      <div className="lyrics-tab">
        <div className="lyrics-block selectable">{plain}</div>
        <p className="lyrics-source">Embedded lyrics from this file’s tags (unsynced).</p>
      </div>
    );
  }

  if (!embedded && loading) {
    return (
      <div className="panel-empty">
        <span className="spinner" aria-hidden="true" />
        <p className="panel-empty__title">Looking up lyrics…</p>
        <p className="panel-empty__text">Searching LRCLIB for synced or plain lyrics matching this track.</p>
      </div>
    );
  }

  if (!embedded && error) {
    return (
      <div className="panel-empty">
        <span className="panel-empty__icon" aria-hidden="true">
          <MicIcon size={26} />
        </span>
        <p className="panel-empty__title">Couldn’t fetch lyrics</p>
        <p className="panel-empty__text">{error}</p>
        <button type="button" className="btn btn--outline btn--sm" onClick={() => setAttempt((value) => value + 1)}>
          <RefreshIcon size={15} />
          Try again
        </button>
      </div>
    );
  }

  if (instrumental) {
    return (
      <div className="panel-empty">
        <span className="panel-empty__icon" aria-hidden="true">
          <MusicNoteIcon size={26} />
        </span>
        <p className="panel-empty__title">Instrumental track</p>
        <p className="panel-empty__text">LRCLIB marks this recording as having no lyrics.</p>
      </div>
    );
  }

  if (!embedded && remote === null) {
    return (
      <div className="panel-empty">
        <span className="panel-empty__icon" aria-hidden="true">
          <MicIcon size={26} />
        </span>
        <p className="panel-empty__title">No lyrics found</p>
        <p className="panel-empty__text">
          Nothing on LRCLIB matched this track closely enough. Embedded lyrics will show here automatically if present.
        </p>
        <button type="button" className="btn btn--outline btn--sm" onClick={() => setAttempt((value) => value + 1)}>
          <RefreshIcon size={15} />
          Search again
        </button>
      </div>
    );
  }

  if (synced.length > 0) {
    return (
      <div className="lyrics-tab">
        <div className="lyrics-synced" aria-label="Synced lyrics">
          {synced.map((line, index) => (
            <button
              key={`${line.timeMs}-${index}`}
              ref={index === activeIndex ? activeRef : undefined}
              type="button"
              className={cx('lyrics-line', index === activeIndex && 'is-active')}
              onClick={() => seek(line.timeMs)}
              aria-current={index === activeIndex ? 'true' : undefined}
              title="Tap to jump to this line"
            >
              {line.text}
            </button>
          ))}
        </div>
        <p className="lyrics-source">{embedded ? 'Synced lyrics embedded in this file.' : 'Synced lyrics from LRCLIB.'}</p>
      </div>
    );
  }

  return (
    <div className="lyrics-tab">
      <div className="lyrics-block selectable">{plain || 'No lyrics found for this song.'}</div>
      <p className="lyrics-source">{embedded ? 'Embedded lyrics from this file’s tags.' : 'Lyrics from LRCLIB.'}</p>
    </div>
  );
}

function InfoTab({ track }: { track: Track }) {
  const sourceLink = track.sourceUrl ?? track.cloud?.sourceUrl ?? null;
  const rows: Array<[string, string]> = [
    ['Artist', track.artist],
    ['Album', track.album],
    ['Album artist', track.albumArtist || '—'],
    ['Year', track.year ? String(track.year) : '—'],
    ['Release date', track.releaseDate ?? '—'],
    ['Album type', track.albumType ?? '—'],
    ['Genre', track.genre ?? (track.genres && track.genres.length > 0 ? track.genres.join(', ') : '—')],
    ['Label', track.label ?? '—'],
    ['Format', track.format || '—'],
    ['Bitrate', formatBitrate(track.bitrate)],
    ['Sample rate', formatSampleRate(track.sampleRate)],
    ['Source', track.source ?? 'local'],
    ['ISRC', track.isrc ?? '—'],
    ['MusicBrainz', track.mbid ?? '—'],
    ['License', track.license ?? track.cloud?.license ?? '—'],
    ['Attribution', track.attribution ?? '—'],
    ['Enriched by', track.enrichmentSources && track.enrichmentSources.length > 0 ? track.enrichmentSources.join(', ') : '—'],
    ['File', fileNameOf(track.path)]
  ];
  return (
    <div className="info-tab">
      <dl className="info-list">
        {rows.map(([label, value]) => (
          <div key={label} className="info-list__row">
            <dt>{label}</dt>
            <dd className={label === 'File' || label === 'Attribution' ? 'selectable' : undefined} title={label === 'File' ? track.path : value}>
              {value || '—'}
            </dd>
          </div>
        ))}
      </dl>
      {sourceLink ? (
        <button type="button" className="btn btn--outline btn--sm" onClick={() => safeWebLink(sourceLink)}>
          <ExternalLinkIcon size={15} />
          Open source page
        </button>
      ) : null}
      <p className="info-note">
        {track.path
          ? 'Played from your local file or media cache. Muify doesn’t upload or share your files.'
          : 'Metadata-only track — no audio is stored locally yet. Add audio from a licensed source, cloud archive or device.'}
      </p>
    </div>
  );
}

export function NowPlayingPanel({ tab, onTabChange, onClose }: NowPlayingPanelProps) {
  const { currentTrack, state, setSleepTimer, sleepTimerEndsAt, sleepTimerAtTrackEnd } = usePlayer();
  const { settings, updateSettings, isLiked, toggleLiked } = useLibrary();
  const { navigate } = useNavigation();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const liked = currentTrack ? isLiked(currentTrack.id) : false;
  const sleepRemainingMin = sleepTimerEndsAt ? Math.max(1, Math.ceil((sleepTimerEndsAt - Date.now()) / 60000)) : null;
  const sleepValue = sleepTimerAtTrackEnd
    ? 'track'
    : sleepRemainingMin !== null
      ? [15, 30, 45, 60].includes(sleepRemainingMin)
        ? String(sleepRemainingMin)
        : 'custom'
      : 'off';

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

  const handleSleepChange = (value: string) => {
    if (value === 'off') {
      setSleepTimer(null);
      return;
    }
    if (value === 'track') {
      setSleepTimer(null, true);
      return;
    }
    const minutes = Number(value);
    if (Number.isFinite(minutes) && minutes > 0) setSleepTimer(minutes);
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
              coverUrl={currentTrack.coverUrl}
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
              <div className="now-panel__tools">
                <button
                  type="button"
                  className={cx('icon-btn now-panel__like', liked && 'is-active')}
                  onClick={() => void toggleLiked(currentTrack.id)}
                  aria-pressed={liked}
                  aria-label={liked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
                  title={liked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
                >
                  <HeartIcon size={18} filled={liked} />
                </button>
                <label className="now-panel__select">
                  <span>Speed</span>
                  <select
                    value={String(settings.playbackSpeed)}
                    onChange={(event) => void updateSettings({ playbackSpeed: Number(event.target.value) })}
                    aria-label="Playback speed"
                  >
                    {SPEED_OPTIONS.map((speed) => (
                      <option key={speed} value={String(speed)}>
                        {speed}×
                      </option>
                    ))}
                  </select>
                </label>
                <label className="now-panel__select">
                  <span>Sleep</span>
                  <select value={sleepValue} onChange={(event) => handleSleepChange(event.target.value)} aria-label="Sleep timer">
                    <option value="off">Off</option>
                    <option value="15">15 min</option>
                    <option value="30">30 min</option>
                    <option value="45">45 min</option>
                    <option value="60">60 min</option>
                    <option value="track">End of track</option>
                    {sleepValue === 'custom' && sleepRemainingMin !== null ? (
                      <option value="custom">Active ({sleepRemainingMin} min left)</option>
                    ) : null}
                  </select>
                </label>
              </div>
              {currentTrack.source && currentTrack.source !== 'local' ? (
                <span className="now-panel__source">Source: {currentTrack.source}</span>
              ) : null}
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
            {tab === 'lyrics' ? <LyricsTab key={currentTrack.id} track={currentTrack} /> : null}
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
