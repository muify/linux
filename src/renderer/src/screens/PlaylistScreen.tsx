import { useEffect, useMemo } from 'react';
import { formatLongDuration, playlistCoverIds, playlistDurationMs, resolveTracks, songCountLabel } from '../../../shared/library';
import { DetailActions } from '../components/DetailActions';
import { CoverArt } from '../components/CoverArt';
import { EmptyState } from '../components/EmptyState';
import { MusicNoteIcon, PlusIcon, SearchIcon } from '../components/Icons';
import { usePlaylistMenu } from '../components/menus';
import { NotFound } from '../components/NotFound';
import { TrackList } from '../components/TrackList';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { usePlayer } from '../state/player';
import { useUI } from '../state/ui';

export function PlaylistScreen({ playlistId }: { playlistId: string }) {
  const { playlists, tracksById } = useLibrary();
  const { state, currentTrack, playContext, togglePlay, shufflePlay } = usePlayer();
  const { navigate } = useNavigation();
  const { openModal } = useUI();
  const playlistMenu = usePlaylistMenu();
  const playlist = playlists.find((item) => item.id === playlistId);

  useEffect(() => {
    if (playlist) document.title = `${playlist.name} • Muify`;
  }, [playlist]);

  const tracks = useMemo(
    () => (playlist ? resolveTracks(playlist.trackIds, tracksById) : []),
    [playlist, tracksById]
  );

  if (!playlist) {
    return (
      <NotFound
        title="Playlist not found"
        message="This playlist may have been deleted. Head back home or open Your Library to find your music."
      />
    );
  }

  const ids = tracks.map((track) => track.id);
  const durationMs = playlistDurationMs(playlist.trackIds, tracksById);
  const recent = state.recentlyPlayed[0] ?? null;
  const active = Boolean(recent && recent.type === 'playlist' && recent.id === playlist.id && currentTrack && ids.includes(currentTrack.id));
  const playing = active && state.isPlaying;
  const coverIds = playlistCoverIds(playlist, tracksById);
  const recentInput = { type: 'playlist' as const, id: playlist.id };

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
    <div className="screen detail-screen">
      <header className="detail-hero">
        <CoverArt
          kind="playlist"
          coverIds={coverIds}
          seed={playlist.id}
          className="detail-hero__art"
          alt={`${playlist.name} cover`}
        />
        <div className="detail-hero__info">
          <p className="detail-hero__type">Playlist</p>
          <h1 className="detail-hero__title">{playlist.name}</h1>
          {playlist.description ? <p className="detail-hero__desc">{playlist.description}</p> : null}
          <p className="detail-hero__meta">
            <span>Made by you</span>
            <span className="dot" aria-hidden="true">•</span>
            <span>{songCountLabel(ids.length)}</span>
            {ids.length > 0 ? (
              <>
                <span className="dot" aria-hidden="true">•</span>
                <span>{formatLongDuration(durationMs)}</span>
              </>
            ) : null}
          </p>
        </div>
      </header>

      <DetailActions
        active={active}
        playing={playing}
        canPlay={ids.length > 0}
        onPlay={handlePlay}
        onShuffle={handleShuffle}
        onMore={(button) => playlistMenu.openFromButton(button, playlist.id)}
        moreLabel={`More options for ${playlist.name}`}
      >
        <button
          type="button"
          className="btn btn--outline detail-actions__add"
          onClick={() => openModal({ type: 'addTracks', playlistId: playlist.id })}
        >
          <PlusIcon size={18} />
          Add tracks
        </button>
      </DetailActions>

      <div className="detail-body">
        {tracks.length > 0 ? (
          <TrackList
            tracks={tracks}
            contextIds={ids}
            recent={recentInput}
            playlistId={playlist.id}
            showAlbum
            showDateAdded
            showCover
            label={`Songs in ${playlist.name}`}
          />
        ) : (
          <EmptyState
            compact
            className="detail-empty"
            icon={<MusicNoteIcon size={28} />}
            title="Let’s find something for your playlist"
            description="Search your library or open the track picker to add songs. Your playlist is saved automatically as you go."
            actions={
              <>
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => openModal({ type: 'addTracks', playlistId: playlist.id })}
                >
                  <PlusIcon size={18} />
                  Add tracks
                </button>
                <button type="button" className="btn btn--outline" onClick={() => navigate({ name: 'search' })}>
                  <SearchIcon size={18} />
                  Search your library
                </button>
              </>
            }
          />
        )}
      </div>
    </div>
  );
}
