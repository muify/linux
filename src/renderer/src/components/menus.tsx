import { useCallback } from 'react';
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import { albumIdFor, artistIdFor } from '../../../shared/library';
import type { Album, Artist, Mix, Playlist, Track } from '../../../shared/types';
import { useLibrary } from '../state/library';
import { useNavigation, useSearch } from '../state/navigation';
import { usePlayer } from '../state/player';
import type { RecentInput } from '../state/player-logic';
import { useToast } from '../state/toast';
import { useUI } from '../state/ui';
import type { MenuItem } from '../state/ui';
import {
  AlbumIcon,
  CopyIcon,
  DownloadIcon,
  EditIcon,
  HeartIcon,
  InfoIcon,
  LinkIcon,
  ListPlusIcon,
  MicIcon,
  NextIcon,
  PinIcon,
  PlayIcon,
  QueueIcon,
  RefreshIcon,
  SearchIcon,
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
  const {
    isLiked,
    toggleLiked,
    removeTrackFromPlaylist,
    playlists,
    cloud,
    downloadCloudTrack,
    requestCloudTrack,
    isTrackPlayable,
    smartDownload,
    enqueueTrackDownload,
    enrichTrack,
    settings
  } = useLibrary();
  const { openContextMenu, openContextMenuAtElement, openModal } = useUI();
  const { toast } = useToast();
  const { navigate } = useNavigation();
  const { openSearch } = useSearch();

  const buildItems = useCallback(
    (track: Track, options: TrackMenuOptions = {}): MenuItem[] => {
      const liked = isLiked(track.id);
      const playable = isTrackPlayable(track);
      const items: MenuItem[] = [];
      if (playable) {
        items.push(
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
          }
        );
      } else {
        items.push(
          {
            label: track.downloadUrl ? 'Download track' : 'Find best licensed source',
            icon: <DownloadIcon size={18} />,
            onSelect: () => {
              if (track.downloadUrl) void enqueueTrackDownload(track.id);
              else void smartDownload(track.id);
            }
          },
          {
            label: 'Find exact licensed source',
            icon: <SearchIcon size={18} />,
            onSelect: () => openModal({ type: 'legalSources', trackId: track.id })
          }
        );
        if (settings.torrentsEnabled) {
          items.push({
            label: 'Search torrents',
            icon: <SearchIcon size={18} />,
            onSelect: () => openModal({ type: 'torrents', query: `${track.artist} ${track.title}`.trim() })
          });
        }
        items.push(
          {
            label: 'Search Internet Archive',
            icon: <SearchIcon size={18} />,
            onSelect: () => openSearch({ query: `${track.artist} ${track.title}`.trim(), focus: false })
          },
          {
            label: 'Attach audio from link',
            icon: <LinkIcon size={18} />,
            onSelect: () =>
              openModal({
                type: 'directUrl',
                attachTrackId: track.id,
                title: track.title,
                artist: track.artist,
                album: track.album
              })
          }
        );
      }
      items.push(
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
      );
      if (cloud.enabled && cloud.hasToken && !track.path) {
        if (track.cloud?.audioAvailable) {
          items.push({
            label: 'Download from cloud archive',
            icon: <DownloadIcon size={18} />,
            onSelect: () => {
              void downloadCloudTrack(track.id);
            }
          });
        } else {
          items.push({
            label: 'Request from cloud archive',
            icon: <DownloadIcon size={18} />,
            onSelect: () => {
              void requestCloudTrack(track.id);
            }
          });
        }
      } else if (cloud.enabled && cloud.hasToken && track.cloud && !track.cloud.audioAvailable) {
        items.push({
          label: 'Request from cloud archive',
          icon: <DownloadIcon size={18} />,
          onSelect: () => {
            void requestCloudTrack(track.id);
          }
        });
      }
      if (options.playlistId) {
        const playlist = playlists.find((item) => item.id === options.playlistId);
        if (playlist && !playlist.system) {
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
        },
        {
          label: 'Refresh metadata',
          icon: <RefreshIcon size={18} />,
          onSelect: () => {
            void enrichTrack(track.id, true);
          }
        },
        {
          label: 'Copy track info',
          icon: <CopyIcon size={18} />,
          onSelect: () => {
            void (async () => {
              const text = [`${track.title} — ${track.artist}`, track.album ? `Album: ${track.album}` : '', track.sourceUrl ?? track.path]
                .filter(Boolean)
                .join('\n');
              const ok = await window.muify.copyText(text);
              toast(ok ? 'Track info copied.' : 'Track info could not be copied.', ok ? 'success' : 'error');
            })();
          }
        },
        {
          label: 'Track info',
          icon: <InfoIcon size={18} />,
          onSelect: () => openModal({ type: 'trackInfo', trackId: track.id })
        }
      );
      return items;
    },
    [
      addToQueue,
      cloud.enabled,
      cloud.hasToken,
      downloadCloudTrack,
      enqueueTrackDownload,
      enrichTrack,
      isLiked,
      isTrackPlayable,
      navigate,
      openModal,
      openSearch,
      playTrack,
      playNext,
      playlists,
      removeTrackFromPlaylist,
      requestCloudTrack,
      settings.torrentsEnabled,
      smartDownload,
      toast,
      toggleLiked
    ]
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
  const { playlists, tracksById, isTrackPlayable, pinPlaylist, smartDownloadTracks } = useLibrary();
  const { playContext } = usePlayer();
  const { openContextMenu, openContextMenuAtElement, openModal } = useUI();
  const { toast } = useToast();
  const { insertNext, queueAll } = useQueueInsertActions();

  const buildItems = useCallback(
    (playlist: Playlist): MenuItem[] => {
      const ids = playlist.trackIds.filter((id) => {
        const track = tracksById[id];
        return Boolean(track && isTrackPlayable(track));
      });
      const missing = playlist.trackIds.filter((id) => {
        const track = tracksById[id];
        return Boolean(track && !isTrackPlayable(track));
      });
      const label = `“${playlist.name}”`;
      const items: MenuItem[] = [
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
          label: missing.length > 0 ? `Download missing (${missing.length})` : 'Download missing',
          icon: <DownloadIcon size={18} />,
          disabled: missing.length === 0,
          onSelect: () => {
            void smartDownloadTracks(missing, 25);
          }
        },
        {
          label: playlist.pinned ? 'Unpin playlist' : 'Pin playlist',
          icon: <PinIcon size={18} />,
          onSelect: () => {
            void pinPlaylist(playlist.id, !playlist.pinned);
          }
        },
        {
          label: 'Copy playlist info',
          icon: <CopyIcon size={18} />,
          onSelect: () => {
            void (async () => {
              const text = `${playlist.name}\n${playlist.description}`.trim();
              const ok = await window.muify.copyText(text || playlist.name);
              toast(ok ? 'Playlist info copied.' : 'Playlist info could not be copied.', ok ? 'success' : 'error');
            })();
          }
        }
      ];
      if (!playlist.system) {
        items.push(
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
        );
      }
      return items;
    },
    [insertNext, isTrackPlayable, openModal, pinPlaylist, playContext, queueAll, smartDownloadTracks, toast, tracksById]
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
  const {
    tracksById,
    cloud,
    requestCloudAlbum,
    isTrackPlayable,
    smartDownloadTracks,
    ensureAlbumTracklist
  } = useLibrary();
  const { playContext } = usePlayer();
  const { openContextMenu, openContextMenuAtElement } = useUI();
  const { toast } = useToast();
  const { navigate } = useNavigation();
  const { insertNext, queueAll } = useQueueInsertActions();

  const buildItems = useCallback(
    (album: Album): MenuItem[] => {
      const ids = album.trackIds.filter((id) => {
        const track = tracksById[id];
        return Boolean(track && isTrackPlayable(track));
      });
      const missing = album.trackIds.filter((id) => {
        const track = tracksById[id];
        return Boolean(track && !isTrackPlayable(track));
      });
      const label = `“${album.title}”`;
      const items: MenuItem[] = [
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
          label: missing.length > 0 ? `Download missing (${missing.length})` : 'Download missing',
          icon: <DownloadIcon size={18} />,
          disabled: missing.length === 0,
          onSelect: () => {
            void smartDownloadTracks(missing, 25);
          }
        },
        {
          label: 'Refresh metadata & tracklist',
          icon: <RefreshIcon size={18} />,
          onSelect: () => {
            void (async () => {
              const result = await ensureAlbumTracklist(album.id, true);
              if (result) toast('Album metadata refreshed.', 'success');
            })();
          }
        },
        {
          label: 'Go to artist',
          icon: <MicIcon size={18} />,
          onSelect: () => navigate({ name: 'artist', id: artistIdFor(album.albumArtist) })
        }
      ];
      if (cloud.enabled && cloud.hasToken) {
        items.push(separator(), {
          label: 'Request album from cloud archive',
          icon: <DownloadIcon size={18} />,
          onSelect: () => {
            void requestCloudAlbum(album.id);
          }
        });
      }
      return items;
    },
    [
      cloud.enabled,
      cloud.hasToken,
      ensureAlbumTracklist,
      insertNext,
      isTrackPlayable,
      navigate,
      playContext,
      queueAll,
      requestCloudAlbum,
      smartDownloadTracks,
      toast,
      tracksById
    ]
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
  const { cloud, requestCloudArtist, isTrackPlayable, smartDownloadTracks, enrichArtist, tracksById } = useLibrary();
  const { playContext } = usePlayer();
  const { openContextMenu, openContextMenuAtElement } = useUI();
  const { toast } = useToast();
  const { insertNext, queueAll } = useQueueInsertActions();

  const buildItems = useCallback(
    (artist: Artist): MenuItem[] => {
      const ids = artist.trackIds.filter((id) => {
        const track = tracksById[id];
        return Boolean(track && isTrackPlayable(track));
      });
      const missing = artist.trackIds.filter((id) => {
        const track = tracksById[id];
        return Boolean(track && !isTrackPlayable(track));
      });
      const label = artist.name;
      const items: MenuItem[] = [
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
        },
        separator(),
        {
          label: 'Download best matches',
          icon: <DownloadIcon size={18} />,
          disabled: missing.length === 0,
          onSelect: () => {
            void smartDownloadTracks(missing.length > 0 ? missing : artist.trackIds, 25);
          }
        },
        {
          label: 'Refresh artist info',
          icon: <RefreshIcon size={18} />,
          onSelect: () => {
            void (async () => {
              await enrichArtist(artist.id, artist.name, true);
            })();
          }
        }
      ];
      if (cloud.enabled && cloud.hasToken) {
        items.push(separator(), {
          label: 'Request artist from cloud archive',
          icon: <DownloadIcon size={18} />,
          onSelect: () => {
            void requestCloudArtist(artist.id);
          }
        });
      }
      return items;
    },
    [
      cloud.enabled,
      cloud.hasToken,
      enrichArtist,
      insertNext,
      isTrackPlayable,
      playContext,
      queueAll,
      requestCloudArtist,
      smartDownloadTracks,
      toast,
      tracksById
    ]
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
