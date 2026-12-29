import { describe, expect, it } from 'vitest';
import {
  SEAMLESS_PCM_MEMORY_LIMIT_BYTES,
  SEAMLESS_TARGET_SAMPLE_RATE,
  audioFormatSignature,
  estimatePcmBytes,
  estimateTrackPcmBytes,
  findSeamlessTrimRangeForChannels,
  isValidSampleRate,
  parseFlacStreamInfo,
  queueUsesUniformFormat,
  resolvePlaybackSampleRate,
  shouldDownmixToStereo,
  shouldPrefetchNext,
  shouldUseStreamingFallback
} from '../src/shared/seamless-audio';
import { makeTrack } from './helpers';

interface FlacHeaderOptions {
  sampleRate?: number;
  channels?: number;
  bitsPerSample?: number;
  totalSamples?: number;
  blockType?: number;
  blockLength?: number;
  magic?: string;
}

function writeFlacHeader(options: FlacHeaderOptions = {}): Uint8Array {
  const {
    sampleRate = 44_100,
    channels = 2,
    bitsPerSample = 16,
    totalSamples = 0,
    blockType = 0,
    blockLength = 34,
    magic = 'fLaC'
  } = options;
  const bytes = new Uint8Array(42);
  for (let i = 0; i < 4; i += 1) bytes[i] = magic.charCodeAt(i);
  bytes[4] = 0x80 | (blockType & 0x7f);
  bytes[5] = (blockLength >> 16) & 0xff;
  bytes[6] = (blockLength >> 8) & 0xff;
  bytes[7] = blockLength & 0xff;
  bytes[8] = 0x10;
  bytes[9] = 0x00;
  bytes[10] = 0x10;
  bytes[11] = 0x00;
  const bps = bitsPerSample - 1;
  bytes[18] = (sampleRate >> 12) & 0xff;
  bytes[19] = (sampleRate >> 4) & 0xff;
  bytes[20] = ((sampleRate & 0x0f) << 4) | (((channels - 1) & 0x07) << 1) | ((bps >> 4) & 0x01);
  const high = Math.floor(totalSamples / 2 ** 32) & 0x0f;
  bytes[21] = ((bps & 0x0f) << 4) | high;
  const low = totalSamples >>> 0;
  bytes[22] = (low >>> 24) & 0xff;
  bytes[23] = (low >>> 16) & 0xff;
  bytes[24] = (low >>> 8) & 0xff;
  bytes[25] = low & 0xff;
  return bytes;
}

function flacBytes(options: FlacHeaderOptions = {}, padding = 0): Uint8Array {
  const header = writeFlacHeader(options);
  if (padding <= 0) return header;
  const out = new Uint8Array(header.length + padding);
  out.set(header, 0);
  return out;
}

describe('FLAC STREAMINFO parsing', () => {
  it('reads 16-bit 44.1 kHz stereo stream info', () => {
    const info = parseFlacStreamInfo(flacBytes({ sampleRate: 44_100, channels: 2, bitsPerSample: 16, totalSamples: 1_234_567 }));
    expect(info).toEqual({
      sampleRate: 44_100,
      channels: 2,
      bitsPerSample: 16,
      totalSamples: 1_234_567
    });
  });

  it('reads 24-bit 44.1 kHz stereo stream info', () => {
    expect(parseFlacStreamInfo(flacBytes({ sampleRate: 44_100, channels: 2, bitsPerSample: 24 }))).toMatchObject({
      sampleRate: 44_100,
      channels: 2,
      bitsPerSample: 24
    });
  });

  it('reads 24-bit 96 kHz stereo stream info with a 36-bit sample count', () => {
    const totalSamples = 2 ** 32 + 123_456;
    expect(
      parseFlacStreamInfo(
        flacBytes({ sampleRate: 96_000, channels: 2, bitsPerSample: 24, totalSamples })
      )
    ).toEqual({
      sampleRate: 96_000,
      channels: 2,
      bitsPerSample: 24,
      totalSamples
    });
  });

  it('reads mono and multichannel stream info', () => {
    expect(parseFlacStreamInfo(flacBytes({ sampleRate: 48_000, channels: 1, bitsPerSample: 16 }))).toMatchObject({
      channels: 1
    });
    expect(parseFlacStreamInfo(flacBytes({ sampleRate: 48_000, channels: 6, bitsPerSample: 24 }))).toMatchObject({
      channels: 6,
      bitsPerSample: 24
    });
  });

  it('returns null for non-FLAC, malformed, truncated or non-STREAMINFO headers', () => {
    expect(parseFlacStreamInfo(new Uint8Array())).toBeNull();
    expect(parseFlacStreamInfo(new TextEncoder().encode('ID3\u0004not a flac'))).toBeNull();
    expect(parseFlacStreamInfo(new Uint8Array(41))).toBeNull();
    expect(parseFlacStreamInfo(flacBytes({ magic: 'fLaX' }))).toBeNull();
    expect(parseFlacStreamInfo(flacBytes({ blockType: 1 }))).toBeNull();
    expect(parseFlacStreamInfo(flacBytes({ blockLength: 33 }))).toBeNull();
    expect(parseFlacStreamInfo(flacBytes({ sampleRate: 0 }))).toBeNull();
    expect(parseFlacStreamInfo(flacBytes({ sampleRate: 700_000 }))).toBeNull();
  });
});

describe('sample rate selection', () => {
  it('prefers the FLAC STREAMINFO rate over track metadata', () => {
    const info = { sampleRate: 96_000, channels: 2, bitsPerSample: 24, totalSamples: 0 };
    expect(resolvePlaybackSampleRate(info, 44_100)).toBe(96_000);
  });

  it('falls back to track metadata when FLAC info is absent or malformed', () => {
    expect(resolvePlaybackSampleRate(null, 44_100)).toBe(44_100);
    expect(resolvePlaybackSampleRate(undefined, 48_000)).toBe(48_000);
  });

  it('returns null when neither source provides a usable rate', () => {
    expect(resolvePlaybackSampleRate(null, null)).toBeNull();
    expect(resolvePlaybackSampleRate(null, undefined)).toBeNull();
    expect(resolvePlaybackSampleRate(null, 0)).toBeNull();
    expect(resolvePlaybackSampleRate(null, Number.NaN)).toBeNull();
    expect(resolvePlaybackSampleRate(null, 44_100.5)).toBeNull();
    expect(isValidSampleRate(44_100)).toBe(true);
    expect(isValidSampleRate('44100')).toBe(false);
  });
});

describe('PCM memory estimation and guards', () => {
  it('estimates float32 PCM as duration × sampleRate × channels × 4 bytes', () => {
    expect(estimatePcmBytes(60_000, 44_100, 2)).toBe(60 * 44_100 * 2 * 4);
    expect(estimatePcmBytes(60_000, 96_000, 2)).toBe(60 * 96_000 * 2 * 4);
    expect(estimatePcmBytes(0, 44_100, 2)).toBe(0);
    expect(estimatePcmBytes(60_000, 0, 2)).toBe(0);
    expect(estimatePcmBytes(60_000, 44_100, 0)).toBe(0);
  });

  it('estimates a track using its metadata rate and default rate fallback', () => {
    const flac = makeTrack({ title: 'Long FLAC', format: 'FLAC', sampleRate: 96_000, durationMs: 600_000 });
    expect(estimateTrackPcmBytes(flac)).toBe(600 * 96_000 * 2 * 4);
    const unknown = makeTrack({ title: 'Unknown', sampleRate: null, durationMs: 60_000 });
    expect(estimateTrackPcmBytes(unknown)).toBe(60 * SEAMLESS_TARGET_SAMPLE_RATE * 2 * 4);
  });

  it('uses a 512 MB default memory threshold', () => {
    expect(SEAMLESS_PCM_MEMORY_LIMIT_BYTES).toBe(512 * 1024 * 1024);
  });

  it('routes a single track over the memory limit to the streaming fallback', () => {
    expect(shouldUseStreamingFallback(SEAMLESS_PCM_MEMORY_LIMIT_BYTES, SEAMLESS_PCM_MEMORY_LIMIT_BYTES)).toBe(false);
    expect(shouldUseStreamingFallback(SEAMLESS_PCM_MEMORY_LIMIT_BYTES + 1, SEAMLESS_PCM_MEMORY_LIMIT_BYTES)).toBe(true);
    expect(shouldUseStreamingFallback(1000, 1000)).toBe(false);
    expect(shouldUseStreamingFallback(1001, 1000)).toBe(true);
  });

  it('skips early next-track decoding when active plus next PCM would exceed the limit', () => {
    expect(shouldPrefetchNext(200, 300, 500)).toBe(true);
    expect(shouldPrefetchNext(200, 300, 499)).toBe(false);
    expect(shouldPrefetchNext(300_000_000, 300_000_000, SEAMLESS_PCM_MEMORY_LIMIT_BYTES)).toBe(false);
    expect(shouldPrefetchNext(100_000_000, 200_000_000, SEAMLESS_PCM_MEMORY_LIMIT_BYTES)).toBe(true);
  });
});

describe('channel handling', () => {
  it('keeps mono and stereo untouched', () => {
    expect(shouldDownmixToStereo(1, 2)).toBe(false);
    expect(shouldDownmixToStereo(2, 2)).toBe(false);
    expect(shouldDownmixToStereo(2, 1)).toBe(false);
  });

  it('folds down surround sources only when the output cannot expose all channels', () => {
    expect(shouldDownmixToStereo(6, 2)).toBe(true);
    expect(shouldDownmixToStereo(6, null)).toBe(true);
    expect(shouldDownmixToStereo(6, Number.NaN)).toBe(true);
    expect(shouldDownmixToStereo(6, 6)).toBe(false);
    expect(shouldDownmixToStereo(6, 8)).toBe(false);
  });
});

function cloudLink(contentType: string | null) {
  return {
    trackId: 'tr-1',
    artistId: null,
    albumId: null,
    streamPath: '/v1/tracks/tr-1/audio',
    audioAvailable: true,
    audioStatus: 'available',
    sha256: null,
    sizeBytes: 0,
    downloadedAt: null,
    contentType,
    provider: null,
    license: null,
    sourceUrl: null,
    updatedAt: 1
  };
}

describe('audio queue format policy', () => {
  it('builds canonical format signatures from extension, MIME or format plus sample rate', () => {
    const local = makeTrack({ id: 't-local', title: 'Local', path: '/music/Song.FLAC', format: 'FLAC', sampleRate: 44_100 });
    expect(audioFormatSignature(local)).toBe('flac|44100');

    const cloud = makeTrack({
      id: 't-cloud',
      title: 'Cloud',
      path: '',
      format: 'Cloud',
      sampleRate: 96_000,
      source: 'cloud',
      cloud: cloudLink('audio/flac')
    });
    expect(audioFormatSignature(cloud)).toBe('flac|96000');

    const unknown = makeTrack({
      id: 't-unknown',
      title: 'Unknown',
      path: '',
      format: 'Cloud',
      sampleRate: null,
      source: 'cloud',
      cloud: cloudLink(null)
    });
    expect(audioFormatSignature(unknown)).toBe('unknown|unknown');

    const noRate = makeTrack({ id: 't-mp3', title: 'MP3', path: '/music/song.mp3', format: 'MP3', sampleRate: null });
    expect(audioFormatSignature(noRate)).toBe('mp3|unknown');

    const m4a = makeTrack({ id: 't-m4a', title: 'M4A', path: '', format: 'Cloud', sampleRate: 48_000, source: 'cloud', cloud: cloudLink('audio/mp4') });
    expect(audioFormatSignature(m4a)).toBe('m4a|48000');
  });

  it('uses uniform-format queues for lossless and mixed-format queues for medley mode', () => {
    const flac44 = makeTrack({ id: 't-f44', title: 'FLAC 44', path: '/music/a.flac', format: 'FLAC', sampleRate: 44_100 });
    const cloudFlac44 = makeTrack({
      id: 't-cf44',
      title: 'Cloud FLAC 44',
      path: '',
      format: 'Cloud',
      sampleRate: 44_100,
      source: 'cloud',
      cloud: cloudLink('audio/flac')
    });
    const flac96 = makeTrack({ id: 't-f96', title: 'FLAC 96', path: '/music/b.flac', format: 'FLAC', sampleRate: 96_000 });
    const mp3 = makeTrack({ id: 't-mp3', title: 'MP3', path: '/music/c.mp3', format: 'MP3', sampleRate: 44_100 });

    expect(queueUsesUniformFormat([])).toBe(true);
    expect(queueUsesUniformFormat([flac44])).toBe(true);
    expect(queueUsesUniformFormat([flac44, cloudFlac44])).toBe(true);
    expect(queueUsesUniformFormat([flac44, flac96])).toBe(false);
    expect(queueUsesUniformFormat([flac44, mp3])).toBe(false);
  });
});
