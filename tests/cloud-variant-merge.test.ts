import { describe, expect, it } from 'vitest';
import { mergeCloudArchive } from '../src/shared/cloud-merge';
import { makeLibrary, makePlaylists, makeTrack, trackIdFor } from './helpers';

const now = 1_800_000_000_000;

function cloudTrack(overrides: Record<string, unknown> = {}) {
  return {
    _id: 'tr-cloudvariant001',
    artistId: 'ar-1111111111111111',
    albumId: 'al-2222222222222222',
    albumTitle: 'Makena',
    title: 'Big Thing',
    artists: ['No Clear Mind'],
    durationMs: 330000,
    trackNumber: 3,
    discNumber: 1,
    isrc: null,
    explicit: false,
    audio: {
      status: 'available',
      provider: 'netease',
      sha256: 'b'.repeat(64),
      sizeBytes: 1234567,
      downloadedAt: 1_700_000_000_123,
      contentType: 'audio/flac',
      bitrateKbps: 900,
      available: true,
      streamUrl: '/v1/tracks/tr-cloudvariant001/audio'
    },
    updatedAt: 1_700_000_000_000,
    ...overrides
  };
}

const artists = [{ _id: 'ar-1111111111111111', name: 'No Clear Mind' }];
const albums = [{ _id: 'al-2222222222222222', artistId: 'ar-1111111111111111', title: 'Makena', year: 2016 }];

function localBigThing(extra: Record<string, unknown> = {}) {
  return makeTrack({
    id: trackIdFor(7),
    title: 'Big Thing',
    artist: 'No Clear Mind',
    album: 'Makena',
    albumArtist: 'No Clear Mind',
    durationMs: 330000,
    isrc: null,
    ...extra
  });
}

describe('mergeCloudArchive naming-variant matching', () => {
  it('links a remastered deluxe-edition cloud track to the local track', () => {
    const library = makeLibrary([localBigThing()]);
    const result = mergeCloudArchive(library, makePlaylists(), {
      artists,
      albums,
      tracks: [
        cloudTrack({
          _id: 'tr-remaster000001',
          title: 'Big Thing (2024 Remaster)',
          albumTitle: 'Makena (Deluxe Edition)',
          durationMs: 331000,
          audio: {
            status: 'available',
            available: true,
            streamUrl: '/v1/tracks/tr-remaster000001/audio',
            sha256: 'c'.repeat(64),
            sizeBytes: 1234,
            contentType: 'audio/flac'
          }
        })
      ],
      now
    });
    expect(Object.keys(result.library.tracks)).toEqual([trackIdFor(7)]);
    const track = result.library.tracks[trackIdFor(7)];
    expect(track.cloud?.trackId).toBe('tr-remaster000001');
    expect(track.cloud?.audioAvailable).toBe(true);
    expect(track.title).toBe('Big Thing (2024 Remaster)');
    expect(result.summary).toMatchObject({ tracksAdded: 0, tracksMatched: 1 });
  });

  it('matches artist spelling variants and featured credits', () => {
    const library = makeLibrary([
      localBigThing({ artist: 'The No Clear Mind', title: 'Big Thing (feat. Guest)' })
    ]);
    const result = mergeCloudArchive(library, makePlaylists(), {
      artists,
      albums,
      tracks: [
        cloudTrack({ title: 'Big Thing', artists: ['No Clear Mind (band)'], albumTitle: 'Makena' })
      ],
      now
    });
    expect(Object.keys(result.library.tracks)).toEqual([trackIdFor(7)]);
    expect(result.library.tracks[trackIdFor(7)].cloud?.trackId).toBe('tr-cloudvariant001');
  });

  it('does not merge a live/acoustic version or a different ISRC', () => {
    const liveLibrary = makeLibrary([localBigThing()]);
    const live = mergeCloudArchive(liveLibrary, makePlaylists(), {
      artists,
      albums,
      tracks: [cloudTrack({ _id: 'tr-live0000000001', title: 'Big Thing (Live)' })],
      now
    });
    expect(Object.keys(live.library.tracks)).toHaveLength(2);

    const isrcLibrary = makeLibrary([localBigThing({ isrc: 'QZ4JJ1653119' })]);
    const mismatch = mergeCloudArchive(isrcLibrary, makePlaylists(), {
      artists,
      albums,
      tracks: [cloudTrack({ _id: 'tr-otherisrc00001', isrc: 'QZ4JJ1653120' })],
      now
    });
    expect(Object.keys(mismatch.library.tracks)).toHaveLength(2);
  });

  it('collapses duplicate cloud docs for one recording into a single local track', () => {
    const library = makeLibrary([localBigThing()]);
    const result = mergeCloudArchive(library, makePlaylists(), {
      artists,
      albums,
      tracks: [
        cloudTrack({ _id: 'tr-dup00000000001', title: 'Big Thing (2017 Remaster)' }),
        cloudTrack({
          _id: 'tr-dup00000000002',
          title: 'Big Thing - 2024 Remaster',
          audio: { status: 'available', available: true, streamUrl: '/v1/tracks/tr-dup00000000002/audio' }
        })
      ],
      now
    });
    expect(Object.keys(result.library.tracks)).toEqual([trackIdFor(7)]);
    expect(result.summary.tracksAdded).toBe(0);
    expect(result.summary.tracksMatched).toBeGreaterThanOrEqual(1);
    expect(result.library.tracks[trackIdFor(7)].cloud?.trackId).toBe('tr-dup00000000001');
  });

  it('prefers the cloud duplicate that carries audio when linking', () => {
    const library = makeLibrary([localBigThing()]);
    const result = mergeCloudArchive(library, makePlaylists(), {
      artists,
      albums,
      tracks: [
        cloudTrack({
          _id: 'tr-noaudio0000001',
          title: 'Big Thing (2017 Remaster)',
          audio: { status: 'none', available: false }
        }),
        cloudTrack({
          _id: 'tr-hasaudio000001',
          title: 'Big Thing - 2024 Remaster',
          audio: { status: 'available', available: true, streamUrl: '/v1/tracks/tr-hasaudio000001/audio' }
        })
      ],
      now
    });
    expect(Object.keys(result.library.tracks)).toEqual([trackIdFor(7)]);
    expect(result.library.tracks[trackIdFor(7)].cloud?.trackId).toBe('tr-hasaudio000001');
    expect(result.library.tracks[trackIdFor(7)].cloud?.audioAvailable).toBe(true);
  });
});
