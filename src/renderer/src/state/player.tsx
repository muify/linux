import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef } from 'react';
import type { ReactNode } from 'react';
import { computeNext, computePrevious, snapshotOf, upcomingEntries } from '../../../shared/queue';
import type { PersistedPlaybackState, QueueEntry, Track } from '../../../shared/types';
import { useLibrary } from './library';
import { useToast } from './toast';
import { createInitialPlayerState, reducePlayer } from './player-logic';
import type { PlayerAction, PlayerState, RecentInput } from './player-logic';

export interface PlayContextOptions {
  startIndex?: number;
  startTrackId?: string;
  recent?: RecentInput;
}

export interface PlayerContextValue {
  state: PlayerState;
  currentTrack: Track | null;
  currentEntry: QueueEntry | null;
  upcoming: QueueEntry[];
  canNext: boolean;
  playContext: (trackIds: string[], options?: PlayContextOptions) => void;
  shufflePlay: (trackIds: string[], options?: { recent?: RecentInput }) => void;
  playTrack: (trackId: string, options?: { listIds?: string[]; recent?: RecentInput }) => void;
  togglePlay: () => void;
  play: () => void;
  pause: () => void;
  next: () => void;
  prev: () => void;
  seek: (positionMs: number) => void;
  seekBy: (deltaMs: number) => void;
  setVolume: (volume: number) => void;
  toggleMute: () => void;
  toggleShuffle: () => void;
  cycleRepeat: () => void;
  playNext: (trackIds: string[]) => boolean;
  addToQueue: (trackIds: string[]) => boolean;
  removeFromQueue: (uid: string) => void;
  moveUpcoming: (fromIndex: number, toIndex: number) => void;
  clearUpcoming: () => void;
  playQueueIndex: (index: number) => void;
  clearError: () => void;
}

const PlayerContext = createContext<PlayerContextValue | null>(null);

export function usePlayer(): PlayerContextValue {
  const value = useContext(PlayerContext);
  if (!value) throw new Error('usePlayer must be used inside PlayerProvider');
  return value;
}

const PERSIST_POSITION_INTERVAL_MS = 2500;
const PERSIST_DEBOUNCE_MS = 120;

function audioSrcFor(trackId: string): string {
  return `muify://audio/${encodeURIComponent(trackId)}`;
}

export function PlayerProvider({ initial, children }: { initial: PersistedPlaybackState | null; children: ReactNode }) {
  const { tracksById } = useLibrary();
  const { toast } = useToast();
  const tracksRef = useRef(tracksById);
  tracksRef.current = tracksById;

  const [state, dispatch] = useReducer(
    (current: PlayerState, action: PlayerAction) => reducePlayer(current, action, tracksRef.current),
    initial,
    (persisted) => createInitialPlayerState(persisted, tracksRef.current)
  );
  const stateRef = useRef(state);
  stateRef.current = state;

  const currentEntry = state.queue[state.currentIndex] ?? null;
  const currentTrack = currentEntry ? tracksById[currentEntry.trackId] ?? null : null;
  const currentUid = currentEntry?.uid ?? null;
  const currentTrackId = currentTrack?.id ?? null;

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const loadedUidRef = useRef<string | null>(null);
  const pendingSeekRef = useRef<{ uid: string; positionMs: number } | null>(null);
  const initialRestoreRef = useRef<{ uid: string; positionMs: number } | null>(null);
  const initialRestoreInitRef = useRef(false);
  if (!initialRestoreInitRef.current) {
    initialRestoreInitRef.current = true;
    const entry = state.queue[state.currentIndex];
    if (entry && state.positionMs > 0) {
      initialRestoreRef.current = { uid: entry.uid, positionMs: state.positionMs };
    }
  }
  const failStreakRef = useRef(0);

  const reportPlaybackBlocked = useCallback(() => {
    const message = 'Playback was blocked by the system. Press play to try again.';
    dispatch({ type: 'ERROR', message });
    toast(message, 'error');
  }, [toast]);

  const safePlay = useCallback(
    (audio: HTMLAudioElement) => {
      let promise: Promise<void> | undefined;
      try {
        promise = audio.play();
      } catch (error) {
        if ((error as { name?: string } | null)?.name === 'NotAllowedError') reportPlaybackBlocked();
        return;
      }
      if (promise && typeof promise.catch === 'function') {
        void promise.catch((error: unknown) => {
          const name = (error as { name?: string } | null)?.name;
          if (name === 'AbortError') return;
          if (name === 'NotAllowedError') reportPlaybackBlocked();
          // Decode/network failures surface through the audio element's `error` event.
        });
      }
    },
    [reportPlaybackBlocked]
  );

  // Create the single HTMLAudioElement and wire its media events once.
  useEffect(() => {
    const audio = new Audio();
    audio.preload = 'auto';
    audio.setAttribute('aria-hidden', 'true');
    audio.dataset.muifyAudio = 'true';
    audio.style.display = 'none';
    audio.volume = Math.max(0, Math.min(1, stateRef.current.volume));
    audio.muted = stateRef.current.muted;
    document.body.appendChild(audio);
    audioRef.current = audio;

    const onLoadedMetadata = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        dispatch({ type: 'SET_DURATION', durationMs: Math.round(audio.duration * 1000) });
      }
      const pending = pendingSeekRef.current;
      pendingSeekRef.current = null;
      if (pending && pending.positionMs > 0) {
        const durationMs = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration * 1000 : pending.positionMs;
        const targetMs = Math.max(0, Math.min(pending.positionMs, Math.max(0, durationMs - 250)));
        try {
          audio.currentTime = targetMs / 1000;
        } catch {
          // ignore: seeking will simply start from the beginning
        }
        dispatch({ type: 'SET_POSITION', positionMs: Math.round(targetMs) });
      }
    };
    const onTimeUpdate = () => {
      if (audio.seeking) return;
      dispatch({ type: 'SET_POSITION', positionMs: Math.round(audio.currentTime * 1000) });
    };
    const onDurationChange = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        dispatch({ type: 'SET_DURATION', durationMs: Math.round(audio.duration * 1000) });
      }
    };
    const onPlaying = () => {
      failStreakRef.current = 0;
      if (stateRef.current.error) dispatch({ type: 'CLEAR_ERROR' });
    };
    const onEnded = () => {
      const s = stateRef.current;
      const nextIndex = computeNext(snapshotOf(s), { automatic: true });
      if (nextIndex === null) {
        dispatch({ type: 'ENDED' });
        return;
      }
      if (nextIndex === s.currentIndex) {
        // repeat-one (or repeat-all with a single-entry queue): restart in place
        try {
          audio.currentTime = 0;
        } catch {
          // ignore
        }
        dispatch({ type: 'SET_POSITION', positionMs: 0 });
        safePlay(audio);
        return;
      }
      dispatch({ type: 'JUMP', index: nextIndex, play: true });
    };
    const onError = () => {
      const s = stateRef.current;
      const entry = s.queue[s.currentIndex];
      if (!entry) return;
      const track = tracksRef.current[entry.trackId];
      if (!track) return;
      // Ignore stale errors from a source that has already been replaced/cleared.
      if (audio.getAttribute('src') !== audioSrcFor(entry.trackId)) return;
      const streak = failStreakRef.current + 1;
      failStreakRef.current = streak;
      const code = audio.error?.code;
      const detail =
        code === 4
          ? 'The file may be missing or in a format this system can’t play.'
          : code === 3
            ? 'The file may be damaged or use an unsupported codec.'
            : 'The file may have moved or become unavailable.';
      const message = `Couldn’t play “${track.title}”. ${detail}`;
      const nextIndex = computeNext(snapshotOf(s), { automatic: true });
      const canSkip =
        s.isPlaying && nextIndex !== null && nextIndex !== s.currentIndex && streak < s.queue.length;
      if (canSkip && nextIndex !== null) {
        toast(`Skipped “${track.title}” — ${detail.charAt(0).toLowerCase()}${detail.slice(1)}`, 'error');
        dispatch({ type: 'JUMP', index: nextIndex, play: true });
      } else {
        dispatch({ type: 'ERROR', message });
        toast(message, 'error');
      }
    };

    audio.addEventListener('loadedmetadata', onLoadedMetadata);
    audio.addEventListener('timeupdate', onTimeUpdate);
    audio.addEventListener('durationchange', onDurationChange);
    audio.addEventListener('playing', onPlaying);
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('error', onError);

    return () => {
      audio.removeEventListener('loadedmetadata', onLoadedMetadata);
      audio.removeEventListener('timeupdate', onTimeUpdate);
      audio.removeEventListener('durationchange', onDurationChange);
      audio.removeEventListener('playing', onPlaying);
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('error', onError);
      audio.pause();
      audio.removeAttribute('src');
      try {
        audio.load();
      } catch {
        // ignore
      }
      audio.remove();
      audioRef.current = null;
      loadedUidRef.current = null;
    };
  }, [safePlay, toast]);

  // Load a new source whenever the current queue entry changes.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (!currentUid || !currentTrackId) {
      loadedUidRef.current = null;
      pendingSeekRef.current = null;
      audio.pause();
      if (audio.getAttribute('src')) {
        audio.removeAttribute('src');
        try {
          audio.load();
        } catch {
          // ignore
        }
      }
      return;
    }
    if (loadedUidRef.current === currentUid) return;
    loadedUidRef.current = currentUid;
    audio.pause();
    audio.src = audioSrcFor(currentTrackId);
    const restore = initialRestoreRef.current;
    if (restore && restore.uid === currentUid) {
      pendingSeekRef.current = { uid: currentUid, positionMs: restore.positionMs };
      initialRestoreRef.current = null;
    } else {
      pendingSeekRef.current = null;
    }
    audio.volume = Math.max(0, Math.min(1, stateRef.current.volume));
    audio.muted = stateRef.current.muted;
    try {
      audio.load();
    } catch {
      // ignore
    }
    if (stateRef.current.isPlaying) safePlay(audio);
  }, [currentUid, currentTrackId, safePlay]);

  // Apply play/pause intent.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (!currentUid) return;
    if (state.isPlaying) {
      if (loadedUidRef.current === currentUid) safePlay(audio);
    } else {
      audio.pause();
    }
  }, [state.isPlaying, currentUid, safePlay]);

  // Keep the element's volume/mute in sync.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.volume = Math.max(0, Math.min(1, state.volume));
    audio.muted = state.muted;
  }, [state.volume, state.muted]);

  // Remove queue entries whose tracks vanished after a library rescan.
  useEffect(() => {
    const validIds = new Set(Object.keys(tracksById));
    const current = stateRef.current;
    if (current.queue.some((entry) => !validIds.has(entry.trackId))) {
      dispatch({ type: 'PRUNE', validIds });
    }
  }, [tracksById]);

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  const playContext = useCallback((trackIds: string[], options?: PlayContextOptions) => {
    const validIds = trackIds.filter((id) => Boolean(tracksRef.current[id]));
    if (validIds.length === 0) return;
    let startIndex = options?.startIndex ?? 0;
    if (options?.startTrackId) {
      const index = validIds.indexOf(options.startTrackId);
      if (index >= 0) startIndex = index;
    }
    failStreakRef.current = 0;
    dispatch({
      type: 'PLAY_CONTEXT',
      trackIds: validIds,
      startIndex,
      recent: options?.recent ? { ...options.recent, playedAt: Date.now() } : undefined
    });
  }, []);

  const shufflePlay = useCallback((trackIds: string[], options?: { recent?: RecentInput }) => {
    const validIds = trackIds.filter((id) => Boolean(tracksRef.current[id]));
    if (validIds.length === 0) return;
    const startIndex = Math.floor(Math.random() * validIds.length);
    failStreakRef.current = 0;
    dispatch({
      type: 'PLAY_CONTEXT',
      trackIds: validIds,
      startIndex,
      forceShuffle: true,
      recent: options?.recent ? { ...options.recent, playedAt: Date.now() } : undefined
    });
  }, []);

  const playTrack = useCallback(
    (trackId: string, options?: { listIds?: string[]; recent?: RecentInput }) => {
      if (!tracksRef.current[trackId]) return;
      const list = options?.listIds && options.listIds.includes(trackId) ? options.listIds : [trackId];
      playContext(list, { startTrackId: trackId, recent: options?.recent });
    },
    [playContext]
  );

  const restartCurrent = useCallback(() => {
    const s = stateRef.current;
    const audio = audioRef.current;
    const entry = s.queue[s.currentIndex];
    if (!entry) return;
    if (audio && loadedUidRef.current === entry.uid) {
      if (audio.readyState >= 1) {
        try {
          audio.currentTime = 0;
        } catch {
          // ignore
        }
      } else {
        pendingSeekRef.current = { uid: entry.uid, positionMs: 0 };
      }
    }
    dispatch({ type: 'SET_POSITION', positionMs: 0 });
    if (s.isPlaying && audio && loadedUidRef.current === entry.uid) safePlay(audio);
  }, [safePlay]);

  const togglePlay = useCallback(() => {
    const s = stateRef.current;
    const entry = s.queue[s.currentIndex];
    if (!entry) return;
    const audio = audioRef.current;
    if (!s.isPlaying) {
      failStreakRef.current = 0;
      if (audio) {
        const duration = audio.duration;
        const atEnd = audio.ended || (Number.isFinite(duration) && duration > 0 && audio.currentTime >= duration - 0.15);
        if (atEnd) {
          try {
            audio.currentTime = 0;
          } catch {
            // ignore
          }
          dispatch({ type: 'SET_POSITION', positionMs: 0 });
        }
      }
      dispatch({ type: 'SET_PLAYING', playing: true });
    } else {
      dispatch({ type: 'SET_PLAYING', playing: false });
    }
  }, []);

  const play = useCallback(() => {
    if (!stateRef.current.isPlaying) togglePlay();
  }, [togglePlay]);

  const pause = useCallback(() => {
    if (stateRef.current.isPlaying) dispatch({ type: 'SET_PLAYING', playing: false });
  }, []);

  const next = useCallback(() => {
    const s = stateRef.current;
    if (!s.queue[s.currentIndex]) return;
    const nextIndex = computeNext(snapshotOf(s), { automatic: false });
    if (nextIndex === null) return;
    if (nextIndex === s.currentIndex) {
      restartCurrent();
      return;
    }
    failStreakRef.current = 0;
    dispatch({ type: 'JUMP', index: nextIndex, play: s.isPlaying });
  }, [restartCurrent]);

  const prev = useCallback(() => {
    const s = stateRef.current;
    if (!s.queue[s.currentIndex]) return;
    if (s.positionMs > 3000) {
      restartCurrent();
      return;
    }
    const prevIndex = computePrevious(snapshotOf(s));
    if (prevIndex < 0 || prevIndex === s.currentIndex) {
      restartCurrent();
      return;
    }
    failStreakRef.current = 0;
    dispatch({ type: 'JUMP', index: prevIndex, play: s.isPlaying });
  }, [restartCurrent]);

  const seek = useCallback((positionMs: number) => {
    const s = stateRef.current;
    const audio = audioRef.current;
    const entry = s.queue[s.currentIndex];
    if (!entry) return;
    const max = s.durationMs > 0 ? s.durationMs : Math.max(0, positionMs);
    const target = Math.max(0, Math.min(max, Math.round(positionMs)));
    if (audio && loadedUidRef.current === entry.uid) {
      if (audio.readyState >= 1 && Number.isFinite(audio.duration) && audio.duration > 0) {
        const maxSeconds = Math.max(0, audio.duration - 0.05);
        try {
          audio.currentTime = Math.max(0, Math.min(maxSeconds, target / 1000));
        } catch {
          pendingSeekRef.current = { uid: entry.uid, positionMs: target };
        }
      } else {
        pendingSeekRef.current = { uid: entry.uid, positionMs: target };
      }
    }
    dispatch({ type: 'SET_POSITION', positionMs: target });
  }, []);

  const seekBy = useCallback(
    (deltaMs: number) => {
      seek(stateRef.current.positionMs + deltaMs);
    },
    [seek]
  );

  const setVolume = useCallback((volume: number) => {
    if (!Number.isFinite(volume)) return;
    dispatch({ type: 'SET_VOLUME', volume });
  }, []);

  const toggleMute = useCallback(() => dispatch({ type: 'TOGGLE_MUTE' }), []);
  const toggleShuffle = useCallback(() => dispatch({ type: 'TOGGLE_SHUFFLE' }), []);
  const cycleRepeat = useCallback(() => dispatch({ type: 'CYCLE_REPEAT' }), []);

  const playNext = useCallback((trackIds: string[]): boolean => {
    const valid = trackIds.filter((id) => Boolean(tracksRef.current[id]));
    if (valid.length === 0) return false;
    failStreakRef.current = 0;
    dispatch({ type: 'PLAY_NEXT', trackIds: valid });
    return true;
  }, []);

  const addToQueue = useCallback((trackIds: string[]): boolean => {
    const valid = trackIds.filter((id) => Boolean(tracksRef.current[id]));
    if (valid.length === 0) return false;
    failStreakRef.current = 0;
    dispatch({ type: 'ADD_TO_QUEUE', trackIds: valid });
    return true;
  }, []);

  const removeFromQueue = useCallback((uid: string) => dispatch({ type: 'REMOVE_UPCOMING', uid }), []);
  const moveUpcoming = useCallback((fromIndex: number, toIndex: number) => dispatch({ type: 'MOVE_UPCOMING', fromIndex, toIndex }), []);
  const clearUpcoming = useCallback(() => dispatch({ type: 'CLEAR_UPCOMING' }), []);
  const clearError = useCallback(() => dispatch({ type: 'CLEAR_ERROR' }), []);

  const playQueueIndex = useCallback(
    (index: number) => {
      const s = stateRef.current;
      if (index < 0 || index >= s.queue.length) return;
      if (index === s.currentIndex) {
        togglePlay();
        return;
      }
      failStreakRef.current = 0;
      dispatch({ type: 'JUMP', index, play: true });
    },
    [togglePlay]
  );

  // -------------------------------------------------------------------------
  // Timers, persistence and media keys
  // -------------------------------------------------------------------------

  const buildPersisted = useCallback((): PersistedPlaybackState => {
    const s = stateRef.current;
    return {
      version: 1,
      queue: s.queue,
      currentIndex: s.currentIndex,
      shuffle: s.shuffle,
      repeat: s.repeat,
      volume: s.volume,
      muted: s.muted,
      positionMs: s.positionMs,
      recentlyPlayed: s.recentlyPlayed
    };
  }, []);

  const saveTimerRef = useRef<number | null>(null);
  const saveDueAtRef = useRef(0);
  const lastSaveAtRef = useRef(0);

  const scheduleSave = useCallback(
    (delayMs: number) => {
      const dueAt = Date.now() + Math.max(0, delayMs);
      // Never push an already-scheduled save further out: a pending structural
      // save (120ms) must not be replaced by the slower position throttle.
      if (saveTimerRef.current !== null) {
        if (saveDueAtRef.current <= dueAt + 5) return;
        window.clearTimeout(saveTimerRef.current);
      }
      saveDueAtRef.current = dueAt;
      saveTimerRef.current = window.setTimeout(
        () => {
          saveTimerRef.current = null;
          saveDueAtRef.current = 0;
          lastSaveAtRef.current = Date.now();
          try {
            window.muify.savePlaybackState(buildPersisted());
          } catch {
            // Persistence is best-effort; playback keeps working even if it fails.
          }
        },
        Math.max(0, delayMs)
      );
    },
    [buildPersisted]
  );

  // Structural changes save right away (debounced slightly to coalesce bursts).
  useEffect(() => {
    scheduleSave(PERSIST_DEBOUNCE_MS);
  }, [
    state.queue,
    state.currentIndex,
    state.shuffle,
    state.repeat,
    state.volume,
    state.muted,
    state.recentlyPlayed,
    state.isPlaying,
    scheduleSave
  ]);

  // Position updates are throttled so progress ticks do not hammer the disk.
  useEffect(() => {
    const elapsed = Date.now() - lastSaveAtRef.current;
    scheduleSave(Math.max(250, PERSIST_POSITION_INTERVAL_MS - elapsed));
  }, [state.positionMs, scheduleSave]);

  // Flush immediately when the renderer is going away.
  useEffect(() => {
    const flush = () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
        saveDueAtRef.current = 0;
      }
      lastSaveAtRef.current = Date.now();
      try {
        window.muify.savePlaybackState(buildPersisted());
      } catch {
        // ignore
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('beforeunload', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('beforeunload', flush);
      document.removeEventListener('visibilitychange', onVisibility);
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
        saveDueAtRef.current = 0;
      }
      flush();
    };
  }, [buildPersisted]);

  // Hardware media keys forwarded from the main process.
  useEffect(() => {
    const unsubscribe = window.muify.onMediaKey((key) => {
      if (key === 'playpause') togglePlay();
      else if (key === 'next') next();
      else if (key === 'prev') prev();
      else if (key === 'stop') {
        dispatch({ type: 'SET_PLAYING', playing: false });
        seek(0);
      }
    });
    return unsubscribe;
  }, [togglePlay, next, prev, seek]);

  const upcoming = useMemo(() => upcomingEntries(state), [state.queue, state.currentIndex]);
  const canNext = computeNext(snapshotOf(state), { automatic: false }) !== null;

  const value = useMemo<PlayerContextValue>(
    () => ({
      state,
      currentTrack,
      currentEntry,
      upcoming,
      canNext,
      playContext,
      shufflePlay,
      playTrack,
      togglePlay,
      play,
      pause,
      next,
      prev,
      seek,
      seekBy,
      setVolume,
      toggleMute,
      toggleShuffle,
      cycleRepeat,
      playNext,
      addToQueue,
      removeFromQueue,
      moveUpcoming,
      clearUpcoming,
      playQueueIndex,
      clearError
    }),
    [
      state,
      currentTrack,
      currentEntry,
      upcoming,
      canNext,
      playContext,
      shufflePlay,
      playTrack,
      togglePlay,
      play,
      pause,
      next,
      prev,
      seek,
      seekBy,
      setVolume,
      toggleMute,
      toggleShuffle,
      cycleRepeat,
      playNext,
      addToQueue,
      removeFromQueue,
      moveUpcoming,
      clearUpcoming,
      playQueueIndex,
      clearError
    ]
  );

  return <PlayerContext.Provider value={value}>{children}</PlayerContext.Provider>;
}
