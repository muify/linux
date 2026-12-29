/** Minimal fake Web Audio + HTMLAudioElement implementations for renderer engine tests. */

export class FakeAudioParam {
  value: number;
  events: Array<{ value: number; time: number }> = [];

  constructor(value = 0) {
    this.value = value;
  }

  setValueAtTime(value: number, time: number): FakeAudioParam {
    this.value = value;
    this.events.push({ value, time });
    return this;
  }
}

export class FakeAudioNode {
  connections: FakeAudioNode[] = [];
  connectCalls = 0;
  disconnectCalls = 0;

  connect<T extends FakeAudioNode>(dest: T): T {
    this.connections.push(dest);
    this.connectCalls += 1;
    return dest;
  }

  disconnect(): void {
    this.connections = [];
    this.disconnectCalls += 1;
  }
}

export class FakeGainNode extends FakeAudioNode {
  kind = 'gain';
  gain = new FakeAudioParam(1);
}

export class FakeBiquadFilterNode extends FakeAudioNode {
  kind = 'biquad';
  type: BiquadFilterType = 'lowpass';
  frequency = new FakeAudioParam(350);
  Q = new FakeAudioParam(1);
  gain = new FakeAudioParam(0);
}

export class FakeDynamicsCompressorNode extends FakeAudioNode {
  kind = 'compressor';
  threshold = new FakeAudioParam(-24);
  knee = new FakeAudioParam(30);
  ratio = new FakeAudioParam(12);
  attack = new FakeAudioParam(0.003);
  release = new FakeAudioParam(0.25);
}

export class FakeAudioDestinationNode extends FakeAudioNode {
  channelCount = 2;
  maxChannelCount = 2;
}

export class FakeAudioBuffer {
  readonly duration: number;
  private readonly channels: Float32Array[];

  constructor(
    readonly numberOfChannels: number,
    readonly length: number,
    readonly sampleRate: number
  ) {
    this.duration = length / sampleRate;
    this.channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }

  getChannelData(channel: number): Float32Array {
    return this.channels[channel]!;
  }

  copyToChannel(source: ArrayLike<number>, channelNumber: number, bufferOffset = 0): void {
    this.channels[channelNumber]!.set(source, bufferOffset);
  }
}

export class FakeAudioBufferSourceNode extends FakeAudioNode {
  kind = 'buffer-source';
  buffer: FakeAudioBuffer | null = null;
  playbackRate = new FakeAudioParam(1);
  onended: (() => void) | null = null;
  startCalls: Array<{ when: number; offset: number; duration?: number }> = [];
  stopCalls = 0;

  start(when = 0, offset = 0, duration?: number): void {
    this.startCalls.push(duration === undefined ? { when, offset } : { when, offset, duration });
  }

  stop(): void {
    this.stopCalls += 1;
  }

  emitEnded(): void {
    this.onended?.();
  }
}

export class FakeMediaElementSourceNode extends FakeAudioNode {
  kind = 'media-source';

  constructor(readonly audio: FakeAudioElement) {
    super();
  }
}

export class FakeAudioElement {
  playCalls = 0;
  pauseCalls = 0;
  loadCalls = 0;
  preload = '';
  crossOrigin: string | null = null;
  playbackRate = 1;
  currentTime = 0;
  duration = NaN;
  readyState = 0;
  paused = true;
  ended = false;
  error: { message?: string; code?: number } | null = null;
  autoMetadata: { duration: number; readyState: number } | null = null;
  playHandler: ((audio: FakeAudioElement) => Promise<void> | void) | null = null;

  private srcValue = '';
  private listeners = new Map<string, Set<EventListener>>();

  get src(): string {
    return this.srcValue;
  }

  set src(value: string) {
    this.srcValue = value;
    if (value) {
      this.readyState = 0;
      this.duration = NaN;
      this.currentTime = 0;
      this.ended = false;
      this.paused = true;
      this.error = null;
      if (this.autoMetadata) {
        this.duration = this.autoMetadata.duration;
        this.readyState = this.autoMetadata.readyState;
      }
    }
  }

  addEventListener(type: string, listener: EventListener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  listenerCount(): number {
    let count = 0;
    for (const set of this.listeners.values()) count += set.size;
    return count;
  }

  play(): Promise<void> {
    this.playCalls += 1;
    if (this.ended) this.ended = false;
    if (this.playHandler) {
      const result = this.playHandler(this);
      if (result && typeof (result as Promise<void>).then === 'function') {
        return result as Promise<void>;
      }
      this.paused = false;
      return Promise.resolve();
    }
    this.paused = false;
    return Promise.resolve();
  }

  pause(): void {
    this.pauseCalls += 1;
    this.paused = true;
  }

  load(): void {
    this.loadCalls += 1;
  }

  removeAttribute(name: string): void {
    if (name === 'src') {
      this.srcValue = '';
      this.readyState = 0;
      this.duration = NaN;
      this.currentTime = 0;
      this.ended = false;
      this.error = null;
    }
  }

  emit(type: string, event?: unknown): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const listener of [...set]) {
      listener((event ?? { type }) as Event);
    }
  }

  emitLoadedMetadata(durationSec: number): void {
    this.duration = durationSec;
    this.readyState = 1;
    this.emit('loadedmetadata');
  }

  emitTimeUpdate(currentTimeSec: number): void {
    this.currentTime = currentTimeSec;
    this.emit('timeupdate');
  }

  emitEnded(): void {
    this.ended = true;
    this.paused = true;
    this.emit('ended');
  }
}

export class FakeAudioContext {
  state: 'suspended' | 'running' | 'closed' = 'suspended';
  currentTime = 0;
  sampleRate = 48_000;
  destination = new FakeAudioDestinationNode();
  gains: FakeGainNode[] = [];
  biquads: FakeBiquadFilterNode[] = [];
  compressors: FakeDynamicsCompressorNode[] = [];
  sources: FakeMediaElementSourceNode[] = [];
  bufferSources: FakeAudioBufferSourceNode[] = [];
  buffers: FakeAudioBuffer[] = [];
  decodeCalls: ArrayBuffer[] = [];
  decodeHandler: ((bytes: ArrayBuffer, ctx: FakeAudioContext) => FakeAudioBuffer | Promise<FakeAudioBuffer>) | null = null;
  resumeCalls = 0;
  suspendCalls = 0;
  closeCalls = 0;

  createGain(): FakeGainNode {
    const node = new FakeGainNode();
    this.gains.push(node);
    return node;
  }

  createBiquadFilter(): FakeBiquadFilterNode {
    const node = new FakeBiquadFilterNode();
    this.biquads.push(node);
    return node;
  }

  createDynamicsCompressor(): FakeDynamicsCompressorNode {
    const node = new FakeDynamicsCompressorNode();
    this.compressors.push(node);
    return node;
  }

  createMediaElementSource(audio: FakeAudioElement): FakeMediaElementSourceNode {
    const node = new FakeMediaElementSourceNode(audio);
    this.sources.push(node);
    return node;
  }

  createBufferSource(): FakeAudioBufferSourceNode {
    const node = new FakeAudioBufferSourceNode();
    this.bufferSources.push(node);
    return node;
  }

  createBuffer(numberOfChannels: number, length: number, sampleRate: number): FakeAudioBuffer {
    const buffer = new FakeAudioBuffer(numberOfChannels, length, sampleRate);
    this.buffers.push(buffer);
    return buffer;
  }

  decodeAudioData(bytes: ArrayBuffer): Promise<FakeAudioBuffer> {
    this.decodeCalls.push(bytes);
    if (!this.decodeHandler) return Promise.reject(new Error('No decode handler configured'));
    return Promise.resolve().then(() => this.decodeHandler!(bytes, this));
  }

  resume(): Promise<void> {
    this.resumeCalls += 1;
    if (this.state !== 'closed') this.state = 'running';
    return Promise.resolve();
  }

  suspend(): Promise<void> {
    this.suspendCalls += 1;
    if (this.state === 'running') this.state = 'suspended';
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.closeCalls += 1;
    this.state = 'closed';
    return Promise.resolve();
  }
}
