import type { EqualizerPreset, QueueEntry, Track } from '../../../shared/types';
import { createAudioChain } from './audio-chain';
import type { AudioChain } from './audio-chain';
import type { SeamlessEngineCallbacks } from './seamless-engine';

/**
 * Progressive streaming engine for cloud tracks on Linux.
 * Uses two HTMLAudioElements (active + preloaded next) routed once through
 * MediaElementAudioSourceNodes into the shared Web Audio output chain so
 * volume, EQ and normalize match the seamless local engine. Playback is driven
 * entirely by media events — there is no idle ticker — and the AudioContext is
 * suspended whenever nothing is playing to keep CPU/battery usage low.
 */

export interface StreamingEngineCallbacks extends SeamlessEngineCallbacks {
  onBufferingChange?(buffering: boolean): void;
}

export interface StreamingEngineOptions {
  createAudio?: () => HTMLAudioElement;
  createContext?: () => AudioContext;
}

interface HandleListener {
  type: string;
  listener: EventListener;
}

interface AudioHandle {
  audio: HTMLAudioElement;
  source: MediaElementAudioSourceNode | null;
  listeners: HandleListener[];
  entry: QueueEntry | null;
  track: Track | null;
  pendingSeekMs: number | null;
  errorReported: boolean;
  /** Generation counter for play() attempts; stale promise rejections must be ignored. */
  playToken: number;
}

const DEFAULT_VOLUME = 0.8;

function clampSpeed(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(0.5, Math.min(2, value));
}

function clampVolume(value: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : DEFAULT_VOLUME));
}

function streamUrl(trackId: string): string {
  return `muify://audio/${encodeURIComponent(trackId)}`;
}

function nextPlanKey(entry: QueueEntry): string {
  return `${entry.uid}|${entry.trackId}`;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message) return message;
  }
  return fallback;
}

function defaultCreateAudio(): HTMLAudioElement {
  return new Audio();
}

function defaultCreateContext(): AudioContext {
  const AudioCtor =
    typeof window !== 'undefined'
      ? window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      : undefined;
  if (!AudioCtor) throw new Error('Web Audio is unavailable on this system.');
  return new AudioCtor();
}

export class StreamingAudioEngine {
  private ctx: AudioContext | null = null;
  private chain: AudioChain | null = null;
  private handles: AudioHandle[] = [];
  private activeHandle: AudioHandle | null = null;
  private nextHandle: AudioHandle | null = null;
  private nextKey: string | null = null;
  private volume = DEFAULT_VOLUME;
  private muted = false;
  private equalizerPreset: EqualizerPreset = 'flat';
  private normalizeVolume = false;
  private playbackRate = 1;
  private stopAtTrackEnd = false;
  private playRequested = false;
  private buffering = false;
  private disposed = false;
  private readonly audioFactory: () => HTMLAudioElement;
  private readonly contextFactory: () => AudioContext;

  constructor(
    private readonly callbacks: StreamingEngineCallbacks,
    options: StreamingEngineOptions = {}
  ) {
    this.audioFactory = options.createAudio ?? defaultCreateAudio;
    this.contextFactory = options.createContext ?? defaultCreateContext;
  }

  get activeUid(): string | null {
    return this.activeHandle?.entry?.uid ?? null;
  }

  get isPlaying(): boolean {
    return this.playRequested && this.ctx?.state === 'running';
  }

  setVolume(volume: number, muted: boolean): void {
    if (this.disposed) return;
    this.volume = clampVolume(volume);
    this.muted = muted;
    if (this.chain) this.chain.setVolume(this.volume, this.muted);
  }

  setAudioChain(equalizerPreset: EqualizerPreset, normalizeVolume: boolean): void {
    if (this.disposed) return;
    if (this.equalizerPreset === equalizerPreset && this.normalizeVolume === normalizeVolume) return;
    this.equalizerPreset = equalizerPreset;
    this.normalizeVolume = normalizeVolume;
    if (this.chain) this.chain.setAudioChain(this.equalizerPreset, this.normalizeVolume);
  }

  setStopAtTrackEnd(stop: boolean): void {
    if (this.disposed) return;
    this.stopAtTrackEnd = stop;
  }

  setPlaybackRate(rawSpeed: number): void {
    if (this.disposed) return;
    const speed = clampSpeed(rawSpeed);
    if (speed === this.playbackRate) return;
    this.playbackRate = speed;
    for (const handle of this.handles) {
      if (!handle.entry) continue;
      try {
        handle.audio.playbackRate = speed;
      } catch {
        // ignore
      }
    }
  }

  start(entry: QueueEntry, track: Track, positionMs: number): void {
    if (this.disposed) return;
    const preloaded = this.takeMatchingPreload(entry, track);
    if (!preloaded) this.clearNext();
    this.clearActive();
    this.playRequested = true;
    const ctx = this.ensureContext();
    if (!ctx) {
      this.playRequested = false;
      if (preloaded) this.resetHandle(preloaded);
      this.callbacks.onPlaybackError(entry, track, 'Web Audio is unavailable on this system.');
      return;
    }
    const handle = preloaded ?? this.acquireHandle();
    if (!handle) {
      this.playRequested = false;
      this.callbacks.onPlaybackError(entry, track, 'Audio playback could not be initialized.');
      return;
    }
    this.attachListeners(handle);
    if (!this.ensureHandleSource(handle)) {
      this.playRequested = false;
      this.resetHandle(handle);
      this.callbacks.onPlaybackError(entry, track, 'Audio playback could not be initialized.');
      return;
    }
    handle.entry = entry;
    handle.track = track;
    handle.pendingSeekMs = Math.max(0, Number.isFinite(positionMs) ? positionMs : 0);
    handle.errorReported = false;
    this.activeHandle = handle;
    this.setBuffering(false);
    this.resumeContextQuietly();
    const audio = handle.audio;
    try {
      audio.preload = 'auto';
      audio.playbackRate = this.playbackRate;
      if (!preloaded) {
        audio.src = streamUrl(track.id);
        audio.load();
      }
    } catch (error) {
      this.reportPlaybackError(handle, error);
      return;
    }
    if (audio.readyState >= 1) {
      this.applyPendingSeek(handle);
    }
    this.emitDuration(handle);
    this.callbacks.onStarted(entry);
    this.emitPosition(handle);
    this.playHandle(handle);
  }

  resume(): void {
    if (this.disposed) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    this.playRequested = true;
    this.resumeContextQuietly();
    const handle = this.activeHandle;
    if (!handle) return;
    if (handle.audio.readyState >= 1 && handle.pendingSeekMs !== null) {
      this.applyPendingSeek(handle);
    }
    if (!handle.audio.paused) return;
    this.playHandle(handle);
  }

  pause(): void {
    if (this.disposed) return;
    this.playRequested = false;
    const handle = this.activeHandle;
    if (handle) {
      try {
        handle.audio.pause();
      } catch {
        // ignore
      }
      const positionMs =
        handle.audio.readyState >= 1
          ? Math.round(handle.audio.currentTime * 1000)
          : Math.round(handle.pendingSeekMs ?? 0);
      this.callbacks.onPosition(Math.max(0, positionMs), this.durationMs(handle));
    }
    this.clearNext();
    this.setBuffering(false);
    this.suspendContextQuietly();
  }

  stop(): void {
    if (this.disposed) return;
    this.playRequested = false;
    this.clearActive();
    this.clearNext();
    this.setBuffering(false);
    this.suspendContextQuietly();
  }

  seek(positionMs: number): void {
    if (this.disposed) return;
    const handle = this.activeHandle;
    if (!handle) return;
    const target = Math.max(0, Number.isFinite(positionMs) ? positionMs : 0);
    const durationMs = this.durationMs(handle);
    const clamped = durationMs > 0 ? Math.min(target, durationMs) : target;
    if (handle.audio.readyState >= 1) {
      handle.pendingSeekMs = null;
      try {
        handle.audio.currentTime = clamped / 1000;
      } catch {
        handle.pendingSeekMs = clamped;
      }
    } else {
      handle.pendingSeekMs = clamped;
    }
    this.callbacks.onPosition(Math.round(clamped), durationMs);
  }

  setNext(entry: QueueEntry | null, track?: Track | null): void {
    if (this.disposed) return;
    if (!entry || !track) {
      this.clearNext();
      return;
    }
    const key = nextPlanKey(entry);
    if (this.nextHandle && this.nextKey === key) return;
    this.clearNext();
    // Preloading deliberately does not create or resume an AudioContext: the element
    // buffers in the background and its MediaElementSource is attached only on start/promotion.
    const handle = this.acquireHandle();
    if (!handle) return;
    this.attachListeners(handle);
    handle.entry = entry;
    handle.track = track;
    handle.pendingSeekMs = null;
    handle.errorReported = false;
    this.nextHandle = handle;
    this.nextKey = key;
    try {
      handle.audio.preload = 'auto';
      handle.audio.playbackRate = this.playbackRate;
      handle.audio.src = streamUrl(track.id);
      handle.audio.load();
    } catch {
      this.clearNext();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.playRequested = false;
    this.buffering = false;
    this.activeHandle = null;
    this.nextHandle = null;
    this.nextKey = null;
    for (const handle of this.handles) {
      this.resetHandle(handle);
      if (handle.source) {
        try {
          handle.source.disconnect();
        } catch {
          // ignore
        }
        handle.source = null;
      }
    }
    this.handles = [];
    const chain = this.chain;
    this.chain = null;
    if (chain) {
      try {
        chain.dispose();
      } catch {
        // ignore
      }
    }
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx) {
      try {
        const result = ctx.close();
        if (result && typeof (result as Promise<void>).catch === 'function') {
          void (result as Promise<void>).catch(() => undefined);
        }
      } catch {
        // ignore
      }
    }
  }

  private ensureContext(): AudioContext | null {
    if (this.ctx) return this.ctx;
    let ctx: AudioContext;
    try {
      ctx = this.contextFactory();
    } catch {
      this.ctx = null;
      this.chain = null;
      return null;
    }
    let chain: AudioChain;
    try {
      chain = createAudioChain(ctx);
    } catch {
      try {
        const result = ctx.close();
        if (result && typeof (result as Promise<void>).catch === 'function') {
          void (result as Promise<void>).catch(() => undefined);
        }
      } catch {
        // ignore
      }
      this.ctx = null;
      this.chain = null;
      return null;
    }
    this.ctx = ctx;
    this.chain = chain;
    chain.setVolume(this.volume, this.muted);
    chain.setAudioChain(this.equalizerPreset, this.normalizeVolume);
    if (!this.playRequested) this.suspendContextQuietly();
    return ctx;
  }

  private acquireHandle(): AudioHandle | null {
    for (const handle of this.handles) {
      if (handle === this.activeHandle || handle === this.nextHandle) continue;
      return handle;
    }
    if (this.handles.length >= 2) return null;
    return this.createHandle();
  }

  private createHandle(): AudioHandle | null {
    let audio: HTMLAudioElement;
    try {
      audio = this.audioFactory();
    } catch {
      return null;
    }
    // Renderer is file:// and audio is served from muify://; CORS mode is required so
    // MediaElementAudioSourceNode is not tainted (tainted media outputs silence).
    try {
      audio.crossOrigin = 'anonymous';
    } catch {
      // ignore
    }
    const handle: AudioHandle = {
      audio,
      source: null,
      listeners: [],
      entry: null,
      track: null,
      pendingSeekMs: null,
      errorReported: false,
      playToken: 0
    };
    this.handles.push(handle);
    this.attachListeners(handle);
    return handle;
  }

  /** Routes the element through the shared Web Audio chain once it is actually used for playback. */
  private ensureHandleSource(handle: AudioHandle): boolean {
    if (handle.source) return true;
    const ctx = this.ctx;
    const chain = this.chain;
    if (!ctx || !chain) return false;
    try {
      const source = ctx.createMediaElementSource(handle.audio);
      source.connect(chain.input);
      handle.source = source;
      return true;
    } catch {
      return false;
    }
  }

  private attachListeners(handle: AudioHandle): void {
    if (handle.listeners.length > 0) return;
    const audio = handle.audio;
    const on = (type: string, fn: () => void): void => {
      const listener = fn as EventListener;
      audio.addEventListener(type, listener);
      handle.listeners.push({ type, listener });
    };
    on('loadedmetadata', () => this.onLoadedMetadata(handle));
    on('durationchange', () => this.onDurationChange(handle));
    on('timeupdate', () => this.onTimeUpdate(handle));
    on('waiting', () => this.onBufferingSignal(handle, true));
    on('stalled', () => this.onBufferingSignal(handle, true));
    on('canplay', () => this.onBufferingSignal(handle, false));
    on('playing', () => this.onBufferingSignal(handle, false));
    on('ended', () => this.onAudioEnded(handle));
    on('error', () => this.onAudioError(handle));
  }

  private detachListeners(handle: AudioHandle): void {
    const audio = handle.audio;
    for (const { type, listener } of handle.listeners) {
      try {
        audio.removeEventListener(type, listener);
      } catch {
        // ignore
      }
    }
    handle.listeners = [];
  }

  private takeMatchingPreload(entry: QueueEntry, track: Track): AudioHandle | null {
    const handle = this.nextHandle;
    if (!handle || !handle.entry || !handle.track) return null;
    if (handle.entry.uid !== entry.uid || handle.track.id !== track.id) return null;
    this.nextHandle = null;
    this.nextKey = null;
    return handle;
  }

  private resetHandle(handle: AudioHandle): void {
    const audio = handle.audio;
    const hadSource = Boolean(handle.entry) || Boolean(audio.src);
    handle.playToken += 1;
    this.detachListeners(handle);
    try {
      audio.pause();
    } catch {
      // ignore
    }
    if (hadSource) {
      try {
        audio.removeAttribute('src');
      } catch {
        try {
          audio.src = '';
        } catch {
          // ignore
        }
      }
      try {
        audio.load();
      } catch {
        // ignore
      }
    }
    try {
      audio.currentTime = 0;
    } catch {
      // ignore
    }
    handle.entry = null;
    handle.track = null;
    handle.pendingSeekMs = null;
    handle.errorReported = false;
  }

  private clearActive(): void {
    const handle = this.activeHandle;
    this.activeHandle = null;
    if (handle) this.resetHandle(handle);
  }

  private clearNext(): void {
    const handle = this.nextHandle;
    this.nextHandle = null;
    this.nextKey = null;
    if (handle) this.resetHandle(handle);
  }

  private onLoadedMetadata(handle: AudioHandle): void {
    if (this.disposed || this.activeHandle !== handle) return;
    this.applyPendingSeek(handle);
    this.emitDuration(handle);
    this.emitPosition(handle);
  }

  private onDurationChange(handle: AudioHandle): void {
    if (this.disposed || this.activeHandle !== handle) return;
    const applied =
      handle.pendingSeekMs !== null && handle.audio.readyState >= 1 ? this.applyPendingSeek(handle) : false;
    this.emitDuration(handle);
    if (applied) this.emitPosition(handle);
  }

  private onTimeUpdate(handle: AudioHandle): void {
    if (this.disposed || this.activeHandle !== handle) return;
    this.emitPosition(handle);
  }

  private onBufferingSignal(handle: AudioHandle, buffering: boolean): void {
    if (this.disposed || this.activeHandle !== handle) return;
    this.setBuffering(buffering);
  }

  private onAudioEnded(handle: AudioHandle): void {
    if (this.disposed || this.activeHandle !== handle) return;
    const fromEntry = handle.entry;
    if (!fromEntry) return;
    const next = this.nextHandle;
    this.setBuffering(false);
    if (next?.entry && next.track && !this.stopAtTrackEnd && this.ensureHandleSource(next)) {
      const nextEntry = next.entry;
      this.nextHandle = null;
      this.nextKey = null;
      this.activeHandle = null;
      this.resetHandle(handle);
      this.attachListeners(next);
      this.activeHandle = next;
      next.pendingSeekMs = null;
      next.errorReported = false;
      this.playRequested = true;
      this.resumeContextQuietly();
      try {
        next.audio.preload = 'auto';
        next.audio.playbackRate = this.playbackRate;
      } catch {
        // ignore
      }
      this.emitDuration(next);
      this.callbacks.onStarted(nextEntry);
      this.callbacks.onBoundary(fromEntry, nextEntry);
      this.emitPosition(next);
      this.playHandle(next);
      return;
    }
    this.clearNext();
    this.activeHandle = null;
    this.resetHandle(handle);
    this.playRequested = false;
    this.suspendContextQuietly();
    this.callbacks.onEnded();
  }

  private onAudioError(handle: AudioHandle): void {
    if (this.disposed || this.activeHandle !== handle) return;
    const mediaError = handle.audio.error as { message?: string } | null;
    const message = mediaError?.message || 'The audio could not be loaded.';
    this.reportPlaybackError(handle, new Error(message));
  }

  private playHandle(handle: AudioHandle): void {
    const token = (handle.playToken += 1);
    let result: Promise<void> | void;
    try {
      result = handle.audio.play();
    } catch (error) {
      this.reportPlaybackError(handle, error);
      return;
    }
    if (result && typeof (result as Promise<void>).then === 'function') {
      (result as Promise<void>).then(
        () => undefined,
        (error: unknown) => {
          if (this.disposed || this.activeHandle !== handle || handle.playToken !== token) return;
          if (!this.playRequested && (error as { name?: string } | null)?.name === 'AbortError') return;
          this.reportPlaybackError(handle, error);
        }
      );
    }
  }

  private reportPlaybackError(handle: AudioHandle, error: unknown): void {
    if (this.disposed || this.activeHandle !== handle || handle.errorReported) return;
    handle.errorReported = true;
    const entry = handle.entry;
    const track = handle.track;
    this.playRequested = false;
    this.setBuffering(false);
    this.clearNext();
    this.activeHandle = null;
    this.resetHandle(handle);
    this.suspendContextQuietly();
    if (entry && track) {
      this.callbacks.onPlaybackError(entry, track, this.playbackErrorMessage(track, error));
    }
  }

  private applyPendingSeek(handle: AudioHandle): boolean {
    if (handle.pendingSeekMs === null) return false;
    const pending = handle.pendingSeekMs;
    handle.pendingSeekMs = null;
    const durationMs = this.durationMs(handle);
    const clamped = durationMs > 0 ? Math.max(0, Math.min(durationMs, pending)) : Math.max(0, pending);
    try {
      handle.audio.currentTime = clamped / 1000;
    } catch {
      handle.pendingSeekMs = clamped;
      return false;
    }
    return true;
  }

  private durationMs(handle: AudioHandle): number {
    const duration = handle.audio.duration;
    if (Number.isFinite(duration) && duration > 0) return Math.round(duration * 1000);
    const trackDuration = handle.track?.durationMs ?? 0;
    return Number.isFinite(trackDuration) && trackDuration > 0 ? Math.round(trackDuration) : 0;
  }

  private emitDuration(handle: AudioHandle): void {
    this.callbacks.onDuration(this.durationMs(handle));
  }

  private emitPosition(handle: AudioHandle): void {
    const audio = handle.audio;
    const positionMs =
      audio.readyState >= 1 ? Math.round(audio.currentTime * 1000) : Math.round(handle.pendingSeekMs ?? 0);
    this.callbacks.onPosition(Math.max(0, positionMs), this.durationMs(handle));
  }

  private setBuffering(buffering: boolean): void {
    if (this.buffering === buffering) return;
    this.buffering = buffering;
    this.callbacks.onBufferingChange?.(buffering);
  }

  private resumeContextQuietly(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    try {
      const result = ctx.resume();
      if (result && typeof (result as Promise<void>).catch === 'function') {
        void (result as Promise<void>).catch(() => undefined);
      }
    } catch {
      // ignore
    }
  }

  private suspendContextQuietly(): void {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return;
    try {
      const result = ctx.suspend();
      if (result && typeof (result as Promise<void>).catch === 'function') {
        void (result as Promise<void>).catch(() => undefined);
      }
    } catch {
      // ignore
    }
  }

  private playbackErrorMessage(track: Track, error: unknown): string {
    const raw = errorMessage(error, '');
    const detail = /decode|encoding|unsupported|audible|empty|not supported|no supported source/i.test(raw)
      ? 'The file may be missing, damaged or in a format this system can’t play.'
      : 'This track could not be streamed from the cloud archive. Check your connection and try again.';
    return `Couldn’t play “${track.title}”. ${detail}`;
  }
}
