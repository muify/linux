import { useRef } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { formatLongDuration, songCountLabel } from '../../../shared/library';
import type { LibraryTab } from '../../../shared/types';
import { EmptyState } from '../components/EmptyState';
import { FolderPlusIcon, MicIcon, AlbumIcon, PlusIcon, LibraryIcon } from '../components/Icons';
import { AlbumCard, ArtistCard, CreatePlaylistCard, LikedCard, PlaylistCard } from '../components/LibraryCards';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { useUI } from '../state/ui';
import { cx } from '../utils';

const TABS: Array<{ id: LibraryTab; label: string }> = [
  { id: 'playlists', label: 'Playlists' },
  { id: 'artists', label: 'Artists' },
  { id: 'albums', label: 'Albums' }
];

export function LibraryScreen() {
  const { route, navigate } = useNavigation();
  const { playlists, albums, artists, stats, addFolders, isAddingFolder } = useLibrary();
  const { openModal } = useUI();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeTab: LibraryTab = route.name === 'library' ? route.tab ?? 'playlists' : 'playlists';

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
    albums: albums.length
  };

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
          <div className="card-grid">
            <LikedCard />
            {playlists.map((playlist) => (
              <PlaylistCard key={playlist.id} playlist={playlist} />
            ))}
            <CreatePlaylistCard />
          </div>
        ) : activeTab === 'artists' ? (
          artists.length > 0 ? (
            <div className="card-grid">
              {artists.map((artist) => (
                <ArtistCard key={artist.id} artist={artist} />
              ))}
            </div>
          ) : (
            <EmptyState
              compact
              icon={<MicIcon size={26} />}
              title="No artists yet"
              description="Artists appear here as soon as your music has artist tags."
            />
          )
        ) : albums.length > 0 ? (
          <div className="card-grid">
            {albums.map((album) => (
              <AlbumCard key={album.id} album={album} />
            ))}
          </div>
        ) : (
          <EmptyState
            compact
            icon={<AlbumIcon size={26} />}
            title="No albums yet"
            description="Albums are grouped from the album tags in your music files."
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
