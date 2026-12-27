import { useEffect, useMemo } from 'react';
import { artistIdFor, formatLongDuration, resolveTracks, songCountLabel } from '../../../shared/library';
import { DetailActions } from '../components/DetailActions';
import { CoverArt } from '../components/CoverArt';
import { useAlbumMenu } from '../components/menus';
import { NotFound } from '../components/NotFound';
import { TrackList } from '../components/TrackList';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { usePlayer } from '../state/player';

export function AlbumScreen({ albumId }: { albumId: string }) {
  const { albums, tracksById } = useLibrary();
  const { state, currentTrack, playContext, togglePlay, shufflePlay } = usePlayer();
  const { navigate } = useNavigation();
  const albumMenu = useAlbumMenu();
  const album = albums.find((item) => item.id === albumId);

  useEffect(() => {
    if (album) document.title = `${album.title} • ${album.artist} • Muify`;
  }, [album]);

  const tracks = useMemo(() => (album ? resolveTracks(album.trackIds, tracksById) : []), [album, tracksById]);

  if (!album) {
    return (
      <NotFound
        title="Album not found"
        message="This album isn’t in your library anymore. Its files may have been moved or removed from a music folder."
      />
    );
  }

  const ids = tracks.map((track) => track.id);
  const recentInput = { type: 'album' as const, id: album.id };
  const recent = state.recentlyPlayed[0] ?? null;
  const active = Boolean(recent && recent.type === 'album' && recent.id === album.id && currentTrack && ids.includes(currentTrack.id));
  const playing = active && state.isPlaying;
  const durationMs = tracks.reduce((total, track) => total + track.durationMs, 0);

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
    <div className="screen detail-screen album-screen">
      <header className="detail-hero">
        <CoverArt kind="album" coverId={album.coverId} seed={album.id} className="detail-hero__art" alt={`${album.title} cover`} />
        <div className="detail-hero__info">
          <p className="detail-hero__type">Album</p>
          <h1 className="detail-hero__title">{album.title}</h1>
          <p className="detail-hero__meta">
            <button
              type="button"
              className="text-link detail-hero__artist"
              onClick={() => navigate({ name: 'artist', id: artistIdFor(album.albumArtist) })}
              title={`Go to artist: ${album.albumArtist}`}
            >
              {album.albumArtist}
            </button>
            {album.year ? (
              <>
                <span className="dot" aria-hidden="true">•</span>
                <span>{album.year}</span>
              </>
            ) : null}
            <span className="dot" aria-hidden="true">•</span>
            <span>{songCountLabel(ids.length)}</span>
            <span className="dot" aria-hidden="true">•</span>
            <span>{formatLongDuration(durationMs)}</span>
          </p>
        </div>
      </header>

      <DetailActions
        active={active}
        playing={playing}
        canPlay={ids.length > 0}
        onPlay={handlePlay}
        onShuffle={handleShuffle}
        onMore={(button) => albumMenu.openFromButton(button, album)}
        moreLabel={`More options for ${album.title}`}
      />

      <div className="detail-body">
        <TrackList
          tracks={tracks}
          contextIds={ids}
          recent={recentInput}
          showCover={false}
          numberMode="track"
          label={`Songs on ${album.title}`}
        />
      </div>
    </div>
  );
}
