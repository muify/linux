import { useEffect, useMemo } from 'react';
import { formatLongDuration, resolveTracks, songCountLabel } from '../../../shared/library';
import { SectionHeader } from '../components/Cards';
import { DetailActions } from '../components/DetailActions';
import { CoverArt } from '../components/CoverArt';
import { AlbumCard } from '../components/LibraryCards';
import { useArtistMenu } from '../components/menus';
import { NotFound } from '../components/NotFound';
import { TrackList } from '../components/TrackList';
import { useLibrary } from '../state/library';
import { usePlayer } from '../state/player';

export function ArtistScreen({ artistId }: { artistId: string }) {
  const { artists, albums, tracksById } = useLibrary();
  const { state, currentTrack, playContext, togglePlay, shufflePlay } = usePlayer();
  const artistMenu = useArtistMenu();
  const artist = artists.find((item) => item.id === artistId);

  useEffect(() => {
    if (artist) document.title = `${artist.name} • Muify`;
  }, [artist]);

  const tracks = useMemo(() => (artist ? resolveTracks(artist.trackIds, tracksById) : []), [artist, tracksById]);
  const artistAlbums = useMemo(() => {
    if (!artist) return [];
    const ids = new Set(artist.albumIds);
    return albums
      .filter((album) => ids.has(album.id))
      .slice()
      .sort((a, b) => (a.year ?? 9999) - (b.year ?? 9999) || a.title.localeCompare(b.title));
  }, [artist, albums]);

  if (!artist) {
    return (
      <NotFound
        title="Artist not found"
        message="There are no songs by this artist in your library right now. They may have been removed from a music folder."
      />
    );
  }

  const ids = tracks.map((track) => track.id);
  const recentInput = { type: 'artist' as const, id: artist.id };
  const recent = state.recentlyPlayed[0] ?? null;
  const active = Boolean(recent && recent.type === 'artist' && recent.id === artist.id && currentTrack && ids.includes(currentTrack.id));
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
    <div className="screen detail-screen artist-screen">
      <header className="detail-hero detail-hero--artist">
        <CoverArt
          kind="artist"
          coverId={artist.coverId}
          seed={artist.id}
          className="detail-hero__art detail-hero__art--round"
          alt={`${artist.name}`}
        />
        <div className="detail-hero__info">
          <p className="detail-hero__type">Artist</p>
          <h1 className="detail-hero__title">{artist.name}</h1>
          <p className="detail-hero__meta">
            <span>{songCountLabel(ids.length)}</span>
            <span className="dot" aria-hidden="true">•</span>
            <span>{artistAlbums.length} {artistAlbums.length === 1 ? 'album' : 'albums'}</span>
            <span className="dot" aria-hidden="true">•</span>
            <span>{formatLongDuration(durationMs)}</span>
            {artist.genre ? (
              <>
                <span className="dot" aria-hidden="true">•</span>
                <span>{artist.genre}</span>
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
        onMore={(button) => artistMenu.openFromButton(button, artist)}
        moreLabel={`More options for ${artist.name}`}
      />

      <div className="detail-body">
        <section className="artist-tracks" aria-label={`Songs by ${artist.name}`}>
          <SectionHeader title="Tracks" />
          <TrackList
            tracks={tracks}
            contextIds={ids}
            recent={recentInput}
            showAlbum
            showCover
            label={`Songs by ${artist.name}`}
          />
        </section>

        {artistAlbums.length > 0 ? (
          <section className="home-section" aria-label={`Albums by ${artist.name}`}>
            <SectionHeader title="Albums" />
            <div className="card-grid">
              {artistAlbums.map((album) => (
                <AlbumCard key={album.id} album={album} />
              ))}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}
