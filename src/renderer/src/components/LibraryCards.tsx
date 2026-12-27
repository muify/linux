import { resolveTracks, songCountLabel } from '../../../shared/library';
import type { Album, Artist, Mix, Playlist } from '../../../shared/types';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { usePlayer } from '../state/player';
import { useUI } from '../state/ui';
import { MediaCard } from './Cards';
import { CoverArt } from './CoverArt';
import { PlusIcon } from './Icons';
import { useAlbumMenu, useArtistMenu, useMixMenu, usePlaylistMenu } from './menus';

function contextIsActive(
  recentlyPlayed: Array<{ type: string; id: string }>,
  currentTrackId: string | null,
  type: string,
  id: string,
  ids: readonly string[]
): boolean {
  const recent = recentlyPlayed[0];
  return Boolean(recent && recent.type === type && recent.id === id && currentTrackId && ids.includes(currentTrackId));
}

export function PlaylistCard({ playlist }: { playlist: Playlist }) {
  const { tracksById, coverIdsForPlaylist } = useLibrary();
  const { state, currentTrack, playContext, togglePlay } = usePlayer();
  const { navigate } = useNavigation();
  const menu = usePlaylistMenu();
  const ids = resolveTracks(playlist.trackIds, tracksById).map((track) => track.id);
  const active = contextIsActive(state.recentlyPlayed, currentTrack?.id ?? null, 'playlist', playlist.id, ids);
  const handlePlay = () => {
    if (ids.length === 0) return;
    if (active) togglePlay();
    else playContext(ids, { recent: { type: 'playlist', id: playlist.id } });
  };
  return (
    <MediaCard
      title={playlist.name}
      subtitle={`${playlist.pinned ? 'Pinned • ' : ''}${playlist.system ? 'Automatic' : 'Playlist'} • ${songCountLabel(ids.length)}`}
      cover={
        <CoverArt
          kind="playlist"
          coverIds={coverIdsForPlaylist(playlist)}
          seed={playlist.id}
          alt={`${playlist.name} cover`}
        />
      }
      onOpen={() => navigate({ name: 'playlist', id: playlist.id })}
      onPlay={handlePlay}
      playing={active && state.isPlaying}
      onMore={(button) => menu.openFromButton(button, playlist.id)}
      onContextMenu={(event) => menu.openAt(event, playlist)}
      menuLabel={`More options for ${playlist.name}`}
    />
  );
}

export function AlbumCard({ album }: { album: Album }) {
  const { tracksById } = useLibrary();
  const { state, currentTrack, playContext, togglePlay } = usePlayer();
  const { navigate } = useNavigation();
  const menu = useAlbumMenu();
  const ids = album.trackIds.filter((id) => Boolean(tracksById[id]));
  const active = contextIsActive(state.recentlyPlayed, currentTrack?.id ?? null, 'album', album.id, ids);
  const handlePlay = () => {
    if (ids.length === 0) return;
    if (active) togglePlay();
    else playContext(ids, { recent: { type: 'album', id: album.id } });
  };
  const subtitle = album.year ? `${album.artist} • ${album.year}` : album.artist;
  return (
    <MediaCard
      title={album.title}
      subtitle={subtitle}
      cover={<CoverArt kind="album" coverId={album.coverId} seed={album.id} alt={`${album.title} cover`} />}
      onOpen={() => navigate({ name: 'album', id: album.id })}
      onPlay={handlePlay}
      playing={active && state.isPlaying}
      onMore={(button) => menu.openFromButton(button, album)}
      onContextMenu={(event) => menu.openAt(event, album)}
      menuLabel={`More options for ${album.title}`}
    />
  );
}

export function ArtistCard({ artist }: { artist: Artist }) {
  const { state, currentTrack, playContext, togglePlay } = usePlayer();
  const { navigate } = useNavigation();
  const menu = useArtistMenu();
  const active = contextIsActive(state.recentlyPlayed, currentTrack?.id ?? null, 'artist', artist.id, artist.trackIds);
  const handlePlay = () => {
    if (active) togglePlay();
    else playContext(artist.trackIds, { recent: { type: 'artist', id: artist.id } });
  };
  return (
    <MediaCard
      title={artist.name}
      subtitle="Artist"
      round
      cover={<CoverArt kind="artist" coverId={artist.coverId} seed={artist.id} alt={`${artist.name}`} />}
      onOpen={() => navigate({ name: 'artist', id: artist.id })}
      onPlay={handlePlay}
      playing={active && state.isPlaying}
      onMore={(button) => menu.openFromButton(button, artist)}
      onContextMenu={(event) => menu.openAt(event, artist)}
      menuLabel={`More options for ${artist.name}`}
    />
  );
}

export function LikedCard() {
  const { tracksById, playlistsData } = useLibrary();
  const { state, currentTrack, playContext, togglePlay } = usePlayer();
  const { navigate } = useNavigation();
  const ids = resolveTracks(playlistsData.likedTrackIds, tracksById).map((track) => track.id);
  const active = contextIsActive(state.recentlyPlayed, currentTrack?.id ?? null, 'liked', 'liked', ids);
  const handlePlay = () => {
    if (ids.length === 0) return;
    if (active) togglePlay();
    else playContext(ids, { recent: { type: 'liked', id: 'liked' } });
  };
  return (
    <MediaCard
      title="Liked Songs"
      subtitle={`Playlist • ${songCountLabel(ids.length)}`}
      cover={<CoverArt kind="liked" alt="Liked Songs" />}
      onOpen={() => navigate({ name: 'liked' })}
      onPlay={handlePlay}
      playing={active && state.isPlaying}
    />
  );
}

export function MixCard({ mix }: { mix: Mix }) {
  const { state, currentTrack, playContext, togglePlay } = usePlayer();
  const { navigate } = useNavigation();
  const menu = useMixMenu();
  const active = contextIsActive(state.recentlyPlayed, currentTrack?.id ?? null, 'mix', mix.id, mix.trackIds);
  const handlePlay = () => {
    if (active) togglePlay();
    else playContext(mix.trackIds, { recent: { type: 'mix', id: mix.id } });
  };
  return (
    <MediaCard
      title={mix.title}
      subtitle={mix.subtitle}
      cover={<CoverArt kind="mix" coverIds={mix.coverIds} seed={mix.id} alt={`${mix.title} cover`} />}
      onOpen={() => navigate({ name: 'mix', id: mix.id })}
      onPlay={handlePlay}
      playing={active && state.isPlaying}
      onMore={(button) => menu.openFromButton(button, mix)}
      onContextMenu={(event) => menu.openAt(event, mix)}
      menuLabel={`More options for ${mix.title}`}
    />
  );
}

export function CreatePlaylistCard() {
  const { openModal } = useUI();
  return (
    <button type="button" className="card card--create" onClick={() => openModal({ type: 'createPlaylist' })}>
      <span className="card--create__art" aria-hidden="true">
        <span className="card--create__icon">
          <PlusIcon size={30} />
        </span>
      </span>
      <span className="card--create__text">
        <span className="card__title">Create playlist</span>
        <span className="card__subtitle">Start a new collection</span>
      </span>
    </button>
  );
}
