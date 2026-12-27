import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { BootstrapData } from '../../../shared/api';
import {
  addTracksToPlaylist as addTracksPure,
  createPlaylist as createPlaylistPure,
  deletePlaylist as deletePlaylistPure,
  nextPlaylistName as nextPlaylistNamePure,
  removeTrackFromPlaylist as removeTrackPure,
  setTrackLiked,
  updatePlaylistDetails as updatePlaylistPure,
  validatePlaylistFields
} from '../../../shared/playlists';
import {
  getAlbums,
  getArtists,
  getGenres,
  getLibraryStats,
  getMixes,
  playlistCoverIds
} from '../../../shared/library';
import type {
  Album,
  Artist,
  LibraryData,
  LibraryTab,
  Playlist,
  PlaylistsData,
  ScanProgress,
  Settings,
  Track
} from '../../../shared/types';
import { cleanErrorMessage } from '../utils';
import { useToast } from './toast';

interface PlaylistMutationResult {
  ok: boolean;
  data: PlaylistsData;
}

interface LibraryContextValue {
  library: LibraryData;
  tracksById: Record<string, Track>;
  tracks: Track[];
  albums: Album[];
  artists: Artist[];
  mixes: ReturnType<typeof getMixes>;
  genres: ReturnType<typeof getGenres>;
  stats: ReturnType<typeof getLibraryStats>;
  playlistsData: PlaylistsData;
  playlists: Playlist[];
  settings: Settings;
  scan: ScanProgress | null;
  isScanning: boolean;
  isAddingFolder: boolean;
  isLiked: (trackId: string) => boolean;
  likedCount: number;
  addFolders: (paths?: string[]) => Promise<boolean>;
  removeFolder: (folderPath: string) => Promise<void>;
  rescan: () => Promise<void>;
  createPlaylist: (input: { name: string; description: string; addTrackId?: string }) => Promise<Playlist | null>;
  updatePlaylist: (id: string, input: { name: string; description: string }) => Promise<boolean>;
  deletePlaylist: (id: string) => Promise<boolean>;
  addTracksToPlaylist: (id: string, trackIds: string[]) => Promise<number>;
  removeTrackFromPlaylist: (id: string, trackId: string) => Promise<boolean>;
  toggleLiked: (trackId: string) => Promise<boolean>;
  setAutoCheckUpdates: (enabled: boolean) => Promise<boolean>;
  suggestPlaylistName: () => string;
  coverIdsForPlaylist: (playlist: Playlist) => string[];
}

const LibraryContext = createContext<LibraryContextValue | null>(null);

export function useLibrary(): LibraryContextValue {
  const value = useContext(LibraryContext);
  if (!value) throw new Error('useLibrary must be used inside LibraryProvider');
  return value;
}

function makePlaylistId(): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoObj?.randomUUID) return cryptoObj.randomUUID();
  return `pl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function scanSummary(progress: ScanProgress): string {
  const parts: string[] = [];
  if (progress.added > 0) parts.push(`${progress.added} added`);
  if (progress.updated > 0) parts.push(`${progress.updated} updated`);
  if (progress.removed > 0) parts.push(`${progress.removed} removed`);
  if (parts.length === 0) return 'Library is up to date.';
  return `Library updated: ${parts.join(', ')}.`;
}

export function LibraryProvider({ initial, children }: { initial: BootstrapData; children: ReactNode }) {
  const { toast } = useToast();
  const [library, setLibrary] = useState<LibraryData>(initial.library);
  const [playlistsData, setPlaylistsData] = useState<PlaylistsData>(initial.playlists);
  const [settings, setSettings] = useState<Settings>(initial.settings);
  const [scan, setScan] = useState<ScanProgress | null>(initial.scan);
  const [isAddingFolder, setIsAddingFolder] = useState(false);
  const playlistsRef = useRef(playlistsData);
  playlistsRef.current = playlistsData;
  const scanRef = useRef<ScanProgress | null>(initial.scan);

  useEffect(() => {
    const offLibrary = window.muify.onLibraryUpdated((updated) => {
      setLibrary(updated);
    });
    const offScan = window.muify.onScanProgress((progress) => {
      const previous = scanRef.current;
      scanRef.current = progress;
      setScan(progress);
      if (progress.phase === 'done' && previous?.phase !== 'done') {
        const changed = progress.added + progress.updated + progress.removed > 0;
        if (progress.warnings.length > 0) {
          toast(progress.warnings[0], 'error');
        } else if (changed) {
          toast(scanSummary(progress), 'success');
        }
      } else if (progress.phase === 'error' && previous?.phase !== 'error') {
        toast(progress.warnings[progress.warnings.length - 1] ?? 'The library scan failed.', 'error');
      }
    });
    return () => {
      offLibrary();
      offScan();
    };
  }, [toast]);

  const commitPlaylists = useCallback(
    async (updater: (current: PlaylistsData) => PlaylistsData): Promise<PlaylistMutationResult> => {
      const previous = playlistsRef.current;
      const next = updater(previous);
      if (next === previous) return { ok: true, data: previous };
      playlistsRef.current = next;
      setPlaylistsData(next);
      try {
        const saved = await window.muify.savePlaylists(next);
        if (playlistsRef.current === next) {
          playlistsRef.current = saved;
          setPlaylistsData(saved);
        }
        return { ok: true, data: saved };
      } catch (error) {
        if (playlistsRef.current === next) {
          playlistsRef.current = previous;
          setPlaylistsData(previous);
        }
        toast(cleanErrorMessage(error, 'Your playlist changes could not be saved.'), 'error');
        return { ok: false, data: previous };
      }
    },
    [toast]
  );

  const addFolders = useCallback(
    async (paths?: string[]): Promise<boolean> => {
      setIsAddingFolder(true);
      try {
        const updated = await window.muify.addFolders(paths);
        setLibrary(updated);
        const addedCount = updated.folders.length - library.folders.length;
        if (addedCount > 0) {
          toast(
            paths && paths.length > 0
              ? addedCount === 1
                ? 'Folder added. Scanning your music…'
                : `${addedCount} folders added. Scanning your music…`
              : 'Folder added. Scanning your music…',
            'success'
          );
        }
        return true;
      } catch (error) {
        toast(cleanErrorMessage(error, 'That folder could not be added.'), 'error');
        return false;
      } finally {
        setIsAddingFolder(false);
      }
    },
    [library.folders.length, toast]
  );

  const removeFolder = useCallback(
    async (folderPath: string): Promise<void> => {
      try {
        const updated = await window.muify.removeFolder(folderPath);
        setLibrary(updated);
        toast('Folder removed. Its tracks are being taken out of your library.', 'info');
      } catch (error) {
        toast(cleanErrorMessage(error, 'That folder could not be removed.'), 'error');
      }
    },
    [toast]
  );

  const rescan = useCallback(async (): Promise<void> => {
    try {
      await window.muify.rescan();
    } catch (error) {
      toast(cleanErrorMessage(error, 'The library could not be rescanned.'), 'error');
    }
  }, [toast]);

  const createPlaylist = useCallback(
    async (input: { name: string; description: string; addTrackId?: string }): Promise<Playlist | null> => {
      const validation = validatePlaylistFields(input.name, input.description);
      if (validation.error) {
        toast(validation.error, 'error');
        return null;
      }
      let created: Playlist | null = null;
      const result = await commitPlaylists((current) => {
        const createdResult = createPlaylistPure(current, {
          id: makePlaylistId(),
          name: input.name,
          description: input.description
        });
        created = createdResult.playlist;
        let next = createdResult.data;
        if (input.addTrackId) next = addTracksPure(next, createdResult.playlist.id, [input.addTrackId]);
        return next;
      });
      return result.ok ? created : null;
    },
    [commitPlaylists, toast]
  );

  const updatePlaylist = useCallback(
    async (id: string, input: { name: string; description: string }): Promise<boolean> => {
      const validation = validatePlaylistFields(input.name, input.description);
      if (validation.error) {
        toast(validation.error, 'error');
        return false;
      }
      const result = await commitPlaylists((current) => updatePlaylistPure(current, id, input));
      return result.ok;
    },
    [commitPlaylists, toast]
  );

  const deletePlaylist = useCallback(
    async (id: string): Promise<boolean> => {
      const result = await commitPlaylists((current) => deletePlaylistPure(current, id));
      return result.ok;
    },
    [commitPlaylists]
  );

  const addTracksToPlaylist = useCallback(
    async (id: string, trackIds: string[]): Promise<number> => {
      const before = playlistsRef.current.playlists.find((playlist) => playlist.id === id);
      if (!before) return 0;
      const existing = new Set(before.trackIds);
      const newCount = trackIds.filter((trackId) => !existing.has(trackId)).length;
      if (newCount === 0) return 0;
      const result = await commitPlaylists((current) => addTracksPure(current, id, trackIds));
      return result.ok ? newCount : 0;
    },
    [commitPlaylists]
  );

  const removeTrackFromPlaylist = useCallback(
    async (id: string, trackId: string): Promise<boolean> => {
      const result = await commitPlaylists((current) => removeTrackPure(current, id, trackId));
      return result.ok;
    },
    [commitPlaylists]
  );

  const toggleLiked = useCallback(
    async (trackId: string): Promise<boolean> => {
      const wasLiked = playlistsRef.current.likedTrackIds.includes(trackId);
      const result = await commitPlaylists((current) => setTrackLiked(current, trackId, !wasLiked));
      if (!result.ok) return wasLiked;
      const nowLiked = result.data.likedTrackIds.includes(trackId);
      toast(nowLiked ? 'Added to Liked Songs.' : 'Removed from Liked Songs.', nowLiked ? 'success' : 'info');
      return nowLiked;
    },
    [commitPlaylists, toast]
  );

  const setAutoCheckUpdates = useCallback(
    async (enabled: boolean): Promise<boolean> => {
      try {
        const saved = await window.muify.saveSettings({ autoCheckUpdates: enabled });
        setSettings(saved);
        return true;
      } catch (error) {
        toast(cleanErrorMessage(error, 'That setting could not be saved.'), 'error');
        return false;
      }
    },
    [toast]
  );

  const isLiked = useCallback((trackId: string) => playlistsData.likedTrackIds.includes(trackId), [playlistsData.likedTrackIds]);

  const albums = useMemo(() => getAlbums(library), [library]);
  const artists = useMemo(() => getArtists(library, albums), [library, albums]);
  const mixes = useMemo(() => getMixes(library, playlistsData), [library, playlistsData]);
  const genres = useMemo(() => getGenres(library), [library]);
  const stats = useMemo(() => getLibraryStats(library), [library]);
  const tracks = useMemo(() => Object.values(library.tracks), [library.tracks]);
  const suggestPlaylistName = useCallback(() => nextPlaylistNamePure(playlistsRef.current), []);
  const coverIdsForPlaylist = useCallback((playlist: Playlist) => playlistCoverIds(playlist, library.tracks), [library.tracks]);

  const value = useMemo<LibraryContextValue>(
    () => ({
      library,
      tracksById: library.tracks,
      tracks,
      albums,
      artists,
      mixes,
      genres,
      stats,
      playlistsData,
      playlists: playlistsData.playlists,
      settings,
      scan,
      isScanning: scan !== null && scan.phase !== 'done' && scan.phase !== 'error',
      isAddingFolder,
      isLiked,
      likedCount: playlistsData.likedTrackIds.filter((id) => Boolean(library.tracks[id])).length,
      addFolders,
      removeFolder,
      rescan,
      createPlaylist,
      updatePlaylist,
      deletePlaylist,
      addTracksToPlaylist,
      removeTrackFromPlaylist,
      toggleLiked,
      setAutoCheckUpdates,
      suggestPlaylistName,
      coverIdsForPlaylist
    }),
    [
      library,
      tracks,
      albums,
      artists,
      mixes,
      genres,
      stats,
      playlistsData,
      settings,
      scan,
      isAddingFolder,
      isLiked,
      addFolders,
      removeFolder,
      rescan,
      createPlaylist,
      updatePlaylist,
      deletePlaylist,
      addTracksToPlaylist,
      removeTrackFromPlaylist,
      toggleLiked,
      setAutoCheckUpdates,
      suggestPlaylistName,
      coverIdsForPlaylist
    ]
  );

  return <LibraryContext.Provider value={value}>{children}</LibraryContext.Provider>;
}

export type { LibraryTab };
