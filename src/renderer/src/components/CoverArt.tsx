import { useState } from 'react';
import { coverIdForUrl } from '../../../shared/covers';
import { CLOUD_ARCHIVE_PLAYLIST_ID } from '../../../shared/cloud-merge';
import { LOCAL_FILES_PLAYLIST_ID, RECENT_PLAYS_PLAYLIST_ID } from '../../../shared/history';
import { TELEGRAM_FILES_PLAYLIST_ID } from '../../../shared/telegram';
import { HeartIcon, SparklesIcon } from './Icons';
import { coverGradientStyle, cx } from '../utils';

export type CoverKind = 'track' | 'album' | 'artist' | 'playlist' | 'liked' | 'mix' | 'folder';

type SystemSourceKind = 'cloud' | 'telegram' | 'local' | 'recent';

function systemSourceKindForSeed(seed?: string): SystemSourceKind | null {
  switch (seed) {
    case CLOUD_ARCHIVE_PLAYLIST_ID:
      return 'cloud';
    case TELEGRAM_FILES_PLAYLIST_ID:
      return 'telegram';
    case LOCAL_FILES_PLAYLIST_ID:
      return 'local';
    case RECENT_PLAYS_PLAYLIST_ID:
      return 'recent';
    default:
      return null;
  }
}

function SystemSourceGlyph({ source }: { source: SystemSourceKind }) {
  switch (source) {
    case 'cloud':
      return (
        <svg className="cover-art__source-svg" viewBox="0 0 100 100" fill="none" aria-hidden="true" focusable="false">
          <path
            d="M28 74h44c11 0 18-7 18-17 0-9-6-16-15-17-3-14-14-23-28-23s-25 9-27 22c-8 2-12 8-12 16 0 10 8 19 20 19Z"
            stroke="#fff"
            strokeWidth="7.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M50 41v19M41 52l9 9 9-9"
            stroke="#5AA7FF"
            strokeWidth="7.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'telegram':
      return (
        <svg className="cover-art__source-svg" viewBox="0 0 100 100" fill="none" aria-hidden="true" focusable="false">
          <path
            d="M87 17 20 41l32 16-10 29 45-69Z"
            stroke="#fff"
            strokeWidth="7.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path d="M87 17 52 57" stroke="#33D8F5" strokeWidth="7.5" strokeLinecap="round" />
          <circle cx="34.5" cy="71.5" r="5.4" fill="#33D8F5" />
          <circle cx="23" cy="80.5" r="4.4" fill="#33D8F5" />
          <circle cx="12" cy="88.5" r="3.3" fill="#33D8F5" />
        </svg>
      );
    case 'local':
      return (
        <svg className="cover-art__source-svg" viewBox="0 0 100 100" fill="none" aria-hidden="true" focusable="false">
          <path
            d="M12 31a8 8 0 0 1 8-8h18l8 9h34a8 8 0 0 1 8 8v31a8 8 0 0 1-8 8H20a8 8 0 0 1-8-8V31Z"
            stroke="#fff"
            strokeWidth="7.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path d="M36 48v16" stroke="#fff" strokeWidth="7.2" strokeLinecap="round" />
          <path d="M50 41v30" stroke="#1ED760" strokeWidth="7.2" strokeLinecap="round" />
          <path d="M64 46v20" stroke="#fff" strokeWidth="7.2" strokeLinecap="round" />
        </svg>
      );
    case 'recent':
      return (
        <svg className="cover-art__source-svg" viewBox="0 0 100 100" fill="none" aria-hidden="true" focusable="false">
          <circle cx="50" cy="52" r="32" stroke="#fff" strokeWidth="7.5" />
          <path d="M50 30v22l15 9" stroke="#fff" strokeWidth="7.5" strokeLinecap="round" strokeLinejoin="round" />
          <path
            d="M58.3 21.1A32 32 0 0 1 80.9 43.7"
            stroke="#FFA742"
            strokeWidth="7.5"
            strokeLinecap="round"
          />
          <circle cx="50" cy="52" r="5.2" fill="#FFA742" />
        </svg>
      );
  }
}

export interface CoverArtProps {
  kind: CoverKind;
  coverId?: string | null;
  /** Remote cover URL; converted to a cache id when no coverId is stored yet. */
  coverUrl?: string | null;
  /** For playlists and mixes: up to four covers rendered as a 2x2 collage. */
  coverIds?: string[];
  seed?: string;
  alt?: string;
  className?: string;
  rounded?: 'square' | 'circle';
  eager?: boolean;
}

function coverUrl(coverId: string, remoteUrl?: string | null): string {
  const base = `muify://cover/${encodeURIComponent(coverId)}`;
  return remoteUrl ? `${base}?url=${encodeURIComponent(remoteUrl)}` : base;
}

function CoverImage({
  coverId,
  remoteUrl,
  className,
  eager = false
}: {
  coverId: string;
  remoteUrl?: string | null;
  className?: string;
  eager?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return <span className={cx('cover-art__cell cover-art__cell--missing', className)} style={coverGradientStyle(coverId)} />;
  }
  return (
    <img
      className={cx('cover-art__img', className)}
      src={coverUrl(coverId, remoteUrl)}
      alt=""
      draggable={false}
      loading={eager ? 'eager' : 'lazy'}
      decoding="async"
      onError={() => setFailed(true)}
    />
  );
}

export function CoverArt({
  kind,
  coverId = null,
  coverUrl,
  coverIds,
  seed,
  alt = '',
  className,
  rounded = 'square',
  eager = false
}: CoverArtProps) {
  const resolvedCoverId = coverId ?? (coverUrl ? coverIdForUrl(coverUrl) : null);
  const circular = kind === 'artist' || rounded === 'circle';
  const rootClass = cx('cover-art', circular && 'cover-art--circle', className);

  if (kind === 'liked') {
    return (
      <span className={rootClass} role={alt ? 'img' : undefined} aria-label={alt || undefined} aria-hidden={alt ? undefined : true}>
        <span className="cover-art__liked" aria-hidden="true">
          <HeartIcon filled size={24} className="cover-art__liked-heart" />
        </span>
      </span>
    );
  }

  const systemSource = kind === 'playlist' ? systemSourceKindForSeed(seed) : null;
  if (systemSource) {
    return (
      <span className={rootClass} role={alt ? 'img' : undefined} aria-label={alt || undefined} aria-hidden={alt ? undefined : true}>
        <span className={cx('cover-art__source', `cover-art__source--${systemSource}`)} aria-hidden="true">
          <SystemSourceGlyph source={systemSource} />
        </span>
      </span>
    );
  }

  const uniqueCovers = (coverIds ?? []).filter((id, index, list) => Boolean(id) && list.indexOf(id) === index);
  if (uniqueCovers.length >= 2) {
    const cells = [0, 1, 2, 3].map((index) => uniqueCovers[index % uniqueCovers.length]);
    return (
      <span className={rootClass} role={alt ? 'img' : undefined} aria-label={alt || undefined} aria-hidden={alt ? undefined : true}>
        <span className="cover-art__collage" aria-hidden="true">
          {cells.map((id, index) => (
            <CoverImage key={`${id}-${index}`} coverId={id} />
          ))}
        </span>
      </span>
    );
  }

  const singleCover = uniqueCovers[0] ?? resolvedCoverId;
  if (singleCover) {
    // Transient covers (search results, archive/catalog items) may not be in
    // the main-process cover index yet; include the matching remote URL so the
    // cover protocol can fetch it directly.
    const hintedUrl =
      coverUrl && coverIdForUrl(coverUrl) === singleCover ? coverUrl : null;
    return (
      <span className={rootClass} role={alt ? 'img' : undefined} aria-label={alt || undefined} aria-hidden={alt ? undefined : true}>
        <CoverImage key={singleCover} coverId={singleCover} remoteUrl={hintedUrl} eager={eager} />
      </span>
    );
  }

  const gradientSeed = seed ?? `${kind}-${coverId ?? 'muify'}`;
  return (
    <span
      className={cx(rootClass, 'cover-art--fallback')}
      style={coverGradientStyle(gradientSeed)}
      role={alt ? 'img' : undefined}
      aria-label={alt || undefined}
      aria-hidden={alt ? undefined : true}
    >
      {kind === 'mix' ? (
        <SparklesIcon className="cover-art__glyph" size={24} />
      ) : (
        <img className="cover-art__brand-note" src="./icons/muify-note-white-64.png" alt="" draggable={false} aria-hidden="true" />
      )}
    </span>
  );
}
