import { describe, expect, it } from 'vitest';
import { isPrivateHostname, validateHttpsUrl } from '../src/shared/network';
import { matchTrackCandidate } from '../src/shared/smart-match';
import { defaultDownloadState, isTaskActive, sanitizeDownloadState, taskProgress } from '../src/shared/downloads';
import { trackIdFor } from './helpers';

describe('download URL validation', () => {
  it('accepts public HTTPS URLs without credentials and strips fragments', () => {
    expect(validateHttpsUrl('https://archive.org/download/item/song.mp3#t=10')).toEqual({
      ok: true,
      url: 'https://archive.org/download/item/song.mp3'
    });
    expect(validateHttpsUrl('https://example.com/audio.flac?token=abc')).toEqual({
      ok: true,
      url: 'https://example.com/audio.flac?token=abc'
    });
  });

  it('rejects non-HTTPS, credentials and private hosts', () => {
    expect(validateHttpsUrl('http://example.com/a.mp3')).toMatchObject({ ok: false, error: expect.stringMatching(/https/i) });
    expect(validateHttpsUrl('not a url')).toMatchObject({ ok: false });
    expect(validateHttpsUrl('https://user:pass@example.com/a.mp3')).toMatchObject({ ok: false, error: expect.stringMatching(/credentials/i) });
    for (const host of ['localhost', 'foo.localhost', 'printer.local', '127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.5', '169.254.1.1', '100.64.0.1', '0.0.0.0', '[::1]', '[fc00::1]', '[fe80::1]']) {
      expect(validateHttpsUrl(`https://${host}/a.mp3`)).toMatchObject({ ok: false, error: expect.stringMatching(/private|local/i) });
    }
    expect(isPrivateHostname('8.8.8.8')).toBe(false);
    expect(isPrivateHostname('archive.org')).toBe(false);
  });
});

describe('smart track matching', () => {
  const target = {
    title: 'The Beloved',
    artist: 'Anathema',
    album: 'Eternity',
    durationMs: 300000,
    year: 1996
  };

  it('marks an exact title/artist/duration match as pinnable exact', () => {
    const result = matchTrackCandidate(target, {
      title: 'The Beloved',
      artists: ['Anathema'],
      album: 'Eternity',
      durationMs: 299000,
      year: 1996
    });
    expect(result.verdict).toBe('exact');
    expect(result.pinnable).toBe(true);
    expect(result.score).toBeGreaterThanOrEqual(150);
    expect(result.confidence).toBeGreaterThan(0.8);
  });

  it('accepts reordered title words when artist and duration align', () => {
    const result = matchTrackCandidate(target, { title: 'Beloved, The', artists: ['Anathema'], durationMs: 301000 });
    expect(['exact', 'strong']).toContain(result.verdict);
    expect(result.pinnable).toBe(true);
  });

  it('rejects version conflicts, artist mismatches and duration outliers', () => {
    expect(matchTrackCandidate(target, { title: 'The Beloved (Live)', artists: ['Anathema'], durationMs: 300000 }).verdict).toBe('reject');
    expect(matchTrackCandidate(target, { title: 'The Beloved', artists: ['Other Band'], durationMs: 300000 }).verdict).toBe('reject');
    expect(matchTrackCandidate(target, { title: 'The Beloved', artists: ['Anathema'], durationMs: 330000 }).verdict).toBe('reject');
    expect(matchTrackCandidate({ ...target, title: 'Live Forever' }, { title: 'Live Forever (Acoustic)', artists: ['Anathema'], durationMs: 300000 }).verdict).toBe('reject');
  });

  it('honours exact and conflicting identifiers', () => {
    const exact = matchTrackCandidate(
      { ...target, isrc: 'GBAAA0400123' },
      { title: 'Different Title', artists: ['Anathema'], durationMs: 300000, isrc: 'GBAAA0400123' }
    );
    expect(exact.verdict).toBe('exact');
    expect(exact.pinnable).toBe(true);
    const conflict = matchTrackCandidate(
      { ...target, isrc: 'GBAAA0400123' },
      { title: 'The Beloved', artists: ['Anathema'], durationMs: 300000, isrc: 'USXYZ0000001' }
    );
    expect(conflict.verdict).toBe('reject');
  });

  it('never pins without a duration or with weak evidence', () => {
    const noDuration = matchTrackCandidate(target, { title: 'The Beloved', artists: ['Anathema'], durationMs: 0 });
    expect(noDuration.pinnable).toBe(false);
    const albumOnly = matchTrackCandidate({ ...target, title: 'Completely Different' }, { title: 'The Beloved', artists: ['Anathema'], durationMs: 300000 });
    expect(albumOnly.pinnable).toBe(false);
  });
});

describe('download task model', () => {
  it('sanitizes persisted download state', () => {
    const state = defaultDownloadState();
    const task = {
      id: trackIdFor(1),
      trackId: trackIdFor(1),
      title: 'Song',
      artist: 'Artist',
      album: 'Album',
      sourceLabel: 'Direct link',
      url: 'https://example.com/a.mp3',
      status: 'queued' as const,
      bytesDownloaded: 10,
      totalBytes: 100,
      error: null,
      createdAt: 1,
      updatedAt: 2,
      startedAt: null,
      finishedAt: null,
      filePath: null
    };
    expect(sanitizeDownloadState({ ...state, tasks: [task] })).toEqual({ version: 1, tasks: [task] });
    expect(sanitizeDownloadState({ version: 2 })).toBeNull();
    expect(sanitizeDownloadState('bad')).toBeNull();
    expect(isTaskActive(task)).toBe(true);
    expect(taskProgress(task)).toBe(0.1);
    expect(taskProgress({ ...task, totalBytes: -1 })).toBeNull();
  });
});
