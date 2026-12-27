import {
  SEAMLESS_TARGET_CHANNELS,
  SEAMLESS_TARGET_SAMPLE_RATE,
  findSeamlessTrimRange,
  mixToStereo
} from '../../../shared/seamless-audio';
import type { EqualizerPreset, QueueEntry, Track } from '../../../shared/types';

/**
 * Gapless Web Audio engine mirroring the Android playback pipeline:
 * every track is decoded to PCM, folded to 48 kHz stereo, edge-silence trimmed, and
 * scheduled on one shared AudioContext so consecutive AudioBufferSourceNodes start at
 * the exact previous end time with no fade or gap.
 */

export interface SeamlessEngineCallbacks {
  onPosition(positionMs: number, durationMs: number): void;
  onDuration(durationMs: number): void;
  onStarted(entry: QueueEntry): void;
  onBoundary(from: QueueEntry, to: QueueEntry): void;
  onEnded(): void;
  onPlaybackError(entry: QueueEntry, track: Track, message: string): void;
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

const START_LEAD_SEC = 0.04;
const TICK_MS = 250;
const NEXT_DECODE_LEAD_MS = 30_000;

interface DecodedTrack {
  buffer: AudioBuffer;
  /** Start offset into the decoded buffer after leading-edge trimming. */
  offsetSec: number;
  /** End of the trimmed buffer in buffer time (exclusive). */
  endSec: number;
  keptDurationSec: number;
  sourceDurationSec: number;
}

interface ScheduledTrack {
  entry: QueueEntry;
  decoded: DecodedTrack;
  node: AudioBufferSourceNode;
  when: number;
  endWhen: number;
  timelineStartMs: number;
  durationMs: number;
  cancelled: boolean;
}

interface ActiveState {
  entry: QueueEntry;
  track: Track;
  token: number;
  decoded: DecodedTrack | null;
  scheduled: ScheduledTrack | null;
  pendingPositionMs: number;
  abort: AbortController | null;
}

interface NextState {
  entry: QueueEntry;
  track: Track;
  key: string;
  decoded: DecodedTrack | null;
  scheduled: ScheduledTrack | null;
  abort: AbortController | null;
  decodeStarted: boolean;
  cancelled: boolean;
  error: string | null;
}

function clampSpeed(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(0.5, Math.min(2, value));
}

function nextPlanKey(entry: QueueEntry, track: Track): string {
  return `${entry.uid}|${entry.trackId}|${track.path}|${track.updatedAt ?? 0}|${track.cloud?.updatedAt ?? 0}`;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

export class SeamlessAudioEngine {
  private ctx: AudioContext | null = null;
  private bus: GainNode | null = null;
  private master: GainNode | null = null;
  private chainNodes: AudioNode[] = [];
  private active: ActiveState | null = null;
  private nextPlan: NextState | null = null;
  private tokenCounter = 0;
  private playbackRate = 1;
  private volume = 0.8;
  private muted = false;
  private equalizerPreset: EqualizerPreset = 'flat';
  private normalizeVolume = false;
  private playRequested = false;
  private stopAtTrackEnd = false;
  private tickerId: number | null = null;
  private disposed = false;

  constructor(private readonly callbacks: SeamlessEngineCallbacks) {}

  get activeUid(): string | null {
    return this.active?.entry.uid ?? null;
  }

  get isPlaying(): boolean {
    return this.playRequested && this.ctx?.state === 'running';
  }

  setVolume(volume: number, muted: boolean): void {
    this.volume = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 0.8));
    this.muted = muted;
    if (this.master && this.ctx) {
      this.master.gain.setValueAtTime(this.muted ? 0 : this.volume, this.ctx.currentTime);
    }
  }

  setAudioChain(equalizerPreset: EqualizerPreset, normalizeVolume: boolean): void {
    if (this.equalizerPreset === equalizerPreset && this.normalizeVolume === normalizeVolume) return;
    this.equalizerPreset = equalizerPreset;
    this.normalizeVolume = normalizeVolume;
    if (this.ctx) this.rebuildChain();
  }

  setStopAtTrackEnd(stop: boolean): void {
    if (this.stopAtTrackEnd === stop) return;
    this.stopAtTrackEnd = stop;
    if (stop) {
      if (this.nextPlan?.scheduled) {
        this.cancelScheduled(this.nextPlan.scheduled);
        this.nextPlan.scheduled = null;
      }
    } else {
      this.maybeStartNextDecode();
      this.scheduleNextIfReady();
    }
  }

  setPlaybackRate(rawSpeed: number): void {
    const speed = clampSpeed(rawSpeed);
    if (speed === this.playbackRate) return;
    const previous = this.playbackRate;
    this.playbackRate = speed;
    if (!this.ctx || !this.active) return;
    if (!this.active.decoded) return;
    if (!this.active.scheduled) {
      this.ctx.suspend().catch(() => undefined);
      return;
    }
    const positionMs = this.currentPositionMs(previous);
    this.active.pendingPositionMs = positionMs;
    this.cancelScheduled(this.active.scheduled);
    this.active.scheduled = null;
    if (this.nextPlan?.scheduled) {
      this.cancelScheduled(this.nextPlan.scheduled);
      this.nextPlan.scheduled = null;
    }
    if (this.playRequested) {
      this.scheduleActiveFromPosition(positionMs);
    } else {
      this.callbacks.onPosition(Math.round(positionMs), this.activeDurationMs());
    }
  }

  /** Start (or switch to) a queue entry. The callback lifecycle follows state transitions. */
  start(entry: QueueEntry, track: Track, positionMs: number): void {
    if (this.disposed) return;
    this.cancelNextPlan();
    if (this.active?.scheduled) this.cancelScheduled(this.active.scheduled);
    if (this.active?.abort) this.active.abort.abort();
    this.stopTicker();
    this.active = null;

    const ctx = this.ensureContext();
    if (!ctx) {
      this.callbacks.onPlaybackError(entry, track, 'Web Audio is unavailable on this system.');
      return;
    }
    const token = ++this.tokenCounter;
    const abort = new AbortController();
    const active: ActiveState = {
      entry,
      track,
      token,
      decoded: null,
      scheduled: null,
      pendingPositionMs: Math.max(0, positionMs),
      abort
    };
    this.active = active;
    this.playRequested = true;
    void ctx.resume().catch(() => undefined);

    void this.decodeTrack(ctx, track, abort.signal)
      .then((decoded) => {
        if (this.disposed || this.active !== active || active.token !== token) return;
        active.abort = null;
        active.decoded = decoded;
        active.pendingPositionMs = Math.max(0, Math.min(decoded.sourceDurationSec * 1000, active.pendingPositionMs));
        this.callbacks.onDuration(Math.round(decoded.sourceDurationSec * 1000));
        if (this.playRequested) {
          this.scheduleActiveFromPosition(active.pendingPositionMs);
        } else {
          this.callbacks.onPosition(Math.round(active.pendingPositionMs), this.activeDurationMs());
        }
      })
      .catch((error: unknown) => {
        if (this.disposed || this.active !== active || active.token !== token) return;
        if ((error as { name?: string } | null)?.name === 'AbortError') return;
        active.abort = null;
        this.active = null;
        this.stopTicker();
        this.cancelNextPlan();
        const message = this.playbackErrorMessage(track, error);
        this.callbacks.onPlaybackError(entry, track, message);
      });
  }

  resume(): void {
    if (this.disposed) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    this.playRequested = true;
    void ctx.resume().catch(() => undefined);
    const active = this.active;
    if (!active) return;
    if (active.decoded && !active.scheduled) {
      this.scheduleActiveFromPosition(active.pendingPositionMs);
    } else if (active.scheduled) {
      this.startTicker();
    }
  }

  pause(): void {
    this.playRequested = false;
    const active = this.active;
    if (active) {
      const positionMs = this.currentPositionMs();
      active.pendingPositionMs = positionMs;
      this.callbacks.onPosition(Math.round(positionMs), this.activeDurationMs());
    }
    this.stopTicker();
    if (this.ctx && this.ctx.state === 'running') {
      void this.ctx.suspend().catch(() => undefined);
    }
  }

  stop(): void {
    this.playRequested = false;
    if (this.active?.scheduled) this.cancelScheduled(this.active.scheduled);
    if (this.active?.abort) this.active.abort.abort();
    this.active = null;
    this.cancelNextPlan();
    this.stopTicker();
    if (this.ctx && this.ctx.state === 'running') {
      void this.ctx.suspend().catch(() => undefined);
    }
  }

  seek(positionMs: number): void {
    const active = this.active;
    if (!active) return;
    const target = Math.max(0, positionMs);
    active.pendingPositionMs = target;
    if (!this.ctx || !active.decoded) {
      this.callbacks.onPosition(Math.round(target), this.activeDurationMs());
      return;
    }
    if (active.scheduled) {
      this.cancelScheduled(active.scheduled);
      active.scheduled = null;
    }
    if (this.nextPlan?.scheduled) {
      this.cancelScheduled(this.nextPlan.scheduled);
      this.nextPlan.scheduled = null;
    }
    if (this.playRequested) {
      this.scheduleActiveFromPosition(target);
    } else {
      this.callbacks.onPosition(Math.round(target), this.activeDurationMs());
    }
  }

  setNext(entry: QueueEntry | null, track?: Track | null): void {
    if (!entry || !track) {
      this.cancelNextPlan();
      return;
    }
    const key = nextPlanKey(entry, track);
    if (this.nextPlan && this.nextPlan.key === key && !this.nextPlan.cancelled) return;
    this.cancelNextPlan();
    if (this.disposed) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const plan: NextState = {
      entry,
      track,
      key,
      decoded: null,
      scheduled: null,
      abort: null,
      decodeStarted: false,
      cancelled: false,
      error: null
    };
    this.nextPlan = plan;

    // Repeat-one (or the same queue entry twice) shares the already-decoded active buffer.
    if (this.active && this.active.entry.uid === entry.uid && this.active.decoded) {
      plan.decoded = this.active.decoded;
      this.scheduleNextIfReady();
      return;
    }
    this.maybeStartNextDecode();
  }

  private maybeStartNextDecode(): void {
    const ctx = this.ctx;
    const active = this.active;
    const plan = this.nextPlan;
    if (!ctx || !active?.scheduled || !plan || plan.cancelled || plan.decoded || plan.decodeStarted) return;
    if (this.stopAtTrackEnd) return;
    const remainingMs = (active.scheduled.endWhen - ctx.currentTime) * 1000;
    if (remainingMs > NEXT_DECODE_LEAD_MS) return;
    plan.decodeStarted = true;
    const abort = new AbortController();
    plan.abort = abort;
    void this.decodeTrack(ctx, plan.track, abort.signal)
      .then((decoded) => {
        if (this.disposed || this.nextPlan !== plan || plan.cancelled) return;
        plan.abort = null;
        plan.decoded = decoded;
        this.scheduleNextIfReady();
      })
      .catch((error: unknown) => {
        if (this.disposed || this.nextPlan !== plan || plan.cancelled) return;
        if ((error as { name?: string } | null)?.name === 'AbortError') return;
        plan.abort = null;
        plan.error = errorMessage(error, 'Could not decode the next track.');
      });
  }

  dispose(): void {
    this.disposed = true;
    this.playRequested = false;
    if (this.active?.scheduled) this.cancelScheduled(this.active.scheduled);
    if (this.active?.abort) this.active.abort.abort();
    this.active = null;
    this.cancelNextPlan();
    this.stopTicker();
    const ctx = this.ctx;
    this.ctx = null;
    this.bus = null;
    this.master = null;
    this.chainNodes = [];
    if (ctx) void ctx.close().catch(() => undefined);
  }

  private ensureContext(): AudioContext | null {
    if (this.ctx) return this.ctx;
    try {
      const AudioCtor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtor) return null;
      let ctx: AudioContext;
      try {
        ctx = new AudioCtor({ sampleRate: SEAMLESS_TARGET_SAMPLE_RATE, latencyHint: 'playback' });
      } catch {
        ctx = new AudioCtor();
      }
      this.ctx = ctx;
      this.bus = ctx.createGain();
      this.master = ctx.createGain();
      this.master.gain.value = this.muted ? 0 : this.volume;
      this.master.connect(ctx.destination);
      this.rebuildChain();
      return ctx;
    } catch {
      this.ctx = null;
      this.bus = null;
      this.master = null;
      return null;
    }
  }

  private rebuildChain(): void {
    const ctx = this.ctx;
    const bus = this.bus;
    const master = this.master;
    if (!ctx || !bus || !master) return;
    try {
      bus.disconnect();
    } catch {
      // ignore
    }
    for (const node of this.chainNodes) {
      try {
        node.disconnect();
      } catch {
        // ignore
      }
    }
    this.chainNodes = [];
    let node: AudioNode = bus;
    for (const band of EQ_PRESETS[this.equalizerPreset] ?? []) {
      if (!band.gain) continue;
      const filter = ctx.createBiquadFilter();
      filter.type = band.type;
      filter.frequency.value = band.frequency;
      filter.gain.value = band.gain;
      if (band.q !== undefined) filter.Q.value = band.q;
      node.connect(filter);
      node = filter;
      this.chainNodes.push(filter);
    }
    if (this.normalizeVolume) {
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = -18;
      compressor.knee.value = 12;
      compressor.ratio.value = 4;
      compressor.attack.value = 0.01;
      compressor.release.value = 0.25;
      node.connect(compressor);
      node = compressor;
      this.chainNodes.push(compressor);
    }
    node.connect(master);
  }

  private async decodeTrack(ctx: AudioContext, track: Track, signal: AbortSignal): Promise<DecodedTrack> {
    const response = await fetch(`muify://audio/${encodeURIComponent(track.id)}`, { signal });
    if (!response.ok) {
      throw new Error(response.status === 404 ? 'The audio file was not found.' : `Audio fetch failed (${response.status}).`);
    }
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength === 0) throw new Error('The audio file was empty.');
    const decoded = await ctx.decodeAudioData(bytes);
    if (decoded.length <= 0 || decoded.numberOfChannels <= 0) throw new Error('The audio file contained no decodable audio.');
    const normalized = this.normalizeBuffer(ctx, decoded);
    const left = normalized.getChannelData(0);
    const right = normalized.getChannelData(1);
    const trim = findSeamlessTrimRange(left, right, normalized.sampleRate);
    if (trim.keptFrames <= 0) throw new Error('This track contains no audible audio.');
    return {
      buffer: normalized,
      offsetSec: trim.startFrame / normalized.sampleRate,
      endSec: trim.endFrame / normalized.sampleRate,
      keptDurationSec: trim.keptFrames / normalized.sampleRate,
      sourceDurationSec: decoded.duration
    };
  }

  private normalizeBuffer(ctx: AudioContext, decoded: AudioBuffer): AudioBuffer {
    if (decoded.numberOfChannels === SEAMLESS_TARGET_CHANNELS) return decoded;
    const frames = decoded.length;
    const channels: Float32Array[] = [];
    for (let channel = 0; channel < decoded.numberOfChannels; channel += 1) {
      channels.push(decoded.getChannelData(channel));
    }
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    mixToStereo(channels, frames, left, right);
    const out = ctx.createBuffer(SEAMLESS_TARGET_CHANNELS, frames, decoded.sampleRate);
    out.copyToChannel(left, 0);
    out.copyToChannel(right, 1);
    return out;
  }

  private createScheduled(
    entry: QueueEntry,
    decoded: DecodedTrack,
    positionMs: number,
    when: number
  ): ScheduledTrack | null {
    const ctx = this.ctx;
    const bus = this.bus;
    if (!ctx || !bus) return null;
    const requestedSec = Math.max(0, positionMs / 1000);
    let sourceOffset: number;
    if (requestedSec <= decoded.offsetSec) {
      sourceOffset = decoded.offsetSec;
    } else if (requestedSec >= decoded.endSec) {
      const fallbackWindow = Math.min(0.05, decoded.keptDurationSec);
      sourceOffset = Math.max(decoded.offsetSec, decoded.endSec - fallbackWindow);
    } else {
      sourceOffset = requestedSec;
    }
    const remaining = decoded.endSec - sourceOffset;
    if (remaining <= 0) return null;
    const node = ctx.createBufferSource();
    node.buffer = decoded.buffer;
    node.playbackRate.value = this.playbackRate;
    node.connect(bus);
    const scheduled: ScheduledTrack = {
      entry,
      decoded,
      node,
      when,
      endWhen: when + remaining / this.playbackRate,
      timelineStartMs: sourceOffset * 1000,
      durationMs: decoded.sourceDurationSec * 1000,
      cancelled: false
    };
    node.onended = () => this.handleNodeEnded(scheduled);
    node.start(when, sourceOffset, remaining);
    return scheduled;
  }

  private scheduleActiveFromPosition(positionMs: number): void {
    const ctx = this.ctx;
    const active = this.active;
    if (!ctx || !active?.decoded) return;
    if (active.scheduled) {
      this.cancelScheduled(active.scheduled);
      active.scheduled = null;
    }
    const when = ctx.currentTime + START_LEAD_SEC;
    const scheduled = this.createScheduled(active.entry, active.decoded, positionMs, when);
    if (!scheduled) {
      active.pendingPositionMs = active.decoded.sourceDurationSec * 1000;
      this.callbacks.onPlaybackError(active.entry, active.track, 'This track contains no playable audio.');
      return;
    }
    active.scheduled = scheduled;
    active.pendingPositionMs = scheduled.timelineStartMs;
    this.callbacks.onDuration(Math.round(scheduled.durationMs));
    this.callbacks.onStarted(active.entry);
    this.startTicker();
    this.emitPosition();
    this.maybeStartNextDecode();
    this.scheduleNextIfReady();
  }

  private scheduleNextIfReady(): void {
    const ctx = this.ctx;
    const active = this.active;
    const plan = this.nextPlan;
    if (!ctx || !active?.scheduled || !plan || plan.cancelled || plan.scheduled || !plan.decoded) return;
    if (this.stopAtTrackEnd) return;
    const when = active.scheduled.endWhen;
    const scheduled = this.createScheduled(plan.entry, plan.decoded, 0, when);
    if (!scheduled) {
      plan.error = 'The next track contains no audible audio.';
      return;
    }
    plan.scheduled = scheduled;
  }

  private handleNodeEnded(scheduled: ScheduledTrack): void {
    if (scheduled.cancelled) return;
    const active = this.active;
    if (!active || active.scheduled !== scheduled) return;
    const fromEntry = active.entry;
    const plan = this.nextPlan;
    if (plan && !plan.cancelled && plan.scheduled && plan.decoded) {
      this.nextPlan = null;
      const nextScheduled = plan.scheduled;
      active.scheduled = null;
      const promoted: ActiveState = {
        entry: plan.entry,
        track: plan.track,
        token: active.token,
        decoded: plan.decoded,
        scheduled: nextScheduled,
        pendingPositionMs: nextScheduled.timelineStartMs,
        abort: null
      };
      this.active = promoted;
      this.callbacks.onDuration(Math.round(nextScheduled.durationMs));
      this.callbacks.onStarted(promoted.entry);
      this.startTicker();
      this.callbacks.onBoundary(fromEntry, promoted.entry);
      return;
    }
    this.cancelNextPlan();
    this.active = null;
    this.stopTicker();
    this.callbacks.onEnded();
  }

  private cancelScheduled(scheduled: ScheduledTrack): void {
    scheduled.cancelled = true;
    scheduled.node.onended = null;
    try {
      scheduled.node.stop();
    } catch {
      // node may not have started yet
    }
    try {
      scheduled.node.disconnect();
    } catch {
      // ignore
    }
  }

  private cancelNextPlan(): void {
    const plan = this.nextPlan;
    if (!plan) return;
    plan.cancelled = true;
    if (plan.abort) plan.abort.abort();
    if (plan.scheduled) this.cancelScheduled(plan.scheduled);
    this.nextPlan = null;
  }

  private currentPositionMs(rate = this.playbackRate): number {
    const active = this.active;
    if (!active) return 0;
    if (!active.scheduled || !this.ctx) return active.pendingPositionMs;
    const elapsed = Math.max(0, this.ctx.currentTime - active.scheduled.when);
    const position = active.scheduled.timelineStartMs + elapsed * 1000 * rate;
    return Math.max(0, Math.min(active.scheduled.durationMs, position));
  }

  private activeDurationMs(): number {
    const active = this.active;
    if (!active) return 0;
    if (active.decoded) return Math.round(active.decoded.sourceDurationSec * 1000);
    return Math.max(0, Math.round(active.track.durationMs));
  }

  private startTicker(): void {
    if (this.tickerId !== null) return;
    this.tickerId = window.setInterval(() => this.emitPosition(), TICK_MS);
  }

  private stopTicker(): void {
    if (this.tickerId === null) return;
    window.clearInterval(this.tickerId);
    this.tickerId = null;
  }

  private emitPosition(): void {
    const active = this.active;
    if (!active) return;
    this.maybeStartNextDecode();
    this.callbacks.onPosition(Math.round(this.currentPositionMs()), this.activeDurationMs());
  }

  private playbackErrorMessage(track: Track, error: unknown): string {
    const raw = errorMessage(error, '');
    const detail = !track.path
      ? track.cloud
        ? 'This track has no audio in the cloud archive yet. Request it from the cloud archive or attach a file.'
        : 'This song is metadata-only right now. Add audio from a file, the cloud archive, or Telegram.'
      : /decode|encoding|unsupported|audible|empty/i.test(raw)
        ? 'The file may be missing, damaged or in a format this system can’t play.'
        : 'The file may have moved or become unavailable.';
    return `Couldn’t play “${track.title}”. ${detail}`;
  }
}
