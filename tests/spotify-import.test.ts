import { describe, expect, it } from 'vitest';
import {
  applyImportedBackups,
  parseSpotifyBackupFiles,
  sanitizeImportStatus
} from '../src/shared/spotify-import';
import { coverIdForUrl } from '../src/shared/covers';
import { makeLibrary, makePlaylist, makePlaylists, makeTrack, trackIdFor } from './helpers';

const uriA = 'spotify:track:4cOdK2wGLETKBW3PvgPWqT';
const uriB = 'spotify:track:2TpxZ7JUBn3uw46aR7qd6V';
const uriC = 'spotify:track:7dt6x5M1jzdTEt8oCbisTK';

function extendedHistoryJson(): string {
  return JSON.stringify([
    {
      ts: '2025-01-01T10:00:00Z',
      platform: 'linux',
      ms_played: 200000,
      conn_country: 'DE',
      ip_addr: '203.0.113.7',
      master_metadata_track_name: 'Song A',
      master_metadata_album_artist_name: 'Band A',
      master_metadata_album_album_name: 'Record A',
      spotify_track_uri: uriA,
      episode_name: null,
      spotify_episode_uri: null
    },
    {
      ts: '2025-01-02T10:00:00Z',
      platform: 'linux',
      ms_played: 150000,
      conn_country: 'DE',
      ip_addr: '203.0.113.7',
      master_metadata_track_name: 'Song A',
      master_metadata_album_artist_name: 'Band A',
      master_metadata_album_album_name: 'Record A',
      spotify_track_uri: uriA,
      episode_name: null,
      spotify_episode_uri: null
    },
    {
      ts: '2025-01-03T10:00:00Z',
      platform: 'linux',
      ms_played: 90000,
      master_metadata_track_name: 'Song B',
      master_metadata_album_artist_name: 'Band B',
      master_metadata_album_album_name: 'Record B',
      spotify_track_uri: uriB,
      episode_name: null,
      spotify_episode_uri: null
    },
    {
      ts: '2025-01-04T10:00:00Z',
      platform: 'linux',
      ms_played: 500000,
      master_metadata_track_name: null,
      master_metadata_album_artist_name: null,
      master_metadata_album_album_name: null,
      spotify_track_uri: null,
      episode_name: 'Some Podcast Episode',
      episode_show_name: 'Some Show',
      spotify_episode_uri: 'spotify:episode:abc'
    }
  ]);
}

function accountPlaylistJson(): string {
  return JSON.stringify({
    playlists: [
      {
        name: 'Road Trip',
        lastModifiedDate: '2026-01-01',
        collaborators: [],
        items: [
          { addedDate: '2026-01-01', track: { trackName: 'Song A', artistName: 'Band A', albumName: 'Record A', trackUri: uriA } },
          { addedDate: '2026-01-01', track: { trackName: 'Song A', artistName: 'Band A', albumName: 'Record A', trackUri: uriA } },
          { addedDate: '2026-01-01', track: { trackName: 'Local File', artistName: 'Band L', albumName: '', trackUri: null } }
        ]
      },
      { name: 'Empty Mix', items: [] }
    ]
  });
}

function unnamedAccountPlaylistJson(): string {
  return JSON.stringify({
    playlists: [
      {
        name: 'Road Trip',
        items: [{ track: { trackName: 'Song A', artistName: 'Band A', albumName: 'Record A', trackUri: uriA } }]
      },
      {
        name: '',
        items: [{ track: { trackName: 'Exclusive Empty', artistName: 'Band E', albumName: 'Record E', trackUri: 'spotify:track:EMPTYONLY1' } }]
      },
      {
        name: 'Night Drive',
        items: [{ track: { trackName: 'Song B', artistName: 'Band B', albumName: 'Record B', trackUri: uriB } }]
      },
      {
        name: '   \t  ',
        items: [{ track: { trackName: 'Exclusive Space', artistName: 'Band S', albumName: 'Record S', trackUri: 'spotify:track:SPACEONLY1' } }]
      },
      { name: '', items: [] }
    ]
  });
}

function accountLibraryJson(): string {
  return JSON.stringify({
    tracks: [
      { artist: 'Band A', album: 'Record A', track: 'Song A', uri: uriA },
      { artist: 'Band C', album: 'Record C', track: 'Song C', uri: uriC }
    ],
    albums: [{ artist: 'Band C', album: 'Record C', uri: 'spotify:album:x' }],
    artists: [],
    shows: []
  });
}

function accountStreamingJson(): string {
  return JSON.stringify([
    { endTime: '2025-12-18 00:17', artistName: 'Band A', trackName: 'Song A', msPlayed: 180000 },
    { endTime: '2025-12-18 00:20', artistName: 'Band A', trackName: 'Song A', msPlayed: 5000 },
    { endTime: '2025-12-18 00:25', artistName: 'Band D', trackName: 'Song D', msPlayed: 220000 },
    { endTime: '2025-12-18 00:30', artistName: 'Band D', trackName: 'Song D', msPlayed: 1000 }
  ]);
}

function richBackupJson(): string {
  return JSON.stringify({
    playlists: [
      {
        id: 'p1',
        name: 'Mix',
        description: 'Road tunes',
        owner: { display_name: 'Private Person', id: 'private-id' },
        images: [{ url: 'https://img.example/playlist.jpg', width: 300 }],
        tracks: [
          {
            added_at: '2024-01-01T00:00:00Z',
            track: {
              id: '4cOdK2wGLETKBW3PvgPWqT',
              name: 'Song A',
              duration_ms: 201000,
              track_number: 3,
              disc_number: 1,
              explicit: true,
              uri: uriA,
              artists: [{ id: 'a1', name: 'Band A' }, { id: 'a2', name: 'Guest' }],
              album: {
                id: 'al1',
                name: 'Record A',
                release_date: '2019-05-01',
                images: [{ url: 'https://img.example/art.jpg', width: 640 }]
              },
              external_ids: { isrc: 'USXYZ1234567' }
            }
          }
        ]
      },
      {
        id: 'liked',
        name: 'Liked Songs',
        tracks: [
          {
            added_at: '2024-01-02T00:00:00Z',
            track: { id: '2TpxZ7JUBn3uw46aR7qd6V', name: 'Song B', artists: [{ name: 'Band B' }], album: { name: 'Record B' }, uri: uriB }
          }
        ]
      }
    ]
  });
}

describe('parseSpotifyBackupFiles', () => {
  it('parses and aggregates an Extended Streaming History backup', () => {
    const backups = parseSpotifyBackupFiles([
      { name: 'Spotify Extended Streaming History/Streaming_History_Audio_2025.json', text: extendedHistoryJson() }
    ]);
    expect(backups).toHaveLength(1);
    const backup = backups[0];
    expect(backup).toMatchObject({ kind: 'extended-history', backupName: 'Spotify Extended Streaming History' });
    expect(backup.tracks).toHaveLength(2);
    const songA = backup.tracks.find((track) => track.title === 'Song A')!;
    expect(songA).toMatchObject({ artists: ['Band A'], album: 'Record A', spotifyUri: uriA, spotifyId: '4cOdK2wGLETKBW3PvgPWqT' });
    expect(songA.durationMs).toBe(200000);
    expect(backup.tracks.some((track) => track.title.includes('Podcast'))).toBe(false);
    expect(JSON.stringify(backup)).not.toContain('203.0.113.7');
    expect(backup.stats.streams).toBe(3);
    expect(backup.playlists).toHaveLength(1);
    expect(backup.playlists[0]).toMatchObject({
      id: 'pl_sp_ext_history',
      name: 'Spotify Extended Streaming History'
    });
    expect(backup.playlists[0].trackIds).toEqual([songA.id, backup.tracks.find((track) => track.title === 'Song B')!.id]);
  });

  it('parses and names a Spotify Account Data backup with playlists, likes and history', () => {
    const backups = parseSpotifyBackupFiles([
      { name: 'Spotify Account Data/Playlist1.json', text: accountPlaylistJson() },
      { name: 'Spotify Account Data/YourLibrary.json', text: accountLibraryJson() },
      { name: 'Spotify Account Data/StreamingHistory_music_0.json', text: accountStreamingJson() },
      { name: 'Spotify Account Data/Identity.json', text: JSON.stringify({ displayName: 'Private Person', email: 'private@example.com' }) }
    ]);
    expect(backups).toHaveLength(1);
    const backup = backups[0];
    expect(backup).toMatchObject({ kind: 'account-data', backupName: 'Spotify Account Data' });
    expect(backup.playlists.filter((playlist) => playlist.name === 'Road Trip')).toHaveLength(1);
    const roadTrip = backup.playlists.find((playlist) => playlist.name === 'Road Trip')!;
    expect(roadTrip.trackIds).toHaveLength(2);
    expect(roadTrip.description).toContain('Spotify Account Data');
    expect(backup.likedTrackIds).toHaveLength(2);
    const history = backup.playlists.find((playlist) => playlist.name === 'Spotify Account Data History')!;
    expect(history).toMatchObject({ id: 'pl_sp_account_history' });
    // Song A (common to playlist, liked and history) is merged into one track.
    const songA = backup.tracks.find((track) => track.title === 'Song A')!;
    expect(backup.tracks.filter((track) => track.title === 'Song A')).toHaveLength(1);
    expect(songA.spotifyUri).toBe(uriA);
    expect(songA.album).toBe('Record A');
    const songD = backup.tracks.find((track) => track.title === 'Song D')!;
    expect(songD.album).toBe('');
    expect(history.trackIds).toEqual([songD.id, songA.id]);
    expect(songA.msPlayed).toBe(185000);
    expect(JSON.stringify(backup)).not.toContain('private@example.com');
    expect(JSON.stringify(backup)).not.toContain('Private Person');
    expect(backup.stats.streams).toBe(4);
  });

  it('parses rich Spotify Web API backups and Muify import bundles as distinct named backups', () => {
    const bundle = JSON.stringify({
      format: 'muify-import-v1',
      name: 'My Import',
      tracks: [
        { id: 'sp-1', title: 'Bundle Song', artists: ['Bundle Artist'], album: 'Bundle Album', durationMs: 123000, spotifyUri: 'spotify:track:1', source: 'spotify' }
      ],
      playlists: [{ id: 'pl-1', name: 'Bundle Mix', description: 'Great', trackIds: ['sp-1', 'missing'] }],
      liked: ['sp-1', 'sp-1', 'missing']
    });
    const backups = parseSpotifyBackupFiles([
      { name: 'playlists.json', text: richBackupJson() },
      { name: 'bundle.json', text: bundle }
    ]);
    expect(backups.map((backup) => `${backup.kind}:${backup.backupName}`).sort()).toEqual([
      'muify-import:My Import',
      'rich-backup:Spotify Web API Backup'
    ]);
    const rich = backups.find((backup) => backup.kind === 'rich-backup')!;
    expect(rich.tracks.map((track) => track.title).sort()).toEqual(['Song A', 'Song B']);
    const songA = rich.tracks.find((track) => track.title === 'Song A')!;
    expect(songA).toMatchObject({
      artists: ['Band A', 'Guest'],
      durationMs: 201000,
      trackNumber: 3,
      explicit: true,
      year: 2019,
      isrc: 'USXYZ1234567',
      coverUrl: 'https://img.example/art.jpg'
    });
    expect(rich.playlists.find((playlist) => playlist.name === 'Mix')).toMatchObject({ description: 'Road tunes' });
    expect(rich.likedTrackIds).toHaveLength(1);
    expect(JSON.stringify(rich)).not.toContain('Private Person');
    expect(JSON.stringify(rich)).not.toContain('private-id');
    const parsedBundle = backups.find((backup) => backup.kind === 'muify-import')!;
    expect(parsedBundle.tracks).toHaveLength(1);
    expect(parsedBundle.tracks[0]).toMatchObject({ title: 'Bundle Song', durationMs: 123000 });
    expect(parsedBundle.playlists[0].trackIds).toEqual([parsedBundle.tracks[0].id]);
    expect(parsedBundle.likedTrackIds).toEqual([parsedBundle.tracks[0].id]);
  });

  it('skips empty-name and whitespace-only Account Data playlists while retaining their tracks', () => {
    const files = [{ name: 'Spotify Account Data/Playlist1.json', text: unnamedAccountPlaylistJson() }];
    const backups = parseSpotifyBackupFiles(files);
    expect(backups).toHaveLength(1);
    const backup = backups[0];
    expect(backup.skippedPlaylists).toBe(3);
    expect(backup.playlists.map((playlist) => playlist.name)).toEqual(['Road Trip', 'Night Drive']);
    expect(backup.tracks.map((track) => track.title).sort()).toEqual(
      ['Exclusive Empty', 'Exclusive Space', 'Song A', 'Song B'].sort()
    );

    const applied = applyImportedBackups(makeLibrary([]), makePlaylists(), backups, 1000);
    expect(applied.summaries[0]).toMatchObject({
      kind: 'account-data',
      tracksAdded: 4,
      playlistsCreated: 2,
      playlistsSkipped: 3
    });
    const importedTitles = Object.values(applied.library.tracks).map((track) => track.title).sort();
    expect(importedTitles).toEqual(['Exclusive Empty', 'Exclusive Space', 'Song A', 'Song B'].sort());
    expect(applied.playlists.playlists.map((playlist) => playlist.name)).toEqual(['Road Trip', 'Night Drive']);

    const withUnnamed = parseSpotifyBackupFiles(files, { includeUnnamedAccountPlaylists: true })[0];
    expect(withUnnamed.skippedPlaylists).toBe(0);
    expect(withUnnamed.playlists.map((playlist) => playlist.name)).toEqual([
      'Road Trip',
      'Untitled Playlist',
      'Night Drive',
      'Untitled Playlist',
      'Untitled Playlist'
    ]);
    expect(withUnnamed.playlists.filter((playlist) => playlist.originalNameMissing)).toHaveLength(3);
    // Named playlist IDs stay identical whether unnamed records are skipped or included.
    expect(
      withUnnamed.playlists.filter((playlist) => !playlist.originalNameMissing).map((playlist) => playlist.id)
    ).toEqual(backup.playlists.map((playlist) => playlist.id));
  });

  it('keeps repeated Account Data imports idempotent when unnamed records are skipped', () => {
    const backups = parseSpotifyBackupFiles([
      { name: 'Spotify Account Data/Playlist1.json', text: unnamedAccountPlaylistJson() }
    ]);
    const first = applyImportedBackups(makeLibrary([]), makePlaylists(), backups, 1000);
    expect(first.playlists.playlists).toHaveLength(2);
    expect(Object.keys(first.library.tracks)).toHaveLength(4);
    const second = applyImportedBackups(first.library, first.playlists, backups, 2000);
    expect(Object.keys(second.library.tracks)).toHaveLength(4);
    expect(second.playlists.playlists).toHaveLength(2);
    expect(second.summaries[0]).toMatchObject({
      tracksAdded: 0,
      tracksUpdated: 0,
      playlistsCreated: 0,
      playlistsUpdated: 0,
      playlistsSkipped: 3
    });
  });

  it('sanitizes skipped playlist counts for new and legacy import reports', () => {
    const sanitized = sanitizeImportStatus({
      version: 1,
      lastImportAt: 500,
      backups: [
        {
          backupName: 'Spotify Account Data',
          kind: 'account-data',
          sourceLabel: 'backup',
          tracksAdded: 4,
          playlistsCreated: 2,
          playlistsSkipped: 7,
          importedAt: 500
        },
        {
          backupName: 'Spotify Extended Streaming History',
          kind: 'extended-history',
          sourceLabel: 'legacy',
          tracksAdded: 2,
          importedAt: 400
        }
      ]
    });
    expect(sanitized).not.toBeNull();
    expect(sanitized!.backups[0].playlistsSkipped).toBe(7);
    expect(sanitized!.backups[1].playlistsSkipped).toBe(0);
  });

  it('recognises both supplied backup shapes when passed together and ignores unrelated files', () => {
    const backups = parseSpotifyBackupFiles([
      { name: 'Spotify Extended Streaming History/Streaming_History_Audio_2025.json', text: extendedHistoryJson() },
      { name: 'Spotify Account Data/Playlist1.json', text: accountPlaylistJson() },
      { name: 'Spotify Account Data/YourLibrary.json', text: accountLibraryJson() },
      { name: 'notes.txt', text: 'not json' },
      { name: 'broken.json', text: '{oops' }
    ]);
    expect(backups.map((backup) => backup.backupName).sort()).toEqual([
      'Spotify Account Data',
      'Spotify Extended Streaming History'
    ]);
  });
});

describe('applyImportedBackups', () => {
  it('adds metadata-only tracks, playlists and likes while preserving existing local music', () => {
    const local = makeTrack({
      id: trackIdFor(1),
      title: 'Song A',
      artist: 'Band A',
      album: 'Record A',
      albumArtist: 'Band A',
      path: '/music/band-a/song-a.mp3',
      format: 'FLAC',
      bitrate: 900000,
      size: 55555555,
      mtimeMs: 999,
      durationMs: 0
    });
    const localOnly = makeTrack({ id: trackIdFor(2), title: 'Local Only', artist: 'Someone', album: 'Else', albumArtist: 'Someone' });
    const library = makeLibrary([local, localOnly]);
    const playlists = makePlaylists({
      likedTrackIds: [trackIdFor(2)],
      playlists: [makePlaylist({ id: 'pl_user_mix', name: 'My Mix', trackIds: [trackIdFor(2)] })]
    });
    const backups = parseSpotifyBackupFiles([
      { name: 'Playlist1.json', text: accountPlaylistJson() },
      { name: 'YourLibrary.json', text: accountLibraryJson() }
    ]);
    const result = applyImportedBackups(library, playlists, backups, 1_800_000_000_000);
    expect(result.library.tracks[trackIdFor(2)]).toEqual(localOnly);
    const mergedLocal = result.library.tracks[trackIdFor(1)];
    expect(mergedLocal).toMatchObject({
      id: trackIdFor(1),
      path: '/music/band-a/song-a.mp3',
      format: 'FLAC',
      bitrate: 900000,
      size: 55555555,
      title: 'Song A',
      artist: 'Band A',
      album: 'Record A',
      spotifyUri: uriA
    });
    expect(mergedLocal.source).toBeUndefined();
    const imported = Object.values(result.library.tracks).filter((track) => track.source === 'spotify');
    expect(imported.map((track) => track.title).sort()).toEqual(['Local File', 'Song C'].sort());
    for (const track of imported) {
      expect(track.path).toBe('');
      expect(track.id).toMatch(/^t_[a-f0-9]{16}$/);
    }
    expect(result.playlists.likedTrackIds).toContain(trackIdFor(2));
    expect(result.playlists.likedTrackIds).toHaveLength(3);
    expect(result.playlists.playlists.find((playlist) => playlist.id === 'pl_user_mix')?.trackIds).toEqual([trackIdFor(2)]);
    const roadTrip = result.playlists.playlists.find((playlist) => playlist.name === 'Road Trip')!;
    expect(roadTrip.trackIds).toHaveLength(2);
    expect(roadTrip.trackIds[0]).toBe(trackIdFor(1));
    expect(result.summaries).toHaveLength(1);
    expect(result.summaries[0]).toMatchObject({ backupName: 'Spotify Account Data', kind: 'account-data', tracksAdded: 2, tracksUpdated: 1 });
  });

  it('is idempotent when the same backup is imported twice', () => {
    const backups = parseSpotifyBackupFiles([
      { name: 'Streaming_History_Audio_2025.json', text: extendedHistoryJson() }
    ]);
    const first = applyImportedBackups(makeLibrary([]), makePlaylists(), backups, 1000);
    expect(Object.keys(first.library.tracks)).toHaveLength(2);
    expect(first.playlists.playlists).toHaveLength(1);
    const second = applyImportedBackups(first.library, first.playlists, backups, 2000);
    expect(Object.keys(second.library.tracks)).toHaveLength(2);
    expect(second.playlists.playlists).toHaveLength(1);
    expect(second.summaries[0]).toMatchObject({ tracksAdded: 0, tracksUpdated: 0, playlistsCreated: 0, playlistsUpdated: 0 });
  });

  it('uses remote cover ids and does not trust malformed playlist ids or names', () => {
    const backups = parseSpotifyBackupFiles([{ name: 'playlists.json', text: richBackupJson() }]);
    const result = applyImportedBackups(makeLibrary([]), makePlaylists(), backups, 1000);
    const songA = Object.values(result.library.tracks).find((track) => track.title === 'Song A')!;
    expect(songA.coverUrl).toBe('https://img.example/art.jpg');
    expect(songA.coverId).toBe(coverIdForUrl('https://img.example/art.jpg'));
    expect(songA.source).toBe('spotify');
    for (const playlist of result.playlists.playlists) {
      expect(playlist.id).toMatch(/^[A-Za-z0-9_-]{6,64}$/);
      expect(playlist.name.length).toBeLessThanOrEqual(100);
      expect(playlist.description.length).toBeLessThanOrEqual(300);
    }
    const mix = result.playlists.playlists.find((playlist) => playlist.name === 'Mix')!;
    expect(mix.description).toBe('Road tunes');
  });
});
