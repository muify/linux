import {
  appendToQueue,
  clearUpcoming,
  createQueue,
  insertPlayNext,
  moveUpcoming,
  pruneQueue,
  removeUpcoming,
  snapshotOf,
  withShuffle
} from '../../../shared/queue';
import type { PersistedPlaybackState, QueueSnapshot, RecentItem, RecentItemType, RepeatMode, Track } from '../../../shared/types';

/** Reducer state + action definitions for playback (kept UI-free so it is easy to reason about). */

export interface PlayerState extends QueueSnapshot {
  volume: number;
  muted: boolean;
  isPlaying: boolean;
  positionMs: number;
  durationMs: number;
  error: string | null;
  recentlyPlayed: RecentItem[];
}

export interface RecentInput {
  type: RecentItemType;
  id: string;
}

export type PlayerAction =
  | { type: 'PLAY_CONTEXT'; trackIds: string[]; startIndex: number; recent?: RecentItem; forceShuffle?: boolean }
  | { type: 'JUMP'; index: number; play: boolean }
  | { type: 'SET_PLAYING'; playing: boolean }
  | { type: 'TOGGLE_PLAY' }
  | { type: 'SET_POSITION'; positionMs: number }
  | { type: 'SET_DURATION'; durationMs: number }
  | { type: 'SET_VOLUME'; volume: number }
  | { type: 'TOGGLE_MUTE' }
  | { type: 'TOGGLE_SHUFFLE' }
  | { type: 'CYCLE_REPEAT' }
  | { type: 'ADD_TO_QUEUE'; trackIds: string[] }
  | { type: 'PLAY_NEXT'; trackIds: string[] }
  | { type: 'REMOVE_UPCOMING'; uid: string }
  | { type: 'MOVE_UPCOMING'; fromIndex: number; toIndex: number }
  | { type: 'CLEAR_UPCOMING' }
  | { type: 'PRUNE'; validIds: Set<string> }
  | { type: 'ERROR'; message: string }
  | { type: 'CLEAR_ERROR' }
  | { type: 'ENDED' }
  | { type: 'RECORD_RECENT'; recent: RecentItem };

export const DEFAULT_VOLUME = 0.8;
const MAX_RECENT = 12;

export function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_VOLUME;
  return Math.max(0, Math.min(1, value));
}

export function addRecent(list: readonly RecentItem[], recent: RecentItem): RecentItem[] {
  const filtered = list.filter((item) => !(item.type === recent.type && item.id === recent.id));
  return [recent, ...filtered].slice(0, MAX_RECENT);
}

function durationFor(trackId: string | undefined, tracks: Record<string, Track>): number {
  if (!trackId) return 0;
  const track = tracks[trackId];
  if (!track || !Number.isFinite(track.durationMs) || track.durationMs < 0) return 0;
  return Math.round(track.durationMs);
}

export function createInitialPlayerState(
  persisted: PersistedPlaybackState | null,
  tracksById: Record<string, Track>
): PlayerState {
  const base: PlayerState = {
    queue: [],
    currentIndex: -1,
    shuffle: false,
    repeat: 'off',
    volume: DEFAULT_VOLUME,
    muted: false,
    isPlaying: false,
    positionMs: 0,
    durationMs: 0,
    error: null,
    recentlyPlayed: []
  };
  if (!persisted) return base;
  const validIds = new Set(Object.keys(tracksById));
  const snapshot = pruneQueue(snapshotOf(persisted), validIds);
  const entry = snapshot.queue[snapshot.currentIndex];
  const duration = durationFor(entry?.trackId, tracksById);
  let position = 0;
  if (entry) {
    const raw = Math.max(0, persisted.positionMs);
    // If playback was saved at the very end of a track, start it over rather than resuming "ended".
    position = duration > 0 ? Math.min(raw, Math.max(0, duration - 500)) : 0;
  }
  return {
    ...base,
    ...snapshot,
    volume: clampVolume(persisted.volume),
    muted: persisted.muted,
    positionMs: position,
    durationMs: entry ? duration : 0,
    recentlyPlayed: persisted.recentlyPlayed.slice(0, MAX_RECENT)
  };
}

function startIfEmpty(state: PlayerState, snapshot: QueueSnapshot, tracks: Record<string, Track>): PlayerState {
  const entry = snapshot.queue[snapshot.currentIndex];
  return {
    ...state,
    ...snapshot,
    isPlaying: true,
    positionMs: 0,
    durationMs: durationFor(entry?.trackId, tracks),
    error: null
  };
}

export function reducePlayer(state: PlayerState, action: PlayerAction, tracks: Record<string, Track>): PlayerState {
  switch (action.type) {
    case 'PLAY_CONTEXT': {
      if (action.trackIds.length === 0) return state;
      const snapshot = createQueue(action.trackIds, action.startIndex, {
        shuffle: action.forceShuffle ?? state.shuffle,
        repeat: state.repeat
      });
      const entry = snapshot.queue[snapshot.currentIndex];
      if (!entry) return state;
      return {
        ...state,
        ...snapshot,
        isPlaying: true,
        positionMs: 0,
        durationMs: durationFor(entry.trackId, tracks),
        error: null,
        recentlyPlayed: action.recent ? addRecent(state.recentlyPlayed, action.recent) : state.recentlyPlayed
      };
    }
    case 'JUMP': {
      const entry = state.queue[action.index];
      if (!entry) return state;
      return {
        ...state,
        currentIndex: action.index,
        isPlaying: action.play,
        positionMs: 0,
        durationMs: durationFor(entry.trackId, tracks),
        error: null
      };
    }
    case 'SET_PLAYING': {
      if (!state.queue[state.currentIndex]) return state;
      if (!action.playing) return { ...state, isPlaying: false };
      return { ...state, isPlaying: true, error: null };
    }
    case 'TOGGLE_PLAY': {
      if (!state.queue[state.currentIndex]) return state;
      const next = !state.isPlaying;
      return { ...state, isPlaying: next, error: next ? null : state.error };
    }
    case 'SET_POSITION': {
      const max = state.durationMs > 0 ? state.durationMs : Number.MAX_SAFE_INTEGER;
      const positionMs = Math.max(0, Math.min(max, Math.round(action.positionMs)));
      if (positionMs === state.positionMs) return state;
      return { ...state, positionMs };
    }
    case 'SET_DURATION': {
      if (!Number.isFinite(action.durationMs) || action.durationMs <= 0) return state;
      const durationMs = Math.round(action.durationMs);
      if (durationMs === state.durationMs) return state;
      return { ...state, durationMs, positionMs: Math.min(state.positionMs, durationMs) };
    }
    case 'SET_VOLUME':
      return { ...state, volume: clampVolume(action.volume), muted: false };
    case 'TOGGLE_MUTE':
      return { ...state, muted: !state.muted };
    case 'TOGGLE_SHUFFLE': {
      const snapshot = withShuffle(snapshotOf(state), !state.shuffle);
      return { ...state, ...snapshot };
    }
    case 'CYCLE_REPEAT': {
      const order: RepeatMode[] = ['off', 'all', 'one'];
      const next = order[(order.indexOf(state.repeat) + 1) % order.length];
      return { ...state, repeat: next };
    }
    case 'ADD_TO_QUEUE':
    case 'PLAY_NEXT': {
      const wasEmpty = state.queue.length === 0 || state.currentIndex < 0;
      const base = snapshotOf(state);
      const snapshot = action.type === 'ADD_TO_QUEUE' ? appendToQueue(base, action.trackIds) : insertPlayNext(base, action.trackIds);
      if (snapshot === base) return state;
      if (wasEmpty) return startIfEmpty(state, snapshot, tracks);
      return { ...state, ...snapshot };
    }
    case 'REMOVE_UPCOMING': {
      const base = snapshotOf(state);
      const snapshot = removeUpcoming(base, action.uid);
      return snapshot === base ? state : { ...state, ...snapshot };
    }
    case 'MOVE_UPCOMING': {
      const base = snapshotOf(state);
      const snapshot = moveUpcoming(base, action.fromIndex, action.toIndex);
      return snapshot === base ? state : { ...state, ...snapshot };
    }
    case 'CLEAR_UPCOMING': {
      const base = snapshotOf(state);
      const snapshot = clearUpcoming(base);
      return snapshot === base ? state : { ...state, ...snapshot };
    }
    case 'PRUNE': {
      const base = snapshotOf(state);
      const snapshot = pruneQueue(base, action.validIds);
      if (snapshot === base) return state;
      if (snapshot.currentIndex < 0) {
        return { ...state, ...snapshot, isPlaying: false, positionMs: 0, durationMs: 0, error: null };
      }
      return { ...state, ...snapshot };
    }
    case 'ERROR':
      return { ...state, isPlaying: false, error: action.message };
    case 'CLEAR_ERROR':
      return state.error === null ? state : { ...state, error: null };
    case 'ENDED':
      return {
        ...state,
        isPlaying: false,
        positionMs: state.durationMs > 0 ? state.durationMs : state.positionMs
      };
    case 'RECORD_RECENT':
      return { ...state, recentlyPlayed: addRecent(state.recentlyPlayed, action.recent) };
    default:
      return state;
  }
}
