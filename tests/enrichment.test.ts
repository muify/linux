import { describe, expect, it } from 'vitest';
import {
  applyAlbumTracklist,
  applyTrackEnrichment,
  catalogTrackLocalId,
  defaultEnrichmentState,
  mergeArtistProfile,
  sanitizeEnrichmentState
} from '../src/shared/enrichment';
import { coverIdForUrl } from '../src/shared/covers';
import { getAlbums } from '../src/shared/library';
import { makeLibrary, makeTrack, trackIdFor } from './helpers';
import type { CatalogAlbum } from '../src/shared/catalog';

const album: CatalogAlbum = {
  providerId: 'itunes',
  providerItemId: '12345',
  title: 'Eternity',
  artistName: 'Anathema',
  year: 1996,
  releaseDate: '1996-11-11',
  albumType: 'album',
  coverUrl: 'https://img.example/eternity.jpg',
  label: 'Peaceville',
  genres: ['Doom Metal'],
  tags: ['doom'],
  externalIds: { itunes: '12345' },
  sources: ['itunes'],
  tracks: [
    { title: 'Sentient', artists: ['Anathema'], durationMs: 100000, trackNumber: 1, discNumber: 1, explicit: false },
    { title: 'Angelica', artists: ['Anathema'], durationMs: 200000, trackNumber: 2, discNumber: 1, explicit: false, isrc: 'GBAAA0400123' },
    { title: 'The Beloved', artists: ['Anathema'], durationMs: 300000, trackNumber: 3, discNumber: 1, explicit: true }
  ]
};

describe('enrichment state and pure apply helpers', () => {
  it('creates deterministic catalog track ids', () => {
    const entry = album.tracks[1];
    const id = catalogTrackLocalId('album:anathema|eternity', entry);
    expect(id).toMatch(/^t_[a-f0-9]{16}$/);
    expect(catalogTrackLocalId('album:anathema|eternity', entry)).toBe(id);
    expect(catalogTrackLocalId('album:anathema|eternity', album.tracks[2])).not.toBe(id);
  });

  it('materializes a complete album tracklist while enriching matching local tracks', () => {
    const localTrack = makeTrack({
      id: trackIdFor(1),
      title: 'Angelica',
      artist: 'Anathema',
      album: 'Eternity',
      albumArtist: 'Anathema',
      trackNumber: 2,
      durationMs: 0,
      path: '/music/eternity/angelica.mp3',
      isrc: null
    });
    const library = makeLibrary([localTrack]);
    const result = applyAlbumTracklist(library, 'album:anathema|eternity', album, 5000);
    expect(result.added).toBe(2);
    expect(result.updated).toBe(1);
    expect(result.library.tracks[localTrack.id]).toMatchObject({
      id: localTrack.id,
      path: localTrack.path,
      durationMs: 200000,
      isrc: 'GBAAA0400123',
      trackNumber: 2,
      label: 'Peaceville',
      albumType: 'album',
      releaseDate: '1996-11-11',
      coverUrl: 'https://img.example/eternity.jpg',
      coverId: coverIdForUrl('https://img.example/eternity.jpg'),
      genres: ['Doom Metal']
    });
    expect(result.library.tracks[localTrack.id].source).toBeUndefined();
    const catalogTracks = Object.values(result.library.tracks).filter((track) => track.source === 'catalog');
    expect(catalogTracks.map((track) => track.title).sort()).toEqual(['Sentient', 'The Beloved']);
    for (const track of catalogTracks) {
      expect(track).toMatchObject({
        path: '',
        artist: 'Anathema',
        album: 'Eternity',
        albumArtist: 'Anathema',
        year: 1996,
        genre: 'Doom Metal',
        format: 'Catalog'
      });
    }
    const derived = getAlbums(result.library);
    expect(derived).toHaveLength(1);
    expect(derived[0].trackIds).toHaveLength(3);
    expect(result.profile).toMatchObject({
      albumId: 'album:anathema|eternity',
      title: 'Eternity',
      artistName: 'Anathema',
      year: 1996,
      label: 'Peaceville',
      albumType: 'album',
      externalIds: { itunes: '12345' },
      sources: ['itunes']
    });
    expect(result.profile.tracklist).toHaveLength(3);
    expect(result.profile.tracklist.map((entry) => entry.materializedTrackId)).toEqual(
      expect.arrayContaining([localTrack.id, ...catalogTracks.map((track) => track.id)])
    );
  });

  it('is idempotent when the same tracklist is applied again', () => {
    const first = applyAlbumTracklist(makeLibrary([]), 'album:anathema|eternity', album, 1000);
    const second = applyAlbumTracklist(first.library, 'album:anathema|eternity', album, 2000);
    expect(second.added).toBe(0);
    expect(second.updated).toBe(0);
    expect(Object.keys(second.library.tracks).sort()).toEqual(Object.keys(first.library.tracks).sort());
  });

  it('finds catalog tracks by ISRC and by disc/track number before title', () => {
    const byIsrc = makeTrack({
      id: trackIdFor(2),
      title: 'Angelica (Remaster)',
      artist: 'Anathema',
      album: 'Eternity',
      albumArtist: 'Anathema',
      trackNumber: null,
      isrc: 'GBAAA0400123',
      durationMs: 0,
      path: ''
    });
    const result = applyAlbumTracklist(makeLibrary([byIsrc]), 'album:anathema|eternity', album, 1000);
    expect(result.library.tracks[trackIdFor(2)].title).toBe('Angelica (Remaster)');
    expect(result.library.tracks[trackIdFor(2)].durationMs).toBe(200000);
    expect(result.added).toBe(2);
  });

  it('fills missing track metadata without overwriting existing values', () => {
    const track = makeTrack({
      id: trackIdFor(3),
      title: 'Custom Title',
      artist: 'Custom Artist',
      album: 'Custom Album',
      albumArtist: 'Custom Artist',
      durationMs: 999,
      coverId: 'a'.repeat(40) + '.jpg',
      genre: 'Existing Genre',
      isrc: null,
      year: null
    });
    const enriched = applyTrackEnrichment(
      track,
      {
        title: 'Provider Title',
        artists: ['Provider Artist'],
        albumTitle: 'Provider Album',
        durationMs: 1234,
        year: 2001,
        releaseDate: '2001-02-03',
        albumType: 'album',
        genres: ['Rock'],
        tags: ['alt'],
        label: 'Label',
        isrc: 'USABC1234567',
        mbid: 'mbid-1',
        coverUrl: 'https://img.example/cover.jpg',
        sources: ['deezer', 'itunes'],
        confidence: 0.9,
        enrichedAt: 5000
      },
      6000
    );
    expect(enriched).toMatchObject({
      title: 'Custom Title',
      artist: 'Custom Artist',
      album: 'Custom Album',
      durationMs: 999,
      genre: 'Existing Genre',
      isrc: 'USABC1234567',
      mbid: 'mbid-1',
      year: 2001,
      releaseDate: '2001-02-03',
      albumType: 'album',
      genres: ['Rock'],
      tags: ['alt'],
      label: 'Label',
      coverUrl: 'https://img.example/cover.jpg',
      coverId: 'a'.repeat(40) + '.jpg',
      enrichedAt: 5000,
      enrichmentSources: ['deezer', 'itunes'],
      enrichmentConfidence: 0.9
    });
  });

  it('merges artist profiles without losing discography entries', () => {
    const base = mergeArtistProfile(undefined, {
      artistId: 'artist:anathema',
      name: 'Anathema',
      bio: 'Short bio',
      genres: ['Doom'],
      tags: [],
      members: [],
      aliases: [],
      discography: [{ title: 'Eternity', year: 1996, albumType: 'Album' }],
      sources: ['musicbrainz'],
      sourceUrls: {},
      enrichedAt: 1000
    });
    const merged = mergeArtistProfile(base, {
      artistId: 'artist:anathema',
      bio: 'A much longer biography from Wikipedia with more detail.',
      imageUrl: 'https://img.example/artist.jpg',
      genres: ['Doom', 'Progressive Rock'],
      members: ['Vincent Cavanagh'],
      tags: [],
      aliases: [],
      discography: [{ title: 'Eternity', year: 1996, albumType: 'Album', mbid: 'rg-1' }, { title: 'Alternative 4', year: 1998, albumType: 'Album' }],
      sources: ['wikipedia'],
      sourceUrls: {},
      enrichedAt: 2000
    });
    expect(merged).toMatchObject({
      name: 'Anathema',
      bio: 'A much longer biography from Wikipedia with more detail.',
      imageUrl: 'https://img.example/artist.jpg',
      coverId: coverIdForUrl('https://img.example/artist.jpg'),
      genres: ['Doom', 'Progressive Rock'],
      members: ['Vincent Cavanagh'],
      sources: ['musicbrainz', 'wikipedia']
    });
    expect(merged.discography).toHaveLength(2);
    expect(merged.discography.find((release) => release.title === 'Eternity')?.mbid).toBe('rg-1');
  });

  it('sanitizes persisted enrichment state', () => {
    const state = defaultEnrichmentState();
    expect(sanitizeEnrichmentState(state)).toEqual(state);
    expect(sanitizeEnrichmentState({ version: 2 })).toBeNull();
    expect(sanitizeEnrichmentState('bad')).toBeNull();
  });
});
