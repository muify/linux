import { useEffect, useMemo } from 'react';
import { formatLongDuration, songCountLabel } from '../../../shared/library';
import type { Track } from '../../../shared/types';
import { EmptyState } from '../components/EmptyState';
import { HeartIcon, DownloadIcon, PlayIcon, ShuffleIcon } from '../components/Icons';
import { NotFound } from '../components/NotFound';
import { TrackList } from '../components/TrackList';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { usePlayer } from '../state/player';

export function ArtistCollectionScreen({
  artistId,
  kind
}: {
  artistId: string;
  kind: 'liked' | 'downloaded';
}) {
  const { artists, tracksById, isLiked, hasLocalFile, downloadMissingTracks } = useLibrary();
  const { state, currentTrack, playContext, togglePlay, shufflePlay } = usePlayer();
  const { navigate } = useNavigation();
  const artist = artists.find((item) => item.id === artistId);

  useEffect(() => {
    if (artist) document.title = `${artist.name} — ${kind === 'liked' ? 'Liked' : 'Downloaded'} • Muify`;
  }, [artist, kind]);

  const tracks = useMemo<Array<{ track: Track; index: number }>>(() => {
    if (!artist) return [];
    return artist.trackIds
      .map((id) => tracksById[id])
      .filter((track): track is Track => {
        if (!track) return false;
        if (kind === 'liked') return isLiked(track.id);
        return hasLocalFile(track);
      })
      .map((track, index) => ({ track, index }));
  }, [artist, hasLocalFile, isLiked, kind, tracksById]);

  if (!artist) {
    return (
      <NotFound
        title="Artist not found"
        message="There are no songs by this artist in your library right now."
      />
    );
  }

  const resolved = tracks.map((entry) => entry.track);
  const ids = resolved.map((track) => track.id);
  const missing = resolved.filter((track) => !hasLocalFile(track));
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
        <p className="eyebrow">Artist collection</p>
        <h1 className="page-title">
          {artist.name} · {kind === 'liked' ? 'Liked' : 'Downloaded'}
        </h1>
        <p className="page-sub">
          {songCountLabel(ids.length)}
          {resolved.length > 0 ? ` • ${formatLongDuration(totalMs)}` : ''}
        </p>
        <div className="detail-actions">
          <button type="button" className="btn btn--primary" disabled={ids.length === 0} onClick={handlePlay}>
            <PlayIcon size={18} />
            {playing ? 'Pause' : 'Play'}
          </button>
          <button type="button" className="btn btn--outline" disabled={ids.length === 0} onClick={handleShuffle}>
            <ShuffleIcon size={18} />
            Shuffle
          </button>
          {kind === 'liked' && missing.length > 0 ? (
            <button type="button" className="btn btn--outline" onClick={() => void downloadMissingTracks(missing.map((track) => track.id))}>
              <DownloadIcon size={18} />
              Download missing ({missing.length})
            </button>
          ) : null}
          <button type="button" className="btn btn--ghost" onClick={() => navigate({ name: 'artist', id: artist.id })}>
            Back to artist
          </button>
        </div>
      </header>

      <div className="detail-body">
        {resolved.length === 0 ? (
          <EmptyState
            compact
            icon={kind === 'liked' ? <HeartIcon size={26} /> : <DownloadIcon size={26} />}
            title={kind === 'liked' ? 'No liked songs by this artist yet' : 'Nothing downloaded for this artist yet'}
            description={
              kind === 'liked'
                ? 'Heart songs by this artist and they will appear here.'
                : 'Download tracks by this artist and they will appear here for offline listening.'
            }
            actions={
              <button type="button" className="btn btn--outline" onClick={() => navigate({ name: 'artist', id: artist.id })}>
                Open artist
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
            label={`${kind === 'liked' ? 'Liked' : 'Downloaded'} songs by ${artist.name}`}
          />
        )}
      </div>
    </div>
  );
}
