import { useState } from 'react';
import { coverIdForUrl } from '../../../shared/covers';
import { HeartIcon, SparklesIcon } from './Icons';
import { coverGradientStyle, cx } from '../utils';

export type CoverKind = 'track' | 'album' | 'artist' | 'playlist' | 'liked' | 'mix' | 'folder';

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
