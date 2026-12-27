import { useEffect, useMemo, useRef, useState } from 'react';
import { compareText, normalizeText, resolveTracks, songCountLabel } from '../../../shared/library';
import { SectionHeader } from '../components/Cards';
import { DetailActions } from '../components/DetailActions';
import { CoverArt } from '../components/CoverArt';
import { EmptyState } from '../components/EmptyState';
import {
  AlbumIcon,
  DownloadIcon,
  ExternalLinkIcon,
  HeartIcon,
  MicIcon,
  RefreshIcon,
  SearchIcon
} from '../components/Icons';
import { AlbumCard } from '../components/LibraryCards';
import { useArtistMenu } from '../components/menus';
import { NotFound } from '../components/NotFound';
import { TrackList } from '../components/TrackList';
import { useActivity } from '../state/activity';
import { useLibrary } from '../state/library';
import { useNavigation, useSearch } from '../state/navigation';
import { usePlayer } from '../state/player';
import { safeWebLink } from '../utils';

export function ArtistScreen({ artistId }: { artistId: string }) {
  const {
    artists,
    albums,
    tracksById,
    enrichment,
    enrichArtist,
    isLiked,
    isTrackPlayable,
    smartDownloadTracks,
    history
  } = useLibrary();
  const { enrichmentProgress } = useActivity();
  const { state, currentTrack, playContext, togglePlay, shufflePlay } = usePlayer();
  const { navigate } = useNavigation();
  const { openSearch } = useSearch();
  const artistMenu = useArtistMenu();
  const artist = artists.find((item) => item.id === artistId);
  const profile = enrichment.artists[artistId] ?? null;
  const requestedRef = useRef<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [showAllPopular, setShowAllPopular] = useState(false);

  useEffect(() => {
    if (!artist) return;
    if (requestedRef.current === artist.id) return;
    requestedRef.current = artist.id;
    void enrichArtist(artist.id, artist.name);
  }, [artist, enrichArtist]);

  useEffect(() => {
    if (artist) document.title = `${artist.name} • Muify`;
  }, [artist]);

  const tracks = useMemo(() => (artist ? resolveTracks(artist.trackIds, tracksById) : []), [artist, tracksById]);
  const artistAlbums = useMemo(() => {
    if (!artist) return [];
    const ids = new Set(artist.albumIds);
    return albums
      .filter((album) => ids.has(album.id))
      .slice()
      .sort((a, b) => (b.year ?? 9999) - (a.year ?? 9999) || compareText(a.title, b.title));
  }, [artist, albums]);

  if (!artist) {
    return (
      <NotFound
        title="Artist not found"
        message="There are no songs by this artist in your library right now. They may have been removed from a music folder."
      />
    );
  }

  const playableIds = tracks.filter((track) => isTrackPlayable(track)).map((track) => track.id);
  const missingIds = tracks.filter((track) => !isTrackPlayable(track)).map((track) => track.id);
  const likedTracks = tracks.filter((track) => isLiked(track.id));
  const downloadedTracks = tracks.filter((track) => Boolean(track.path));
  const recentInput = { type: 'artist' as const, id: artist.id };
  const recent = state.recentlyPlayed[0] ?? null;
  const active = Boolean(recent && recent.type === 'artist' && recent.id === artist.id && currentTrack && playableIds.includes(currentTrack.id));
  const playing = active && state.isPlaying;
  const enriching = enrichmentProgress.running && enrichmentProgress.currentLabel === artist.name;
  const genres = profile?.genres && profile.genres.length > 0 ? profile.genres : artist.genre ? [artist.genre] : [];
  const bio = profile?.bio || profile?.shortBio || '';

  const popularTracks = useMemo(() => {
    const scored = tracks
      .map((track, index) => ({
        track,
        score: (history.playCounts[track.id] ?? 0) * 10 + (isLiked(track.id) ? 3 : 0) - index * 0.001
      }))
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.track);
    return showAllPopular ? scored : scored.slice(0, 5);
  }, [history.playCounts, isLiked, showAllPopular, tracks]);

  const localAlbumKeys = useMemo(
    () => new Set(artistAlbums.map((album) => normalizeText(album.title))),
    [artistAlbums]
  );
  const discography = useMemo(() => {
    const releases = (profile?.discography ?? []).slice(0, 40);
    const seen = new Set<string>();
    return releases.filter((release) => {
      const key = `${normalizeText(release.title)}:${release.year ?? ''}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [profile?.discography]);

  const handlePlay = () => {
    if (playableIds.length === 0) {
      if (missingIds.length > 0) void smartDownloadTracks(missingIds, 25);
      return;
    }
    if (active) togglePlay();
    else playContext(playableIds, { recent: recentInput });
  };
  const handleShuffle = () => {
    if (playableIds.length === 0) return;
    shufflePlay(playableIds, { recent: recentInput });
  };
  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    await enrichArtist(artist.id, artist.name, true);
    setRefreshing(false);
  };

  const sourceLinks = profile?.sourceUrls ? Object.entries(profile.sourceUrls) : [];

  return (
    <div className="screen detail-screen artist-screen">
      <header className="detail-hero detail-hero--artist">
        <CoverArt
          kind="artist"
          coverId={artist.coverId ?? profile?.coverId ?? null}
          coverUrl={profile?.imageUrl ?? null}
          seed={artist.id}
          className="detail-hero__art detail-hero__art--round"
          alt={`${artist.name}`}
        />
        <div className="detail-hero__info">
          <p className="detail-hero__type">Artist</p>
          <h1 className="detail-hero__title">{artist.name}</h1>
          <p className="detail-hero__meta">
            <span>{songCountLabel(tracks.length)}</span>
            <span className="dot" aria-hidden="true">•</span>
            <span>{artistAlbums.length} {artistAlbums.length === 1 ? 'album' : 'albums'}</span>
            {profile?.country || profile?.area ? (
              <>
                <span className="dot" aria-hidden="true">•</span>
                <span>{profile.area || profile.country}</span>
              </>
            ) : null}
            {profile?.formedYear ? (
              <>
                <span className="dot" aria-hidden="true">•</span>
                <span>Formed {profile.formedYear}</span>
              </>
            ) : null}
          </p>
          {genres.length > 0 ? (
            <p className="detail-hero__meta artist-genres">
              {genres.map((genre) => (
                <span key={genre} className="meta-chip">
                  {genre}
                </span>
              ))}
            </p>
          ) : null}
          {bio ? <p className="detail-hero__desc artist-bio">{bio}</p> : null}
          {profile?.members && profile.members.length > 0 ? (
            <p className="detail-hero__meta artist-members">
              <strong>Members:</strong> {profile.members.slice(0, 12).join(', ')}
              {profile.members.length > 12 ? ` +${profile.members.length - 12} more` : ''}
            </p>
          ) : null}
          {sourceLinks.length > 0 ? (
            <div className="artist-source-links">
              {sourceLinks.slice(0, 4).map(([name, url]) => (
                <button key={name} type="button" className="btn btn--ghost btn--sm" onClick={() => safeWebLink(url)}>
                  <ExternalLinkIcon size={14} />
                  {name}
                </button>
              ))}
            </div>
          ) : null}
          {enriching ? (
            <p className="album-status" role="status">
              <span className="spinner" aria-hidden="true" /> Loading artist profile…
            </p>
          ) : null}
        </div>
      </header>

      <DetailActions
        active={active}
        playing={playing}
        canPlay={playableIds.length > 0 || missingIds.length > 0}
        onPlay={handlePlay}
        onShuffle={handleShuffle}
        onMore={(button) => artistMenu.openFromButton(button, artist)}
        moreLabel={`More options for ${artist.name}`}
      >
        <button
          type="button"
          className="btn btn--outline detail-actions__add"
          disabled={missingIds.length === 0}
          onClick={() => void smartDownloadTracks(missingIds.length > 0 ? missingIds : tracks.map((track) => track.id), 25)}
        >
          <DownloadIcon size={18} />
          {missingIds.length > 0 ? `Download best matches (${missingIds.length})` : 'Download best matches'}
        </button>
        <button type="button" className="btn btn--ghost detail-actions__add" onClick={() => void handleRefresh()} disabled={refreshing || enriching}>
          <RefreshIcon size={18} className={refreshing || enriching ? 'spin' : undefined} />
          {refreshing ? 'Refreshing…' : 'Refresh info'}
        </button>
      </DetailActions>

      <div className="detail-body">
        <section className="artist-collection-bars" aria-label="Artist collections">
          <button
            type="button"
            className="artist-stat-bar artist-stat-bar--liked"
            onClick={() => navigate({ name: 'collection', artistId: artist.id, kind: 'liked' })}
          >
            <span className="artist-stat-bar__icon" aria-hidden="true">
              <HeartIcon size={20} filled />
            </span>
            <span className="artist-stat-bar__text">
              <strong>{likedTracks.length}</strong>
              <span>Liked by you</span>
            </span>
          </button>
          <button
            type="button"
            className="artist-stat-bar artist-stat-bar--downloaded"
            onClick={() => navigate({ name: 'collection', artistId: artist.id, kind: 'downloaded' })}
          >
            <span className="artist-stat-bar__icon" aria-hidden="true">
              <DownloadIcon size={20} />
            </span>
            <span className="artist-stat-bar__text">
              <strong>{downloadedTracks.length}</strong>
              <span>Downloaded on this computer</span>
            </span>
          </button>
        </section>

        {tracks.length > 0 ? (
          <section className="artist-tracks" aria-label={`Popular songs by ${artist.name}`}>
            <SectionHeader
              title="Popular"
              actionLabel={tracks.length > 5 ? (showAllPopular ? 'Show top 5' : `Show all ${tracks.length}`) : undefined}
              onAction={tracks.length > 5 ? () => setShowAllPopular((value) => !value) : undefined}
            />
            <TrackList
              tracks={popularTracks}
              contextIds={tracks.map((track) => track.id)}
              recent={recentInput}
              showAlbum
              showCover
              label={`Popular songs by ${artist.name}`}
            />
          </section>
        ) : (
          <EmptyState
            compact
            icon={<MicIcon size={26} />}
            title="No tracks by this artist yet"
            description="Open an album or search the catalogue to find releases and download tracks."
            actions={
              <button type="button" className="btn btn--outline" onClick={() => openSearch({ query: artist.name })}>
                <SearchIcon size={18} />
                Search for {artist.name}
              </button>
            }
          />
        )}

        {artistAlbums.length > 0 ? (
          <section className="home-section" aria-label={`Albums by ${artist.name}`}>
            <SectionHeader title="Discography" />
            <div className="card-grid">
              {artistAlbums.slice(0, 40).map((album) => (
                <AlbumCard key={album.id} album={album} />
              ))}
            </div>
          </section>
        ) : null}

        {discography.length > 0 ? (
          <section className="home-section" aria-label={`${artist.name} discography`}>
            <SectionHeader title="Releases" actionLabel="From metadata providers" />
            <ul className="discography-list">
              {discography.map((release) => {
                const owned = localAlbumKeys.has(normalizeText(release.title));
                const localAlbumId = release.albumId ?? artistAlbums.find((album) => normalizeText(album.title) === normalizeText(release.title))?.id ?? null;
                return (
                  <li key={`${release.mbid ?? release.title}-${release.year ?? ''}`} className="discography-row">
                    <span className="discography-row__icon" aria-hidden="true">
                      <AlbumIcon size={18} />
                    </span>
                    <span className="discography-row__text">
                      <strong>{release.title}</strong>
                      <span>
                        {release.year ?? release.releaseDate?.slice(0, 4) ?? 'Year unknown'} · {release.albumType || 'Release'}
                        {owned ? ' · In your library' : ''}
                      </span>
                    </span>
                    {localAlbumId ? (
                      <button type="button" className="btn btn--outline btn--sm" onClick={() => navigate({ name: 'album', id: localAlbumId })}>
                        Open
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        onClick={() => openSearch({ query: `${artist.name} ${release.title}`.trim() })}
                      >
                        <SearchIcon size={14} />
                        Find
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        {profile?.sources && profile.sources.length > 0 ? (
          <p className="detail-source-note">Artist details from {profile.sources.join(', ')}.</p>
        ) : null}
      </div>
    </div>
  );
}
