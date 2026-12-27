import { useEffect, useMemo } from 'react';
import { formatLongDuration, playlistDurationMs, resolveTracks, songCountLabel } from '../../../shared/library';
import { DetailActions } from '../components/DetailActions';
import { CoverArt } from '../components/CoverArt';
import { NotFound } from '../components/NotFound';
import { TrackList } from '../components/TrackList';
import { useLibrary } from '../state/library';
import { usePlayer } from '../state/player';

export function MixScreen({ mixId }: { mixId: string }) {
  const { mixes, tracksById } = useLibrary();
  const { state, currentTrack, playContext, togglePlay, shufflePlay } = usePlayer();
  const mix = mixes.find((item) => item.id === mixId);

  useEffect(() => {
    if (mix) document.title = `${mix.title} • Muify`;
  }, [mix]);

  const tracks = useMemo(() => (mix ? resolveTracks(mix.trackIds, tracksById) : []), [mix, tracksById]);

  if (!mix) {
    return (
      <NotFound
        title="Mix not found"
        message="This mix is no longer available — it may have been built from songs that are no longer in your library. Head home for fresh mixes."
      />
    );
  }

  const ids = tracks.map((track) => track.id);
  const recentInput = { type: 'mix' as const, id: mix.id };
  const recent = state.recentlyPlayed[0] ?? null;
  const active = Boolean(recent && recent.type === 'mix' && recent.id === mix.id && currentTrack && ids.includes(currentTrack.id));
  const playing = active && state.isPlaying;
  const durationMs = playlistDurationMs(ids, tracksById);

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
    <div className="screen detail-screen mix-screen">
      <header className="detail-hero">
        <CoverArt
          kind="mix"
          coverIds={mix.coverIds}
          seed={mix.id}
          className="detail-hero__art"
          alt={`${mix.title} cover`}
        />
        <div className="detail-hero__info">
          <p className="detail-hero__type">Made for you</p>
          <h1 className="detail-hero__title">{mix.title}</h1>
          <p className="detail-hero__desc">{mix.description}</p>
          <p className="detail-hero__meta">
            <span>Built on this computer</span>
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
      />

      <div className="detail-body">
        <TrackList
          tracks={tracks}
          contextIds={ids}
          recent={recentInput}
          showAlbum
          showCover
          label={`Songs in ${mix.title}`}
        />
      </div>
    </div>
  );
}
