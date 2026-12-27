import { useCallback } from 'react';
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import { albumIdFor, artistIdFor } from '../../../shared/library';
import type { Album, Artist, Mix, Playlist, Track } from '../../../shared/types';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { usePlayer } from '../state/player';
import type { RecentInput } from '../state/player-logic';
import { useToast } from '../state/toast';
import { useUI } from '../state/ui';
import type { MenuItem } from '../state/ui';
import {
  AlbumIcon,
  EditIcon,
  HeartIcon,
  ListPlusIcon,
  MicIcon,
  NextIcon,
  PlayIcon,
  QueueIcon,
  TrashIcon
} from './Icons';

export interface TrackMenuOptions {
  /** List the track is being played from (playlist, album, search results…). */
  listIds?: string[];
  recent?: RecentInput;
  /** When set, the menu offers "Remove from this playlist". */
  playlistId?: string;
}

export function useTrackMenu() {
  const { playTrack, playNext, addToQueue } = usePlayer();
  const { isLiked, toggleLiked, removeTrackFromPlaylist, playlists } = useLibrary();
  const { openContextMenu, openContextMenuAtElement, openModal } = useUI();
  const { toast } = useToast();
  const { navigate } = useNavigation();

  const buildItems = useCallback(
    (track: Track, options: TrackMenuOptions = {}): MenuItem[] => {
      const liked = isLiked(track.id);
      const items: MenuItem[] = [
        {
          label: 'Play',
          icon: <PlayIcon size={18} />,
          onSelect: () => playTrack(track.id, { listIds: options.listIds, recent: options.recent })
        },
        {
          label: 'Play next',
          icon: <NextIcon size={18} />,
          onSelect: () => {
            if (playNext([track.id])) toast(`“${track.title}” will play next.`, 'success');
          }
        },
        {
          label: 'Add to queue',
          icon: <QueueIcon size={18} />,
          onSelect: () => {
            if (addToQueue([track.id])) toast(`Added “${track.title}” to the queue.`, 'success');
          }
        },
        { type: 'separator' },
        {
          label: liked ? 'Remove from Liked Songs' : 'Add to Liked Songs',
          icon: <HeartIcon size={18} filled={liked} />,
          onSelect: () => {
            void toggleLiked(track.id);
          }
        },
        {
          label: 'Add to playlist',
          icon: <ListPlusIcon size={18} />,
          onSelect: () => openModal({ type: 'addToPlaylist', trackId: track.id })
        }
      ];
      if (options.playlistId) {
        const playlist = playlists.find((item) => item.id === options.playlistId);
        items.push({
          label: playlist ? `Remove from “${playlist.name}”` : 'Remove from this playlist',
          icon: <TrashIcon size={18} />,
          danger: true,
          onSelect: () => {
            void (async () => {
              const ok = await removeTrackFromPlaylist(options.playlistId!, track.id);
              if (ok) {
                toast(playlist ? `Removed “${track.title}” from “${playlist.name}”.` : `Removed “${track.title}”.`, 'info');
              }
            })();
          }
        });
      }
      items.push(
        { type: 'separator' },
        {
          label: 'Go to artist',
          icon: <MicIcon size={18} />,
          onSelect: () => navigate({ name: 'artist', id: artistIdFor(track.artist) })
        },
        {
          label: 'Go to album',
          icon: <AlbumIcon size={18} />,
          onSelect: () => navigate({ name: 'album', id: albumIdFor(track.albumArtist, track.album) })
        }
      );
      return items;
    },
    [addToQueue, isLiked, navigate, openModal, playTrack, playNext, playlists, removeTrackFromPlaylist, toast, toggleLiked]
  );

  const openTrackMenuAt = useCallback(
    (event: ReactMouseEvent, track: Track, options: TrackMenuOptions = {}) => {
      event.preventDefault();
      event.stopPropagation();
      openContextMenu({ x: event.clientX, y: event.clientY }, buildItems(track, options));
    },
    [buildItems, openContextMenu]
  );

  const openTrackMenuFromButton = useCallback(
    (button: HTMLElement, track: Track, options: TrackMenuOptions = {}) => {
      openContextMenuAtElement(button, buildItems(track, options));
    },
    [buildItems, openContextMenuAtElement]
  );

  return { buildItems, openTrackMenuAt, openTrackMenuFromButton };
}

function separator(): MenuItem {
  return { type: 'separator' };
}

function useQueueInsertActions() {
  const { playNext, addToQueue } = usePlayer();
  const { toast } = useToast();
  const insertNext = useCallback(
    (trackIds: string[], label: string) => {
      if (playNext(trackIds)) toast(`${label} will play next.`, 'success');
    },
    [playNext, toast]
  );
  const queueAll = useCallback(
    (trackIds: string[], label: string) => {
      if (addToQueue(trackIds)) toast(`${label} added to the queue.`, 'success');
    },
    [addToQueue, toast]
  );
  return { insertNext, queueAll };
}

export function usePlaylistMenu() {
  const { playlists, tracksById } = useLibrary();
  const { playContext } = usePlayer();
  const { openContextMenu, openContextMenuAtElement, openModal } = useUI();
  const { insertNext, queueAll } = useQueueInsertActions();

  const buildItems = useCallback(
    (playlist: Playlist): MenuItem[] => {
      const ids = playlist.trackIds.filter((id) => Boolean(tracksById[id]));
      const label = `“${playlist.name}”`;
      return [
        {
          label: 'Play',
          icon: <PlayIcon size={18} />,
          disabled: ids.length === 0,
          onSelect: () => playContext(ids, { recent: { type: 'playlist', id: playlist.id } })
        },
        {
          label: 'Play next',
          icon: <NextIcon size={18} />,
          disabled: ids.length === 0,
          onSelect: () => insertNext(ids, label)
        },
        {
          label: 'Add to queue',
          icon: <QueueIcon size={18} />,
          disabled: ids.length === 0,
          onSelect: () => queueAll(ids, label)
        },
        separator(),
        {
          label: 'Edit details',
          icon: <EditIcon size={18} />,
          onSelect: () => openModal({ type: 'editPlaylist', playlistId: playlist.id })
        },
        {
          label: 'Delete playlist',
          icon: <TrashIcon size={18} />,
          danger: true,
          onSelect: () => openModal({ type: 'deletePlaylist', playlistId: playlist.id })
        }
      ];
    },
    [insertNext, openModal, playContext, queueAll, tracksById]
  );

  const openAt = useCallback(
    (event: ReactMouseEvent, playlist: Playlist) => {
      event.preventDefault();
      event.stopPropagation();
      openContextMenu({ x: event.clientX, y: event.clientY }, buildItems(playlist));
    },
    [buildItems, openContextMenu]
  );

  const openFromButton = useCallback(
    (button: HTMLElement, playlistId: string) => {
      const playlist = playlists.find((item) => item.id === playlistId);
      if (playlist) openContextMenuAtElement(button, buildItems(playlist));
    },
    [buildItems, openContextMenuAtElement, playlists]
  );

  return { buildItems, openAt, openFromButton };
}

export function useAlbumMenu() {
  const { tracksById } = useLibrary();
  const { playContext } = usePlayer();
  const { openContextMenu, openContextMenuAtElement } = useUI();
  const { navigate } = useNavigation();
  const { insertNext, queueAll } = useQueueInsertActions();

  const buildItems = useCallback(
    (album: Album): MenuItem[] => {
      const ids = album.trackIds.filter((id) => Boolean(tracksById[id]));
      const label = `“${album.title}”`;
      return [
        {
          label: 'Play',
          icon: <PlayIcon size={18} />,
          disabled: ids.length === 0,
          onSelect: () => playContext(ids, { recent: { type: 'album', id: album.id } })
        },
        {
          label: 'Play next',
          icon: <NextIcon size={18} />,
          disabled: ids.length === 0,
          onSelect: () => insertNext(ids, label)
        },
        {
          label: 'Add to queue',
          icon: <QueueIcon size={18} />,
          disabled: ids.length === 0,
          onSelect: () => queueAll(ids, label)
        },
        separator(),
        {
          label: 'Go to artist',
          icon: <MicIcon size={18} />,
          onSelect: () => navigate({ name: 'artist', id: artistIdFor(album.albumArtist) })
        }
      ];
    },
    [insertNext, navigate, playContext, queueAll, tracksById]
  );

  const openAt = useCallback(
    (event: ReactMouseEvent, album: Album) => {
      event.preventDefault();
      event.stopPropagation();
      openContextMenu({ x: event.clientX, y: event.clientY }, buildItems(album));
    },
    [buildItems, openContextMenu]
  );

  const openFromButton = useCallback(
    (button: HTMLElement, album: Album) => openContextMenuAtElement(button, buildItems(album)),
    [buildItems, openContextMenuAtElement]
  );

  return { buildItems, openAt, openFromButton };
}

export function useArtistMenu() {
  const { playContext } = usePlayer();
  const { openContextMenu, openContextMenuAtElement } = useUI();
  const { insertNext, queueAll } = useQueueInsertActions();

  const buildItems = useCallback(
    (artist: Artist): MenuItem[] => {
      const ids = artist.trackIds;
      const label = artist.name;
      return [
        {
          label: 'Play',
          icon: <PlayIcon size={18} />,
          disabled: ids.length === 0,
          onSelect: () => playContext(ids, { recent: { type: 'artist', id: artist.id } })
        },
        {
          label: 'Play next',
          icon: <NextIcon size={18} />,
          disabled: ids.length === 0,
          onSelect: () => insertNext(ids, label)
        },
        {
          label: 'Add to queue',
          icon: <QueueIcon size={18} />,
          disabled: ids.length === 0,
          onSelect: () => queueAll(ids, label)
        }
      ];
    },
    [insertNext, playContext, queueAll]
  );

  const openAt = useCallback(
    (event: ReactMouseEvent, artist: Artist) => {
      event.preventDefault();
      event.stopPropagation();
      openContextMenu({ x: event.clientX, y: event.clientY }, buildItems(artist));
    },
    [buildItems, openContextMenu]
  );

  const openFromButton = useCallback(
    (button: HTMLElement, artist: Artist) => openContextMenuAtElement(button, buildItems(artist)),
    [buildItems, openContextMenuAtElement]
  );

  return { buildItems, openAt, openFromButton };
}

export function useMixMenu() {
  const { playContext } = usePlayer();
  const { openContextMenu, openContextMenuAtElement } = useUI();
  const { insertNext, queueAll } = useQueueInsertActions();

  const buildItems = useCallback(
    (mix: Mix): MenuItem[] => [
      {
        label: 'Play',
        icon: <PlayIcon size={18} />,
        disabled: mix.trackIds.length === 0,
        onSelect: () => playContext(mix.trackIds, { recent: { type: 'mix', id: mix.id } })
      },
      {
        label: 'Play next',
        icon: <NextIcon size={18} />,
        disabled: mix.trackIds.length === 0,
        onSelect: () => insertNext(mix.trackIds, `“${mix.title}”`)
      },
      {
        label: 'Add to queue',
        icon: <QueueIcon size={18} />,
        disabled: mix.trackIds.length === 0,
        onSelect: () => queueAll(mix.trackIds, `“${mix.title}”`)
      }
    ],
    [insertNext, playContext, queueAll]
  );

  const openAt = useCallback(
    (event: ReactMouseEvent, mix: Mix) => {
      event.preventDefault();
      event.stopPropagation();
      openContextMenu({ x: event.clientX, y: event.clientY }, buildItems(mix));
    },
    [buildItems, openContextMenu]
  );

  const openFromButton = useCallback(
    (button: HTMLElement, mix: Mix) => openContextMenuAtElement(button, buildItems(mix)),
    [buildItems, openContextMenuAtElement]
  );

  return { buildItems, openAt, openFromButton };
}
