import { coverIdForUrl } from './covers';
import type { AlbumProfile, ArtistProfile } from './enrichment';
import type { Album, Artist } from './types';

/**
 * Single cover-resolution rule shared by every surface (search results, cards,
 * detail heroes, quick tiles). Keeping this in one place is what makes the same
 * artist/album show the same image everywhere in the app.
 */
export interface CoverRef {
  coverId: string | null;
  coverUrl: string | null;
}

function pairFrom(url: string | null | undefined, coverId: string | null | undefined): CoverRef {
  const cleanUrl = typeof url === 'string' && url.trim().length > 0 ? url.trim() : null;
  const derived = cleanUrl ? coverIdForUrl(cleanUrl) : null;
  if (derived) return { coverId: derived, coverUrl: cleanUrl };
  const storedId = typeof coverId === 'string' && coverId.trim().length > 0 ? coverId.trim() : null;
  return { coverId: storedId, coverUrl: cleanUrl };
}

export function albumCoverRef(
  album: Pick<Album, 'coverId'>,
  profile?: Pick<AlbumProfile, 'coverUrl' | 'coverId'> | null
): CoverRef {
  const profilePair = pairFrom(profile?.coverUrl, profile?.coverId);
  if (profilePair.coverId) return profilePair;
  return pairFrom(null, album.coverId);
}

export function artistCoverRef(
  artist: Pick<Artist, 'coverId'>,
  profile?: Pick<ArtistProfile, 'imageUrl' | 'coverId'> | null
): CoverRef {
  const profilePair = pairFrom(profile?.imageUrl, profile?.coverId);
  if (profilePair.coverId) return profilePair;
  return pairFrom(null, artist.coverId);
}
