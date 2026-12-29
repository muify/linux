import { describe, expect, it } from 'vitest';
import {
  albumIdentityKeys,
  artistIdentityKeys,
  durationCompatible,
  matchCloudIdentity,
  normalizeIsrc,
  parseTitleVersions,
  recordingKeys
} from '../src/shared/cloud-identity';

describe('cloud identity matching', () => {
  it('folds remaster/episode decorations and feature credits into one recording key', () => {
    const base = recordingKeys(['No Clear Mind'], 'Big Thing');
    expect(base).toContain('noclearmind|big thing');
    expect(recordingKeys(['No Clear Mind'], 'Big Thing (2024 Remaster)')).toEqual(base);
    expect(recordingKeys(['No Clear Mind'], 'Big Thing - 2011 Remaster')).toEqual(base);
    expect(recordingKeys(['No Clear Mind'], 'Big Thing (feat. Guest)')).toEqual(base);
    expect(recordingKeys(['No Clear Mind'], 'Big Thing (Deluxe Edition)')).toEqual(base);
  });

  it('keeps genuinely different versions apart', () => {
    const studio = parseTitleVersions('Wrong Side of Heaven');
    expect(studio).toEqual({ base: 'wrong side of heaven', tags: [] });
    expect(parseTitleVersions('Wrong Side of Heaven (Live)').tags).toEqual(['live']);
    expect(parseTitleVersions('Wrong Side of Heaven (Acoustic)').tags).toEqual(['acoustic']);
    expect(parseTitleVersions('Under and Over It (Remix)').tags).toEqual(['remix']);
    expect(parseTitleVersions('Song - Remastered 2011 (Live)')).toEqual({
      base: 'song',
      tags: ['live']
    });
  });

  it('matches naming variants but rejects version and duration conflicts', () => {
    const local = {
      title: 'Big Thing',
      artist: 'No Clear Mind',
      album: 'Makena',
      durationMs: 330000
    };
    expect(matchCloudIdentity(local, {
      title: 'Big Thing (2024 Remaster)',
      artists: ['No Clear Mind'],
      album: 'Makena (Deluxe Edition)',
      durationMs: 331000
    })?.tier).toBe('variant');
    expect(matchCloudIdentity(local, {
      title: 'Big Thing (Live)',
      artists: ['No Clear Mind'],
      durationMs: 330000
    })).toBeNull();
    expect(matchCloudIdentity(local, {
      title: 'Big Thing',
      artists: ['Someone Else'],
      durationMs: 330000
    })).toBeNull();
    expect(matchCloudIdentity(local, {
      title: 'Big Thing',
      artists: ['No Clear Mind'],
      durationMs: 210000
    })).toBeNull();
  });

  it('prefers ISRC and rejects an ISRC mismatch even when names match', () => {
    expect(matchCloudIdentity(
      { title: 'Different Name', artist: 'A', isrc: 'gb-aaa-040-0123' },
      { title: 'Another Name', artists: ['B'], isrc: 'GBAAA0400123' }
    )?.tier).toBe('isrc');
    expect(matchCloudIdentity(
      { title: 'Big Thing', artist: 'No Clear Mind', isrc: 'QZ4JJ1653119' },
      { title: 'Big Thing', artists: ['No Clear Mind'], isrc: 'QZ4JJ1653120' }
    )).toBeNull();
    expect(normalizeIsrc('qz4jj1653119')).toBe('QZ4JJ1653119');
    expect(normalizeIsrc('nope')).toBeNull();
  });

  it('folds artist name variants, punctuation, Persian/Cyrillic lookalikes', () => {
    expect(artistIdentityKeys('No Clear Mind')).toEqual(artistIdentityKeys('No Clear Mind (band)'));
    expect(artistIdentityKeys('The Beatles')).toEqual(artistIdentityKeys('Beatles'));
    expect(artistIdentityKeys('Mötley Crüe')).toEqual(artistIdentityKeys('Motley Crue'));
    expect(artistIdentityKeys('Nо Clear Mind')).toEqual(artistIdentityKeys('No Clear Mind'));
    expect(artistIdentityKeys('کاوه یغمایی')).toEqual(artistIdentityKeys('كاوه يغمايي'));
    expect(recordingKeys(['No Clear Mind feat. Guest'], 'Big Thing')).toEqual(
      recordingKeys(['No Clear Mind'], 'Big Thing')
    );
    expect(recordingKeys(['Motoi Sakuraba', 'Yuka Kitamura'], 'Prologue')).toEqual(
      expect.arrayContaining(['motoi sakuraba|prologue', 'yuka kitamura|prologue'])
    );
  });

  it('uses a conservative duration guard', () => {
    expect(durationCompatible(283000, 284500)).toBe(true);
    expect(durationCompatible(283000, 0)).toBe(true);
    expect(durationCompatible(283000, 210000)).toBe(false);
    expect(durationCompatible(180000, 195000)).toBe(false);
  });

  it('normalizes album identity suffixes', () => {
    expect(albumIdentityKeys('Makena')).toEqual(albumIdentityKeys('Makena (Deluxe Edition)'));
    expect(albumIdentityKeys('In June - Single')).toEqual(albumIdentityKeys('In June'));
    expect(albumIdentityKeys('Abbey Road (2019 Remaster)')).toEqual(albumIdentityKeys('Abbey Road'));
    expect(albumIdentityKeys('Makena')).not.toEqual(albumIdentityKeys('Different Album'));
  });
});
