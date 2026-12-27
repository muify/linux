import { useMemo, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { formatLongDuration, resolveTracks, songCountLabel } from '../../../shared/library';
import type { Album, Artist, Mix, Playlist } from '../../../shared/types';
import { MediaCard, QuickTile, SectionHeader } from '../components/Cards';
import { CoverArt } from '../components/CoverArt';
import { EmptyState } from '../components/EmptyState';
import {
  DownloadIcon,
  FolderIcon,
  FolderPlusIcon,
  NextIcon,
  PlayIcon,
  PlusIcon,
  QueueIcon,
  SearchIcon,
  ShieldIcon,
  SparklesIcon,
  MusicNoteIcon,
  HeadphonesIcon
} from '../components/Icons';
import { useAlbumMenu, useArtistMenu, usePlaylistMenu } from '../components/menus';
import { TrackList } from '../components/TrackList';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { usePlayer } from '../state/player';
import { useToast } from '../state/toast';
import { useUI } from '../state/ui';
import type { MenuItem } from '../state/ui';
import { greetingForHour } from '../utils';

type RecentCard =
  | { key: string; kind: 'playlist'; playlist: Playlist }
  | { key: string; kind: 'album'; album: Album }
  | { key: string; kind: 'artist'; artist: Artist }
  | { key: string; kind: 'mix'; mix: Mix }
  | { key: string; kind: 'liked' };

function formatToday(date: Date): string {
  return new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric' }).format(date);
}

export function HomeScreen() {
  const {
    library,
    tracksById,
    albums,
    artists,
    mixes,
    playlists,
    playlistsData,
    stats,
    likedCount,
    isAddingFolder,
    addFolders,
    coverIdsForPlaylist,
    isTrackPlayable,
    history
  } = useLibrary();
  const { navigate } = useNavigation();
  const { state, currentTrack, playContext, togglePlay, toggleShuffle, playNext, addToQueue } = usePlayer();
  const { openContextMenu, openContextMenuAtElement, openModal } = useUI();
  const { toast } = useToast();
  const playlistMenu = usePlaylistMenu();
  const albumMenu = useAlbumMenu();
  const artistMenu = useArtistMenu();

  const now = useMemo(() => new Date(), []);
  const greeting = greetingForHour(now.getHours());
  const todayLabel = useMemo(() => formatToday(now), [now]);
  const isEmpty = stats.trackCount === 0;
  const activeContext = state.recentlyPlayed[0] ?? null;
  const [contentFilter, setContentFilter] = useState<'all' | 'music' | 'playlists'>('all');

  const likedIds = useMemo(
    () => resolveTracks(playlistsData.likedTrackIds, tracksById).map((track) => track.id),
    [playlistsData.likedTrackIds, tracksById]
  );
  const playableOf = (ids: string[]) =>
    ids.filter((id) => {
      const track = tracksById[id];
      return Boolean(track && isTrackPlayable(track));
    });

  const isContextActive = (type: string, id: string, ids: readonly string[]) =>
    Boolean(
      activeContext &&
        activeContext.type === type &&
        activeContext.id === id &&
        currentTrack &&
        ids.includes(currentTrack.id)
    );

  const playlistIds = (playlist: Playlist) => resolveTracks(playlist.trackIds, tracksById).map((track) => track.id);

  const playLiked = () => {
    const ids = playableOf(likedIds);
    if (ids.length === 0) return;
    if (isContextActive('liked', 'liked', likedIds)) togglePlay();
    else playContext(ids, { recent: { type: 'liked', id: 'liked' } });
  };
  const playPlaylist = (playlist: Playlist) => {
    const ids = playableOf(playlistIds(playlist));
    if (ids.length === 0) return;
    if (isContextActive('playlist', playlist.id, ids)) togglePlay();
    else playContext(ids, { recent: { type: 'playlist', id: playlist.id } });
  };
  const playAlbum = (album: Album) => {
    const ids = playableOf(album.trackIds);
    if (ids.length === 0) return;
    if (isContextActive('album', album.id, ids)) togglePlay();
    else playContext(ids, { recent: { type: 'album', id: album.id } });
  };
  const playArtist = (artist: Artist) => {
    const ids = playableOf(artist.trackIds);
    if (ids.length === 0) return;
    if (isContextActive('artist', artist.id, ids)) togglePlay();
    else playContext(ids, { recent: { type: 'artist', id: artist.id } });
  };
  const playMix = (mix: Mix) => {
    const ids = playableOf(mix.trackIds);
    if (ids.length === 0) return;
    if (isContextActive('mix', mix.id, ids)) togglePlay();
    else playContext(ids, { recent: { type: 'mix', id: mix.id } });
  };

  const mixMenuItems = (mix: Mix): MenuItem[] => [
    {
      label: 'Play',
      icon: <PlayIcon size={18} />,
      onSelect: () => playMix(mix)
    },
    {
      label: 'Play next',
      icon: <NextIcon size={18} />,
      onSelect: () => {
        if (playNext(mix.trackIds)) toast(`“${mix.title}” will play next.`, 'success');
      }
    },
    {
      label: 'Add to queue',
      icon: <QueueIcon size={18} />,
      onSelect: () => {
        if (addToQueue(mix.trackIds)) toast(`Added ${songCountLabel(mix.trackIds.length)} from “${mix.title}” to the queue.`, 'success');
      }
    }
  ];

  const openMixMenuAt = (event: ReactMouseEvent, mix: Mix) => {
    event.preventDefault();
    event.stopPropagation();
    openContextMenu({ x: event.clientX, y: event.clientY }, mixMenuItems(mix));
  };
  const openMixMenuFromButton = (button: HTMLElement, mix: Mix) => {
    openContextMenuAtElement(button, mixMenuItems(mix));
  };

  // Resolve recently played entries to items that still exist in the library.
  const recentCards = useMemo<RecentCard[]>(() => {
    const out: RecentCard[] = [];
    const seen = new Set<string>();
    for (const item of state.recentlyPlayed) {
      let card: RecentCard | null = null;
      if (item.type === 'playlist') {
        const playlist = playlists.find((entry) => entry.id === item.id);
        if (playlist) card = { key: `playlist-${playlist.id}`, kind: 'playlist', playlist };
      } else if (item.type === 'album') {
        const album = albums.find((entry) => entry.id === item.id);
        if (album) card = { key: `album-${album.id}`, kind: 'album', album };
      } else if (item.type === 'artist') {
        const artist = artists.find((entry) => entry.id === item.id);
        if (artist) card = { key: `artist-${artist.id}`, kind: 'artist', artist };
      } else if (item.type === 'mix') {
        const mix = mixes.find((entry) => entry.id === item.id);
        if (mix) card = { key: `mix-${mix.id}`, kind: 'mix', mix };
      } else if (item.type === 'liked') {
        if (likedCount > 0) card = { key: 'liked', kind: 'liked' };
      }
      if (card && !seen.has(card.key)) {
        seen.add(card.key);
        out.push(card);
      }
      if (out.length >= 6) break;
    }
    return out;
  }, [state.recentlyPlayed, playlists, albums, artists, mixes, likedCount]);

  const recentlyAddedAlbums = useMemo(
    () => albums.slice().sort((a, b) => b.addedAt - a.addedAt).slice(0, 5),
    [albums]
  );

  const recentPlayTracks = useMemo(
    () => resolveTracks(history.recentTrackIds, tracksById),
    [history.recentTrackIds, tracksById]
  );
  const downloadedAlbums = useMemo(
    () =>
      albums
        .filter((album) => album.trackIds.some((id) => Boolean(tracksById[id]?.path)))
        .slice()
        .sort((a, b) => b.addedAt - a.addedAt)
        .slice(0, 6),
    [albums, tracksById]
  );

  if (isEmpty) {
    return (
      <div className="home home--empty">
        <EmptyState
          className="first-run"
          icon={
            <span className="first-run__art">
              <img src="./icons/muify-icon.svg" alt="" width={88} height={88} draggable={false} />
            </span>
          }
          eyebrow="Welcome to Muify"
          title={`${greeting}. Your music belongs here.`}
          description={
            <>
              Add a folder of music from this computer and Muify will index your songs, albums and artists — complete
              with cover art and tags. Everything stays on your machine: no account, no ads, no telemetry.
            </>
          }
          actions={
            <>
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
              <button type="button" className="btn btn--outline btn--lg" onClick={() => openModal({ type: 'createPlaylist' })}>
                <PlusIcon size={20} />
                Create a playlist
              </button>
            </>
          }
        />
        <div className="first-run__drop" role="note">
          <FolderIcon size={18} />
          <span>
            Or drag and drop folders anywhere in this window. Muify reads MP3, FLAC, M4A, OGG, Opus, WAV and WebM.
          </span>
        </div>
        <ul className="first-run__features" aria-label="Why Muify">
          <li>
            <span className="first-run__feature-icon" aria-hidden="true">
              <ShieldIcon size={20} />
            </span>
            <div>
              <strong>Local-first by design</strong>
              <span>Your library lives on this computer. Muify never uploads your files.</span>
            </div>
          </li>
          <li>
            <span className="first-run__feature-icon" aria-hidden="true">
              <MusicNoteIcon size={20} />
            </span>
            <div>
              <strong>Tags and artwork, read for you</strong>
              <span>Embedded tags, lyrics and cover art are picked up automatically.</span>
            </div>
          </li>
          <li>
            <span className="first-run__feature-icon" aria-hidden="true">
              <HeadphonesIcon size={20} />
            </span>
            <div>
              <strong>Made to be played</strong>
              <span>Queues, playlists, shuffle and media keys — all offline.</span>
            </div>
          </li>
        </ul>
      </div>
    );
  }

  // Quick tiles: Liked Songs, playlists, mixes, then albums to fill the grid.
  const quickTiles: Array<
    | { key: string; kind: 'liked' }
    | { key: string; kind: 'playlist'; playlist: Playlist }
    | { key: string; kind: 'mix'; mix: Mix }
    | { key: string; kind: 'album'; album: Album }
  > = [{ key: 'liked', kind: 'liked' }];
  for (const playlist of playlists.slice(0, 2)) quickTiles.push({ key: `pl-${playlist.id}`, kind: 'playlist', playlist });
  for (const mix of mixes.slice(0, 3)) quickTiles.push({ key: `mix-${mix.id}`, kind: 'mix', mix });
  for (const album of albums) {
    if (quickTiles.length >= 6) break;
    quickTiles.push({ key: `al-${album.id}`, kind: 'album', album });
  }
  const tiles = quickTiles.slice(0, 6);

  const renderRecentCard = (card: RecentCard) => {
    if (card.kind === 'liked') {
      return (
        <MediaCard
          key={card.key}
          title="Liked Songs"
          subtitle={`Playlist • ${songCountLabel(likedCount)}`}
          cover={<CoverArt kind="liked" alt="Liked Songs" />}
          onOpen={() => navigate({ name: 'liked' })}
          onPlay={playLiked}
          playing={state.isPlaying && isContextActive('liked', 'liked', likedIds)}
        />
      );
    }
    if (card.kind === 'playlist') {
      const { playlist } = card;
      const count = playlistIds(playlist).length;
      return (
        <MediaCard
          key={card.key}
          title={playlist.name}
          subtitle={`Playlist • ${songCountLabel(count)}`}
          cover={
            <CoverArt
              kind="playlist"
              coverIds={coverIdsForPlaylist(playlist)}
              seed={playlist.id}
              alt={`${playlist.name} cover`}
            />
          }
          onOpen={() => navigate({ name: 'playlist', id: playlist.id })}
          onPlay={() => playPlaylist(playlist)}
          playing={state.isPlaying && isContextActive('playlist', playlist.id, playlistIds(playlist))}
          onMore={(button) => playlistMenu.openFromButton(button, playlist.id)}
          onContextMenu={(event) => playlistMenu.openAt(event, playlist)}
          menuLabel={`More options for ${playlist.name}`}
        />
      );
    }
    if (card.kind === 'album') {
      const { album } = card;
      return (
        <MediaCard
          key={card.key}
          title={album.title}
          subtitle={album.artist}
          cover={<CoverArt kind="album" coverId={album.coverId} seed={album.id} alt={`${album.title} cover`} />}
          onOpen={() => navigate({ name: 'album', id: album.id })}
          onPlay={() => playAlbum(album)}
          playing={state.isPlaying && isContextActive('album', album.id, album.trackIds)}
          onMore={(button) => albumMenu.openFromButton(button, album)}
          onContextMenu={(event) => albumMenu.openAt(event, album)}
          menuLabel={`More options for ${album.title}`}
        />
      );
    }
    if (card.kind === 'artist') {
      const { artist } = card;
      return (
        <MediaCard
          key={card.key}
          title={artist.name}
          subtitle="Artist"
          round
          cover={<CoverArt kind="artist" coverId={artist.coverId} seed={artist.id} alt={`${artist.name}`} />}
          onOpen={() => navigate({ name: 'artist', id: artist.id })}
          onPlay={() => playArtist(artist)}
          playing={state.isPlaying && isContextActive('artist', artist.id, artist.trackIds)}
          onMore={(button) => artistMenu.openFromButton(button, artist)}
          onContextMenu={(event) => artistMenu.openAt(event, artist)}
          menuLabel={`More options for ${artist.name}`}
        />
      );
    }
    const { mix } = card;
    return (
      <MediaCard
        key={card.key}
        title={mix.title}
        subtitle={mix.subtitle}
        cover={<CoverArt kind="mix" coverIds={mix.coverIds} seed={mix.id} alt={`${mix.title} cover`} />}
        onOpen={() => navigate({ name: 'mix', id: mix.id })}
        onPlay={() => playMix(mix)}
        playing={state.isPlaying && isContextActive('mix', mix.id, mix.trackIds)}
        onMore={(button) => openMixMenuFromButton(button, mix)}
        onContextMenu={(event) => openMixMenuAt(event, mix)}
        menuLabel={`More options for ${mix.title}`}
      />
    );
  };

  return (
    <div className="home">
      <section className="home-hero" aria-labelledby="home-greeting">
        <p className="home-hero__date">{todayLabel}</p>
        <h1 id="home-greeting" className="home-hero__greeting">
          {greeting}
        </h1>
        <p className="home-hero__sub">
          {songCountLabel(stats.trackCount)} in your library
          {stats.totalDurationMs > 0 ? ` • ${formatLongDuration(stats.totalDurationMs)} of listening` : ''}
        </p>
        <div className="quick-grid" aria-label="Quick access">
          {tiles.map((tile) => {
            if (tile.kind === 'liked') {
              return (
                <QuickTile
                  key={tile.key}
                  title="Liked Songs"
                  cover={<CoverArt kind="liked" />}
                  onOpen={() => navigate({ name: 'liked' })}
                  onPlay={playLiked}
                  playing={state.isPlaying && isContextActive('liked', 'liked', likedIds)}
                  openLabel={`Open Liked Songs (${songCountLabel(likedCount)})`}
                />
              );
            }
            if (tile.kind === 'playlist') {
              const { playlist } = tile;
              return (
                <QuickTile
                  key={tile.key}
                  title={playlist.name}
                  cover={
                    <CoverArt
                      kind="playlist"
                      coverIds={coverIdsForPlaylist(playlist)}
                      seed={playlist.id}
                      alt={`${playlist.name} cover`}
                    />
                  }
                  onOpen={() => navigate({ name: 'playlist', id: playlist.id })}
                  onPlay={() => playPlaylist(playlist)}
                  onContextMenu={(event) => playlistMenu.openAt(event, playlist)}
                  playing={state.isPlaying && isContextActive('playlist', playlist.id, playlistIds(playlist))}
                />
              );
            }
            if (tile.kind === 'mix') {
              const { mix } = tile;
              return (
                <QuickTile
                  key={tile.key}
                  title={mix.title}
                  cover={<CoverArt kind="mix" coverIds={mix.coverIds} seed={mix.id} alt={`${mix.title} cover`} />}
                  onOpen={() => navigate({ name: 'mix', id: mix.id })}
                  onPlay={() => playMix(mix)}
                  onContextMenu={(event) => openMixMenuAt(event, mix)}
                  playing={state.isPlaying && isContextActive('mix', mix.id, mix.trackIds)}
                />
              );
            }
            const { album } = tile;
            return (
              <QuickTile
                key={tile.key}
                title={album.title}
                cover={<CoverArt kind="album" coverId={album.coverId} seed={album.id} alt={`${album.title} cover`} />}
                onOpen={() => navigate({ name: 'album', id: album.id })}
                onPlay={() => playAlbum(album)}
                onContextMenu={(event) => albumMenu.openAt(event, album)}
                playing={state.isPlaying && isContextActive('album', album.id, album.trackIds)}
              />
            );
          })}
        </div>
      </section>

      <div className="home-filter-chips" role="group" aria-label="Home content filter">
        {(['all', 'music', 'playlists'] as const).map((option) => (
          <button
            key={option}
            type="button"
            className={contentFilter === option ? 'side-chip is-active' : 'side-chip'}
            aria-pressed={contentFilter === option}
            onClick={() => setContentFilter(option)}
          >
            {option === 'all' ? 'All' : option === 'music' ? 'Music' : 'Playlists'}
          </button>
        ))}
      </div>

      {contentFilter !== 'playlists' ? (
        <>
          <section className="home-section" aria-label={recentCards.length > 0 ? 'Jump back in' : 'Recently added'}>
            <SectionHeader title={recentCards.length > 0 ? 'Jump back in' : 'Recently added'} />
            <div className="card-grid">
              {recentCards.length > 0
                ? recentCards.map(renderRecentCard)
                : recentlyAddedAlbums.map((album) =>
                    renderRecentCard({ key: `album-${album.id}`, kind: 'album', album })
                  )}
            </div>
          </section>

          {recentPlayTracks.length > 0 ? (
            <section className="home-section" aria-label="Recent plays">
              <SectionHeader title="Recent plays" actionLabel="Show all" onAction={() => navigate({ name: 'playlist', id: 'pl_recent_plays' })} />
              <TrackList
                tracks={recentPlayTracks.slice(0, 5)}
                contextIds={recentPlayTracks.map((track) => track.id)}
                showAlbum
                showCover
                label="Recent plays"
              />
            </section>
          ) : null}

          {downloadedAlbums.length > 0 ? (
            <section className="home-section" aria-label="Downloaded albums">
              <SectionHeader title="Downloaded albums" actionLabel="Show library" onAction={() => navigate({ name: 'library', tab: 'albums' })} />
              <div className="card-grid">
                {downloadedAlbums.map((album) => (
                  <MediaCard
                    key={`downloaded-${album.id}`}
                    title={album.title}
                    subtitle={`${album.artist}${album.year ? ` • ${album.year}` : ''}`}
                    cover={<CoverArt kind="album" coverId={album.coverId} seed={album.id} alt={`${album.title} cover`} />}
                    onOpen={() => navigate({ name: 'album', id: album.id })}
                    onPlay={() => playAlbum(album)}
                    playing={state.isPlaying && isContextActive('album', album.id, album.trackIds)}
                    onMore={(button) => albumMenu.openFromButton(button, album)}
                    onContextMenu={(event) => albumMenu.openAt(event, album)}
                    menuLabel={`More options for ${album.title}`}
                  />
                ))}
              </div>
            </section>
          ) : null}

          <section className="home-section" aria-label="Discover licensed music">
            <div className="discover-card">
              <span className="discover-card__icon" aria-hidden="true">
                <DownloadIcon size={24} />
              </span>
              <div className="discover-card__text">
                <strong>Discover free music on the Internet Archive</strong>
                <span>Browse Creative Commons and public-domain netlabel releases you can download legally.</span>
              </div>
              <button type="button" className="btn btn--outline" onClick={() => navigate({ name: 'archiveSearch' })}>
                <SearchIcon size={16} />
                Explore Internet Archive
              </button>
            </div>
          </section>

          {mixes.length > 0 ? (
        <section className="home-section" aria-label="Made for you">
          <SectionHeader title="Made for you" />
          <div className="card-grid">
            {mixes.map((mix) => (
              <MediaCard
                key={mix.id}
                title={mix.title}
                subtitle={mix.subtitle}
                cover={<CoverArt kind="mix" coverIds={mix.coverIds} seed={mix.id} alt={`${mix.title} cover`} />}
                onOpen={() => navigate({ name: 'mix', id: mix.id })}
                onPlay={() => playMix(mix)}
                playing={state.isPlaying && isContextActive('mix', mix.id, mix.trackIds)}
                onMore={(button) => openMixMenuFromButton(button, mix)}
                onContextMenu={(event) => openMixMenuAt(event, mix)}
                menuLabel={`More options for ${mix.title}`}
              />
            ))}
          </div>
          <p className="home-section__note">
            <SparklesIcon size={14} /> Mixes are built on this computer from your own library.
          </p>
        </section>
      ) : null}
        </>
      ) : null}

      {contentFilter !== 'music' ? (
        playlists.length > 0 ? (
        <section className="home-section" aria-label="Your playlists">
          <SectionHeader title="Your playlists" actionLabel="Show all" onAction={() => navigate({ name: 'library', tab: 'playlists' })} />
          <div className="card-grid">
            {playlists.slice(0, 5).map((playlist) => {
              const ids = playlistIds(playlist);
              return (
                <MediaCard
                  key={playlist.id}
                  title={playlist.name}
                  subtitle={`Playlist • ${songCountLabel(ids.length)}`}
                  cover={
                    <CoverArt
                      kind="playlist"
                      coverIds={coverIdsForPlaylist(playlist)}
                      seed={playlist.id}
                      alt={`${playlist.name} cover`}
                    />
                  }
                  onOpen={() => navigate({ name: 'playlist', id: playlist.id })}
                  onPlay={() => playPlaylist(playlist)}
                  playing={state.isPlaying && isContextActive('playlist', playlist.id, ids)}
                  onMore={(button) => playlistMenu.openFromButton(button, playlist.id)}
                  onContextMenu={(event) => playlistMenu.openAt(event, playlist)}
                  menuLabel={`More options for ${playlist.name}`}
                />
              );
            })}
          </div>
        </section>
      ) : (
        <section className="home-create" aria-label="Create a playlist">
          <span className="home-create__icon" aria-hidden="true">
            <PlusIcon size={22} />
          </span>
          <div className="home-create__text">
            <strong>Make your library yours</strong>
            <span>Build a playlist for a mood, a drive or a quiet evening.</span>
          </div>
          <button type="button" className="btn btn--outline" onClick={() => openModal({ type: 'createPlaylist' })}>
            Create playlist
          </button>
        </section>
        )
      ) : null}
    </div>
  );
}
