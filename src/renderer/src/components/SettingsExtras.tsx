import { useEffect, useState } from 'react';
import { formatBytes } from '../../../shared/library';
import type { StreamCacheStatus } from '../../../shared/cloud';
import type { DownloadQuality, EqualizerPreset } from '../../../shared/types';
import { useActivity } from '../state/activity';
import { useLibrary } from '../state/library';
import { useNavigation } from '../state/navigation';
import { useToast } from '../state/toast';
import { useUI } from '../state/ui';
import {
  CheckCircleIcon,
  DownloadIcon,
  LinkIcon,
  SearchIcon,
  ShieldIcon,
  SparklesIcon
} from './Icons';

const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const EQ_OPTIONS: Array<{ value: EqualizerPreset; label: string }> = [
  { value: 'flat', label: 'Flat' },
  { value: 'bass', label: 'Bass boost' },
  { value: 'rock', label: 'Rock' },
  { value: 'pop', label: 'Pop' },
  { value: 'vocal', label: 'Vocal' },
  { value: 'electronic', label: 'Electronic' }
];
const QUALITY_OPTIONS: Array<{ value: DownloadQuality; label: string }> = [
  { value: 'normal', label: 'Standard — smaller files' },
  { value: 'high', label: 'High — recommended' },
  { value: 'very_high', label: 'Very high — best quality' }
];

export function PlaybackDownloadsSettings() {
  const { settings, updateSettings, streamCacheStatus, clearStreamCache } = useLibrary();
  const [cache, setCache] = useState<StreamCacheStatus | null>(null);
  const [loadingCache, setLoadingCache] = useState(true);
  const [clearingCache, setClearingCache] = useState(false);

  useEffect(() => {
    let alive = true;
    void streamCacheStatus().then((status) => {
      if (!alive) return;
      if (status) setCache(status);
      setLoadingCache(false);
    });
    return () => {
      alive = false;
    };
  }, [streamCacheStatus]);

  const refreshCache = async () => {
    const status = await streamCacheStatus();
    if (status) setCache(status);
  };

  const handleClearCache = async () => {
    if (clearingCache) return;
    setClearingCache(true);
    const cleared = await clearStreamCache();
    if (cleared) await refreshCache();
    setClearingCache(false);
  };

  const cacheSummary = cache
    ? `${formatBytes(cache.bytes)} of ${formatBytes(cache.maxBytes)} · ${cache.entries} ${cache.entries === 1 ? 'entry' : 'entries'}`
    : loadingCache
      ? 'Checking…'
      : 'Unavailable';

  return (
    <section className="settings-card" id="settings-downloads" aria-labelledby="settings-downloads-title">
      <header className="settings-card__head">
        <span className="settings-card__icon" aria-hidden="true">
          <DownloadIcon size={22} />
        </span>
        <div>
          <h2 id="settings-downloads-title">Playback &amp; downloads</h2>
          <p>
            Tune loudness and source quality. Same-format songs stay gapless in both modes, matching the Android player.
          </p>
        </div>
      </header>
      <div className="settings-card__body">
        <label className="switch-row">
          <span className="switch-row__text">
            <strong>Lossless audio quality</strong>
            <span>
              When on, same-format queues keep FLAC/PCM native sample rate, channels and bit depth, and same-rate songs
              stay sample-continuous. Mixed-format or mixed-rate queues automatically use the normalized 48 kHz / 16-bit
              stereo seamless medley chain. When off, every queue uses that normalized chain.
            </span>
          </span>
          <input
            type="checkbox"
            role="switch"
            className="switch"
            checked={settings.losslessAudio}
            onChange={(event) => void updateSettings({ losslessAudio: event.target.checked })}
            aria-label="Lossless audio quality"
          />
        </label>

        <label className="switch-row">
          <span className="switch-row__text">
            <strong>Normalize volume</strong>
            <span>Smooth out loudness differences between tracks using gentle dynamic compression while you listen.</span>
          </span>
          <input
            type="checkbox"
            role="switch"
            className="switch"
            checked={settings.normalizeVolume}
            onChange={(event) => void updateSettings({ normalizeVolume: event.target.checked })}
            aria-label="Normalize volume"
          />
        </label>

        <div className="source-form__grid settings-select-grid">
          <label className="field">
            <span className="field__label">Equalizer</span>
            <select
              className="input"
              value={settings.equalizerPreset}
              onChange={(event) => void updateSettings({ equalizerPreset: event.target.value as EqualizerPreset })}
            >
              {EQ_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field__label">Default playback speed</span>
            <select
              className="input"
              value={String(settings.playbackSpeed)}
              onChange={(event) => void updateSettings({ playbackSpeed: Number(event.target.value) })}
            >
              {SPEED_OPTIONS.map((speed) => (
                <option key={speed} value={String(speed)}>
                  {speed}×
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field__label">Download quality</span>
            <select
              className="input"
              value={settings.downloadQuality}
              onChange={(event) => void updateSettings({ downloadQuality: event.target.value as DownloadQuality })}
            >
              {QUALITY_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            <span className="field__hint field__hint--left">Used when a source offers several encodings.</span>
          </label>
        </div>

        <div className="switch-row">
          <span className="switch-row__text">
            <strong>Stream cache</strong>
            <span>
              Cloud tracks you stream are buffered on disk so replays and the next queued song start instantly. Clearing it
              only removes cached stream data — downloaded files are never touched.
            </span>
          </span>
          <div className="source-actions">
            <span className="settings-summary">{cacheSummary}</span>
            <button
              type="button"
              className="btn btn--outline btn--sm"
              onClick={() => void handleClearCache()}
              disabled={clearingCache || loadingCache || !cache || cache.bytes <= 0}
            >
              {clearingCache ? 'Clearing…' : 'Clear stream cache'}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}

export function EnrichmentPanel() {
  const { enrichment, enrichLibraryMissing, cancelEnrichment } = useLibrary();
  const { enrichmentProgress } = useActivity();
  const running = enrichmentProgress.running;
  const percent =
    enrichmentProgress.total > 0
      ? Math.min(100, Math.round((enrichmentProgress.processed / enrichmentProgress.total) * 100))
      : null;
  const profileCount = Object.keys(enrichment.albums).length + Object.keys(enrichment.artists).length;

  return (
    <div className="enrichment-panel">
      <div className="enrichment-panel__head">
        <span className="enrichment-panel__icon" aria-hidden="true">
          <SparklesIcon size={20} />
        </span>
        <div>
          <strong>Library metadata enrichment</strong>
          <p>
            Fill missing years, genres, labels, MBIDs and cover art from open metadata providers. Local tags are never overwritten.
            {profileCount > 0 ? ` ${profileCount} album/artist profiles cached.` : ''}
          </p>
        </div>
      </div>
      {running ? (
        <div className="scan-panel" role="status" aria-live="polite">
          <div className="scan-panel__row">
            <strong>
              {enrichmentProgress.phase || 'Enriching library'}
              {enrichmentProgress.currentLabel ? ` — ${enrichmentProgress.currentLabel}` : ''}
            </strong>
            <span>{percent !== null ? `${percent}%` : ''}</span>
          </div>
          <div
            className="progress-bar progress-bar--green"
            role="progressbar"
            aria-label="Metadata enrichment progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent ?? undefined}
          >
            <span
              className={cxClass('progress-bar__fill', percent === null && 'progress-bar__fill--indeterminate')}
              style={{ width: percent !== null ? `${Math.max(3, percent)}%` : '35%' }}
            />
          </div>
          <p className="scan-panel__detail">
            {enrichmentProgress.processed} of {enrichmentProgress.total} tracks checked
          </p>
        </div>
      ) : null}
      {enrichmentProgress.summary && !running ? (
        <p className="settings-note">{enrichmentProgress.summary.note || `Updated ${enrichmentProgress.summary.tracksUpdated} tracks.`}</p>
      ) : null}
      <div className="source-actions">
        <button
          type="button"
          className="btn btn--outline"
          disabled={running}
          onClick={() => void enrichLibraryMissing(false)}
        >
          <SparklesIcon size={16} />
          {running ? 'Enriching…' : 'Enrich missing metadata'}
        </button>
        {running ? (
          <button type="button" className="btn btn--ghost" onClick={() => void cancelEnrichment()}>
            Cancel
          </button>
        ) : null}
      </div>
    </div>
  );
}

function cxClass(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

export function ArchiveDiscoverySettings() {
  const { settings, updateSettings } = useLibrary();
  const { navigate } = useNavigation();
  const { openModal } = useUI();
  const { toast } = useToast();

  return (
    <section className="settings-card" id="settings-archive" aria-labelledby="settings-archive-title">
      <header className="settings-card__head">
        <span className="settings-card__icon" aria-hidden="true">
          <SearchIcon size={22} />
        </span>
        <div>
          <h2 id="settings-archive-title">Internet Archive &amp; direct links</h2>
          <p>
            Discover netlabel and public-domain releases from archive.org, or add an audio link you have the right to download.
            Release pages show attribution and licence before downloading.
          </p>
        </div>
      </header>
      <div className="settings-card__body">
        <label className="switch-row">
          <span className="switch-row__text">
            <strong>Include items without a clear CC/PD licence</strong>
            <span>
              Off by default. When off, search and downloads only include items with a recognized Creative Commons or public
              domain licence URL. Enabling this may surface audio you cannot legally redistribute or download — check each
              item’s rights yourself.
            </span>
          </span>
          <input
            type="checkbox"
            role="switch"
            className="switch"
            checked={settings.includeRestrictedLicenses}
            onChange={(event) => {
              void updateSettings({ includeRestrictedLicenses: event.target.checked });
              toast(
                event.target.checked
                  ? 'Restricted archive items are now included — verify licences before downloading.'
                  : 'Archive search is limited to Creative Commons and public-domain items.',
                'info'
              );
            }}
            aria-label="Include items without a clear licence"
          />
        </label>
        <div className="source-actions">
          <button type="button" className="btn btn--primary" onClick={() => navigate({ name: 'archiveSearch' })}>
            <SearchIcon size={16} />
            Browse Internet Archive
          </button>
          <button type="button" className="btn btn--outline" onClick={() => openModal({ type: 'directUrl' })}>
            <LinkIcon size={16} />
            Add from direct link
          </button>
        </div>
      </div>
    </section>
  );
}

export function TorrentSettingsCard() {
  const { settings, updateSettings } = useLibrary();
  const { openModal } = useUI();
  const { toast } = useToast();
  const [confirming, setConfirming] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const enabled = settings.torrentsEnabled;

  const enable = async () => {
    if (!confirmed || busy) return;
    setBusy(true);
    const ok = await updateSettings({ torrentsEnabled: true });
    setBusy(false);
    if (ok) {
      setConfirming(false);
      setConfirmed(false);
      toast('Torrent search enabled. Only download audio you have the right to obtain.', 'info');
    }
  };

  const disable = async () => {
    if (busy) return;
    setBusy(true);
    const ok = await updateSettings({ torrentsEnabled: false });
    setBusy(false);
    if (ok) toast('Torrent search disabled. Existing torrent tasks stay in Downloads.', 'info');
  };

  return (
    <section className="settings-card" id="settings-torrents" aria-labelledby="settings-torrents-title">
      <header className="settings-card__head">
        <span className="settings-card__icon" aria-hidden="true">
          <ShieldIcon size={22} />
        </span>
        <div>
          <h2 id="settings-torrents-title">Torrents (opt-in)</h2>
          <p>
            Muify does not host or provide copyrighted content. Torrent search is off unless you explicitly enable it, and you
            remain responsible for only downloading music you have the legal right to obtain.
          </p>
        </div>
      </header>
      <div className="settings-card__body">
        {enabled ? (
          <>
            <div className="source-headline">
              <span className="source-status source-status--connected">
                <span className="source-status__dot" aria-hidden="true" />
                Torrent search is enabled
              </span>
            </div>
            <div className="source-actions">
              <button type="button" className="btn btn--outline" onClick={() => openModal({ type: 'torrents' })}>
                <SearchIcon size={16} />
                Open torrent search
              </button>
              <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => void disable()}>
                Disable torrents
              </button>
            </div>
          </>
        ) : confirming ? (
          <div className="torrent-confirm">
            <div className="rights-warning">
              <span className="rights-warning__icon" aria-hidden="true">
                <ShieldIcon size={22} />
              </span>
              <div>
                <strong>Before you enable torrents</strong>
                <p>
                  Torrent results come from public indexes and files are shared by peers. Downloading or sharing copyrighted
                  material without permission may be illegal where you live.
                </p>
              </div>
            </div>
            <label className="rights-confirm">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
                data-autofocus
              />
              <span>
                <strong>I understand I am responsible for what I download.</strong>
                <span>I will only use torrent search for licensed, public-domain or otherwise permitted audio.</span>
              </span>
            </label>
            <div className="source-actions">
              <button type="button" className="btn btn--primary" disabled={!confirmed || busy} onClick={() => void enable()}>
                <CheckCircleIcon size={16} />
                {busy ? 'Enabling…' : 'Enable torrent search'}
              </button>
              <button
                type="button"
                className="btn btn--ghost"
                disabled={busy}
                onClick={() => {
                  setConfirming(false);
                  setConfirmed(false);
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="source-headline">
              <span className="source-status source-status--idle">
                <span className="source-status__dot" aria-hidden="true" />
                Torrent search is off
              </span>
            </div>
            <div className="source-actions">
              <button type="button" className="btn btn--outline" onClick={() => setConfirming(true)}>
                <ShieldIcon size={16} />
                Enable torrent search…
              </button>
            </div>
          </>
        )}
        <p className="settings-note">
          When enabled, search covers Torrents-CSV, BT4G, Knaben and apibay, ranked by audio quality and seeders. Only audio
          files are downloaded and imported into Local Files. Torrents can be paused, stopped or removed from Downloads.
        </p>
      </div>
    </section>
  );
}

