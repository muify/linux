import type { ReactNode } from 'react';
import { cx } from '../utils';
import { useI18n } from '../i18n';
import { CloudCheckIcon, CloudUploadIcon, DownloadArrowIcon, MoreIcon, PauseIcon, PlayIcon, ShuffleIcon } from './Icons';

export type HeroDownloadStatus = 'idle' | 'downloading' | 'downloaded';
export type HeroCloudStatus = 'idle' | 'syncing' | 'synced';

export interface DetailDownloadAction {
  status: HeroDownloadStatus;
  count?: number;
  disabled?: boolean;
  label?: string;
  onClick: () => void;
}

export interface DetailCloudAction {
  status: HeroCloudStatus;
  count?: number;
  disabled?: boolean;
  label?: string;
  onClick: () => void;
}

interface DetailActionsProps {
  active: boolean;
  playing: boolean;
  canPlay: boolean;
  onPlay: () => void;
  onShuffle: () => void;
  download?: DetailDownloadAction;
  cloud?: DetailCloudAction;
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
  download,
  cloud,
  onMore,
  moreLabel,
  children
}: DetailActionsProps) {
  const { t } = useI18n();
  const showPause = active && playing;
  const downloadLabel =
    download?.label ??
    (download?.status === 'downloaded'
      ? t('detail.downloaded')
      : download?.status === 'downloading'
        ? t('detail.downloading')
        : download?.count && download.count > 0
          ? t('detail.downloadCount', { count: download.count })
          : t('detail.download'));
  const cloudLabel =
    cloud?.label ??
    (cloud?.status === 'synced'
      ? t('detail.cloudSynced')
      : cloud?.status === 'syncing'
        ? t('detail.cloudSyncing')
        : cloud?.count && cloud.count > 0
          ? t('detail.cloudSyncCount', { count: cloud.count })
          : t('detail.cloudSync'));

  return (
    <div className="detail-actions">
      <button
        type="button"
        className={cx('hero-play', showPause && 'is-playing')}
        onClick={onPlay}
        disabled={!canPlay}
        aria-label={showPause ? t('common.pause') : t('common.play')}
        title={showPause ? t('common.pause') : t('common.play')}
      >
        {showPause ? <PauseIcon size={26} /> : <PlayIcon size={26} />}
      </button>
      <button
        type="button"
        className="hero-shuffle"
        onClick={onShuffle}
        disabled={!canPlay}
        aria-label={t('common.shuffle')}
        title={t('common.shuffle')}
      >
        <ShuffleIcon size={24} />
      </button>
      {download ? (
        <button
          type="button"
          className={cx(
            'hero-action-btn',
            'hero-action-btn--download',
            download.status === 'downloading' && 'is-busy',
            download.status === 'downloaded' && 'is-complete'
          )}
          onClick={download.onClick}
          disabled={download.disabled}
          aria-label={downloadLabel}
          aria-pressed={download.status === 'downloaded'}
          title={downloadLabel}
        >
          <DownloadArrowIcon size={20} />
        </button>
      ) : null}
      {cloud ? (
        <button
          type="button"
          className={cx(
            'hero-action-btn',
            'hero-action-btn--cloud',
            cloud.status === 'syncing' && 'is-busy',
            cloud.status === 'synced' && 'is-complete'
          )}
          onClick={cloud.onClick}
          disabled={cloud.disabled || cloud.status === 'syncing'}
          aria-label={cloudLabel}
          aria-pressed={cloud.status === 'synced'}
          title={cloudLabel}
        >
          {cloud.status === 'synced' ? <CloudCheckIcon size={20} /> : <CloudUploadIcon size={20} />}
        </button>
      ) : null}
      {onMore ? (
        <button
          type="button"
          className="icon-btn detail-actions__more"
          onClick={(event) => onMore(event.currentTarget)}
          aria-label={moreLabel ?? t('common.moreOptions')}
          title={t('common.moreOptions')}
        >
          <MoreIcon size={24} />
        </button>
      ) : null}
      {children}
    </div>
  );
}
