import { describe, expect, it } from 'vitest';
import {
  SEAMLESS_KEEP_TRAILING_MS,
  SEAMLESS_MAX_INPUT_CHANNELS,
  SEAMLESS_TARGET_CHANNELS,
  SEAMLESS_TARGET_SAMPLE_RATE,
  SEAMLESS_THRESHOLD_LEVEL,
  findSeamlessTrimRange,
  findSeamlessTrimRangeForChannels,
  mixToStereo,
  stereoDownmixCoefficients
} from '../src/shared/seamless-audio';

const CENTER = 0.70710677;
const AMP = (value: number) => value / 32768;

function stereo(segments: Array<[frames: number, amplitude: number]>, sampleRate = 1000) {
  const total = segments.reduce((sum, [frames]) => sum + frames, 0);
  const left = new Float32Array(total);
  const right = new Float32Array(total);
  let index = 0;
  for (const [frames, amplitude] of segments) {
    for (let i = 0; i < frames; i += 1) {
      const value = index % 2 === 0 ? amplitude : -amplitude;
      left[index] = AMP(value);
      right[index] = AMP(value);
      index += 1;
    }
  }
  return { left, right, sampleRate };
}

describe('seamless audio format', () => {
  it('targets 48 kHz stereo like the Android playback pipeline', () => {
    expect(SEAMLESS_TARGET_SAMPLE_RATE).toBe(48_000);
    expect(SEAMLESS_TARGET_CHANNELS).toBe(2);
    expect(SEAMLESS_THRESHOLD_LEVEL).toBe(184);
    expect(SEAMLESS_KEEP_TRAILING_MS).toBe(35);
  });

  it('uses stereo downmix matrices for every supported channel layout', () => {
    expect(Array.from(stereoDownmixCoefficients(1))).toEqual([1, 1]);
    expect(Array.from(stereoDownmixCoefficients(2))).toEqual([1, 0, 0, 1]);
    const fiveOne = stereoDownmixCoefficients(6);
    expect(fiveOne.length).toBe(12);
    expect(fiveOne[0]).toBe(1);
    expect(fiveOne[1]).toBe(0);
    expect(fiveOne[4]).toBeCloseTo(CENTER, 5);
    expect(fiveOne[5]).toBeCloseTo(CENTER, 5);
    expect(fiveOne[6]).toBe(0.5);
    expect(fiveOne[7]).toBe(0.5);
    expect(fiveOne[8]).toBeCloseTo(CENTER, 5);
    expect(fiveOne[9]).toBe(0);
    expect(() => stereoDownmixCoefficients(0)).toThrow();
    expect(() => stereoDownmixCoefficients(SEAMLESS_MAX_INPUT_CHANNELS + 1)).toThrow();
  });

  it('downmixes mono, stereo and surround inputs into stereo PCM', () => {
    const mono = [new Float32Array([0.25, -0.5])];
    const outL = new Float32Array(2);
    const outR = new Float32Array(2);
    mixToStereo(mono, 2, outL, outR);
    expect(Array.from(outL)).toEqual([0.25, -0.5]);
    expect(Array.from(outR)).toEqual([0.25, -0.5]);

    const surround = Array.from({ length: 6 }, () => new Float32Array([0]));
    surround[0][0] = 0.25;
    surround[4][0] = 0.25;
    mixToStereo(surround, 1, outL, outR);
    expect(outL[0]).toBeCloseTo(0.25 * (1 + CENTER), 5);
    expect(outR[0]).toBe(0);
  });
});

describe('edge silence trimming', () => {
  it('trims leading near-silence completely with no pre-roll', () => {
    const { left, right, sampleRate } = stereo([
      [100, 0],
      [50, 1000]
    ]);
    const trim = findSeamlessTrimRange(left, right, sampleRate);
    expect(trim).toMatchObject({
      startFrame: 100,
      endFrame: 150,
      keptFrames: 50,
      skippedLeadingFrames: 100,
      skippedTrailingFrames: 0,
      started: true
    });
  });

  it('trims trailing silence down to a 35 ms tail', () => {
    const { left, right, sampleRate } = stereo([
      [50, 1000],
      [300, 0]
    ]);
    const trim = findSeamlessTrimRange(left, right, sampleRate);
    expect(trim).toMatchObject({
      startFrame: 0,
      endFrame: 50 + 35,
      keptFrames: 85,
      skippedTrailingFrames: 265
    });
  });

  it('keeps short trailing silence below the minimum trim length', () => {
    const { left, right, sampleRate } = stereo([
      [50, 1000],
      [60, 0]
    ]);
    expect(findSeamlessTrimRange(left, right, sampleRate)).toMatchObject({
      startFrame: 0,
      endFrame: 110,
      keptFrames: 110,
      skippedTrailingFrames: 0
    });
  });

  it('preserves internal pauses while trimming both edges', () => {
    const { left, right, sampleRate } = stereo([
      [40, 1000],
      [250, 0],
      [40, 1000],
      [200, 0]
    ]);
    const trim = findSeamlessTrimRange(left, right, sampleRate);
    expect(trim).toMatchObject({ startFrame: 0, endFrame: 365, keptFrames: 365, skippedTrailingFrames: 165 });
  });

  it('treats frames at the threshold as silent and one step above as audible', () => {
    const equal = stereo([
      [80, 412],
      [20, 1000]
    ]);
    expect(findSeamlessTrimRange(equal.left, equal.right, equal.sampleRate, { thresholdLevel: 412 })).toMatchObject({
      startFrame: 80,
      keptFrames: 20
    });
    const above = stereo([
      [80, 413],
      [20, 1000]
    ]);
    expect(findSeamlessTrimRange(above.left, above.right, above.sampleRate, { thresholdLevel: 412 })).toMatchObject({
      startFrame: 0,
      keptFrames: 100
    });
  });

  it('keeps a frame when either channel is audible', () => {
    const left = new Float32Array(120);
    const right = new Float32Array(120);
    for (let i = 0; i < 100; i += 1) right[i] = AMP(1000);
    expect(findSeamlessTrimRange(left, right, 1000)).toMatchObject({
      startFrame: 0,
      endFrame: 120,
      keptFrames: 120
    });
  });

  it('reports all-silent and empty streams as having no playable frames', () => {
    const silent = stereo([[500, 0]]);
    expect(findSeamlessTrimRange(silent.left, silent.right, 1000)).toMatchObject({
      keptFrames: 0,
      skippedLeadingFrames: 500,
      started: false
    });
    expect(findSeamlessTrimRange(new Float32Array(0), new Float32Array(0), 48000)).toMatchObject({
      keptFrames: 0,
      started: false
    });
  });

  it('uses frame-accurate 35 ms tail and 120 ms threshold at 48 kHz', () => {
    const sampleRate = 48000;
    const audibleFrames = 4800;
    const trailingFrames = 9600; // 200 ms >= 120 ms minimum
    const total = audibleFrames + trailingFrames;
    const left = new Float32Array(total);
    const right = new Float32Array(total);
    for (let i = 0; i < audibleFrames; i += 1) {
      left[i] = AMP(1000);
      right[i] = AMP(-1000);
    }
    const trim = findSeamlessTrimRange(left, right, sampleRate);
    expect(trim.keptFrames).toBe(audibleFrames + Math.floor((35 * sampleRate) / 1000));
    expect(trim.skippedTrailingFrames).toBe(trailingFrames - Math.floor((35 * sampleRate) / 1000));
  });
});


describe('multi-channel edge trimming', () => {
  it('keeps frames audible on any channel so surround-only content is never trimmed', () => {
    const frames = 500;
    const channels = Array.from({ length: 6 }, () => new Float32Array(frames));
    const source = new Float32Array(frames);
    for (let i = 100; i < 300; i += 1) source[i] = 0.5;
    channels[4] = source;
    const trim = findSeamlessTrimRangeForChannels(channels, 1000);
    expect(trim).toMatchObject({ startFrame: 100, endFrame: 335, keptFrames: 235, started: true });
  });

  it('returns an empty range for no channels', () => {
    expect(findSeamlessTrimRangeForChannels([], 48_000)).toMatchObject({ keptFrames: 0, started: false });
  });
});
