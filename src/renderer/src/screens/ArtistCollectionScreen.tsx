import { useEffect, useMemo } from 'react';

import { DetailActions } from '../components/DetailActions';
import { useCollectionActions } from '../components/useCollectionActions';
import { EmptyState } from '../components/EmptyState';
import { HeartIcon, DownloadIcon } from '../components/Icons';
import { NotFound } from '../components/NotFound';
import { TrackList } from '../components/TrackList';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { usePlayer } from '../state/player';
import { useI18n } from '../i18n';
import { formatLocalLongDuration, songCountLabel } from '../i18n/format';

export function ArtistCollectionScreen({
  artistId,
  kind
}: {
  artistId: string;
  kind: 'liked' | 'downloaded';
}) {
  const { t, language } = useI18n();
  const { artists, tracksById, isLiked, hasLocalFile } = useLibrary();
  const { state, currentTrack, playContext, togglePlay, shufflePlay } = usePlayer();
  const { navigate } = useNavigation();
  const artist = artists.find((item) => item.id === artistId);

  useEffect(() => {
    if (artist) document.title = `${artist.name} — ${kind === 'liked' ? t('collection.liked') : t('collection.downloaded')} • Muify`;
  }, [artist, kind]);

  const tracks = useMemo(() => {
    if (!artist) return [];
    return artist.trackIds
      .map((id) => tracksById[id])
      .filter((track): track is NonNullable<typeof track> => {
        if (!track) return false;
        if (kind === 'liked') return isLiked(track.id);
        return hasLocalFile(track);
      });
  }, [artist, hasLocalFile, isLiked, kind, tracksById]);
  const { download, cloudAction } = useCollectionActions({ tracks });

  if (!artist) {
    return (
      <NotFound title={t('collection.notFoundTitle')} message={t('collection.notFoundMessage')} />
    );
  }

  const resolved = tracks;
  const ids = resolved.map((track) => track.id);
  const recentInput = { type: 'artist' as const, id: artist.id };
  const recent = state.recentlyPlayed[0] ?? null;
  const active = Boolean(recent && recent.type === 'artist' && recent.id === artist.id && currentTrack && ids.includes(currentTrack.id));
  const playing = active && state.isPlaying;
  const totalMs = resolved.reduce((sum, track) => sum + track.durationMs, 0);

  const handlePlay = () => {
    if (ids.length === 0) return;
    if (active) togglePlay();
    else playContext(ids, { recent: recentInput });
  };
  const handleShuffle = () => {
    if (ids.length === 0) return;
    shufflePlay(ids, { recent: recentInput });
  };

  return (
    <div className="screen detail-screen collection-screen">
      <header className="collection-head">
        <p className="eyebrow">{t('collection.eyebrow')}</p>
        <h1 className="page-title">
          {t('collection.title', { artist: artist.name, kind: kind === 'liked' ? t('collection.liked') : t('collection.downloaded') })}
        </h1>
        <p className="page-sub">
          {songCountLabel(t, language, ids.length)}
          {resolved.length > 0 ? ` • ${formatLocalLongDuration(t, language, totalMs)}` : ''}
        </p>
        <DetailActions
          active={active}
          playing={playing}
          canPlay={ids.length > 0}
          onPlay={handlePlay}
          onShuffle={handleShuffle}
          download={download}
          cloud={cloudAction}
        >
          <button type="button" className="btn btn--ghost detail-actions__add" onClick={() => navigate({ name: 'artist', id: artist.id })}>
            {t('collection.backToArtist')}
          </button>
        </DetailActions>
      </header>

      <div className="detail-body">
        {resolved.length === 0 ? (
          <EmptyState
            compact
            icon={kind === 'liked' ? <HeartIcon size={26} /> : <DownloadIcon size={26} />}
            title={kind === 'liked' ? t('collection.noLikedTitle') : t('collection.noDownloadedTitle')}
            description={
              kind === 'liked'
                ? t('collection.noLikedDescription')
                : t('collection.noDownloadedDescription')
            }
            actions={
              <button type="button" className="btn btn--outline" onClick={() => navigate({ name: 'artist', id: artist.id })}>
                {t('collection.openArtist')}
              </button>
            }
          />
        ) : (
          <TrackList
            tracks={resolved}
            contextIds={ids}
            recent={recentInput}
            showAlbum
            showDateAdded
            showCover
            label={t('collection.songsLabel', { kind: kind === 'liked' ? t('collection.liked') : t('collection.downloaded'), artist: artist.name })}
          />
        )}
      </div>
    </div>
  );
}
