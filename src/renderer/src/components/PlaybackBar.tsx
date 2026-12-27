import { useEffect, useRef, useState } from 'react';
import { albumIdFor, artistIdFor, formatDuration } from '../../../shared/library';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { usePlayer } from '../state/player';
import { cx } from '../utils';
import { CoverArt } from './CoverArt';
import {
  AlertIcon,
  CheckIcon,
  CloseIcon,
  HeartIcon,
  MusicNoteIcon,
  NextIcon,
  PanelRightIcon,
  PauseIcon,
  PlayIcon,
  PrevIcon,
  QueueIcon,
  RepeatIcon,
  RepeatOneIcon,
  ShuffleIcon,
  SpeakerIcon,
  VolumeHighIcon,
  VolumeLowIcon,
  VolumeMuteIcon
} from './Icons';
import type { NowPlayingTab } from './NowPlayingPanel';
import { RangeSlider } from './RangeSlider';

interface PlaybackBarProps {
  panelOpen: boolean;
  panelTab: NowPlayingTab;
  onTogglePanel: () => void;
  onOpenQueue: () => void;
}

export function PlaybackBar({ panelOpen, panelTab, onTogglePanel, onOpenQueue }: PlaybackBarProps) {
  const {
    state,
    currentTrack,
    currentEntry,
    canNext,
    togglePlay,
    next,
    prev,
    seek,
    setVolume,
    toggleMute,
    toggleShuffle,
    cycleRepeat,
    clearError
  } = usePlayer();
  const { isLiked, toggleLiked } = useLibrary();
  const { navigate } = useNavigation();
  const [deviceOpen, setDeviceOpen] = useState(false);
  const deviceWrapRef = useRef<HTMLDivElement>(null);
  const deviceButtonRef = useRef<HTMLButtonElement>(null);
  const devicePopoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!deviceOpen) return;
    const handlePointer = (event: PointerEvent) => {
      if (!deviceWrapRef.current?.contains(event.target as Node)) setDeviceOpen(false);
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDeviceOpen(false);
        deviceButtonRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', handlePointer);
    document.addEventListener('keydown', handleKey);
    devicePopoverRef.current?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener('pointerdown', handlePointer);
      document.removeEventListener('keydown', handleKey);
    };
  }, [deviceOpen]);

  const hasTrack = Boolean(currentTrack && currentEntry);
  const liked = currentTrack ? isLiked(currentTrack.id) : false;
  const duration = state.durationMs;
  const position = duration > 0 ? Math.min(state.positionMs, duration) : state.positionMs;
  const sliderMax = Math.max(duration, 1);
  const effectiveVolume = state.muted ? 0 : state.volume;
  const volumePercent = Math.round(effectiveVolume * 100);
  const VolumeIcon = effectiveVolume === 0 ? VolumeMuteIcon : effectiveVolume < 0.5 ? VolumeLowIcon : VolumeHighIcon;

  const repeatTitle =
    state.repeat === 'off' ? 'Repeat: off' : state.repeat === 'all' ? 'Repeat: all songs' : 'Repeat: one song';
  const repeatAction =
    state.repeat === 'off' ? 'Turn on repeat' : state.repeat === 'all' ? 'Repeat this song' : 'Turn repeat off';

  return (
    <footer className="playbar" aria-label="Playback controls">
      {state.error ? (
        <div className="playbar__error" role="alert">
          <AlertIcon size={16} />
          <span>{state.error}</span>
          <button type="button" className="icon-btn icon-btn--small" onClick={clearError} aria-label="Dismiss playback error">
            <CloseIcon size={14} />
          </button>
        </div>
      ) : null}

      <div className="playbar__left">
        {currentTrack ? (
          <>
            <button
              type="button"
              className="playbar__art-btn"
              onClick={() => navigate({ name: 'album', id: albumIdFor(currentTrack.albumArtist, currentTrack.album) })}
              aria-label={`Open album ${currentTrack.album}`}
              title={`${currentTrack.album} — open album`}
            >
              <CoverArt kind="track" coverId={currentTrack.coverId} seed={currentTrack.album} className="playbar__art" />
            </button>
            <div className="playbar__meta">
              <button
                type="button"
                className="playbar__title"
                onClick={() => navigate({ name: 'album', id: albumIdFor(currentTrack.albumArtist, currentTrack.album) })}
                title={currentTrack.title}
              >
                {currentTrack.title}
              </button>
              <button
                type="button"
                className="text-link playbar__artist"
                onClick={() => navigate({ name: 'artist', id: artistIdFor(currentTrack.artist) })}
                title={`Go to artist: ${currentTrack.artist}`}
              >
                {currentTrack.artist}
              </button>
            </div>
            <button
              type="button"
              className={cx('icon-btn playbar__like', liked && 'is-active')}
              onClick={() => void toggleLiked(currentTrack.id)}
              aria-pressed={liked}
              aria-label={liked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
              title={liked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
            >
              <HeartIcon size={20} filled={liked} />
            </button>
          </>
        ) : (
          <>
            <span className="playbar__art playbar__art--empty" aria-hidden="true">
              <MusicNoteIcon size={22} />
            </span>
            <div className="playbar__meta">
              <span className="playbar__title playbar__title--muted">Nothing playing</span>
              <span className="playbar__artist playbar__artist--muted">Pick a song to begin</span>
            </div>
          </>
        )}
      </div>

      <div className="playbar__center">
        <div className="playbar__controls" role="group" aria-label="Playback">
          <button
            type="button"
            className={cx('player-btn', state.shuffle && 'player-btn--active')}
            onClick={toggleShuffle}
            disabled={!hasTrack}
            aria-pressed={state.shuffle}
            aria-label={state.shuffle ? 'Turn shuffle off' : 'Turn shuffle on'}
            title={state.shuffle ? 'Shuffle: on' : 'Shuffle: off'}
          >
            <ShuffleIcon size={20} />
          </button>
          <button
            type="button"
            className="player-btn"
            onClick={prev}
            disabled={!hasTrack}
            aria-label="Previous song"
            title="Previous"
          >
            <PrevIcon size={22} />
          </button>
          <button
            type="button"
            className="play-btn"
            onClick={togglePlay}
            disabled={!hasTrack}
            aria-label={state.isPlaying ? 'Pause' : 'Play'}
            title={state.isPlaying ? 'Pause (Space)' : 'Play (Space)'}
          >
            {state.isPlaying ? <PauseIcon size={19} /> : <PlayIcon size={19} className="play-btn__icon" />}
          </button>
          <button
            type="button"
            className="player-btn"
            onClick={next}
            disabled={!hasTrack || !canNext}
            aria-label="Next song"
            title="Next"
          >
            <NextIcon size={22} />
          </button>
          <button
            type="button"
            className={cx('player-btn', state.repeat !== 'off' && 'player-btn--active')}
            onClick={cycleRepeat}
            disabled={!hasTrack}
            aria-label={`${repeatTitle}. ${repeatAction}`}
            title={`${repeatTitle} — click for: ${repeatAction}`}
          >
            {state.repeat === 'one' ? <RepeatOneIcon size={20} /> : <RepeatIcon size={20} />}
          </button>
        </div>
        <div className="playbar__seek">
          <span className="playbar__time" aria-hidden="true">
            {formatDuration(hasTrack ? position : 0)}
          </span>
          <RangeSlider
            className="seek-slider"
            value={hasTrack ? position : 0}
            max={hasTrack ? sliderMax : 1}
            step={1000}
            onChange={(value) => seek(value)}
            label="Seek"
            valueText={`${formatDuration(position)} of ${formatDuration(duration)}`}
            disabled={!hasTrack || duration <= 0}
          />
          <span className="playbar__time" aria-hidden="true">
            {formatDuration(hasTrack ? duration : 0)}
          </span>
        </div>
      </div>

      <div className="playbar__right">
        <button
          type="button"
          className={cx('icon-btn playbar__toggle', panelOpen && panelTab === 'queue' && 'is-active')}
          onClick={onOpenQueue}
          aria-pressed={panelOpen && panelTab === 'queue'}
          aria-label="Queue"
          title="Queue"
        >
          <QueueIcon size={20} />
        </button>
        <button
          type="button"
          className={cx('icon-btn playbar__toggle', panelOpen && 'is-active')}
          onClick={onTogglePanel}
          aria-pressed={panelOpen}
          aria-label={panelOpen ? 'Close now playing view' : 'Open now playing view'}
          title={panelOpen ? 'Hide now playing view' : 'Show now playing view'}
        >
          <PanelRightIcon size={20} />
        </button>

        <div className="playbar__device" ref={deviceWrapRef}>
          <button
            ref={deviceButtonRef}
            type="button"
            className={cx('icon-btn playbar__toggle', deviceOpen && 'is-active')}
            onClick={() => setDeviceOpen((open) => !open)}
            aria-haspopup="dialog"
            aria-expanded={deviceOpen}
            aria-label="Audio output device"
            title="Audio output"
          >
            <SpeakerIcon size={20} />
          </button>
          {deviceOpen ? (
            <div
              ref={devicePopoverRef}
              className="device-popover"
              role="dialog"
              aria-label="Audio output"
              tabIndex={-1}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.stopPropagation();
                  setDeviceOpen(false);
                  deviceButtonRef.current?.focus();
                }
              }}
            >
              <p className="device-popover__eyebrow">Audio output</p>
              <div className="device-popover__device">
                <span className="device-popover__check" aria-hidden="true">
                  <CheckIcon size={16} />
                </span>
                <span className="device-popover__device-text">
                  <strong>System audio output</strong>
                  <span>This computer</span>
                </span>
                <span className="device-popover__badge">Active</span>
              </div>
              <p className="device-popover__note">
                Muify plays straight from your disk through your computer’s default sound output. To switch speakers or
                headphones, change the output device in your system sound settings.
              </p>
            </div>
          ) : null}
        </div>

        <div className="playbar__volume">
          <button
            type="button"
            className="icon-btn playbar__toggle"
            onClick={toggleMute}
            aria-pressed={state.muted}
            aria-label={state.muted ? 'Unmute' : 'Mute'}
            title={state.muted ? 'Unmute' : 'Mute'}
          >
            <VolumeIcon size={20} />
          </button>
          <RangeSlider
            className="volume-slider"
            value={volumePercent}
            max={100}
            step={1}
            onChange={(value) => setVolume(value / 100)}
            label="Volume"
            valueText={`${volumePercent}%`}
          />
        </div>
      </div>
    </footer>
  );
}
