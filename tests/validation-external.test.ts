import { describe, expect, it } from 'vitest';
import { sanitizeLibraryData, sanitizeTrack, isValidTrackId, sanitizePlaylistsForSave } from '../src/main/validation';
import { coverIdForUrl } from '../src/shared/covers';
import { makeLibrary, makePlaylist, makePlaylists, makeTrack, trackIdFor } from './helpers';

describe('external track validation', () => {
  it('keeps metadata-only cloud tracks with their link and cover fields', () => {
    const track = makeTrack({
      id: trackIdFor(1),
      title: 'The Beloved',
      path: '',
      source: 'cloud',
      coverUrl: 'https://img.example/cover.jpg',
      coverId: coverIdForUrl('https://img.example/cover.jpg'),
      isrc: 'GBAAA0400123',
      explicit: false,
      cloud: {
        trackId: 'tr-aaaaaaaaaaaaaaaa',
        artistId: 'ar-1111111111111111',
        albumId: 'al-2222222222222222',
        streamPath: '/v1/tracks/tr-aaaaaaaaaaaaaaaa/audio',
        audioAvailable: true,
        audioStatus: 'available',
        sha256: 'a'.repeat(64),
        sizeBytes: 1234567,
        downloadedAt: 1700000000123,
        contentType: 'audio/mpeg',
        provider: 'upload',
        license: 'CC-BY-4.0',
        sourceUrl: 'https://archive.org/details/example',
        updatedAt: 1700000000000
      }
    });
    const clean = sanitizeTrack(track)!;
    expect(clean).toMatchObject({
      id: track.id,
      path: '',
      source: 'cloud',
      coverUrl: track.coverUrl,
      coverId: track.coverId,
      isrc: 'GBAAA0400123',
      explicit: false
    });
    expect(clean.cloud).toEqual(track.cloud);
  });

  it('defaults missing cloud audio revision fields and drops malformed ones', () => {
    const track = makeTrack({
      id: trackIdFor(11),
      title: 'Legacy Cloud',
      path: '',
      source: 'cloud',
      cloud: {
        trackId: 'tr-aaaaaaaaaaaaaaaa',
        artistId: null,
        albumId: null,
        streamPath: null,
        audioAvailable: false,
        audioStatus: 'none',
        provider: null,
        license: null,
        sourceUrl: null,
        updatedAt: 1
      } as never
    });
    expect(sanitizeTrack(track)!.cloud).toMatchObject({
      sha256: null,
      sizeBytes: 0,
      downloadedAt: null,
      contentType: null
    });
    const malformed = makeTrack({
      id: trackIdFor(12),
      title: 'Malformed Cloud',
      path: '',
      source: 'cloud',
      cloud: {
        trackId: 'tr-bbbbbbbbbbbbbbbb',
        artistId: null,
        albumId: null,
        streamPath: null,
        audioAvailable: true,
        audioStatus: 'available',
        sha256: 'x'.repeat(200),
        sizeBytes: -5,
        downloadedAt: 'yesterday',
        contentType: 7,
        provider: null,
        license: null,
        sourceUrl: null,
        updatedAt: 2
      } as never
    });
    expect(sanitizeTrack(malformed)!.cloud).toMatchObject({
      sha256: null,
      sizeBytes: 0,
      downloadedAt: null,
      contentType: null
    });
  });

  it('keeps metadata-only spotify tracks and rejects empty paths for local tracks', () => {
    const spotify = sanitizeTrack(
      makeTrack({ id: trackIdFor(2), title: 'Imported', path: '', source: 'spotify', spotifyUri: 'spotify:track:abc', spotifyId: 'abc' }) as never
    )!;
    expect(spotify).toMatchObject({ path: '', source: 'spotify', spotifyUri: 'spotify:track:abc', spotifyId: 'abc' });
    expect(sanitizeTrack(makeTrack({ id: trackIdFor(3), title: 'T', path: '' }))).toBeNull();
    expect(sanitizeTrack({ ...makeTrack({ id: trackIdFor(4), title: 'T', path: '' }), source: 'local' })).toBeNull();
    expect(sanitizeTrack(makeTrack({ id: trackIdFor(5), title: 'T', path: '', source: 'telegram' }))).toBeNull();
  });

  it('drops malformed cloud links rather than rejecting the track', () => {
    const clean = sanitizeTrack({
      ...makeTrack({ id: trackIdFor(6), title: 'T', path: '', source: 'cloud' }),
      cloud: { trackId: '../bad', streamPath: 'javascript:alert(1)', audioAvailable: 'yes' },
      coverUrl: 'javascript:alert(1)',
      sourceUrl: 'file:///etc/passwd'
    })!;
    expect(clean.cloud).toBeUndefined();
    expect(clean.coverUrl).toBeNull();
    expect(clean.sourceUrl).toBeNull();
  });

  it('preserves legacy local tracks without adding new optional fields', () => {
    const localized = makeTrack({ id: trackIdFor(7), title: 'Local' });
    const clean = sanitizeTrack(localized)!;
    expect(clean).toEqual(localized);
    expect('source' in clean).toBe(false);
    expect('cloud' in clean).toBe(false);
  });

  it('loads a library containing mixed local, cloud and metadata-only tracks', () => {
    const local = makeTrack({ id: trackIdFor(8), title: 'Local' });
    const cloud = makeTrack({ id: trackIdFor(9), title: 'Cloud', path: '', source: 'cloud' });
    const library = makeLibrary([local, cloud]);
    const clean = sanitizeLibraryData(library)!;
    expect(Object.keys(clean.tracks).sort()).toEqual([local.id, cloud.id].sort());
    expect(clean.tracks[cloud.id]).toMatchObject({ path: '', source: 'cloud' });
  });

  it('accepts large cloud-playlist track lists after raising the cap', () => {
    const ids = Array.from({ length: 25000 }, (_, index) => `t_${(index + 1).toString(16).padStart(16, '0')}`);
    const clean = sanitizePlaylistsForSave(
      makePlaylists({ playlists: [makePlaylist({ id: 'pl_cloud_archive', name: 'Cloud Archive', trackIds: ids })] })
    );
    expect(clean.playlists[0].trackIds).toHaveLength(25000);
    expect(isValidTrackId(ids[0])).toBe(true);
  });
  it('preserves the pinned flag on metadata-only cloud imports', () => {
    const cloudLink = {
      trackId: 'tr-aaaaaaaaaaaaaaaa',
      artistId: 'ar-1111111111111111',
      albumId: 'al-2222222222222222',
      streamPath: null,
      audioAvailable: false,
      audioStatus: 'none',
      sha256: null,
      sizeBytes: 0,
      downloadedAt: null,
      contentType: null,
      provider: null,
      license: null,
      sourceUrl: null,
      updatedAt: 1
    };
    const pinned = sanitizeTrack(
      makeTrack({ id: trackIdFor(10), title: 'Pinned', path: '', source: 'cloud', cloud: { ...cloudLink, pinned: true } })
    )!;
    expect(pinned.cloud?.pinned).toBe(true);
    const plain = sanitizeTrack(
      makeTrack({ id: trackIdFor(11), title: 'Plain', path: '', source: 'cloud', cloud: cloudLink })
    )!;
    expect(plain.cloud?.pinned).toBeUndefined();
    expect('pinned' in (plain.cloud ?? {})).toBe(false);
  });
});
