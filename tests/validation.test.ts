import { describe, expect, it } from 'vitest';
import {
  isAllowedExternalUrl,
  isPathInside,
  isValidCoverId,
  isValidTrackId,
  loadPlaylistsData,
  sanitizeLibraryData,
  sanitizePlaybackState,
  sanitizePlaylistsForSave,
  sanitizeSettingsPatch
} from '../src/main/validation';
import { makePlaylist, makePlaylists, makeTrack, trackIdFor } from './helpers';

describe('path helpers', () => {
  it('detects nested paths without prefix false positives', () => {
    expect(isPathInside('/music/a.mp3', '/music')).toBe(true);
    expect(isPathInside('/music/album/a.mp3', '/music/')).toBe(true);
    expect(isPathInside('/music/a.mp3', '/music/a.mp3')).toBe(true);
    expect(isPathInside('/music2/a.mp3', '/music')).toBe(false);
    expect(isPathInside('/other/a.mp3', '/music')).toBe(false);
    expect(isPathInside('/music/../etc/passwd', '/music')).toBe(false);
  });
});

describe('external URL allowlist', () => {
  it('accepts only HTTPS pages under github.com/muify/linux', () => {
    expect(isAllowedExternalUrl('https://github.com/muify/linux')).toBe(true);
    expect(isAllowedExternalUrl('https://github.com/muify/linux/releases/tag/v1.0.0')).toBe(true);
    expect(isAllowedExternalUrl('https://github.com/muify/linux/issues')).toBe(true);
  });

  it('rejects other schemes, hosts, credentials and lookalike paths', () => {
    expect(isAllowedExternalUrl('http://github.com/muify/linux')).toBe(false);
    expect(isAllowedExternalUrl('javascript:alert(1)')).toBe(false);
    expect(isAllowedExternalUrl('file:///etc/passwd')).toBe(false);
    expect(isAllowedExternalUrl('https://github.com/other/repo')).toBe(false);
    expect(isAllowedExternalUrl('https://github.com/muify/linux-evil')).toBe(false);
    expect(isAllowedExternalUrl('https://github.com.evil.example/muify/linux')).toBe(false);
    expect(isAllowedExternalUrl('https://user:pass@github.com/muify/linux')).toBe(false);
    expect(isAllowedExternalUrl('https://github.com:8443/muify/linux')).toBe(false);
    expect(isAllowedExternalUrl('not a url')).toBe(false);
    expect(isAllowedExternalUrl(null)).toBe(false);
    expect(isAllowedExternalUrl('https://github.com/muify/linux/' + 'a'.repeat(3000))).toBe(false);
  });
});

describe('playlists validation', () => {
  it('accepts and normalizes a valid payload', () => {
    const data = makePlaylists({
      likedTrackIds: [trackIdFor(1), trackIdFor(2), trackIdFor(1)],
      playlists: [makePlaylist({ id: 'pl_valid_1', name: '  Road  Trip ', description: ' desc ', trackIds: [trackIdFor(1), trackIdFor(1), trackIdFor(2)] })]
    });
    const clean = sanitizePlaylistsForSave(data);
    expect(clean.likedTrackIds).toEqual([trackIdFor(1), trackIdFor(2)]);
    expect(clean.playlists[0]).toMatchObject({ name: 'Road Trip', description: 'desc', trackIds: [trackIdFor(1), trackIdFor(2)] });
    expect(clean.playlists[0]).not.toHaveProperty('extra');
  });

  it('rejects malformed ids, names, descriptions and unknown versions', () => {
    const good = makePlaylists({ playlists: [makePlaylist({ id: 'pl_valid_1', name: 'Valid' })] });
    expect(() => sanitizePlaylistsForSave(null)).toThrow(/object/);
    expect(() => sanitizePlaylistsForSave({ ...good, version: 2 })).toThrow(/version/);
    expect(() => sanitizePlaylistsForSave({ ...good, likedTrackIds: ['<script>'] })).toThrow(/track id/);
    expect(() => sanitizePlaylistsForSave({ ...good, playlists: [{ ...good.playlists[0], id: '../bad' }] })).toThrow(/invalid id/);
    expect(() => sanitizePlaylistsForSave({ ...good, playlists: [{ ...good.playlists[0], name: '   ' }] })).toThrow(/name/);
    expect(() => sanitizePlaylistsForSave({ ...good, playlists: [{ ...good.playlists[0], description: 'x'.repeat(301) }] })).toThrow(/description/);
    expect(() => sanitizePlaylistsForSave({ ...good, playlists: [{ ...good.playlists[0], trackIds: ['nope'] }] })).toThrow(/track id/);
    expect(() => sanitizePlaylistsForSave({ ...good, playlists: [good.playlists[0], good.playlists[0]] })).toThrow(/Duplicate/);
    expect(loadPlaylistsData({ garbage: true })).toEqual({ version: 1, likedTrackIds: [], likedUpdatedAt: 0, playlists: [] });
  });

  it('validates settings patches', () => {
    expect(sanitizeSettingsPatch({ autoCheckUpdates: true })).toEqual({ autoCheckUpdates: true });
    expect(() => sanitizeSettingsPatch({ autoCheckUpdates: 'yes' })).toThrow(/boolean/);
    expect(() => sanitizeSettingsPatch(null)).toThrow(/boolean/);
  });
});

describe('track + library + playback validation', () => {
  it('validates track and cover ids', () => {
    expect(isValidTrackId(trackIdFor(42))).toBe(true);
    expect(isValidTrackId('t_short')).toBe(false);
    expect(isValidTrackId('../t_aaaaaaaaaaaaaaaa')).toBe(false);
    expect(isValidCoverId('a'.repeat(40) + '.jpg')).toBe(true);
    expect(isValidCoverId('../../etc/passwd')).toBe(false);
    expect(isValidCoverId('a'.repeat(20) + '.svg')).toBe(false);
  });

  it('sanitizes library data and rejects wrong versions', () => {
    const track = makeTrack({ id: trackIdFor(5), title: 'Song', coverId: 'bad/../../cover', path: '/music/a.mp3' });
    const lib = { version: 1, folders: [{ path: '/music', addedAt: 1, lastScanAt: null }, { path: 'relative', addedAt: 1 }], tracks: { [track.id]: track, bad: { id: 'bad' } }, lastScanAt: 5 };
    const clean = sanitizeLibraryData(lib)!;
    expect(clean.folders).toHaveLength(1);
    expect(Object.keys(clean.tracks)).toEqual([track.id]);
    expect(clean.tracks[track.id].coverId).toBeNull();
    expect(sanitizeLibraryData({ version: 2, folders: [], tracks: {} })).toBeNull();
    expect(sanitizeLibraryData({ version: 1, folders: 'nope', tracks: {} })).toBeNull();
  });

  it('round-trips a valid playback state and rejects tampered fields', () => {
    const state = {
      version: 1,
      queue: [{ uid: 'q_1', trackId: trackIdFor(1) }, { uid: 'q_2', trackId: trackIdFor(2) }],
      currentIndex: 1,
      shuffle: true,
      repeat: 'all',
      volume: 0.65,
      muted: false,
      positionMs: 12345,
      recentlyPlayed: [{ type: 'mix', id: 'mix:library', playedAt: 99 }, { type: 'bogus', id: 'x', playedAt: 1 }]
    };
    const clean = sanitizePlaybackState(state)!;
    expect(clean).toMatchObject({ currentIndex: 1, shuffle: true, repeat: 'all', volume: 0.65, positionMs: 12345 });
    expect(clean.recentlyPlayed).toEqual([{ type: 'mix', id: 'mix:library', playedAt: 99 }]);
    expect(sanitizePlaybackState({ ...state, currentIndex: 5 })).toBeNull();
    expect(sanitizePlaybackState({ ...state, volume: 9 })).toMatchObject({ volume: 1 });
    expect(sanitizePlaybackState({ ...state, repeat: 'sometimes' })).toBeNull();
    expect(sanitizePlaybackState({ ...state, queue: [{ uid: 'q_1', trackId: '../../etc/passwd' }], currentIndex: 0 })).toBeNull();
    expect(sanitizePlaybackState({ ...state, queue: [], currentIndex: 0 })).toBeNull();
    expect(sanitizePlaybackState({ ...state, queue: [], currentIndex: -1 })).toMatchObject({ queue: [], currentIndex: -1 });
    expect(sanitizePlaybackState(null)).toBeNull();
  });
});
