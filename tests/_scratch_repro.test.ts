import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { mergeCloudArchive } from '../src/shared/cloud-merge';
import { getAlbums } from '../src/shared/library';
import { OpenCatalogClient } from '../src/main/catalog-client';
import { applyTrackEnrichment } from '../src/shared/enrichment';
import { makeLibrary, makePlaylists } from './helpers';

const data = JSON.parse(fs.readFileSync('/tmp/anathema_archive.json', 'utf8'));

describe('repro anathema', () => {
  it('builds library and shows covers', async () => {
    const merged = mergeCloudArchive(makeLibrary([]), makePlaylists(), {
      artists: data.artists,
      albums: data.albums,
      tracks: data.tracks,
      now: 1800000000000,
      includeUnavailableTracks: false
    });
    const albums = getAlbums(merged.library);
    console.log('library albums:', albums.length, 'tracks:', Object.keys(merged.library.tracks).length);
    for (const al of albums) {
      console.log('ALBUM', JSON.stringify({ title: al.title, year: al.year, coverId: al.coverId, tracks: al.trackIds.length }));
    }
    expect(albums.length).toBeGreaterThan(0);
  }, 60000);

  it('simulates enrichMissing for problem albums', async () => {
    const merged = mergeCloudArchive(makeLibrary([]), makePlaylists(), {
      artists: data.artists,
      albums: data.albums,
      tracks: data.tracks,
      now: 1800000000000,
      includeUnavailableTracks: false
    });
    const client = new OpenCatalogClient();
    const tracks = Object.values(merged.library.tracks);
    for (const t of tracks) {
      if (t.album !== 'Alternative 4' && t.album !== 'Hindsight' && t.album !== 'Resonance 1 & 2') continue;
      const e = await client.enrichTrack({ title: t.title, artist: t.artist, album: t.album, durationMs: t.durationMs });
      const updated = e ? applyTrackEnrichment(t, e, 1800000000000) : t;
      console.log('TRACK', t.album, '|', t.title, '=> cover', updated.coverUrl, 'id', updated.coverId);
    }
    expect(true).toBe(true);
  }, 180000);
});
