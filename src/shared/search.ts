import { getAlbums, getArtists, normalizeText } from './library';
import type { Album, Artist, LibraryData, Playlist, PlaylistsData, Track } from './types';

/** Pure local search across songs, albums, artists and playlists. */

export type SearchTop =
  | { type: 'track'; track: Track }
  | { type: 'album'; album: Album }
  | { type: 'artist'; artist: Artist }
  | { type: 'playlist'; playlist: Playlist };

export interface SearchResults {
  query: string;
  songs: Track[];
  albums: Album[];
  artists: Artist[];
  playlists: Playlist[];
  top: SearchTop | null;
}

export interface SearchOptions {
  limitPerSection?: number;
}

interface Field {
  value: string | null | undefined;
  weight: number;
}

function tokenize(query: string): string[] {
  return normalizeText(query)
    .split(' ')
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

/** Match every token against at least one field; returns null when not all match. */
function scoreFields(fields: Field[], tokens: string[], normalizedQuery: string): number | null {
  if (tokens.length === 0) return null;
  let total = 0;
  for (const token of tokens) {
    let best = 0;
    for (const field of fields) {
      if (!field.value) continue;
      const text = normalizeText(field.value);
      if (text.length === 0) continue;
      let tokenScore = 0;
      if (text === token) tokenScore = field.weight * 6;
      else if (text.startsWith(token)) tokenScore = field.weight * 3 + (token.length / text.length) * 2;
      else {
        const idx = text.indexOf(token);
        if (idx >= 0) tokenScore = field.weight * 1.5 + (token.length / text.length) + Math.max(0, 1 - idx * 0.05);
      }
      if (tokenScore > best) best = tokenScore;
    }
    if (best <= 0) return null;
    total += best;
  }
  // Whole-query bonuses make exact titles/names rise above partial matches.
  // Only the single best-matching field contributes, so an artist name that
  // appears in two tag fields (artist + album artist) doesn't outrank the
  // artist itself.
  let bestWholeQueryBonus = 0;
  for (const field of fields) {
    if (!field.value) continue;
    const text = normalizeText(field.value);
    let bonus = 0;
    if (text === normalizedQuery) bonus = field.weight * 6 + 60;
    else if (text.startsWith(normalizedQuery)) bonus = field.weight * 2 + 20;
    else if (text.includes(normalizedQuery)) bonus = field.weight + 8;
    if (bonus > bestWholeQueryBonus) bestWholeQueryBonus = bonus;
  }
  return total + bestWholeQueryBonus;
}

function rank<T>(items: T[], limit: number, compare: (a: T, b: T) => number): T[] {
  return items.sort(compare).slice(0, Math.max(0, limit));
}

export function searchLibrary(
  library: LibraryData,
  playlistsData: PlaylistsData,
  rawQuery: string,
  options: SearchOptions = {}
): SearchResults {
  const query = rawQuery.trim();
  const tokens = tokenize(query);
  const limit = options.limitPerSection ?? 50;
  if (tokens.length === 0) {
    return { query, songs: [], albums: [], artists: [], playlists: [], top: null };
  }
  const normalizedQuery = tokens.join(' ');
  const albums = getAlbums(library);
  const artists = getArtists(library, albums);

  const songHits: Array<{ item: Track; score: number }> = [];
  for (const track of Object.values(library.tracks)) {
    const score = scoreFields(
      [
        { value: track.title, weight: 12 },
        { value: track.artist, weight: 7 },
        { value: track.album, weight: 5 },
        { value: track.albumArtist, weight: 4 },
        { value: track.genre, weight: 2 }
      ],
      tokens,
      normalizedQuery
    );
    if (score !== null) songHits.push({ item: track, score });
  }

  const albumHits: Array<{ item: Album; score: number }> = [];
  for (const album of albums) {
    const score = scoreFields(
      [
        { value: album.title, weight: 12 },
        { value: album.albumArtist, weight: 7 },
        { value: album.genre, weight: 4 },
        { value: String(album.year ?? ''), weight: 1 }
      ],
      tokens,
      normalizedQuery
    );
    if (score !== null) albumHits.push({ item: album, score });
  }

  const artistHits: Array<{ item: Artist; score: number }> = [];
  for (const artist of artists) {
    const score = scoreFields(
      [
        { value: artist.name, weight: 12 },
        { value: artist.genre, weight: 2 }
      ],
      tokens,
      normalizedQuery
    );
    if (score !== null) artistHits.push({ item: artist, score });
  }

  const playlistHits: Array<{ item: Playlist; score: number }> = [];
  for (const playlist of playlistsData.playlists) {
    const score = scoreFields(
      [
        { value: playlist.name, weight: 12 },
        { value: playlist.description, weight: 3 }
      ],
      tokens,
      normalizedQuery
    );
    if (score !== null) playlistHits.push({ item: playlist, score });
  }

  const songs = rank(songHits, limit, (a, b) => b.score - a.score || a.item.title.localeCompare(b.item.title)).map(
    (hit) => hit.item
  );
  const albumResults = rank(
    albumHits,
    limit,
    (a, b) => b.score - a.score || a.item.title.localeCompare(b.item.title)
  ).map((hit) => hit.item);
  const artistResults = rank(
    artistHits,
    limit,
    (a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name)
  ).map((hit) => hit.item);
  const playlistResults = rank(
    playlistHits,
    limit,
    (a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name)
  ).map((hit) => hit.item);

  // Top result compares the best hit from each category with a small tie-break
  // preference for songs, then albums, artists and playlists.
  const candidates: Array<{ top: SearchTop; score: number; tie: number }> = [];
  if (songHits.length > 0) {
    const best = songHits.reduce((a, b) => (b.score > a.score ? b : a));
    candidates.push({ top: { type: 'track', track: best.item }, score: best.score, tie: 4 });
  }
  if (albumHits.length > 0) {
    const best = albumHits.reduce((a, b) => (b.score > a.score ? b : a));
    candidates.push({ top: { type: 'album', album: best.item }, score: best.score, tie: 3 });
  }
  if (artistHits.length > 0) {
    const best = artistHits.reduce((a, b) => (b.score > a.score ? b : a));
    candidates.push({ top: { type: 'artist', artist: best.item }, score: best.score, tie: 2 });
  }
  if (playlistHits.length > 0) {
    const best = playlistHits.reduce((a, b) => (b.score > a.score ? b : a));
    candidates.push({ top: { type: 'playlist', playlist: best.item }, score: best.score, tie: 1 });
  }
  candidates.sort((a, b) => b.score - a.score || b.tie - a.tie);

  return {
    query,
    songs,
    albums: albumResults,
    artists: artistResults,
    playlists: playlistResults,
    top: candidates[0]?.top ?? null
  };
}

export function searchTotal(results: SearchResults): number {
  return results.songs.length + results.albums.length + results.artists.length + results.playlists.length;
}
