import { useEffect, useMemo } from 'react';
import { formatLongDuration, playlistDurationMs, resolveTracks, songCountLabel } from '../../../shared/library';
import { DetailActions } from '../components/DetailActions';
import { CoverArt } from '../components/CoverArt';
import { EmptyState } from '../components/EmptyState';
import { DownloadIcon, HeartIcon, SearchIcon } from '../components/Icons';
import { TrackList } from '../components/TrackList';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { usePlayer } from '../state/player';

const LIKED_RECENT = { type: 'liked' as const, id: 'liked' };

export function LikedScreen() {
  const { tracksById, playlistsData, isTrackPlayable, smartDownloadTracks } = useLibrary();
  const { state, currentTrack, playContext, togglePlay, shufflePlay } = usePlayer();
  const { navigate } = useNavigation();

  useEffect(() => {
    document.title = 'Liked Songs • Muify';
  }, []);

  const tracks = useMemo(
    () => resolveTracks(playlistsData.likedTrackIds, tracksById),
    [playlistsData.likedTrackIds, tracksById]
  );
  const ids = tracks.map((track) => track.id);
  const playableIds = tracks.filter((track) => isTrackPlayable(track)).map((track) => track.id);
  const missingIds = tracks.filter((track) => !isTrackPlayable(track)).map((track) => track.id);
  const durationMs = playlistDurationMs(ids, tracksById);
  const recent = state.recentlyPlayed[0] ?? null;
  const active = Boolean(recent && recent.type === 'liked' && currentTrack && playableIds.includes(currentTrack.id));
  const playing = active && state.isPlaying;

  const handlePlay = () => {
    if (playableIds.length === 0) {
      if (missingIds.length > 0) void smartDownloadTracks(missingIds, 25);
      return;
    }
    if (active) togglePlay();
    else playContext(playableIds, { recent: LIKED_RECENT });
  };
  const handleShuffle = () => {
    if (playableIds.length === 0) return;
    shufflePlay(playableIds, { recent: LIKED_RECENT });
  };

  return (
    <div className="screen detail-screen liked-screen">
      <header className="detail-hero">
        <CoverArt kind="liked" className="detail-hero__art" alt="Liked Songs cover" />
        <div className="detail-hero__info">
          <p className="detail-hero__type">Playlist</p>
          <h1 className="detail-hero__title">Liked Songs</h1>
          <p className="detail-hero__desc">All the songs you’ve hearted, gathered in one place.</p>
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
        canPlay={playableIds.length > 0}
        onPlay={handlePlay}
        onShuffle={handleShuffle}
      >
        {missingIds.length > 0 ? (
          <button
            type="button"
            className="btn btn--outline detail-actions__add"
            onClick={() => void smartDownloadTracks(missingIds, 25)}
          >
            <DownloadIcon size={18} />
            Download missing ({missingIds.length})
          </button>
        ) : null}
      </DetailActions>

      <div className="detail-body">
        {tracks.length > 0 ? (
          <TrackList
            tracks={tracks}
            contextIds={ids}
            recent={LIKED_RECENT}
            showAlbum
            showDateAdded
            showCover
            label="Liked Songs"
          />
        ) : (
          <EmptyState
            compact
            className="detail-empty"
            icon={<HeartIcon size={28} />}
            title="Songs you like will appear here"
            description="Tap the heart on any song — in a playlist, an album or the player bar — and it will be saved to Liked Songs."
            actions={
              <button type="button" className="btn btn--primary" onClick={() => navigate({ name: 'search' })}>
                <SearchIcon size={18} />
                Find songs to like
              </button>
            }
          />
        )}
      </div>
    </div>
  );
}
