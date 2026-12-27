import { useEffect, useMemo, useState } from 'react';
import { formatLongDuration, playlistCoverIds, playlistDurationMs, resolveTracks, songCountLabel } from '../../../shared/library';
import type { PlaylistSortMode } from '../../../shared/playlists';
import { DetailActions } from '../components/DetailActions';
import { CoverArt } from '../components/CoverArt';
import { EmptyState } from '../components/EmptyState';
import { DownloadIcon, MusicNoteIcon, PinIcon, PlusIcon, SearchIcon } from '../components/Icons';
import { usePlaylistMenu } from '../components/menus';
import { NotFound } from '../components/NotFound';
import { TrackList } from '../components/TrackList';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { usePlayer } from '../state/player';
import { useUI } from '../state/ui';

const SORT_OPTIONS: Array<{ value: PlaylistSortMode; label: string }> = [
  { value: 'added', label: 'Recently added' },
  { value: 'title', label: 'Title A–Z' },
  { value: 'artist', label: 'Artist' },
  { value: 'album', label: 'Album' },
  { value: 'duration', label: 'Duration' }
];

export function PlaylistScreen({ playlistId }: { playlistId: string }) {
  const {
    playlists,
    tracksById,
    isTrackPlayable,
    smartDownloadTracks,
    sortPlaylist,
    movePlaylistTrack
  } = useLibrary();
  const { state, currentTrack, playContext, togglePlay, shufflePlay } = usePlayer();
  const { navigate } = useNavigation();
  const { openModal } = useUI();
  const playlistMenu = usePlaylistMenu();
  const playlist = playlists.find((item) => item.id === playlistId);
  const [sortMode, setSortMode] = useState<PlaylistSortMode>('added');
  const [reorder, setReorder] = useState(false);

  useEffect(() => {
    if (playlist) document.title = `${playlist.name} • Muify`;
    setReorder(false);
  }, [playlist]);

  const tracks = useMemo(
    () => (playlist ? resolveTracks(playlist.trackIds, tracksById) : []),
    [playlist, tracksById]
  );

  if (!playlist) {
    return (
      <NotFound
        title="Playlist not found"
        message="This playlist may have been deleted. Head back home or open Your Library to find your music."
      />
    );
  }

  const playableIds = tracks.filter((track) => isTrackPlayable(track)).map((track) => track.id);
  const missingIds = tracks.filter((track) => !isTrackPlayable(track)).map((track) => track.id);
  const durationMs = playlistDurationMs(playlist.trackIds, tracksById);
  const recent = state.recentlyPlayed[0] ?? null;
  const active = Boolean(recent && recent.type === 'playlist' && recent.id === playlist.id && currentTrack && playableIds.includes(currentTrack.id));
  const playing = active && state.isPlaying;
  const coverIds = playlistCoverIds(playlist, tracksById);
  const recentInput = { type: 'playlist' as const, id: playlist.id };
  const editable = !playlist.system;

  const handlePlay = () => {
    if (playableIds.length === 0) {
      if (missingIds.length > 0) void smartDownloadTracks(missingIds, 25);
      return;
    }
    if (active) togglePlay();
    else playContext(playableIds, { recent: recentInput });
  };
  const handleShuffle = () => {
    if (playableIds.length === 0) return;
    shufflePlay(playableIds, { recent: recentInput });
  };
  const handleReorder = (fromVisible: number, toVisible: number) => {
    if (!editable) return;
    const fromTrack = tracks[fromVisible];
    const toTrack = tracks[toVisible];
    if (!fromTrack || !toTrack) return;
    const fromIndex = playlist.trackIds.indexOf(fromTrack.id);
    const toIndex = playlist.trackIds.indexOf(toTrack.id);
    if (fromIndex >= 0 && toIndex >= 0) void movePlaylistTrack(playlist.id, fromIndex, toIndex);
  };

  return (
    <div className="screen detail-screen">
      <header className="detail-hero">
        <CoverArt
          kind="playlist"
          coverIds={coverIds}
          seed={playlist.id}
          className="detail-hero__art"
          alt={`${playlist.name} cover`}
        />
        <div className="detail-hero__info">
          <p className="detail-hero__type">
            {playlist.system ? 'Automatic playlist' : 'Playlist'}
            {playlist.pinned ? (
              <span className="pin-badge">
                <PinIcon size={12} /> Pinned
              </span>
            ) : null}
          </p>
          <h1 className="detail-hero__title">{playlist.name}</h1>
          {playlist.description ? <p className="detail-hero__desc">{playlist.description}</p> : null}
          <p className="detail-hero__meta">
            <span>{playlist.system ? 'Maintained by Muify' : 'Made by you'}</span>
            <span className="dot" aria-hidden="true">•</span>
            <span>{songCountLabel(tracks.length)}</span>
            {tracks.length > 0 ? (
              <>
                <span className="dot" aria-hidden="true">•</span>
                <span>{formatLongDuration(durationMs)}</span>
              </>
            ) : null}
            {missingIds.length > 0 ? (
              <>
                <span className="dot" aria-hidden="true">•</span>
                <span>{missingIds.length} not downloaded</span>
              </>
            ) : null}
          </p>
        </div>
      </header>

      <DetailActions
        active={active}
        playing={playing}
        canPlay={playableIds.length > 0 || missingIds.length > 0}
        onPlay={handlePlay}
        onShuffle={handleShuffle}
        onMore={(button) => playlistMenu.openFromButton(button, playlist.id)}
        moreLabel={`More options for ${playlist.name}`}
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
        {editable ? (
          <>
            <button
              type="button"
              className="btn btn--outline detail-actions__add"
              onClick={() => openModal({ type: 'addTracks', playlistId: playlist.id })}
            >
              <PlusIcon size={18} />
              Add tracks
            </button>
            {tracks.length > 1 ? (
              <button
                type="button"
                className={reorder ? 'btn btn--primary detail-actions__add' : 'btn btn--ghost detail-actions__add'}
                onClick={() => setReorder((value) => !value)}
                aria-pressed={reorder}
              >
                {reorder ? 'Done' : 'Sort / reorder'}
              </button>
            ) : null}
          </>
        ) : null}
      </DetailActions>

      {editable && reorder ? (
        <div className="playlist-reorder-bar" role="status">
          <span>Drag songs or use the handle to change their order.</span>
          <label className="playlist-sort-select">
            <span>Sort by</span>
            <select
              className="input input--compact"
              value={sortMode}
              onChange={(event) => {
                const mode = event.target.value as PlaylistSortMode;
                setSortMode(mode);
                void sortPlaylist(playlist.id, mode);
              }}
            >
              {SORT_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        </div>
      ) : null}

      <div className="detail-body">
        {tracks.length > 0 ? (
          <TrackList
            tracks={tracks}
            contextIds={tracks.map((track) => track.id)}
            recent={recentInput}
            playlistId={editable ? playlist.id : undefined}
            showAlbum
            showDateAdded
            showCover
            label={`Songs in ${playlist.name}`}
            reorderable={editable && reorder}
            onReorder={editable && reorder ? handleReorder : undefined}
          />
        ) : (
          <EmptyState
            compact
            className="detail-empty"
            icon={<MusicNoteIcon size={28} />}
            title={playlist.system ? 'Nothing here yet' : 'Let’s find something for your playlist'}
            description={
              playlist.system
                ? playlist.id === 'pl_recent_plays'
                  ? 'Play a song and it will appear in Recent Plays automatically.'
                  : playlist.id === 'pl_local_files'
                    ? 'Add music folders or download tracks and your local files will appear here.'
                    : 'This automatic playlist fills up as you listen, download or sync music.'
                : 'Search your library or open the track picker to add songs. Your playlist is saved automatically as you go.'
            }
            actions={
              editable ? (
                <>
                  <button
                    type="button"
                    className="btn btn--primary"
                    onClick={() => openModal({ type: 'addTracks', playlistId: playlist.id })}
                  >
                    <PlusIcon size={18} />
                    Add tracks
                  </button>
                  <button type="button" className="btn btn--outline" onClick={() => navigate({ name: 'search' })}>
                    <SearchIcon size={18} />
                    Search your library
                  </button>
                </>
              ) : (
                <button type="button" className="btn btn--primary" onClick={() => navigate({ name: 'home' })}>
                  Go to Home
                </button>
              )
            }
          />
        )}
      </div>
    </div>
  );
}
