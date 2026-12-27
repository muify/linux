import { useEffect, useMemo, useState } from 'react';
import { resolveTracks, songCountLabel } from '../../../shared/library';
import { searchLibrary } from '../../../shared/search';
import type { Album, Artist, Playlist, Track } from '../../../shared/types';
import { SectionHeader } from '../components/Cards';
import { CoverArt } from '../components/CoverArt';
import { EmptyState } from '../components/EmptyState';
import {
  AlbumIcon,
  FolderPlusIcon,
  HeartIcon,
  LibraryIcon,
  MicIcon,
  MoreIcon,
  MusicNoteIcon,
  PauseIcon,
  PlayIcon,
  SearchIcon,
  SparklesIcon
} from '../components/Icons';
import { AlbumCard, ArtistCard, CreatePlaylistCard, LikedCard, PlaylistCard } from '../components/LibraryCards';
import { useAlbumMenu, useArtistMenu, usePlaylistMenu, useTrackMenu } from '../components/menus';
import { TrackList } from '../components/TrackList';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { usePlayer } from '../state/player';
import { useUI } from '../state/ui';
import { cx } from '../utils';

type BrowseKind = 'all' | 'artists' | 'albums' | 'playlists';

interface BrowseState {
  kind: BrowseKind;
  title: string;
  colorIndex: number;
}

const TILE_GRADIENTS: Array<[string, string]> = [
  ['#14934a', '#0a4a27'],
  ['#6d4bd8', '#2e1a7a'],
  ['#b45309', '#5b2606'],
  ['#1d6fb8', '#0c355e'],
  ['#b83272', '#5c1238'],
  ['#5b7a16', '#2a3b08'],
  ['#3b5bdb', '#1b2c7a'],
  ['#b43c2f', '#591712'],
  ['#0f7c78', '#073c3a'],
  ['#7a3fb0', '#371755']
];

function tileStyle(index: number): { background: string } {
  const [from, to] = TILE_GRADIENTS[index % TILE_GRADIENTS.length];
  return { background: `linear-gradient(135deg, ${from} 0%, ${to} 100%)` };
}

export function SearchScreen() {
  const { searchQuery, setSearchQuery, navigate, openSearch } = useNavigation();
  const {
    library,
    tracksById,
    tracks,
    albums,
    artists,
    playlistsData,
    genres,
    likedCount,
    playlists: allPlaylists,
    coverIdsForPlaylist,
    stats,
    addFolders,
    isAddingFolder
  } = useLibrary();
  const { state, currentTrack, playTrack, playContext, togglePlay } = usePlayer();
  const { openContextMenuAtElement } = useUI();
  const trackMenu = useTrackMenu();
  const albumMenu = useAlbumMenu();
  const artistMenu = useArtistMenu();
  const playlistMenu = usePlaylistMenu();
  const [browse, setBrowse] = useState<BrowseState | null>(null);

  const query = searchQuery.trim();
  const results = useMemo(
    () => searchLibrary(library, playlistsData, searchQuery, { limitPerSection: 50 }),
    [library, playlistsData, searchQuery]
  );
  const recent = state.recentlyPlayed[0] ?? null;

  useEffect(() => {
    if (query.length > 0 && browse !== null) setBrowse(null);
  }, [query, browse]);

  const handleClear = () => {
    setSearchQuery('');
    setBrowse(null);
    openSearch({ focus: true });
  };

  if (stats.trackCount === 0) {
    return (
      <div className="screen search-screen">
        <EmptyState
          icon={<SearchIcon size={30} />}
          eyebrow="Search"
          title="Nothing to search yet"
          description="Add a music folder and Muify will make your songs, albums, artists and playlists searchable in an instant — entirely on this computer."
          actions={
            <button
              type="button"
              className="btn btn--primary btn--lg"
              onClick={() => {
                if (!isAddingFolder) void addFolders();
              }}
              disabled={isAddingFolder}
            >
              <FolderPlusIcon size={20} />
              {isAddingFolder ? 'Opening folder picker…' : 'Add music folder'}
            </button>
          }
        />
      </div>
    );
  }

  const activeBrowse = query.length === 0 ? browse : null;

  const renderTopResult = () => {
    const top = results.top;
    if (!top) return null;
    let title = '';
    let subtitle = '';
    let cover: React.ReactNode = null;
    let onOpen: () => void = () => undefined;
    let onPlay: () => void = () => undefined;
    let playing = false;
    let onMore: ((button: HTMLElement) => void) | null = null;
    let onContextMenu: ((event: React.MouseEvent) => void) | null = null;
    let menuLabel = '';

    if (top.type === 'track') {
      const track: Track = top.track;
      const listIds = results.songs.map((item) => item.id);
      const isThis = currentTrack?.id === track.id;
      title = track.title;
      subtitle = `Song • ${track.artist}`;
      cover = <CoverArt kind="track" coverId={track.coverId} seed={track.album} alt={`${track.title} cover`} />;
      onOpen = () => playTrack(track.id, { listIds });
      onPlay = () => {
        if (isThis) togglePlay();
        else playTrack(track.id, { listIds });
      };
      playing = isThis && state.isPlaying;
      onMore = (button) => trackMenu.openTrackMenuFromButton(button, track, { listIds });
      onContextMenu = (event) => trackMenu.openTrackMenuAt(event, track, { listIds });
      menuLabel = `More options for ${track.title}`;
    } else if (top.type === 'album') {
      const album: Album = top.album;
      const active = recent?.type === 'album' && recent.id === album.id && Boolean(currentTrack && album.trackIds.includes(currentTrack.id));
      title = album.title;
      subtitle = `Album • ${album.artist}`;
      cover = <CoverArt kind="album" coverId={album.coverId} seed={album.id} alt={`${album.title} cover`} />;
      onOpen = () => navigate({ name: 'album', id: album.id });
      onPlay = () => {
        if (active) togglePlay();
        else playContext(album.trackIds, { recent: { type: 'album', id: album.id } });
      };
      playing = active && state.isPlaying;
      onMore = (button) => albumMenu.openFromButton(button, album);
      onContextMenu = (event) => albumMenu.openAt(event, album);
      menuLabel = `More options for ${album.title}`;
    } else if (top.type === 'artist') {
      const artist: Artist = top.artist;
      const active = recent?.type === 'artist' && recent.id === artist.id && Boolean(currentTrack && artist.trackIds.includes(currentTrack.id));
      title = artist.name;
      subtitle = 'Artist';
      cover = <CoverArt kind="artist" coverId={artist.coverId} seed={artist.id} alt={`${artist.name}`} />;
      onOpen = () => navigate({ name: 'artist', id: artist.id });
      onPlay = () => {
        if (active) togglePlay();
        else playContext(artist.trackIds, { recent: { type: 'artist', id: artist.id } });
      };
      playing = active && state.isPlaying;
      onMore = (button) => artistMenu.openFromButton(button, artist);
      onContextMenu = (event) => artistMenu.openAt(event, artist);
      menuLabel = `More options for ${artist.name}`;
    } else {
      const playlist: Playlist = top.playlist;
      const ids = resolveTracks(playlist.trackIds, tracksById).map((track) => track.id);
      const active = recent?.type === 'playlist' && recent.id === playlist.id && Boolean(currentTrack && ids.includes(currentTrack.id));
      title = playlist.name;
      subtitle = `Playlist • ${songCountLabel(ids.length)}`;
      cover = (
        <CoverArt
          kind="playlist"
          coverIds={coverIdsForPlaylist(playlist)}
          seed={playlist.id}
          alt={`${playlist.name} cover`}
        />
      );
      onOpen = () => navigate({ name: 'playlist', id: playlist.id });
      onPlay = () => {
        if (ids.length === 0) return;
        if (active) togglePlay();
        else playContext(ids, { recent: { type: 'playlist', id: playlist.id } });
      };
      playing = active && state.isPlaying;
      onMore = (button) => playlistMenu.openFromButton(button, playlist.id);
      onContextMenu = (event) => playlistMenu.openAt(event, playlist);
      menuLabel = `More options for ${playlist.name}`;
    }

    return (
      <div className="top-card" onContextMenu={onContextMenu ?? undefined}>
        <div className="top-card__art-wrap">
          <button
            type="button"
            className="top-card__art-btn"
            onClick={onOpen}
            tabIndex={-1}
            aria-label={top.type === 'track' ? `Play ${title}` : `Open ${title}`}
          >
            {cover}
          </button>
          <button
            type="button"
            className="top-card__play"
            onClick={onPlay}
            aria-label={playing ? `Pause ${title}` : `Play ${title}`}
            title={playing ? 'Pause' : 'Play'}
          >
            {playing ? <PauseIcon size={26} /> : <PlayIcon size={26} />}
          </button>
        </div>
        <div className="top-card__meta">
          <button type="button" className="top-card__title" onClick={onOpen} title={title}>
            {title}
          </button>
          <span className="top-card__sub" title={subtitle}>
            {subtitle}
          </span>
        </div>
        {onMore ? (
          <button
            type="button"
            className="icon-btn top-card__more"
            onClick={(event) => onMore?.(event.currentTarget)}
            aria-label={menuLabel}
            title="More options"
          >
            <MoreIcon size={20} />
          </button>
        ) : null}
      </div>
    );
  };

  const allTracksSorted = useMemo(
    () => tracks.slice().sort((a, b) => a.title.localeCompare(b.title, 'en', { sensitivity: 'base' })),
    [tracks]
  );

  const renderBrowse = (active: BrowseState) => {
    let body: React.ReactNode;
    if (active.kind === 'all') {
      body =
        allTracksSorted.length > 0 ? (
          <TrackList
            tracks={allTracksSorted}
            contextIds={allTracksSorted.map((track) => track.id)}
            showAlbum
            showDateAdded
            showCover
            label="All songs in your library"
          />
        ) : (
          <p className="browse-empty">No songs in your library yet.</p>
        );
    } else if (active.kind === 'albums') {
      body = (
        <div className="card-grid">
          {albums.map((album) => (
            <AlbumCard key={album.id} album={album} />
          ))}
        </div>
      );
    } else if (active.kind === 'artists') {
      body = (
        <div className="card-grid">
          {artists.map((artist) => (
            <ArtistCard key={artist.id} artist={artist} />
          ))}
        </div>
      );
    } else {
      body = (
        <div className="card-grid">
          <LikedCard />
          {allPlaylists.map((playlist) => (
            <PlaylistCard key={playlist.id} playlist={playlist} />
          ))}
          <CreatePlaylistCard />
        </div>
      );
    }
    const countLabel =
      active.kind === 'all'
        ? songCountLabel(allTracksSorted.length)
        : active.kind === 'albums'
          ? `${albums.length} ${albums.length === 1 ? 'album' : 'albums'}`
          : active.kind === 'artists'
            ? `${artists.length} ${artists.length === 1 ? 'artist' : 'artists'}`
            : `${allPlaylists.length + 1} ${allPlaylists.length === 0 ? 'playlist' : 'playlists'}`;
    return (
      <div className="browse-view">
        <div className="browse-view__head">
          <button type="button" className="btn btn--outline btn--sm" onClick={() => setBrowse(null)}>
            Back to Browse
          </button>
          <div>
            <h2 className="browse-view__title">{active.title}</h2>
            <p className="browse-view__count">{countLabel}</p>
          </div>
        </div>
        {body}
      </div>
    );
  };

  // Genres available as search shortcuts, plus the core browse categories.
  const categoryTiles: Array<{ key: string; label: string; icon: React.ReactNode; colorIndex: number; onClick: () => void }> = [];
  let tileColor = 0;
  if (likedCount > 0) {
    categoryTiles.push({
      key: 'liked',
      label: 'Liked Songs',
      icon: <HeartIcon size={44} filled />,
      colorIndex: tileColor++,
      onClick: () => navigate({ name: 'liked' })
    });
  }
  categoryTiles.push(
    {
      key: 'all',
      label: 'All songs',
      icon: <MusicNoteIcon size={44} />,
      colorIndex: tileColor++,
      onClick: () => setBrowse({ kind: 'all', title: 'All songs', colorIndex: 0 })
    },
    {
      key: 'artists',
      label: 'Artists',
      icon: <MicIcon size={44} />,
      colorIndex: tileColor++,
      onClick: () => setBrowse({ kind: 'artists', title: 'Artists', colorIndex: 1 })
    },
    {
      key: 'albums',
      label: 'Albums',
      icon: <AlbumIcon size={44} />,
      colorIndex: tileColor++,
      onClick: () => setBrowse({ kind: 'albums', title: 'Albums', colorIndex: 2 })
    },
    {
      key: 'playlists',
      label: 'Playlists',
      icon: <LibraryIcon size={44} />,
      colorIndex: tileColor++,
      onClick: () => setBrowse({ kind: 'playlists', title: 'Playlists', colorIndex: 3 })
    }
  );
  for (const genre of genres.slice(0, 8)) {
    const index = tileColor++;
    categoryTiles.push({
      key: `genre-${genre.name}`,
      label: genre.name,
      icon: <SparklesIcon size={44} />,
      colorIndex: index,
      onClick: () => setSearchQuery(genre.name)
    });
  }

  const hasNoResults =
    query.length > 0 &&
    results.songs.length === 0 &&
    results.albums.length === 0 &&
    results.artists.length === 0 &&
    results.playlists.length === 0;

  return (
    <div className="screen search-screen">
      {query.length > 0 ? (
        hasNoResults ? (
          <EmptyState
            icon={<SearchIcon size={28} />}
            title={`No results for “${query}”`}
            description="Check the spelling, or try searching for a song, album, artist, playlist or genre in your library."
            actions={
              <button type="button" className="btn btn--outline btn--lg" onClick={handleClear}>
                Clear search
              </button>
            }
          />
        ) : (
          <div className="search-results">
            <div className={cx('search-results__top', results.songs.length === 0 && 'search-results__top--single')}>
              <section aria-label="Top result">
                <h2 className="block-title">Top result</h2>
                {renderTopResult()}
              </section>
              {results.songs.length > 0 ? (
                <section className="search-results__songs" aria-label="Songs">
                  <h2 className="block-title">Songs</h2>
                  <div className="search-songs-panel">
                    <TrackListSlice songs={results.songs} />
                  </div>
                </section>
              ) : null}
            </div>

            {results.artists.length > 0 ? (
              <section className="home-section" aria-label="Artists">
                <SectionHeader title="Artists" />
                <div className="card-grid">
                  {results.artists.slice(0, 6).map((artist) => (
                    <ArtistCard key={artist.id} artist={artist} />
                  ))}
                </div>
              </section>
            ) : null}

            {results.albums.length > 0 ? (
              <section className="home-section" aria-label="Albums">
                <SectionHeader title="Albums" />
                <div className="card-grid">
                  {results.albums.slice(0, 6).map((album) => (
                    <AlbumCard key={album.id} album={album} />
                  ))}
                </div>
              </section>
            ) : null}

            {results.playlists.length > 0 ? (
              <section className="home-section" aria-label="Playlists">
                <SectionHeader title="Playlists" />
                <div className="card-grid">
                  {results.playlists.slice(0, 6).map((playlist) => (
                    <PlaylistCard key={playlist.id} playlist={playlist} />
                  ))}
                </div>
              </section>
            ) : null}
          </div>
        )
      ) : activeBrowse ? (
        renderBrowse(activeBrowse)
      ) : (
        <div className="browse">
          <div className="browse__head">
            <h1 className="browse__title">Browse all</h1>
            <p className="browse__sub">Jump into your library by songs, artists, albums, playlists and genres.</p>
          </div>
          <div className="browse-grid">
            {categoryTiles.map((tile) => (
              <button
                key={tile.key}
                type="button"
                className="browse-tile"
                style={tileStyle(tile.colorIndex)}
                onClick={tile.onClick}
              >
                <span className="browse-tile__label">{tile.label}</span>
                <span className="browse-tile__icon" aria-hidden="true">
                  {tile.icon}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function TrackListSlice({ songs }: { songs: Track[] }) {
  const contextIds = songs.map((track) => track.id);
  return (
    <TrackList
      tracks={songs.slice(0, 5)}
      contextIds={contextIds}
      showCover
      showHeader={false}
      label="Song results"
    />
  );
}
