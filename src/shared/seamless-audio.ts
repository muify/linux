/** Pure PCM helpers mirroring the Android seamless playback pipeline. */

export const SEAMLESS_TARGET_SAMPLE_RATE = 48_000;
export const SEAMLESS_TARGET_CHANNELS = 2;
export const SEAMLESS_MAX_INPUT_CHANNELS = 16;
export const SEAMLESS_EXPLICIT_LAYOUT_MAX_CHANNELS = 8;

/** ~-45 dBFS in signed 16-bit PCM: conservative so quiet musical edges are kept. */
export const SEAMLESS_THRESHOLD_LEVEL = 184;

/** No leading pre-roll: even 25 ms would insert a gap between adjacent medley tracks. */
export const SEAMLESS_KEEP_LEADING_MS = 0;
export const SEAMLESS_KEEP_TRAILING_MS = 35;
export const SEAMLESS_MIN_TRAILING_TRIM_MS = 120;

const OUTPUT_LEFT = 0;
const OUTPUT_RIGHT = 1;
const CENTER_GAIN = 0.70710677;
const SURROUND_GAIN = 0.70710677;
const LFE_GAIN = 0.5;
const SPLIT_GAIN = 0.5;
const FRONT_GAIN = 1;

/**
 * Stereo fold-down coefficients in `[inputChannel * 2 + outputChannel]` layout.
 * Channel orders follow the common WAVE/FLAC/FFmpeg layout used by the Android client.
 */
export function stereoDownmixCoefficients(channelCount: number): Float32Array {
  if (!Number.isInteger(channelCount) || channelCount < 1 || channelCount > SEAMLESS_MAX_INPUT_CHANNELS) {
    throw new RangeError(`Unsupported input channel count: ${channelCount}`);
  }
  const coefficients = new Float32Array(channelCount * SEAMLESS_TARGET_CHANNELS);
  const feed = (input: number, left: number, right: number): void => {
    coefficients[input * 2 + OUTPUT_LEFT] = left;
    coefficients[input * 2 + OUTPUT_RIGHT] = right;
  };
  switch (channelCount) {
    case 1:
      feed(0, FRONT_GAIN, FRONT_GAIN);
      break;
    case 2:
      feed(0, FRONT_GAIN, 0);
      feed(1, 0, FRONT_GAIN);
      break;
    case 3:
      feed(0, FRONT_GAIN, 0);
      feed(1, 0, FRONT_GAIN);
      feed(2, CENTER_GAIN, CENTER_GAIN);
      break;
    case 4:
      feed(0, FRONT_GAIN, 0);
      feed(1, 0, FRONT_GAIN);
      feed(2, SURROUND_GAIN, 0);
      feed(3, 0, SURROUND_GAIN);
      break;
    case 5:
      feed(0, FRONT_GAIN, 0);
      feed(1, 0, FRONT_GAIN);
      feed(2, CENTER_GAIN, CENTER_GAIN);
      feed(3, SURROUND_GAIN, 0);
      feed(4, 0, SURROUND_GAIN);
      break;
    case 6:
      feed(0, FRONT_GAIN, 0);
      feed(1, 0, FRONT_GAIN);
      feed(2, CENTER_GAIN, CENTER_GAIN);
      feed(3, LFE_GAIN, LFE_GAIN);
      feed(4, SURROUND_GAIN, 0);
      feed(5, 0, SURROUND_GAIN);
      break;
    case 7:
      feed(0, FRONT_GAIN, 0);
      feed(1, 0, FRONT_GAIN);
      feed(2, CENTER_GAIN, CENTER_GAIN);
      feed(3, LFE_GAIN, LFE_GAIN);
      feed(4, SPLIT_GAIN, SPLIT_GAIN);
      feed(5, SURROUND_GAIN, 0);
      feed(6, 0, SURROUND_GAIN);
      break;
    case 8:
      feed(0, FRONT_GAIN, 0);
      feed(1, 0, FRONT_GAIN);
      feed(2, CENTER_GAIN, CENTER_GAIN);
      feed(3, LFE_GAIN, LFE_GAIN);
      feed(4, SURROUND_GAIN, 0);
      feed(5, 0, SURROUND_GAIN);
      feed(6, SURROUND_GAIN, 0);
      feed(7, 0, SURROUND_GAIN);
      break;
    default:
      feed(0, FRONT_GAIN, 0);
      feed(1, 0, FRONT_GAIN);
      for (let input = 2; input < channelCount; input += 1) {
        const gain = input === 3 ? LFE_GAIN : SPLIT_GAIN;
        feed(input, gain, gain);
      }
      break;
  }
  return coefficients;
}

export interface SeamlessPcmChannels {
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
}

/** Fold any 1..16 channel PCM layout into stereo with the Android downmix matrices. */
export function mixToStereo(
  channels: readonly Float32Array[],
  frameCount: number,
  outLeft: Float32Array,
  outRight: Float32Array
): void {
  const count = channels.length;
  if (count === 0) throw new RangeError('At least one channel is required');
  const coefficients = stereoDownmixCoefficients(count);
  for (let frame = 0; frame < frameCount; frame += 1) {
    let left = 0;
    let right = 0;
    for (let channel = 0; channel < count; channel += 1) {
      const sample = channels[channel][frame] ?? 0;
      left += sample * coefficients[channel * 2 + OUTPUT_LEFT];
      right += sample * coefficients[channel * 2 + OUTPUT_RIGHT];
    }
    outLeft[frame] = left > 1 ? 1 : left < -1 ? -1 : left;
    outRight[frame] = right > 1 ? 1 : right < -1 ? -1 : right;
  }
}

export interface SeamlessTrimOptions {
  thresholdLevel?: number;
  keepLeadingMs?: number;
  keepTrailingMs?: number;
  minTrailingTrimMs?: number;
}

export interface SeamlessTrimRange {
  /** First kept frame in the source buffer. */
  startFrame: number;
  /** Exclusive last kept frame in the source buffer. */
  endFrame: number;
  keptFrames: number;
  skippedLeadingFrames: number;
  skippedTrailingFrames: number;
  started: boolean;
}

function int16Sample(sample: number): number {
  const scaled = Math.round(sample * 32768);
  return scaled > 32767 ? 32767 : scaled < -32768 ? -32768 : scaled;
}

function isAudible(left: number, right: number, thresholdLevel: number): boolean {
  return Math.abs(int16Sample(left)) > thresholdLevel || Math.abs(int16Sample(right)) > thresholdLevel;
}

function msToFrames(ms: number, sampleRate: number): number {
  return Math.max(0, Math.floor((ms * sampleRate) / 1000));
}

/**
 * Trim only near-silent leading/trailing edges of a normalized stereo buffer.
 * Leading frames below the threshold are dropped with no pre-roll; internal pauses
 * are untouched; trailing silence at or above the minimum is shortened to the tail.
 */
export function findSeamlessTrimRange(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  options: SeamlessTrimOptions = {}
): SeamlessTrimRange {
  const frames = Math.min(left.length, right.length);
  const thresholdLevel = Math.max(0, Math.min(32767, Math.round(options.thresholdLevel ?? SEAMLESS_THRESHOLD_LEVEL)));
  const keepLeadingFrames = msToFrames(Math.max(0, options.keepLeadingMs ?? SEAMLESS_KEEP_LEADING_MS), sampleRate);
  const keepTrailingFrames = msToFrames(Math.max(0, options.keepTrailingMs ?? SEAMLESS_KEEP_TRAILING_MS), sampleRate);
  const minTrailingFrames = msToFrames(Math.max(0, options.minTrailingTrimMs ?? SEAMLESS_MIN_TRAILING_TRIM_MS), sampleRate);

  let firstAudible = -1;
  for (let frame = 0; frame < frames; frame += 1) {
    if (isAudible(left[frame], right[frame], thresholdLevel)) {
      firstAudible = frame;
      break;
    }
  }
  if (firstAudible < 0) {
    return {
      startFrame: frames,
      endFrame: frames,
      keptFrames: 0,
      skippedLeadingFrames: frames,
      skippedTrailingFrames: 0,
      started: false
    };
  }
  let lastAudible = firstAudible;
  for (let frame = frames - 1; frame >= firstAudible; frame -= 1) {
    if (isAudible(left[frame], right[frame], thresholdLevel)) {
      lastAudible = frame;
      break;
    }
  }
  const startFrame = Math.max(0, firstAudible - keepLeadingFrames);
  const trailingSilentFrames = frames - 1 - lastAudible;
  let endFrame = frames;
  if (trailingSilentFrames >= minTrailingFrames) {
    endFrame = lastAudible + 1 + Math.min(trailingSilentFrames, keepTrailingFrames);
  }
  return {
    startFrame,
    endFrame,
    keptFrames: Math.max(0, endFrame - startFrame),
    skippedLeadingFrames: startFrame,
    skippedTrailingFrames: frames - endFrame,
    started: true
  };
}
