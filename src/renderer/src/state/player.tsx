import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { computeNext, computePrevious, snapshotOf, upcomingEntries } from '../../../shared/queue';
import type { EqualizerPreset, PersistedPlaybackState, QueueEntry, Track } from '../../../shared/types';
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
  sleepTimerEndsAt: number | null;
  sleepTimerAtTrackEnd: boolean;
  setSleepTimer: (minutes: number | null, atTrackEnd?: boolean) => void;
}

const PlayerContext = createContext<PlayerContextValue | null>(null);

export function usePlayer(): PlayerContextValue {
  const value = useContext(PlayerContext);
  if (!value) throw new Error('usePlayer must be used inside PlayerProvider');
  return value;
}

const PERSIST_POSITION_INTERVAL_MS = 2500;
const PERSIST_DEBOUNCE_MS = 150;
const CROSSFADE_FADE_MS = 30;

interface Deck {
  el: HTMLAudioElement;
  source: MediaElementAudioSourceNode | null;
  gain: GainNode | null;
  chainNodes: AudioNode[];
  loadedUid: string | null;
  loadedTrackId: string | null;
  /** 0..1 gain multiplier used for gapless/crossfade transitions. */
  fade: number;
}

const EQ_PRESETS: Record<EqualizerPreset, Array<{ type: BiquadFilterType; frequency: number; gain: number; q?: number }>> = {
  flat: [],
  bass: [
    { type: 'lowshelf', frequency: 110, gain: 6 },
    { type: 'peaking', frequency: 250, gain: 2, q: 0.9 }
  ],
  rock: [
    { type: 'lowshelf', frequency: 120, gain: 3 },
    { type: 'peaking', frequency: 1200, gain: -1.5, q: 1 },
    { type: 'highshelf', frequency: 3800, gain: 4 }
  ],
  pop: [
    { type: 'lowshelf', frequency: 120, gain: 2 },
    { type: 'peaking', frequency: 1000, gain: 3, q: 1 },
    { type: 'highshelf', frequency: 5000, gain: 3 }
  ],
  vocal: [
    { type: 'lowshelf', frequency: 120, gain: -2 },
    { type: 'peaking', frequency: 1800, gain: 4, q: 1 },
    { type: 'highshelf', frequency: 4500, gain: 2 }
  ],
  electronic: [
    { type: 'lowshelf', frequency: 90, gain: 5 },
    { type: 'peaking', frequency: 900, gain: -2, q: 1 },
    { type: 'highshelf', frequency: 6000, gain: 4 }
  ]
};

function clampSpeed(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(0.5, Math.min(2, value));
}

function audioSrcFor(trackId: string): string {
  return `muify://audio/${encodeURIComponent(trackId)}`;
}

export function PlayerProvider({ initial, children }: { initial: PersistedPlaybackState | null; children: ReactNode }) {
  const { tracksById, settings, cloud } = useLibrary();
  const { toast } = useToast();
  const tracksRef = useRef(tracksById);
  tracksRef.current = tracksById;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const cloudRef = useRef(cloud);
  cloudRef.current = cloud;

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

  const decksRef = useRef<{ a: Deck; b: Deck } | null>(null);
  const activeDeckRef = useRef<'a' | 'b'>('a');
  const audioCtxRef = useRef<AudioContext | null>(null);
  const graphFailedRef = useRef(false);
  const crossfadeRef = useRef<{ timer: number; from: Deck } | null>(null);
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
  const recordedUidRef = useRef<string | null>(null);
  const mediaPositionTickRef = useRef(0);

  const [sleepTimer, setSleepTimerState] = useState<{ endsAt: number | null; atTrackEnd: boolean } | null>(null);
  const sleepTimerRef = useRef(sleepTimer);
  sleepTimerRef.current = sleepTimer;

  const activeDeck = useCallback((): Deck | null => {
    const decks = decksRef.current;
    return decks ? decks[activeDeckRef.current] : null;
  }, []);

  const standbyName = useCallback((): 'a' | 'b' => (activeDeckRef.current === 'a' ? 'b' : 'a'), []);

  const isPlayableNow = useCallback((track: Track | undefined): boolean => {
    if (!track) return false;
    if (track.path) return true;
    const c = cloudRef.current;
    return Boolean(track.cloud?.audioAvailable && c.enabled && c.hasToken);
  }, []);

  const applyVolumes = useCallback(() => {
    const decks = decksRef.current;
    if (!decks) return;
    const s = stateRef.current;
    const ctx = audioCtxRef.current;
    for (const deck of [decks.a, decks.b]) {
      const audible = Math.max(0, Math.min(1, (s.muted ? 0 : s.volume) * deck.fade));
      if (ctx && deck.gain) {
        deck.gain.gain.value = audible;
        deck.el.volume = 1;
        deck.el.muted = false;
      } else {
        deck.el.volume = audible;
        deck.el.muted = false;
      }
    }
  }, []);

  const rebuildDeckChain = useCallback((deck: Deck, ctx: AudioContext) => {
    if (!deck.source || !deck.gain) return;
    try {
      deck.source.disconnect();
    } catch {
      // ignore
    }
    for (const node of deck.chainNodes) {
      try {
        node.disconnect();
      } catch {
        // ignore
      }
    }
    try {
      deck.gain.disconnect();
    } catch {
      // ignore
    }
    deck.chainNodes = [];
    const s = settingsRef.current;
    let node: AudioNode = deck.source;
    for (const band of EQ_PRESETS[s.equalizerPreset] ?? []) {
      if (!band.gain) continue;
      const filter = ctx.createBiquadFilter();
      filter.type = band.type;
      filter.frequency.value = band.frequency;
      filter.gain.value = band.gain;
      if (band.q !== undefined) filter.Q.value = band.q;
      node.connect(filter);
      node = filter;
      deck.chainNodes.push(filter);
    }
    if (s.normalizeVolume) {
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = -18;
      compressor.knee.value = 12;
      compressor.ratio.value = 4;
      compressor.attack.value = 0.01;
      compressor.release.value = 0.25;
      node.connect(compressor);
      node = compressor;
      deck.chainNodes.push(compressor);
    }
    node.connect(deck.gain);
    deck.gain.connect(ctx.destination);
  }, []);

  const ensureAudioGraph = useCallback((): AudioContext | null => {
    if (graphFailedRef.current) return null;
    if (audioCtxRef.current) return audioCtxRef.current;
    const decks = decksRef.current;
    if (!decks) return null;
    try {
      const AudioCtor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtor) throw new Error('AudioContext unavailable');
      const ctx = new AudioCtor();
      for (const deck of [decks.a, decks.b]) {
        deck.source = ctx.createMediaElementSource(deck.el);
        deck.gain = ctx.createGain();
        deck.gain.gain.value = 0;
        rebuildDeckChain(deck, ctx);
      }
      audioCtxRef.current = ctx;
      applyVolumes();
      return ctx;
    } catch {
      graphFailedRef.current = true;
      audioCtxRef.current = null;
      return null;
    }
  }, [applyVolumes, rebuildDeckChain]);

  const resumeAudioContext = useCallback(() => {
    const ctx = audioCtxRef.current;
    if (ctx && ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined);
    }
  }, []);

  const reportPlaybackBlocked = useCallback(() => {
    const message = 'Playback was blocked by the system. Press play to try again.';
    dispatch({ type: 'ERROR', message });
    toast(message, 'error');
  }, [toast]);

  const updateMediaPosition = useCallback((positionMs: number, durationMs: number) => {
    const ms = navigator.mediaSession;
    if (!ms || typeof ms.setPositionState !== 'function') return;
    try {
      if (durationMs <= 0) return;
      const stateDuration = durationMs / 1000;
      const statePosition = Math.max(0, Math.min(stateDuration, positionMs / 1000));
      ms.setPositionState({
        duration: stateDuration,
        playbackRate: clampSpeed(settingsRef.current.playbackSpeed),
        position: statePosition
      });
    } catch {
      // Some Chromium builds reject setting position without active metadata.
    }
  }, []);

  const safePlay = useCallback(
    (deck: Deck) => {
      const ctx = ensureAudioGraph();
      resumeAudioContext();
      deck.el.playbackRate = clampSpeed(settingsRef.current.playbackSpeed);
      deck.el.preservesPitch = true;
      applyVolumes();
      let promise: Promise<void> | undefined;
      try {
        promise = deck.el.play();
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
      if (ctx && ctx.state === 'suspended') resumeAudioContext();
    },
    [applyVolumes, ensureAudioGraph, reportPlaybackBlocked, resumeAudioContext]
  );

  const prepareStandbyRef = useRef<() => void>(() => undefined);
  const maybeStartCrossfadeRef = useRef<(deck: Deck) => void>(() => undefined);
  const handleEndedRef = useRef<(deck: Deck) => void>(() => undefined);

  // Create the two audio decks and wire their media events once.
  useEffect(() => {
    const makeDeck = (): Deck => {
      const el = new Audio();
      el.preload = 'auto';
      el.setAttribute('aria-hidden', 'true');
      el.dataset.muifyAudio = 'true';
      el.style.display = 'none';
      el.volume = Math.max(0, Math.min(1, stateRef.current.volume));
      el.muted = stateRef.current.muted;
      el.preservesPitch = true;
      el.playbackRate = clampSpeed(settingsRef.current.playbackSpeed);
      document.body.appendChild(el);
      return {
        el,
        source: null,
        gain: null,
        chainNodes: [],
        loadedUid: null,
        loadedTrackId: null,
        fade: 0
      };
    };
    const decks = { a: makeDeck(), b: makeDeck() };
    decksRef.current = decks;
    activeDeckRef.current = 'a';
    decks.a.fade = 1;
    decks.b.fade = 0;
    applyVolumes();

    const listeners: Array<() => void> = [];
    const bind = (name: 'a' | 'b', deck: Deck) => {
      const isActive = () => decksRef.current?.[activeDeckRef.current] === deck;
      const onLoadedMetadata = () => {
        if (!isActive()) return;
        if (Number.isFinite(deck.el.duration) && deck.el.duration > 0) {
          dispatch({ type: 'SET_DURATION', durationMs: Math.round(deck.el.duration * 1000) });
        }
        const pending = pendingSeekRef.current;
        if (pending && pending.uid === deck.loadedUid) {
          pendingSeekRef.current = null;
          if (pending.positionMs > 0) {
            const durationMs =
              Number.isFinite(deck.el.duration) && deck.el.duration > 0 ? deck.el.duration * 1000 : pending.positionMs;
            const targetMs = Math.max(0, Math.min(pending.positionMs, Math.max(0, durationMs - 250)));
            try {
              deck.el.currentTime = targetMs / 1000;
            } catch {
              // ignore: seeking will simply start from the beginning
            }
            dispatch({ type: 'SET_POSITION', positionMs: Math.round(targetMs) });
          }
        }
      };
      const onTimeUpdate = () => {
        if (!isActive()) return;
        if (deck.el.seeking) return;
        const positionMs = Math.round(deck.el.currentTime * 1000);
        dispatch({ type: 'SET_POSITION', positionMs });
        if (mediaPositionTickRef.current !== positionMs) {
          mediaPositionTickRef.current = positionMs;
          const durationMs =
            Number.isFinite(deck.el.duration) && deck.el.duration > 0
              ? Math.round(deck.el.duration * 1000)
              : stateRef.current.durationMs;
          updateMediaPosition(positionMs, durationMs);
        }
        prepareStandbyRef.current();
        maybeStartCrossfadeRef.current(deck);
      };
      const onDurationChange = () => {
        if (!isActive()) return;
        if (Number.isFinite(deck.el.duration) && deck.el.duration > 0) {
          dispatch({ type: 'SET_DURATION', durationMs: Math.round(deck.el.duration * 1000) });
        }
      };
      const onPlaying = () => {
        if (!isActive()) return;
        failStreakRef.current = 0;
        if (stateRef.current.error) dispatch({ type: 'CLEAR_ERROR' });
      };
      const onEnded = () => {
        if (!isActive()) return;
        if (sleepTimerRef.current?.atTrackEnd) {
          setSleepTimerState(null);
          sleepTimerRef.current = null;
          dispatch({ type: 'SET_PLAYING', playing: false });
          dispatch({ type: 'SET_POSITION', positionMs: stateRef.current.durationMs });
          toast('Sleep timer ended — playback paused.', 'info');
          return;
        }
        handleEndedRef.current(deck);
      };
      const onError = () => {
        if (!isActive()) return;
        const s = stateRef.current;
        const entry = s.queue[s.currentIndex];
        if (!entry) return;
        const track = tracksRef.current[entry.trackId];
        if (!track) return;
        if (deck.el.getAttribute('src') !== audioSrcFor(entry.trackId)) return;
        const streak = failStreakRef.current + 1;
        failStreakRef.current = streak;
        const code = deck.el.error?.code;
        const noLocalAudio = !track.path;
        const detail = noLocalAudio
          ? track.cloud
            ? 'This track has no audio in the cloud archive yet. Request it from the cloud archive or attach a file.'
            : 'This song is metadata-only right now. Add audio from a file, the cloud archive, or Telegram.'
          : code === 4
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

      deck.el.addEventListener('loadedmetadata', onLoadedMetadata);
      deck.el.addEventListener('timeupdate', onTimeUpdate);
      deck.el.addEventListener('durationchange', onDurationChange);
      deck.el.addEventListener('playing', onPlaying);
      deck.el.addEventListener('ended', onEnded);
      deck.el.addEventListener('error', onError);
      listeners.push(() => {
        deck.el.removeEventListener('loadedmetadata', onLoadedMetadata);
        deck.el.removeEventListener('timeupdate', onTimeUpdate);
        deck.el.removeEventListener('durationchange', onDurationChange);
        deck.el.removeEventListener('playing', onPlaying);
        deck.el.removeEventListener('ended', onEnded);
        deck.el.removeEventListener('error', onError);
      });
      void name;
    };
    bind('a', decks.a);
    bind('b', decks.b);

    return () => {
      if (crossfadeRef.current) {
        window.clearInterval(crossfadeRef.current.timer);
        crossfadeRef.current = null;
      }
      for (const remove of listeners) remove();
      for (const deck of [decks.a, decks.b]) {
        deck.el.pause();
        deck.el.removeAttribute('src');
        try {
          deck.el.load();
        } catch {
          // ignore
        }
        deck.el.remove();
      }
      decksRef.current = null;
      const ctx = audioCtxRef.current;
      audioCtxRef.current = null;
      if (ctx) void ctx.close().catch(() => undefined);
    };
  }, [applyVolumes, safePlay, toast, updateMediaPosition]);

  const cancelCrossfade = useCallback(() => {
    const activeFade = crossfadeRef.current;
    if (!activeFade) return;
    window.clearInterval(activeFade.timer);
    crossfadeRef.current = null;
    activeFade.from.el.pause();
    activeFade.from.fade = 0;
    activeFade.from.loadedUid = null;
    activeFade.from.loadedTrackId = null;
    try {
      activeFade.from.el.currentTime = 0;
    } catch {
      // ignore
    }
  }, []);

  const prepareStandby = useCallback(() => {
    const decks = decksRef.current;
    if (!decks || crossfadeRef.current) return;
    const s = stateRef.current;
    const standby = decks[standbyName()];
    const nextIndex = computeNext(snapshotOf(s), { automatic: true });
    if (nextIndex === null || nextIndex === s.currentIndex) return;
    const entry = s.queue[nextIndex];
    const track = entry ? tracksRef.current[entry.trackId] : undefined;
    if (!entry || !track || !isPlayableNow(track)) return;
    if (standby.loadedUid === entry.uid && standby.loadedTrackId === entry.trackId && standby.el.getAttribute('src')) return;
    standby.el.pause();
    standby.fade = 0;
    standby.loadedUid = entry.uid;
    standby.loadedTrackId = entry.trackId;
    standby.el.src = audioSrcFor(entry.trackId);
    standby.el.playbackRate = clampSpeed(settingsRef.current.playbackSpeed);
    standby.el.preservesPitch = true;
    ensureAudioGraph();
    try {
      standby.el.load();
    } catch {
      // ignore
    }
    applyVolumes();
  }, [applyVolumes, ensureAudioGraph, isPlayableNow, standbyName]);

  const startCrossfade = useCallback(
    (fromDeck: Deck, toDeck: Deck, nextIndex: number, durationMs: number) => {
      const s = stateRef.current;
      const entry = s.queue[nextIndex];
      if (!entry || crossfadeRef.current) return;
      const toName: 'a' | 'b' = decksRef.current?.a === toDeck ? 'a' : 'b';
      fromDeck.fade = 1;
      toDeck.fade = 0;
      activeDeckRef.current = toName;
      failStreakRef.current = 0;
      safePlay(toDeck);
      if (Number.isFinite(toDeck.el.duration) && toDeck.el.duration > 0) {
        dispatch({ type: 'SET_DURATION', durationMs: Math.round(toDeck.el.duration * 1000) });
      }
      const startedAt = Date.now();
      const timer = window.setInterval(() => {
        const ratio = Math.min(1, (Date.now() - startedAt) / Math.max(1, durationMs));
        fromDeck.fade = Math.max(0, 1 - ratio);
        toDeck.fade = ratio;
        applyVolumes();
        if (ratio >= 1) {
          window.clearInterval(timer);
          crossfadeRef.current = null;
          fromDeck.el.pause();
          fromDeck.fade = 0;
          fromDeck.loadedUid = null;
          fromDeck.loadedTrackId = null;
          try {
            fromDeck.el.currentTime = 0;
          } catch {
            // ignore
          }
          applyVolumes();
          prepareStandbyRef.current();
        }
      }, CROSSFADE_FADE_MS);
      crossfadeRef.current = { timer, from: fromDeck };
      dispatch({ type: 'JUMP', index: nextIndex, play: true });
    },
    [applyVolumes, safePlay]
  );

  const maybeStartCrossfade = useCallback(
    (deck: Deck) => {
      if (crossfadeRef.current) return;
      const s = stateRef.current;
      const crossfadeSeconds = Math.max(0, Math.min(12, settingsRef.current.crossfadeSeconds || 0));
      if (crossfadeSeconds <= 0) return;
      const durationSec = Number.isFinite(deck.el.duration) && deck.el.duration > 0 ? deck.el.duration : s.durationMs / 1000;
      if (durationSec <= 0) return;
      const remainingMs = (durationSec - deck.el.currentTime) * 1000;
      if (remainingMs <= 0 || remainingMs > crossfadeSeconds * 1000) return;
      const nextIndex = computeNext(snapshotOf(s), { automatic: true });
      if (nextIndex === null || nextIndex === s.currentIndex) return;
      const nextEntry = s.queue[nextIndex];
      if (!nextEntry) return;
      const decks = decksRef.current;
      if (!decks) return;
      const standby = decks[standbyName()];
      if (
        standby.loadedUid === nextEntry.uid &&
        standby.loadedTrackId === nextEntry.trackId &&
        standby.el.readyState >= 1
      ) {
        startCrossfade(deck, standby, nextIndex, crossfadeSeconds * 1000);
      } else {
        prepareStandbyRef.current();
      }
    },
    [standbyName, startCrossfade]
  );

  const handleEnded = useCallback(
    (deck: Deck) => {
      const s = stateRef.current;
      const nextIndex = computeNext(snapshotOf(s), { automatic: true });
      if (nextIndex === null) {
        dispatch({ type: 'ENDED' });
        return;
      }
      if (nextIndex === s.currentIndex) {
        try {
          deck.el.currentTime = 0;
        } catch {
          // ignore
        }
        dispatch({ type: 'SET_POSITION', positionMs: 0 });
        safePlay(deck);
        return;
      }
      const decks = decksRef.current;
      if (!decks) return;
      const otherName = deck === decks.a ? 'b' : 'a';
      const standby = decks[otherName];
      const nextEntry = s.queue[nextIndex];
      if (
        nextEntry &&
        standby.loadedUid === nextEntry.uid &&
        standby.loadedTrackId === nextEntry.trackId &&
        standby.el.getAttribute('src')
      ) {
        deck.fade = 0;
        deck.el.pause();
        deck.loadedUid = null;
        deck.loadedTrackId = null;
        try {
          deck.el.currentTime = 0;
        } catch {
          // ignore
        }
        standby.fade = 1;
        activeDeckRef.current = otherName;
        failStreakRef.current = 0;
        applyVolumes();
        safePlay(standby);
        dispatch({ type: 'JUMP', index: nextIndex, play: true });
        return;
      }
      failStreakRef.current = 0;
      dispatch({ type: 'JUMP', index: nextIndex, play: true });
    },
    [applyVolumes, safePlay]
  );

  prepareStandbyRef.current = prepareStandby;
  maybeStartCrossfadeRef.current = maybeStartCrossfade;
  handleEndedRef.current = handleEnded;

  // Load a new source whenever the current queue entry changes.
  useEffect(() => {
    const decks = decksRef.current;
    if (!decks) return;
    const active = decks[activeDeckRef.current];
    const standby = decks[standbyName()];
    if (!currentUid || !currentTrackId) {
      cancelCrossfade();
      active.loadedUid = null;
      active.loadedTrackId = null;
      pendingSeekRef.current = null;
      active.el.pause();
      if (active.el.getAttribute('src')) {
        active.el.removeAttribute('src');
        try {
          active.el.load();
        } catch {
          // ignore
        }
      }
      active.fade = 1;
      standby.fade = 0;
      applyVolumes();
      return;
    }
    if (active.loadedUid === currentUid && active.loadedTrackId === currentTrackId) {
      active.el.playbackRate = clampSpeed(settingsRef.current.playbackSpeed);
      if (!crossfadeRef.current) {
        active.fade = 1;
        applyVolumes();
      }
      prepareStandby();
      return;
    }
    cancelCrossfade();
    active.el.pause();
    standby.fade = 0;
    standby.el.pause();
    active.fade = 1;
    active.loadedUid = currentUid;
    active.loadedTrackId = currentTrackId;
    active.el.src = audioSrcFor(currentTrackId);
    active.el.playbackRate = clampSpeed(settingsRef.current.playbackSpeed);
    active.el.preservesPitch = true;
    ensureAudioGraph();
    const restore = initialRestoreRef.current;
    if (restore && restore.uid === currentUid) {
      pendingSeekRef.current = { uid: currentUid, positionMs: restore.positionMs };
      initialRestoreRef.current = null;
    } else {
      pendingSeekRef.current = null;
    }
    applyVolumes();
    try {
      active.el.load();
    } catch {
      // ignore
    }
    if (stateRef.current.isPlaying) safePlay(active);
    prepareStandby();
  }, [applyVolumes, cancelCrossfade, currentTrackId, currentUid, ensureAudioGraph, prepareStandby, safePlay, standbyName]);

  // Apply play/pause intent.
  useEffect(() => {
    const deck = activeDeck();
    if (!deck) return;
    if (!currentUid) return;
    if (state.isPlaying) {
      safePlay(deck);
    } else {
      if (crossfadeRef.current) {
        window.clearInterval(crossfadeRef.current.timer);
        const fading = crossfadeRef.current.from;
        crossfadeRef.current = null;
        fading.el.pause();
        fading.fade = 0;
        fading.loadedUid = null;
        fading.loadedTrackId = null;
        applyVolumes();
      }
      deck.el.pause();
    }
  }, [state.isPlaying, currentUid, activeDeck, safePlay, applyVolumes]);

  // Keep deck gains/volume in sync.
  useEffect(() => {
    applyVolumes();
  }, [state.volume, state.muted, applyVolumes]);

  // Apply playback speed and EQ/normalisation changes live.
  useEffect(() => {
    const decks = decksRef.current;
    if (!decks) return;
    const speed = clampSpeed(settings.playbackSpeed);
    for (const deck of [decks.a, decks.b]) {
      deck.el.playbackRate = speed;
      deck.el.preservesPitch = true;
    }
    updateMediaPosition(stateRef.current.positionMs, stateRef.current.durationMs);
  }, [settings.playbackSpeed, updateMediaPosition]);

  useEffect(() => {
    const ctx = audioCtxRef.current;
    const decks = decksRef.current;
    if (!ctx || !decks) return;
    rebuildDeckChain(decks.a, ctx);
    rebuildDeckChain(decks.b, ctx);
    applyVolumes();
  }, [settings.equalizerPreset, settings.normalizeVolume, rebuildDeckChain, applyVolumes]);

  // Remove queue entries whose tracks vanished after a library rescan.
  useEffect(() => {
    const validIds = new Set(Object.keys(tracksById));
    const current = stateRef.current;
    if (current.queue.some((entry) => !validIds.has(entry.trackId))) {
      dispatch({ type: 'PRUNE', validIds });
    }
  }, [tracksById]);

  // Record one recent-play entry when a track becomes the active playing track.
  useEffect(() => {
    if (!currentUid || !currentTrackId || !state.isPlaying) return;
    if (recordedUidRef.current === currentUid) return;
    recordedUidRef.current = currentUid;
    try {
      window.muify.historyRecordPlay(currentTrackId);
    } catch {
      // history is non-critical
    }
  }, [currentUid, currentTrackId, state.isPlaying]);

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
    const deck = activeDeck();
    const entry = s.queue[s.currentIndex];
    if (!entry || !deck) return;
    if (deck.loadedUid === entry.uid) {
      if (deck.el.readyState >= 1) {
        try {
          deck.el.currentTime = 0;
        } catch {
          // ignore
        }
      } else {
        pendingSeekRef.current = { uid: entry.uid, positionMs: 0 };
      }
      if (s.isPlaying) safePlay(deck);
    }
    dispatch({ type: 'SET_POSITION', positionMs: 0 });
    updateMediaPosition(0, s.durationMs);
  }, [activeDeck, safePlay, updateMediaPosition]);

  const togglePlay = useCallback(() => {
    const s = stateRef.current;
    const entry = s.queue[s.currentIndex];
    if (!entry) return;
    const deck = activeDeck();
    if (!s.isPlaying) {
      failStreakRef.current = 0;
      if (deck) {
        const duration = deck.el.duration;
        const atEnd = deck.el.ended || (Number.isFinite(duration) && duration > 0 && deck.el.currentTime >= duration - 0.15);
        if (atEnd) {
          try {
            deck.el.currentTime = 0;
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
  }, [activeDeck]);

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

  const seek = useCallback(
    (positionMs: number) => {
      const s = stateRef.current;
      const deck = activeDeck();
      const entry = s.queue[s.currentIndex];
      if (!entry || !deck) return;
      const max = s.durationMs > 0 ? s.durationMs : Math.max(0, positionMs);
      const target = Math.max(0, Math.min(max, Math.round(positionMs)));
      if (deck.loadedUid === entry.uid) {
        if (deck.el.readyState >= 1 && Number.isFinite(deck.el.duration) && deck.el.duration > 0) {
          const maxSeconds = Math.max(0, deck.el.duration - 0.05);
          try {
            deck.el.currentTime = Math.max(0, Math.min(maxSeconds, target / 1000));
          } catch {
            pendingSeekRef.current = { uid: entry.uid, positionMs: target };
          }
        } else {
          pendingSeekRef.current = { uid: entry.uid, positionMs: target };
        }
      }
      dispatch({ type: 'SET_POSITION', positionMs: target });
      updateMediaPosition(target, s.durationMs);
    },
    [activeDeck, updateMediaPosition]
  );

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
  const moveUpcoming = useCallback(
    (fromIndex: number, toIndex: number) => dispatch({ type: 'MOVE_UPCOMING', fromIndex, toIndex }),
    []
  );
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

  const setSleepTimer = useCallback(
    (minutes: number | null, atTrackEnd = false) => {
      if (atTrackEnd) {
        setSleepTimerState({ endsAt: null, atTrackEnd: true });
        sleepTimerRef.current = { endsAt: null, atTrackEnd: true };
        toast('Playback will pause when this track ends.', 'info');
        return;
      }
      if (minutes === null || !Number.isFinite(minutes) || minutes <= 0) {
        setSleepTimerState(null);
        sleepTimerRef.current = null;
        toast('Sleep timer cancelled.', 'info');
        return;
      }
      const endsAt = Date.now() + Math.min(12 * 60, Math.max(1, minutes)) * 60 * 1000;
      const next = { endsAt, atTrackEnd: false };
      setSleepTimerState(next);
      sleepTimerRef.current = next;
      toast(`Sleep timer set for ${minutes} minutes.`, 'info');
    },
    [toast]
  );

  // End the sleep timer when its countdown reaches zero.
  useEffect(() => {
    if (!sleepTimer?.endsAt) return;
    const delay = Math.max(0, sleepTimer.endsAt - Date.now());
    const timer = window.setTimeout(() => {
      dispatch({ type: 'SET_PLAYING', playing: false });
      setSleepTimerState(null);
      sleepTimerRef.current = null;
      toast('Sleep timer ended — playback paused.', 'info');
    }, delay);
    return () => window.clearTimeout(timer);
  }, [sleepTimer, toast]);

  // Publish now-playing metadata and actions to the OS media session.
  useEffect(() => {
    const ms = navigator.mediaSession;
    if (!ms) return;
    if (!currentTrack) {
      ms.metadata = null;
      ms.playbackState = 'none';
      return;
    }
    try {
      if (typeof MediaMetadata !== 'undefined') {
        const artwork: MediaImage[] = [];
        if (currentTrack.coverId) {
          artwork.push({ src: `muify://cover/${encodeURIComponent(currentTrack.coverId)}` });
        }
        ms.metadata = new MediaMetadata({
          title: currentTrack.title,
          artist: currentTrack.artist,
          album: currentTrack.album,
          artwork
        });
      }
      ms.playbackState = state.isPlaying ? 'playing' : 'paused';
      ms.setActionHandler('play', () => play());
      ms.setActionHandler('pause', () => pause());
      ms.setActionHandler('nexttrack', () => next());
      ms.setActionHandler('previoustrack', () => prev());
      ms.setActionHandler('stop', () => {
        dispatch({ type: 'SET_PLAYING', playing: false });
        seek(0);
      });
      ms.setActionHandler('seekto', (details) => {
        if (typeof details.seekTime === 'number') seek(details.seekTime * 1000);
      });
      updateMediaPosition(stateRef.current.positionMs, stateRef.current.durationMs);
    } catch {
      // mediaSession is best-effort and differs across Chromium builds.
    }
  }, [currentTrack, state.isPlaying, play, pause, next, prev, seek, updateMediaPosition]);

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

  useEffect(() => {
    const elapsed = Date.now() - lastSaveAtRef.current;
    scheduleSave(Math.max(250, PERSIST_POSITION_INTERVAL_MS - elapsed));
  }, [state.positionMs, scheduleSave]);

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
      clearError,
      sleepTimerEndsAt: sleepTimer?.endsAt ?? null,
      sleepTimerAtTrackEnd: sleepTimer?.atTrackEnd ?? false,
      setSleepTimer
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
      clearError,
      sleepTimer,
      setSleepTimer
    ]
  );

  return <PlayerContext.Provider value={value}>{children}</PlayerContext.Provider>;
}
