import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  compareText,
  formatLongDuration,
  normalizeText,
  songCountLabel
} from '../../../shared/library';
import type { LibraryTab } from '../../../shared/types';
import { EmptyState } from '../components/EmptyState';
import { DownloadIcon, FilterIcon, FolderPlusIcon, MicIcon, AlbumIcon, PlusIcon, LibraryIcon, SearchIcon } from '../components/Icons';
import { AlbumCard, ArtistCard, CreatePlaylistCard, LikedCard, PlaylistCard } from '../components/LibraryCards';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { useUI } from '../state/ui';
import { cx } from '../utils';

const TABS: Array<{ id: LibraryTab; label: string }> = [
  { id: 'playlists', label: 'Playlists' },
  { id: 'artists', label: 'Artists' },
  { id: 'albums', label: 'Albums' },
  { id: 'downloaded', label: 'Downloaded' }
];

type SortMode = 'name' | 'added' | 'year' | 'tracks';

const LIBRARY_PAGE_SIZE = 120;

export function LibraryScreen() {
  const { route, navigate } = useNavigation();
  const { playlists, albums, artists, stats, addFolders, isAddingFolder, tracksById } = useLibrary();
  const { openModal } = useUI();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<SortMode>('name');
  const [view, setView] = useState<'grid' | 'list'>('grid');
  const [visibleCount, setVisibleCount] = useState(LIBRARY_PAGE_SIZE);
  const activeTab: LibraryTab = route.name === 'library' ? route.tab ?? 'playlists' : 'playlists';
  const normalizedFilter = normalizeText(filter);

  useEffect(() => {
    setVisibleCount(LIBRARY_PAGE_SIZE);
  }, [activeTab, normalizedFilter, sort, view]);

  const downloadedAlbums = useMemo(
    () => albums.filter((album) => album.trackIds.some((id) => Boolean(tracksById[id]?.path))),
    [albums, tracksById]
  );
  const downloadedTrackCount = useMemo(
    () => Object.values(tracksById).filter((track) => Boolean(track.path)).length,
    [tracksById]
  );

  const selectTab = (tab: LibraryTab) => {
    navigate({ name: 'library', tab });
  };

  const handleTabKeys = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const currentIndex = TABS.findIndex((tab) => tab.id === activeTab);
    let nextIndex = currentIndex;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % TABS.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + TABS.length) % TABS.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = TABS.length - 1;
    else return;
    event.preventDefault();
    selectTab(TABS[nextIndex].id);
    tabRefs.current[nextIndex]?.focus();
  };

  const counts: Record<LibraryTab, number> = {
    playlists: playlists.length + 1,
    artists: artists.length,
    albums: albums.length,
    downloaded: downloadedAlbums.length
  };

  const filteredPlaylists = useMemo(() => {
    const list = playlists.filter((playlist) =>
      normalizedFilter.length === 0 ? true : normalizeText(`${playlist.name} ${playlist.description}`).includes(normalizedFilter)
    );
    const byPinned = (a: (typeof list)[number], b: (typeof list)[number]) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
    if (sort === 'tracks') return list.slice().sort((a, b) => byPinned(a, b) || b.trackIds.length - a.trackIds.length);
    if (sort === 'added') return list.slice().sort((a, b) => byPinned(a, b) || b.createdAt - a.createdAt);
    return list
      .slice()
      .sort((a, b) => byPinned(a, b) || compareText(a.name, b.name));
  }, [normalizedFilter, playlists, sort]);

  const filteredArtists = useMemo(() => {
    const list = artists.filter((artist) =>
      normalizedFilter.length === 0 ? true : normalizeText(`${artist.name} ${artist.genre ?? ''}`).includes(normalizedFilter)
    );
    if (sort === 'tracks') return list.slice().sort((a, b) => b.trackIds.length - a.trackIds.length);
    if (sort === 'added') return list.slice().sort((a, b) => b.addedAt - a.addedAt);
    return list.slice().sort((a, b) => compareText(a.name, b.name));
  }, [artists, normalizedFilter, sort]);

  const filteredAlbums = useMemo(() => {
    const list = (activeTab === 'downloaded' ? downloadedAlbums : albums).filter((album) =>
      normalizedFilter.length === 0
        ? true
        : normalizeText(`${album.title} ${album.artist} ${album.albumArtist}`).includes(normalizedFilter)
    );
    if (sort === 'year') return list.slice().sort((a, b) => (b.year ?? 0) - (a.year ?? 0) || compareText(a.title, b.title));
    if (sort === 'added') return list.slice().sort((a, b) => b.addedAt - a.addedAt);
    if (sort === 'tracks') return list.slice().sort((a, b) => b.trackIds.length - a.trackIds.length);
    return list.slice().sort((a, b) => compareText(a.title, b.title));
  }, [activeTab, albums, downloadedAlbums, normalizedFilter, sort]);

  const addMusicButton = (variant: 'primary' | 'outline' = 'outline') => (
    <button
      type="button"
      className={cx('btn', variant === 'primary' ? 'btn--primary' : 'btn--outline')}
      onClick={() => {
        if (!isAddingFolder) void addFolders();
      }}
      disabled={isAddingFolder}
    >
      <FolderPlusIcon size={18} />
      {isAddingFolder ? 'Opening…' : 'Add music'}
    </button>
  );

  const isList = view === 'list';

  return (
    <div className="screen library-screen">
      <header className="library-head">
        <div className="library-head__text">
          <p className="eyebrow">Your collection</p>
          <h1 className="page-title">Your Library</h1>
          <p className="library-head__sub">
            {stats.trackCount > 0
              ? `${songCountLabel(stats.trackCount)} • ${stats.albumCount} ${stats.albumCount === 1 ? 'album' : 'albums'} • ${stats.artistCount} ${stats.artistCount === 1 ? 'artist' : 'artists'} • ${formatLongDuration(stats.totalDurationMs)}`
              : 'Add a folder of music to get started.'}
          </p>
        </div>
        <div className="library-head__actions">
          <button type="button" className="btn btn--outline" onClick={() => openModal({ type: 'createPlaylist' })}>
            <PlusIcon size={18} />
            Create playlist
          </button>
          {addMusicButton(stats.trackCount === 0 ? 'primary' : 'outline')}
        </div>
      </header>

      <div className="pill-tabs" role="tablist" aria-label="Library views" onKeyDown={handleTabKeys}>
        {TABS.map((tab, index) => (
          <button
            key={tab.id}
            ref={(node) => {
              tabRefs.current[index] = node;
            }}
            type="button"
            role="tab"
            id={`library-tab-${tab.id}`}
            aria-selected={activeTab === tab.id}
            aria-controls="library-tabpanel"
            tabIndex={activeTab === tab.id ? 0 : -1}
            className={cx('pill-tab', activeTab === tab.id && 'is-active')}
            onClick={() => selectTab(tab.id)}
          >
            {tab.label}
            <span className="pill-tab__count">{counts[tab.id]}</span>
          </button>
        ))}
      </div>

      <div className="library-toolbar">
        <div className="picker-search library-toolbar__search">
          <SearchIcon size={18} className="picker-search__icon" />
          <input
            className="picker-search__input"
            type="search"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder={`Search ${activeTab}`}
            aria-label={`Search ${activeTab}`}
            spellCheck={false}
          />
        </div>
        <label className="library-toolbar__sort">
          <FilterIcon size={16} />
          <span>Sort</span>
          <select className="input input--compact" value={sort} onChange={(event) => setSort(event.target.value as SortMode)} aria-label="Sort library">
            <option value="name">Name</option>
            <option value="added">Recently added</option>
            <option value="year">Year</option>
            <option value="tracks">Track count</option>
          </select>
        </label>
        <div className="view-toggle" role="group" aria-label="Layout">
          <button type="button" className={cx('btn btn--sm', view === 'grid' ? 'btn--primary' : 'btn--ghost')} onClick={() => setView('grid')} aria-pressed={view === 'grid'}>
            Grid
          </button>
          <button type="button" className={cx('btn btn--sm', view === 'list' ? 'btn--primary' : 'btn--ghost')} onClick={() => setView('list')} aria-pressed={view === 'list'}>
            List
          </button>
        </div>
      </div>

      <div
        className="library-panel"
        id="library-tabpanel"
        role="tabpanel"
        aria-labelledby={`library-tab-${activeTab}`}
      >
        {stats.trackCount === 0 ? (
          <EmptyState
            icon={<FolderPlusIcon size={30} />}
            title="Your library is empty"
            description="Add a music folder and your songs, albums, artists and playlists will show up here. Nothing is uploaded — Muify only reads the files you choose."
            actions={
              <>
                {addMusicButton('primary')}
                <button
                  type="button"
                  className="btn btn--ghost"
                  onClick={() => openModal({ type: 'createPlaylist' })}
                >
                  <PlusIcon size={18} />
                  Create a playlist
                </button>
              </>
            }
          />
        ) : activeTab === 'playlists' ? (
          filteredPlaylists.length > 0 || normalizedFilter.length === 0 ? (
            <div className={cx('card-grid', isList && 'card-grid--list')}>
              <LikedCard />
              {filteredPlaylists.slice(0, visibleCount).map((playlist) => (
                <PlaylistCard key={playlist.id} playlist={playlist} />
              ))}
              {normalizedFilter.length === 0 ? <CreatePlaylistCard /> : null}
            </div>
          ) : (
            <EmptyState compact icon={<SearchIcon size={26} />} title="No playlists match" description={`No playlists match “${filter.trim()}”.`} />
          )
        ) : activeTab === 'artists' ? (
          filteredArtists.length > 0 ? (
            <div className={cx('card-grid', isList && 'card-grid--list')}>
              {filteredArtists.slice(0, visibleCount).map((artist) => (
                <ArtistCard key={artist.id} artist={artist} />
              ))}
            </div>
          ) : (
            <EmptyState
              compact
              icon={<MicIcon size={26} />}
              title={normalizedFilter.length > 0 ? 'No artists match' : 'No artists yet'}
              description={
                normalizedFilter.length > 0
                  ? `No artists match “${filter.trim()}”.`
                  : 'Artists appear here as soon as your music has artist tags.'
              }
            />
          )
        ) : filteredAlbums.length > 0 ? (
          <>
            <div className={cx('card-grid', isList && 'card-grid--list')}>
              {filteredAlbums.slice(0, visibleCount).map((album) => (
                <AlbumCard key={album.id} album={album} />
              ))}
            </div>
            {filteredAlbums.length > visibleCount ? (
              <div className="library-more">
                <button type="button" className="btn btn--outline" onClick={() => setVisibleCount((count) => count + LIBRARY_PAGE_SIZE)}>
                  Show {Math.min(LIBRARY_PAGE_SIZE, filteredAlbums.length - visibleCount).toLocaleString()} more of{' '}
                  {(filteredAlbums.length - visibleCount).toLocaleString()} remaining
                </button>
              </div>
            ) : null}
          </>
        ) : (
          <EmptyState
            compact
            icon={activeTab === 'downloaded' ? <DownloadIcon size={26} /> : <AlbumIcon size={26} />}
            title={
              normalizedFilter.length > 0
                ? 'No albums match'
                : activeTab === 'downloaded'
                  ? 'Nothing downloaded yet'
                  : 'No albums yet'
            }
            description={
              normalizedFilter.length > 0
                ? `No albums match “${filter.trim()}”.`
                : activeTab === 'downloaded'
                  ? `${downloadedTrackCount > 0 ? `${downloadedTrackCount} downloaded tracks are available. ` : ''}Download tracks or add a music folder and albums with local audio will appear here.`
                  : 'Albums are grouped from the album tags in your music files.'
            }
          />
        )}
      </div>

      {stats.trackCount === 0 ? (
        <p className="library-footnote">
          <LibraryIcon size={16} /> Tip: you can also drag and drop a folder anywhere in this window.
        </p>
      ) : null}
    </div>
  );
}
