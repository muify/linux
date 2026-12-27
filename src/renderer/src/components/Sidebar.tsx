import { countTracks, formatLongDuration, songCountLabel } from '../../../shared/library';
import type { LibraryTab, Playlist } from '../../../shared/types';
import { useActivity } from '../state/activity';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { useUI } from '../state/ui';
import { cx } from '../utils';
import { CoverArt } from './CoverArt';
import { DownloadIcon, FolderPlusIcon, HomeIcon, LibraryIcon, MoreIcon, PinIcon, PlusIcon, SearchIcon } from './Icons';
import { usePlaylistMenu } from './menus';

const LIBRARY_TABS: Array<{ tab: LibraryTab; label: string }> = [
  { tab: 'playlists', label: 'Playlists' },
  { tab: 'albums', label: 'Albums' },
  { tab: 'artists', label: 'Artists' }
];

function scanLabel(phase: string): string {
  switch (phase) {
    case 'discovering':
      return 'Finding music';
    case 'reading':
      return 'Scanning library';
    case 'saving':
      return 'Finishing up';
    default:
      return 'Scanning';
  }
}

export function Sidebar() {
  const { route, navigate } = useNavigation();
  const {
    playlists,
    tracksById,
    likedCount,
    stats,
    addFolders,
    isAddingFolder,
    coverIdsForPlaylist,
    settings
  } = useLibrary();
  const { scan, isScanning, downloads } = useActivity();
  const { openModal } = useUI();
  const { openAt: openPlaylistMenuAt, openFromButton: openPlaylistMenuFromButton } = usePlaylistMenu();

  const libraryActive =
    route.name === 'library' ||
    route.name === 'playlist' ||
    route.name === 'album' ||
    route.name === 'artist' ||
    route.name === 'collection' ||
    route.name === 'liked';
  const activeDownloads = downloads.filter((task) => task.status === 'downloading' || task.status === 'queued').length;

  const scanPercent =
    scan && scan.phase === 'reading' && scan.total > 0
      ? Math.round((scan.processed / scan.total) * 100)
      : scan && (scan.phase === 'saving' || scan.phase === 'done')
        ? 100
        : 0;

  const handleCreate = () => openModal({ type: 'createPlaylist' });
  const handleAddMusic = () => {
    if (!isAddingFolder) void addFolders();
  };

  return (
    <aside className="sidebar panel" aria-label="Sidebar">
      <button type="button" className="brand" onClick={() => navigate({ name: 'home' })} aria-label="Muify — go to Home">
        <img className="brand__icon" src="./icons/muify-icon.svg" alt="" width={30} height={30} draggable={false} />
        <span className="brand__word">Muify</span>
      </button>

      <nav className="side-nav" aria-label="Primary">
        <button
          type="button"
          className={cx('side-nav__item', route.name === 'home' && 'is-active')}
          onClick={() => navigate({ name: 'home' })}
          aria-current={route.name === 'home' ? 'page' : undefined}
          title="Home"
        >
          <HomeIcon size={24} />
          <span className="side-label">Home</span>
        </button>
        <button
          type="button"
          className={cx('side-nav__item', route.name === 'search' && 'is-active')}
          onClick={() => navigate({ name: 'search' })}
          aria-current={route.name === 'search' ? 'page' : undefined}
          title="Search"
        >
          <SearchIcon size={24} />
          <span className="side-label">Search</span>
        </button>
        <button
          type="button"
          className={cx('side-nav__item', libraryActive && 'is-active')}
          onClick={() => navigate({ name: 'library' })}
          aria-current={libraryActive ? 'page' : undefined}
          title="Your Library"
        >
          <LibraryIcon size={24} />
          <span className="side-label">Your Library</span>
        </button>
        <button
          type="button"
          className={cx('side-nav__item', route.name === 'downloads' && 'is-active')}
          onClick={() => navigate({ name: 'downloads' })}
          aria-current={route.name === 'downloads' ? 'page' : undefined}
          title="Downloads"
        >
          <DownloadIcon size={24} />
          <span className="side-label">{settings.torrentsEnabled ? 'Downloads & torrents' : 'Downloads'}</span>
          {activeDownloads > 0 ? <span className="side-nav__badge">{activeDownloads}</span> : null}
        </button>
      </nav>

      <div className="side-library">
        <div className="side-library__head">
          <span className="side-library__title side-label">Your Library</span>
          <div className="side-library__tools">
            <button
              type="button"
              className="icon-btn side-tool"
              onClick={handleCreate}
              aria-label="Create playlist"
              title="Create playlist"
            >
              <PlusIcon size={20} />
            </button>
            <button
              type="button"
              className="icon-btn side-tool"
              onClick={handleAddMusic}
              disabled={isAddingFolder}
              aria-label="Add music folder"
              title="Add music folder"
            >
              <FolderPlusIcon size={20} />
            </button>
          </div>
        </div>

        <div className="side-chips" role="group" aria-label="Browse your library">
          {LIBRARY_TABS.map(({ tab, label }) => {
            const active = route.name === 'library' && (route.tab ?? 'playlists') === tab;
            return (
              <button
                key={tab}
                type="button"
                className={cx('side-chip', active && 'is-active')}
                onClick={() => navigate({ name: 'library', tab })}
                aria-pressed={active}
              >
                {label}
              </button>
            );
          })}
        </div>

        <ul className="side-list" aria-label="Playlists">
          <li className={cx('side-item', route.name === 'liked' && 'is-active')}>
            <button
              type="button"
              className="side-item__btn"
              onClick={() => navigate({ name: 'liked' })}
              title="Liked Songs"
            >
              <CoverArt kind="liked" className="side-item__art" />
              <span className="side-item__text side-label">
                <span className="side-item__title">Liked Songs</span>
                <span className="side-item__sub">
                  Playlist • {songCountLabel(likedCount)}
                </span>
              </span>
            </button>
          </li>
          {playlists.map((playlist: Playlist) => {
            const active = route.name === 'playlist' && route.id === playlist.id;
            const count = countTracks(playlist.trackIds, tracksById);
            return (
              <li
                key={playlist.id}
                className={cx('side-item', active && 'is-active')}
                onContextMenu={(event) => openPlaylistMenuAt(event, playlist)}
              >
                <button
                  type="button"
                  className="side-item__btn"
                  onClick={() => navigate({ name: 'playlist', id: playlist.id })}
                  title={playlist.name}
                >
                  <CoverArt
                    kind="playlist"
                    coverIds={coverIdsForPlaylist(playlist)}
                    seed={playlist.id}
                    className="side-item__art"
                  />
                  <span className="side-item__text side-label">
                    <span className="side-item__title">
                      {playlist.name}
                      {playlist.pinned ? <PinIcon size={12} className="side-item__pin" /> : null}
                    </span>
                    <span className="side-item__sub">
                      {playlist.system ? 'Automatic' : 'Playlist'} • {songCountLabel(count)}
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  className="icon-btn side-item__more"
                  aria-label={`More options for ${playlist.name}`}
                  title="More options"
                  onClick={(event) => {
                    event.stopPropagation();
                    openPlaylistMenuFromButton(event.currentTarget, playlist.id);
                  }}
                >
                  <MoreIcon size={18} />
                </button>
              </li>
            );
          })}
        </ul>

        {playlists.length === 0 ? (
          <div className="side-empty side-label">
            <p>No playlists yet. Gather your favourite tracks in one place.</p>
            <button type="button" className="side-empty__link" onClick={handleCreate}>
              Create your first playlist
            </button>
          </div>
        ) : null}
      </div>

      <div className="side-footer">
        {isScanning && scan ? (
          <div className="side-scan" role="status" aria-live="polite">
            <div className="side-scan__row side-label">
              <span className="side-scan__label">
                {scanLabel(scan.phase)}
                {scan.phase === 'discovering'
                  ? ` · ${scan.found} found`
                  : scan.total > 0
                    ? ` · ${scan.processed}/${scan.total}`
                    : ''}
              </span>
              <span className="side-scan__percent">{scan.phase === 'discovering' ? '' : `${scanPercent}%`}</span>
            </div>
            <div
              className="progress-bar side-label"
              role="progressbar"
              aria-label="Library scan progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={scan.phase === 'discovering' ? undefined : scanPercent}
            >
              <span
                className={cx('progress-bar__fill', scan.phase === 'discovering' && 'progress-bar__fill--indeterminate')}
                style={{ width: scan.phase === 'discovering' ? '35%' : `${Math.max(3, scanPercent)}%` }}
              />
            </div>
          </div>
        ) : null}
        <div className="side-footer__stats side-label">
          {stats.trackCount > 0
            ? `${songCountLabel(stats.trackCount)} • ${formatLongDuration(stats.totalDurationMs)}`
            : 'Your library is empty'}
        </div>
        <button
          type="button"
          className="side-add"
          onClick={handleAddMusic}
          disabled={isAddingFolder}
          title="Add a music folder to your library"
        >
          <FolderPlusIcon size={20} />
          <span className="side-label">{isAddingFolder ? 'Opening…' : 'Add music'}</span>
        </button>
      </div>
    </aside>
  );
}
