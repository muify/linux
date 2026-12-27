import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { formatBytes, formatDuration, formatLongDuration } from '../../../shared/library';
import { validateHttpsUrl } from '../../../shared/network';
import type { LegalSourceMatch } from '../../../shared/smart-match';
import type { TorrentPickResult } from '../../../shared/api';
import type { TorrentSearchHit } from '../../../shared/torrent';
import { useLibrary } from '../state/library';
import { useToast } from '../state/toast';
import { useUI } from '../state/ui';
import { cleanErrorMessage, safeWebLink } from '../utils';
import { CoverArt } from './CoverArt';
import {
  AlertIcon,
  CheckCircleIcon,
  CloseIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  InfoIcon,
  LinkIcon,
  RefreshIcon,
  SearchIcon,
  ShieldIcon
} from './Icons';
import { Modal } from './Modal';

function qualityLabel(quality: string): string {
  switch (quality) {
    case 'hi_res':
      return 'Hi-Res';
    case 'lossless':
      return 'Lossless';
    case 'high':
      return 'High';
    case 'mp3':
      return 'MP3';
    default:
      return 'Audio';
  }
}

// ---------------------------------------------------------------------------
// Direct URL import
// ---------------------------------------------------------------------------

export function DirectUrlModal({
  attachTrackId,
  initialTitle,
  initialArtist,
  initialAlbum,
  onClose
}: {
  attachTrackId?: string;
  initialTitle?: string;
  initialArtist?: string;
  initialAlbum?: string;
  onClose: () => void;
}) {
  const { tracksById, downloadDirectUrl } = useLibrary();
  const existing = attachTrackId ? tracksById[attachTrackId] : undefined;
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState(existing?.title ?? initialTitle ?? '');
  const [artist, setArtist] = useState(existing?.artist ?? initialArtist ?? '');
  const [album, setAlbum] = useState(existing?.album ?? initialAlbum ?? '');
  const [rights, setRights] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const validation = validateHttpsUrl(url);
    if (!validation.ok) {
      setError(validation.error ?? 'Enter a valid https:// audio link.');
      return;
    }
    if (!rights) {
      setError('Confirm that you have the right to download and keep this audio.');
      return;
    }
    setError(null);
    setBusy(true);
    const ok = await downloadDirectUrl({
      url: validation.url ?? url.trim(),
      title: title.trim() || undefined,
      artist: artist.trim() || undefined,
      album: album.trim() || undefined,
      attachTrackId
    });
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <Modal
      title={existing ? `Attach audio to “${existing.title}”` : 'Add audio from a direct link'}
      description="Download an audio file from a direct https:// link you have the right to save. Muify checks the response is real audio before importing it."
      onClose={onClose}
      size="md"
      footer={
        <>
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="submit"
            form="direct-url-form"
            className="btn btn--primary"
            disabled={busy || url.trim().length === 0 || !rights}
          >
            <DownloadIcon size={16} />
            {busy ? 'Starting…' : 'Download audio'}
          </button>
        </>
      }
    >
      <form id="direct-url-form" className="form-stack" onSubmit={(event) => void handleSubmit(event)} noValidate>
        <label className="field">
          <span className="field__label">Audio URL</span>
          <input
            className="input"
            type="url"
            value={url}
            onChange={(event) => {
              setUrl(event.target.value);
              if (error) setError(null);
            }}
            placeholder="https://example.org/track.mp3"
            autoComplete="off"
            spellCheck={false}
            data-autofocus
            aria-invalid={Boolean(error)}
          />
          <span className="field__hint field__hint--left">Only direct https:// links to audio files are accepted.</span>
        </label>
        <div className="source-form__grid">
          <label className="field">
            <span className="field__label">
              Title <span className="field__optional">optional</span>
            </span>
            <input className="input" type="text" value={title} onChange={(event) => setTitle(event.target.value)} maxLength={300} />
          </label>
          <label className="field">
            <span className="field__label">
              Artist <span className="field__optional">optional</span>
            </span>
            <input className="input" type="text" value={artist} onChange={(event) => setArtist(event.target.value)} maxLength={300} />
          </label>
          <label className="field">
            <span className="field__label">
              Album <span className="field__optional">optional</span>
            </span>
            <input className="input" type="text" value={album} onChange={(event) => setAlbum(event.target.value)} maxLength={300} />
          </label>
        </div>
        <label className="rights-confirm">
          <input
            type="checkbox"
            checked={rights}
            onChange={(event) => {
              setRights(event.target.checked);
              if (error) setError(null);
            }}
          />
          <span>
            <strong>I have the right to download and keep this audio.</strong>
            <span>Muify saves the file to your device and keeps it in your local library.</span>
          </span>
        </label>
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Legal source finder
// ---------------------------------------------------------------------------

function verdictLabel(verdict: LegalSourceMatch['verdict']): string {
  switch (verdict) {
    case 'exact':
      return 'Exact match';
    case 'strong':
      return 'Strong match';
    case 'possible':
      return 'Possible match';
    default:
      return 'Low match';
  }
}

export function LegalSourcesModal({ trackId, onClose }: { trackId: string; onClose: () => void }) {
  const { tracksById, settings } = useLibrary();
  const { openModal } = useUI();
  const { toast } = useToast();
  const [sources, setSources] = useState<LegalSourceMatch[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyIndex, setBusyIndex] = useState<number | null>(null);
  const [downloaded, setDownloaded] = useState<Set<number>>(new Set());
  const track = tracksById[trackId];

  useEffect(() => {
    let alive = true;
    setSources(null);
    setError(null);
    window.muify
      .findLegalSources(trackId)
      .then((results) => {
        if (alive) setSources(results);
      })
      .catch((reason: unknown) => {
        if (alive) setError(cleanErrorMessage(reason, 'Licensed sources could not be searched right now.'));
      });
    return () => {
      alive = false;
    };
  }, [trackId]);

  if (!track) return null;

  const downloadMatch = async (match: LegalSourceMatch, index: number) => {
    if (busyIndex !== null) return;
    setBusyIndex(index);
    try {
      const task = await window.muify.downloadArchiveMatch(trackId, match);
      setDownloaded((current) => new Set(current).add(index));
      toast(`Downloading “${task.title || match.track.title}” from Internet Archive…`, 'success');
    } catch (reason) {
      toast(cleanErrorMessage(reason, 'That source could not be downloaded.'), 'error');
    } finally {
      setBusyIndex(null);
    }
  };

  return (
    <Modal
      title="Find exact licensed source"
      description={`Searching Creative Commons / public-domain collections for “${track.title}” by ${track.artist}.`}
      onClose={onClose}
      size="lg"
      footer={
        <>
          {settings.torrentsEnabled ? (
            <button
              type="button"
              className="btn btn--outline"
              onClick={() => openModal({ type: 'torrents', query: `${track.artist} ${track.title}`.trim() })}
            >
              <SearchIcon size={16} />
              Search torrents
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn--outline"
            onClick={() => openModal({ type: 'directUrl', attachTrackId: track.id, title: track.title, artist: track.artist, album: track.album })}
          >
            <LinkIcon size={16} />
            Attach audio from link
          </button>
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            Close
          </button>
        </>
      }
    >
      <div className="legal-target">
        <CoverArt kind="track" coverId={track.coverId} coverUrl={track.coverUrl} seed={track.album} className="legal-target__art" />
        <div>
          <strong>{track.title}</strong>
          <span>
            {track.artist}
            {track.album ? ` · ${track.album}` : ''}
            {track.durationMs > 0 ? ` · ${formatDuration(track.durationMs)}` : ''}
          </span>
        </div>
      </div>

      {sources === null && !error ? (
        <div className="source-loading" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          Searching Internet Archive netlabels and public-domain collections…
        </div>
      ) : error ? (
        <div className="settings-callout settings-callout--error" role="alert">
          <span className="settings-callout__icon" aria-hidden="true">
            <AlertIcon size={20} />
          </span>
          <div>
            <strong>Couldn’t search licensed sources</strong>
            <p>{error}</p>
          </div>
        </div>
      ) : sources && sources.length === 0 ? (
        <div className="panel-empty">
          <span className="panel-empty__icon" aria-hidden="true">
            <ShieldIcon size={24} />
          </span>
          <p className="panel-empty__title">No licensed match found</p>
          <p className="panel-empty__text">
            No exact Creative Commons or public-domain match turned up. You can attach a link to audio you have the right to use,
            search the Internet Archive yourself, or enable torrent search in Settings → Music sources.
          </p>
        </div>
      ) : (
        <ul className="source-results" aria-label="Licensed source matches">
          {sources!.map((match, index) => (
            <li key={`${match.identifier}-${match.track.fileName}`} className="source-result">
              <div className="source-result__head">
                <span className={`match-badge match-badge--${match.verdict}`}>{verdictLabel(match.verdict)}</span>
                <span className="source-result__confidence">{Math.round(match.confidence * 100)}% confidence</span>
                {match.pinnable ? <span className="source-result__pin">Auto-download eligible</span> : null}
              </div>
              <div className="source-result__body">
                <strong>{match.track.title}</strong>
                <span>
                  {match.track.artists.join(', ') || track.artist} · {match.itemTitle}
                  {match.track.durationMs > 0 ? ` · ${formatDuration(match.track.durationMs)}` : ''}
                </span>
                <span className="source-result__meta">
                  {match.track.license} · {formatBytes(match.track.sizeBytes)}
                  {match.reasons.length > 0 ? ` · ${match.reasons.join(', ')}` : ''}
                </span>
                {match.track.attribution ? <span className="source-result__attribution">{match.track.attribution}</span> : null}
              </div>
              <div className="source-result__actions">
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  disabled={busyIndex !== null || downloaded.has(index)}
                  onClick={() => void downloadMatch(match, index)}
                >
                  {downloaded.has(index) ? <CheckCircleIcon size={15} /> : <DownloadIcon size={15} />}
                  {downloaded.has(index) ? 'Queued' : busyIndex === index ? 'Starting…' : 'Download'}
                </button>
                <button
                  type="button"
                  className="btn btn--outline btn--sm"
                  onClick={() => safeWebLink(match.itemPageUrl || match.track.sourceUrl)}
                >
                  <ExternalLinkIcon size={15} />
                  Source
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Torrents (opt-in)
// ---------------------------------------------------------------------------

export function TorrentsModal({ initialQuery, onClose }: { initialQuery?: string; onClose: () => void }) {
  const { settings, updateSettings } = useLibrary();
  const { toast } = useToast();
  const [confirmed, setConfirmed] = useState(false);
  const [enabling, setEnabling] = useState(false);
  const [query, setQuery] = useState(initialQuery ?? '');
  const [hits, setHits] = useState<TorrentSearchHit[] | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [searching, setSearching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState('');
  const [linkError, setLinkError] = useState<string | null>(null);
  const [pick, setPick] = useState<TorrentPickResult | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const enabled = settings.torrentsEnabled;

  const runSearch = async (rawQuery?: string) => {
    const q = (rawQuery ?? query).trim();
    if (q.length < 2) {
      toast('Type at least 2 characters to search torrents.', 'info');
      return;
    }
    setQuery(q);
    setSearching(true);
    setErrors([]);
    try {
      const result = await window.muify.torrentSearch(q);
      setHits(result.hits);
      setErrors(result.errors);
    } catch (reason) {
      setHits([]);
      setErrors([cleanErrorMessage(reason, 'Torrent search failed.')]);
    } finally {
      setSearching(false);
    }
  };

  useEffect(() => {
    if (enabled && initialQuery && initialQuery.trim().length >= 2) {
      void runSearch(initialQuery);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);

  const enable = async () => {
    if (!confirmed || enabling) return;
    setEnabling(true);
    const ok = await updateSettings({ torrentsEnabled: true });
    setEnabling(false);
    if (ok) toast('Torrent search is enabled. Only download content you have the right to use.', 'info');
  };

  const addMagnetHit = async (hit: TorrentSearchHit) => {
    if (busy) return;
    setBusy(true);
    try {
      const task = await window.muify.torrentAddMagnet(hit.magnetUri, {
        name: hit.title,
        originLabel: hit.providerName,
        sourcePageUrl: hit.sourceUrl
      });
      toast(`Added “${task.name}” — audio files will be imported when complete.`, 'success');
      onClose();
    } catch (reason) {
      toast(cleanErrorMessage(reason, 'That torrent could not be added.'), 'error');
    } finally {
      setBusy(false);
    }
  };

  const addLink = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const value = link.trim();
    if (!value) return;
    setLinkError(null);
    if (value.toLowerCase().startsWith('magnet:')) {
      setBusy(true);
      try {
        const task = await window.muify.torrentAddMagnet(value);
        toast(`Added “${task.name}” — selecting audio files automatically.`, 'success');
        setLink('');
        onClose();
      } catch (reason) {
        setLinkError(cleanErrorMessage(reason, 'That magnet link could not be added.'));
      } finally {
        setBusy(false);
      }
      return;
    }
    const validation = validateHttpsUrl(value);
    if (!validation.ok || !validation.url) {
      setLinkError(validation.error ?? 'Enter a magnet link or https:// .torrent URL.');
      return;
    }
    setBusy(true);
    try {
      const task = await window.muify.torrentAddUrl(validation.url);
      toast(`Added “${task.name}” — audio files will be imported when complete.`, 'success');
      setLink('');
      onClose();
    } catch (reason) {
      setLinkError(cleanErrorMessage(reason, 'That torrent link could not be added.'));
    } finally {
      setBusy(false);
    }
  };

  const pickFile = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await window.muify.torrentPickFile();
      if (result) {
        setPick(result);
        setSelected(new Set(result.defaultSelection));
      }
    } catch (reason) {
      toast(cleanErrorMessage(reason, 'That .torrent file could not be opened.'), 'error');
    } finally {
      setBusy(false);
    }
  };

  const confirmPick = async () => {
    if (!pick || busy) return;
    if (selected.size === 0) {
      toast('Select at least one audio file.', 'error');
      return;
    }
    setBusy(true);
    try {
      const task = await window.muify.torrentAddFile(pick.filePath, {
        name: pick.name,
        selectedIndices: [...selected].sort((a, b) => a - b),
        originLabel: 'Torrent file'
      });
      toast(`Added “${task.name}” to Downloads.`, 'success');
      onClose();
    } catch (reason) {
      toast(cleanErrorMessage(reason, 'That torrent could not be added.'), 'error');
    } finally {
      setBusy(false);
    }
  };

  const audioFiles = useMemo(() => pick?.preview.files.filter((file) => file.audio) ?? [], [pick]);

  if (!enabled) {
    return (
      <Modal title="Enable torrent search?" onClose={onClose} size="md">
        <div className="rights-warning">
          <span className="rights-warning__icon" aria-hidden="true">
            <ShieldIcon size={24} />
          </span>
          <div>
            <strong>Torrents are off by default</strong>
            <p>
              Muify does not host or provide copyrighted content. Torrent search queries public indexes and downloads files from
              other peers. Only search for and download music you have the legal right to obtain, and follow the laws where you
              live.
            </p>
          </div>
        </div>
        <label className="rights-confirm">
          <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} data-autofocus />
          <span>
            <strong>I understand I am responsible for what I download.</strong>
            <span>I will only use torrent search for legal, licensed or public-domain audio.</span>
          </span>
        </label>
        <div className="source-actions">
          <button type="button" className="btn btn--primary" disabled={!confirmed || enabling} onClick={() => void enable()}>
            {enabling ? 'Enabling…' : 'Enable torrent search'}
          </button>
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            Cancel
          </button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      title="Torrent search"
      description="Search public indexes and add a torrent. Only audio files are downloaded and imported into Local Files. You are responsible for having the right to download the content."
      onClose={onClose}
      size="lg"
      footer={
        <button type="button" className="btn btn--ghost" onClick={onClose}>
          Close
        </button>
      }
    >
      {pick ? (
        <div className="torrent-pick">
          <div className="torrent-pick__head">
            <div>
              <strong>{pick.preview.name}</strong>
              <span>
                {formatBytes(pick.preview.totalBytes)} · {pick.preview.files.length} files · select audio to download
              </span>
            </div>
            <button type="button" className="icon-btn" onClick={() => setPick(null)} aria-label="Cancel file selection">
              <CloseIcon size={18} />
            </button>
          </div>
          {audioFiles.length === 0 ? (
            <p className="form-error" role="alert">
              This torrent does not contain supported audio files.
            </p>
          ) : (
            <ul className="torrent-files" aria-label="Audio files in torrent">
              {audioFiles.map((file) => (
                <li key={file.index}>
                  <label className="torrent-file">
                    <input
                      type="checkbox"
                      checked={selected.has(file.index)}
                      onChange={(event) => {
                        setSelected((current) => {
                          const next = new Set(current);
                          if (event.target.checked) next.add(file.index);
                          else next.delete(file.index);
                          return next;
                        });
                      }}
                    />
                    <span className="torrent-file__path" title={file.path}>
                      {file.path}
                    </span>
                    <span className="torrent-file__size">{formatBytes(file.sizeBytes)}</span>
                  </label>
                </li>
              ))}
            </ul>
          )}
          <div className="source-actions">
            <button type="button" className="btn btn--primary" disabled={busy || selected.size === 0} onClick={() => void confirmPick()}>
              <DownloadIcon size={16} />
              {busy ? 'Adding…' : `Download ${selected.size} audio ${selected.size === 1 ? 'file' : 'files'}`}
            </button>
            <button type="button" className="btn btn--outline" onClick={() => setPick(null)} disabled={busy}>
              Back
            </button>
          </div>
        </div>
      ) : (
        <>
          <form
            className="picker-search picker-search--sticky"
            onSubmit={(event) => {
              event.preventDefault();
              void runSearch();
            }}
            role="search"
          >
            <SearchIcon size={18} className="picker-search__icon" />
            <input
              className="picker-search__input"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search artist, album or track + quality"
              aria-label="Search torrents"
              spellCheck={false}
              data-autofocus
            />
            <button type="submit" className="btn btn--primary btn--sm" disabled={searching || query.trim().length < 2}>
              {searching ? 'Searching…' : 'Search'}
            </button>
          </form>

          <div className="torrent-add-row">
            <button type="button" className="btn btn--outline btn--sm" onClick={() => void pickFile()} disabled={busy}>
              <DownloadIcon size={15} />
              Add .torrent file
            </button>
            <form className="torrent-link-form" onSubmit={(event) => void addLink(event)}>
              <input
                className="input"
                type="text"
                value={link}
                onChange={(event) => {
                  setLink(event.target.value);
                  if (linkError) setLinkError(null);
                }}
                placeholder="magnet:?xt=… or https://…/file.torrent"
                aria-label="Magnet link or .torrent URL"
                spellCheck={false}
              />
              <button type="submit" className="btn btn--outline btn--sm" disabled={busy || link.trim().length === 0}>
                Add
              </button>
            </form>
          </div>
          {linkError ? (
            <p className="form-error" role="alert">
              {linkError}
            </p>
          ) : null}

          {searching ? (
            <div className="source-loading" role="status" aria-live="polite">
              <span className="spinner" aria-hidden="true" />
              Searching Torrents-CSV, BT4G, Knaben and apibay…
            </div>
          ) : hits === null ? (
            <p className="modal-note">Search results are ranked by audio quality and seeders, with obvious junk filtered out.</p>
          ) : hits.length === 0 ? (
            <p className="picker-empty">No audio torrents matched “{query.trim()}”.</p>
          ) : (
            <ul className="torrent-results" aria-label="Torrent search results">
              {hits.slice(0, 30).map((hit) => (
                <li key={hit.id} className="torrent-result">
                  <div className="torrent-result__body">
                    <strong title={hit.title}>{hit.title}</strong>
                    <span className="torrent-result__meta">
                      <span className={`quality-badge quality-badge--${hit.quality}`}>{qualityLabel(hit.quality)}</span>
                      {hit.providerName} · {formatBytes(hit.sizeBytes)}
                      {hit.seeders !== null ? ` · ${hit.seeders} seeders` : ''}
                    </span>
                  </div>
                  <div className="torrent-result__actions">
                    {hit.sourceUrl ? (
                      <button type="button" className="btn btn--ghost btn--sm" onClick={() => safeWebLink(hit.sourceUrl)} title="Open source page">
                        <ExternalLinkIcon size={14} />
                      </button>
                    ) : null}
                    <button type="button" className="btn btn--primary btn--sm" disabled={busy} onClick={() => void addMagnetHit(hit)}>
                      <DownloadIcon size={14} />
                      Add
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {errors.length > 0 ? (
            <p className="settings-note settings-note--warn">
              Some providers could not be reached: {errors.join(' ')}
            </p>
          ) : null}
          <p className="settings-note">
            Torrent downloads appear in Downloads and can be paused or removed there. Audio files are imported into Local Files
            when complete. You can turn torrents off any time in Settings → Music sources.
          </p>
        </>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Track info / provenance
// ---------------------------------------------------------------------------

export function TrackInfoModal({ trackId, onClose }: { trackId: string; onClose: () => void }) {
  const { tracksById, isLiked, enrichTrack } = useLibrary();
  const { toast } = useToast();
  const track = tracksById[trackId];
  if (!track) return null;
  const rows: Array<[string, string]> = [
    ['Title', track.title],
    ['Artist', track.artist],
    ['Album', track.album],
    ['Album artist', track.albumArtist || '—'],
    ['Track / disc', `${track.trackNumber ?? '—'} / ${track.discNumber ?? '—'}`],
    ['Year', track.year ? String(track.year) : '—'],
    ['Release date', track.releaseDate ?? '—'],
    ['Album type', track.albumType ?? '—'],
    ['Genre', track.genre ?? '—'],
    ['Genres', track.genres && track.genres.length > 0 ? track.genres.join(', ') : '—'],
    ['Label', track.label ?? '—'],
    ['Duration', track.durationMs > 0 ? formatLongDuration(track.durationMs) : '—'],
    ['Format', track.format || '—'],
    ['Source', track.source ?? 'local'],
    ['File', track.path || 'Not downloaded (metadata only)'],
    ['Size', track.size > 0 ? formatBytes(track.size) : '—'],
    ['ISRC', track.isrc ?? '—'],
    ['MusicBrainz ID', track.mbid ?? '—'],
    ['License', track.license ?? track.cloud?.license ?? '—'],
    ['Attribution', track.attribution ?? '—'],
    ['Enriched by', track.enrichmentSources && track.enrichmentSources.length > 0 ? `${track.enrichmentSources.join(', ')} (${Math.round((track.enrichmentConfidence ?? 0) * 100)}%)` : '—']
  ];
  const sourceLink = track.sourceUrl ?? track.cloud?.sourceUrl ?? null;
  const copy = async () => {
    const text = [
      `${track.title} — ${track.artist}`,
      track.album ? `Album: ${track.album}` : '',
      track.isrc ? `ISRC: ${track.isrc}` : '',
      sourceLink ? `Source: ${sourceLink}` : ''
    ]
      .filter(Boolean)
      .join('\n');
    const ok = await window.muify.copyText(text);
    toast(ok ? 'Track info copied.' : 'Track info could not be copied.', ok ? 'success' : 'error');
  };

  return (
    <Modal
      title="Track info"
      onClose={onClose}
      size="md"
      footer={
        <>
          <button type="button" className="btn btn--outline" onClick={() => void enrichTrack(track.id, true)}>
            <RefreshIcon size={16} />
            Refresh metadata
          </button>
          <button type="button" className="btn btn--outline" onClick={() => void copy()}>
            <CopyIcon size={16} />
            Copy info
          </button>
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            Close
          </button>
        </>
      }
    >
      <div className="legal-target">
        <CoverArt kind="track" coverId={track.coverId} coverUrl={track.coverUrl} seed={track.album} className="legal-target__art" />
        <div>
          <strong>{track.title}</strong>
          <span>
            {track.artist} · {track.album || 'Unknown album'} {isLiked(track.id) ? '· Liked' : ''}
          </span>
        </div>
      </div>
      <dl className="info-list">
        {rows.map(([label, value]) => (
          <div key={label} className="info-list__row">
            <dt>{label}</dt>
            <dd className={label === 'File' || label === 'Attribution' ? 'selectable' : undefined} title={value}>
              {value}
            </dd>
          </div>
        ))}
      </dl>
      {sourceLink ? (
        <button type="button" className="btn btn--outline btn--sm" onClick={() => safeWebLink(sourceLink)}>
          <ExternalLinkIcon size={15} />
          Open source page
        </button>
      ) : null}
      {track.previewUrl ? (
        <p className="modal-note">
          <InfoIcon size={14} /> Preview available at the source page.
        </p>
      ) : null}
    </Modal>
  );
}
