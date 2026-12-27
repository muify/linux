import type { ReactNode } from 'react';
import { cx } from '../utils';
import { MoreIcon, PauseIcon, PlayIcon, ShuffleIcon } from './Icons';

interface DetailActionsProps {
  active: boolean;
  playing: boolean;
  canPlay: boolean;
  onPlay: () => void;
  onShuffle: () => void;
  onMore?: (button: HTMLElement) => void;
  moreLabel?: string;
  children?: ReactNode;
}

export function DetailActions({
  active,
  playing,
  canPlay,
  onPlay,
  onShuffle,
  onMore,
  moreLabel = 'More options',
  children
}: DetailActionsProps) {
  const showPause = active && playing;
  return (
    <div className="detail-actions">
      <button
        type="button"
        className={cx('hero-play', showPause && 'is-playing')}
        onClick={onPlay}
        disabled={!canPlay}
        aria-label={showPause ? 'Pause' : 'Play'}
        title={showPause ? 'Pause' : 'Play'}
      >
        {showPause ? <PauseIcon size={26} /> : <PlayIcon size={26} />}
      </button>
      <button
        type="button"
        className="hero-shuffle"
        onClick={onShuffle}
        disabled={!canPlay}
        aria-label="Shuffle play"
        title="Shuffle play"
      >
        <ShuffleIcon size={26} />
      </button>
      {children}
      {onMore ? (
        <button
          type="button"
          className="icon-btn detail-actions__more"
          onClick={(event) => onMore(event.currentTarget)}
          aria-label={moreLabel}
          title="More options"
        >
          <MoreIcon size={24} />
        </button>
      ) : null}
    </div>
  );
}
