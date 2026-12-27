import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { formatBytes, formatRelativeTime, songCountLabel } from '../../../shared/library';
import { normalizeTelegramProxyUrl } from '../../../shared/telegram';
import type { CloudStats } from '../../../shared/cloud';
import { useLibrary } from '../state/library';
import { useToast } from '../state/toast';
import { cx } from '../utils';
import { AlertIcon, CheckCircleIcon, DownloadIcon, InboxIcon, MusicNoteIcon, RefreshIcon } from './Icons';

function hostLabel(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function SourceStatus({ state, label }: { state: 'connected' | 'idle' | 'error'; label: string }) {
  return (
    <span className={cx('source-status', `source-status--${state}`)}>
      <span className="source-status__dot" aria-hidden="true" />
      {label}
    </span>
  );
}

function ProgressPanel({
  title,
  detail,
  counts
}: {
  title: string;
  detail: string;
  counts?: Array<{ label: string; value: string | number }>;
}) {
  return (
    <div className="scan-panel" role="status" aria-live="polite">
      <div className="scan-panel__row">
        <strong>{title}</strong>
      </div>
      <div className="progress-bar progress-bar--green" role="progressbar" aria-label={title} aria-valuemin={0} aria-valuemax={100}>
        <span className="progress-bar__fill progress-bar__fill--indeterminate" style={{ width: '35%' }} />
      </div>
      <p className="scan-panel__detail">{detail}</p>
      {counts && counts.length > 0 ? (
        <p className="scan-panel__counts">
          {counts.map((entry) => `${entry.label}: ${entry.value}`).join(' • ')}
        </p>
      ) : null}
    </div>
  );
}

function StatGrid({ stats }: { stats: CloudStats }) {
  const tiles: Array<{ label: string; value: string }> = [
    { label: 'Artists', value: `${stats.artists.metadataDone}/${stats.artists.total} done` },
    { label: 'Albums', value: stats.albums.total.toLocaleString() },
    { label: 'Tracks', value: stats.tracks.total.toLocaleString() },
    { label: 'With audio', value: stats.tracks.withAudio.toLocaleString() },
    { label: 'Audio queued', value: stats.tracks.queued.toLocaleString() },
    { label: 'Needs source', value: stats.tracks.needsSource.toLocaleString() },
    { label: 'Archive completion', value: `${Math.round(stats.archive.completionPercent)}%` },
    { label: 'Metadata', value: `${Math.round(stats.archive.metadataPercent)}%` },
    { label: 'Cloud storage', value: formatBytes(stats.audio.bytes) },
    { label: 'Jobs done', value: stats.jobs.done.toLocaleString() },
    { label: 'Failed jobs', value: stats.jobs.failed.toLocaleString() },
    { label: 'Verified / auto', value: `${stats.artists.verified} / ${stats.artists.autoVerified}` }
  ];
  return (
    <dl className="stat-grid" aria-label="Cloud archive statistics">
      {tiles.map((tile) => (
        <div key={tile.label} className="stat-tile">
          <dt>{tile.label}</dt>
          <dd>{tile.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function CloudArchiveCard() {
  const {
    cloud,
    configureCloud,
    setCloudUseForDownloads,
    setCloudIncludeUnavailableTracks,
    syncCloud,
    cancelCloudSync,
    disconnectCloud
  } = useLibrary();
  const { toast } = useToast();
  const [baseUrl, setBaseUrl] = useState(cloud.baseUrl);
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  useEffect(() => {
    setBaseUrl(cloud.baseUrl);
  }, [cloud.baseUrl]);

  const connected = cloud.enabled && cloud.hasToken;
  const busy = connecting || cloud.syncing || disconnecting;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError(null);
    setConnecting(true);
    const result = await configureCloud({
      baseUrl: baseUrl.trim(),
      token: token.trim().length > 0 ? token.trim() : undefined,
      useForDownloads: cloud.useForDownloads
    });
    setConnecting(false);
    if (result.ok) {
      setToken('');
      toast(`Connected to ${hostLabel(baseUrl)}.`, 'success');
    } else {
      setError(result.error ?? 'Could not connect to the cloud archive.');
    }
  };

  const handleSync = () => {
    if (cloud.syncing) return;
    void syncCloud();
  };

  const handleDisconnect = async () => {
    if (disconnecting) return;
    setDisconnecting(true);
    await disconnectCloud();
    setDisconnecting(false);
  };

  const progress = cloud.progress;
  return (
    <section className="settings-card" id="settings-cloud" aria-labelledby="settings-cloud-title">
      <header className="settings-card__head">
        <span className="settings-card__icon" aria-hidden="true">
          <DownloadIcon size={22} />
        </span>
        <div>
          <h2 id="settings-cloud-title">Cloud archive</h2>
          <p>
            Connect the Muify Cloud archive to merge its artists, albums and tracks into your library. Cloud audio streams
            straight from the archive; local files and playlists are never removed.
          </p>
        </div>
      </header>
      <div className="settings-card__body">
        <div className="source-headline">
          <SourceStatus
            state={connected ? 'connected' : cloud.lastError ? 'error' : 'idle'}
            label={
              connected
                ? `Connected to ${hostLabel(cloud.baseUrl)} · ${cloud.linkedTrackCount.toLocaleString()} cloud tracks linked`
                : 'Not connected'
            }
          />
          {connected ? <span className="settings-summary">{cloud.useForDownloads ? 'Cloud-first downloads on' : 'Streaming mode'}</span> : null}
        </div>

        <form className="source-form" onSubmit={(event) => void handleSubmit(event)} noValidate>
          <div className="source-form__grid">
            <label className="field">
              <span className="field__label">Server URL</span>
              <input
                className="input"
                type="url"
                value={baseUrl}
                onChange={(event) => {
                  setBaseUrl(event.target.value);
                  if (error) setError(null);
                }}
                placeholder="https://muify.example"
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
                aria-invalid={Boolean(error)}
              />
              <span className="field__hint field__hint--left">The provider base URL, without /v1.</span>
            </label>
            <label className="field">
              <span className="field__label">API token</span>
              <input
                className="input"
                type="password"
                value={token}
                onChange={(event) => {
                  setToken(event.target.value);
                  if (error) setError(null);
                }}
                placeholder={cloud.hasToken ? 'Saved token — enter a new one to replace' : 'mfy_…'}
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
                aria-invalid={Boolean(error)}
              />
              <span className="field__hint field__hint--left">
                Stored only in Muify’s local data folder and never shown again.
              </span>
            </label>
          </div>
          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="source-actions">
            <button
              type="submit"
              className="btn btn--primary"
              disabled={busy || baseUrl.trim().length === 0 || (!cloud.hasToken && token.trim().length === 0)}
            >
              <CheckCircleIcon size={18} />
              {connecting ? 'Connecting…' : connected ? 'Save connection' : 'Connect'}
            </button>
            {connected ? (
              <>
                <button
                  type="button"
                  className="btn btn--outline"
                  onClick={handleSync}
                  disabled={busy}
                  title="Fetch new archive updates and merge them into your library"
                >
                  <RefreshIcon size={18} className={cloud.syncing ? 'spin' : undefined} />
                  {cloud.syncing ? 'Syncing…' : 'Sync now'}
                </button>
                {cloud.syncing ? (
                  <button type="button" className="btn btn--ghost" onClick={() => void cancelCloudSync()} title="Stop the current cloud sync">
                    Stop sync
                  </button>
                ) : null}
                <button type="button" className="btn btn--ghost" onClick={() => void handleDisconnect()} disabled={busy}>
                  Disconnect
                </button>
              </>
            ) : null}
          </div>
        </form>

        <label className="switch-row">
          <span className="switch-row__text">
            <strong>Use cloud for missing downloads</strong>
            <span>
              When on, Download and Download missing check your cloud archive first: available audio downloads immediately,
              and missing tracks are queued on the archive with their status shown inline. Nothing is mirrored in the
              background.
            </span>
          </span>
          <input
            type="checkbox"
            role="switch"
            className="switch"
            checked={cloud.useForDownloads}
            onChange={(event) => void setCloudUseForDownloads(event.target.checked)}
            disabled={!connected || connecting || disconnecting}
            aria-label="Use cloud for missing downloads"
          />
        </label>

        <label className="switch-row">
          <span className="switch-row__text">
            <strong>Include unavailable archive tracks</strong>
            <span>
              Off by default so your library stays fast: only archive tracks with audio are linked. Turn this on only if you
              need the full metadata catalog — it can add tens of thousands of non-playable placeholder tracks and requires a
              full resync.
            </span>
          </span>
          <input
            type="checkbox"
            role="switch"
            className="switch"
            checked={cloud.includeUnavailableTracks}
            onChange={(event) => void setCloudIncludeUnavailableTracks(event.target.checked)}
            disabled={!connected || busy}
            aria-label="Include unavailable archive tracks"
          />
        </label>

        {cloud.syncing || progress.running ? (
          <ProgressPanel
            title={progress.phase || 'Syncing cloud archive'}
            detail={progress.message || 'Fetching archive updates…'}
            counts={[
              { label: 'Artists', value: progress.artistsFetched },
              { label: 'Albums', value: progress.albumsFetched },
              { label: 'Tracks', value: progress.tracksFetched },
              { label: 'Downloads', value: progress.downloaded }
            ]}
          />
        ) : null}

        {cloud.lastError ? (
          <div className="source-error" role="alert">
            <AlertIcon size={18} />
            <span>{cloud.lastError}</span>
          </div>
        ) : null}

        {cloud.stats ? <StatGrid stats={cloud.stats} /> : null}

        <p className="settings-footnote settings-footnote--row">
          <span>
            Last sync: {cloud.lastSyncAt ? `${formatRelativeTime(cloud.lastSyncAt)}` : 'Never'}
            {cloud.lastSummary ? ` — ${cloud.lastSummary}` : ''}
          </span>
          <span>{cloud.linkedTrackCount.toLocaleString()} cloud-linked tracks</span>
        </p>
      </div>
    </section>
  );
}

export function TelegramCard() {
  const { telegram, connectTelegram, setTelegramServerUrl, setTelegramProxyUrl, syncTelegram, disconnectTelegram } = useLibrary();
  const { toast } = useToast();
  const [token, setToken] = useState('');
  const [serverUrl, setServerUrl] = useState(telegram.apiBaseUrl);
  const [proxyUrl, setProxyUrl] = useState(telegram.proxyUrl ?? '');
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [proxyError, setProxyError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [savingServer, setSavingServer] = useState(false);
  const [savingProxy, setSavingProxy] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  useEffect(() => {
    setServerUrl(telegram.apiBaseUrl);
  }, [telegram.apiBaseUrl]);

  useEffect(() => {
    setProxyUrl(telegram.proxyUrl ?? '');
  }, [telegram.proxyUrl]);

  const connected = telegram.connected;
  const busy = connecting || savingServer || savingProxy || disconnecting || telegram.syncing;
  const progress = telegram.progress;
  const serverDirty = serverUrl.trim().replace(/\/+$/, '') !== telegram.apiBaseUrl;
  const proxyDirty = proxyUrl.trim() !== (telegram.proxyUrl ?? '');

  const handleConnect = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setTokenError(null);
    setConnecting(true);
    const result = await connectTelegram(token);
    setConnecting(false);
    if (result.ok) {
      setToken('');
      toast('Telegram bot connected. Syncing files…', 'success');
    } else {
      setTokenError(result.error ?? 'Could not connect to Telegram.');
    }
  };

  const handleSaveServer = async () => {
    if (busy) return;
    setServerError(null);
    setSavingServer(true);
    const result = await setTelegramServerUrl(serverUrl);
    setSavingServer(false);
    if (result.ok) {
      toast(
        serverUrl.trim().length === 0
          ? 'Using the official Telegram Bot API (20 MB file limit).'
          : `Using local Bot API server ${serverUrl.trim().replace(/\/+$/, '')} (up to 2 GB per file).`,
        'info'
      );
    } else {
      setServerError(result.error ?? 'That Telegram server URL is not valid.');
    }
  };

  const handleSaveProxy = async () => {
    if (busy) return;
    setProxyError(null);
    if (normalizeTelegramProxyUrl(proxyUrl) === null) {
      setProxyError('Enter a valid HTTP(S) proxy URL, for example http://127.0.0.1:10808, or leave it blank.');
      return;
    }
    setSavingProxy(true);
    const result = await setTelegramProxyUrl(proxyUrl);
    setSavingProxy(false);
    if (result.ok) {
      toast(
        proxyUrl.trim().length === 0
          ? 'Telegram proxy cleared — connecting directly.'
          : `Telegram will use proxy ${normalizeTelegramProxyUrl(proxyUrl)} for its checks and downloads.`,
        'info'
      );
    } else {
      setProxyError(result.error ?? 'That Telegram proxy URL could not be saved.');
    }
  };

  return (
    <section className="settings-card" id="settings-telegram" aria-labelledby="settings-telegram-title">
      <header className="settings-card__head">
        <span className="settings-card__icon" aria-hidden="true">
          <InboxIcon size={22} />
        </span>
        <div>
          <h2 id="settings-telegram-title">Telegram bot inbox</h2>
          <p>
            Use your own official @BotFather bot as a private inbox. Add the bot to a channel or group; audio and music files
            posted after it joined are downloaded into your library and the Telegram Files playlist.
          </p>
        </div>
      </header>
      <div className="settings-card__body">
        <div className="source-headline">
          <SourceStatus
            state={connected ? 'connected' : telegram.lastError ? 'error' : 'idle'}
            label={
              connected
                ? `Connected to ${telegram.botUsername ? `@${telegram.botUsername}` : 'your bot'} · ${songCountLabel(telegram.processedCount)} synced`
                : 'Not connected'
            }
          />
          {connected && telegram.chatsActive > 0 ? (
            <span className="settings-summary">
              {telegram.chatsActive} active {telegram.chatsActive === 1 ? 'chat' : 'chats'}
            </span>
          ) : null}
        </div>

        <form className="source-form" onSubmit={(event) => void handleConnect(event)} noValidate>
          <div className="source-form__grid">
            <label className="field">
              <span className="field__label">Bot token</span>
              <input
                className="input"
                type="password"
                value={token}
                onChange={(event) => {
                  setToken(event.target.value);
                  if (tokenError) setTokenError(null);
                }}
                placeholder={connected ? 'Saved token — enter a new one to replace' : '123456789:AA…'}
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
                aria-invalid={Boolean(tokenError)}
              />
              <span className="field__hint field__hint--left">
                From @BotFather. Stored only in Muify’s local data folder and sent only to Telegram.
              </span>
            </label>
            <label className="field">
              <span className="field__label">
                Bot API server URL <span className="field__optional">optional</span>
              </span>
              <input
                className="input"
                type="url"
                value={serverUrl}
                onChange={(event) => {
                  setServerUrl(event.target.value);
                  if (serverError) setServerError(null);
                }}
                placeholder="Official Telegram Bot API (20 MB limit)"
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
                aria-invalid={Boolean(serverError)}
              />
              <span className="field__hint field__hint--left">
                Leave blank for api.telegram.org. A self-hosted local Bot API server raises the limit to 2 GB per file.
              </span>
            </label>
            <label className="field">
              <span className="field__label">
                Proxy URL <span className="field__optional">optional · Telegram only</span>
              </span>
              <input
                className="input"
                type="text"
                value={proxyUrl}
                onChange={(event) => {
                  setProxyUrl(event.target.value);
                  if (proxyError) setProxyError(null);
                }}
                placeholder="http://127.0.0.1:10808"
                autoComplete="off"
                spellCheck={false}
                disabled={connecting || savingServer || disconnecting || savingProxy}
                aria-invalid={Boolean(proxyError)}
              />
              <span className="field__hint field__hint--left">
                HTTP(S) proxy used only for Telegram checks and file downloads. Other features connect directly.
              </span>
            </label>
          </div>
          {tokenError ? (
            <p className="form-error" role="alert">
              {tokenError}
            </p>
          ) : null}
          {serverError ? (
            <p className="form-error" role="alert">
              {serverError}
            </p>
          ) : null}
          {proxyError ? (
            <p className="form-error" role="alert">
              {proxyError}
            </p>
          ) : null}
          <div className="source-actions">
            <button
              type="submit"
              className="btn btn--primary"
              disabled={busy || token.trim().length === 0}
            >
              <CheckCircleIcon size={18} />
              {connecting ? 'Connecting…' : connected ? 'Save new token' : 'Connect'}
            </button>
            {serverDirty || telegram.apiBaseUrl ? (
              <button
                type="button"
                className="btn btn--outline"
                onClick={() => void handleSaveServer()}
                disabled={busy || !serverDirty}
              >
                {savingServer ? 'Saving…' : 'Save server'}
              </button>
            ) : null}
            {proxyDirty || telegram.proxyUrl ? (
              <button
                type="button"
                className="btn btn--outline"
                onClick={() => void handleSaveProxy()}
                disabled={busy || !proxyDirty}
              >
                {savingProxy ? 'Saving…' : telegram.proxyUrl && proxyUrl.trim().length === 0 ? 'Clear proxy' : 'Save proxy'}
              </button>
            ) : null}
            {connected ? (
              <>
                <button
                  type="button"
                  className="btn btn--outline"
                  onClick={() => void syncTelegram()}
                  disabled={busy}
                  title="Check Telegram for new audio files right now"
                >
                  <RefreshIcon size={18} className={telegram.syncing ? 'spin' : undefined} />
                  {telegram.syncing ? 'Syncing…' : 'Sync now'}
                </button>
                <button
                  type="button"
                  className="btn btn--ghost"
                  onClick={async () => {
                    setDisconnecting(true);
                    await disconnectTelegram();
                    setDisconnecting(false);
                  }}
                  disabled={busy}
                >
                  Disconnect
                </button>
              </>
            ) : null}
          </div>
        </form>

        {telegram.syncing || progress.running ? (
          <ProgressPanel
            title={progress.phase || 'Syncing Telegram'}
            detail={progress.message || 'Checking for new Telegram files…'}
            counts={[
              { label: 'Chats', value: progress.chats },
              { label: 'Found', value: progress.found },
              { label: 'Imported', value: progress.imported },
              { label: 'Pending over 20 MB', value: progress.pendingLarge },
              { label: 'Failed', value: progress.failed }
            ]}
          />
        ) : null}

        {telegram.lastError ? (
          <div className="source-error" role="alert">
            <AlertIcon size={18} />
            <span>{telegram.lastError}</span>
          </div>
        ) : null}

        {telegram.pendingLarge > 0 && !telegram.syncing ? (
          <p className="settings-callout settings-callout--inline">
            {telegram.pendingLarge} {telegram.pendingLarge === 1 ? 'file is' : 'files are'} over 20 MB and waiting. Configure a
            local Bot API server and sync again to download them.
          </p>
        ) : null}

        <p className="settings-footnote settings-footnote--row">
          <span>
            Last sync: {telegram.lastSyncAt ? formatRelativeTime(telegram.lastSyncAt) : 'Never'}
            {telegram.lastSummary ? ` — ${telegram.lastSummary}` : ''}
          </span>
          <span>Auto-syncs every 5 minutes while Muify is open</span>
        </p>
      </div>
    </section>
  );
}

export function SpotifyImportCard() {
  const { imports, importSpotifyBackups } = useLibrary();
  const [busy, setBusy] = useState<'files' | 'folder' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const runImport = async (mode: 'files' | 'folder') => {
    if (busy) return;
    setError(null);
    setBusy(mode);
    const result = await importSpotifyBackups(mode);
    setBusy(null);
    if (!result.ok) setError(result.error ?? 'That Spotify backup could not be imported.');
  };

  return (
    <section className="settings-card" id="settings-spotify-import" aria-labelledby="settings-spotify-import-title">
      <header className="settings-card__head">
        <span className="settings-card__icon" aria-hidden="true">
          <MusicNoteIcon size={22} />
        </span>
        <div>
          <h2 id="settings-spotify-import-title">Spotify backup import</h2>
          <p>
            Import metadata only from your own Spotify data export — no audio, no Spotify account is accessed, and nothing is
            uploaded. Two backup layouts are recognised and labelled separately:
            <strong> Spotify Account Data</strong> (Playlist1.json, YourLibrary.json, StreamingHistory_music_*.json) and
            <strong> Spotify Extended Streaming History</strong> (Streaming_History_Audio_*.json). Muify import bundles and
            Spotify Web API playlists.json backups work too.
          </p>
        </div>
      </header>
      <div className="settings-card__body">
        <div className="source-actions">
          <button type="button" className="btn btn--primary" onClick={() => void runImport('files')} disabled={busy !== null}>
            <MusicNoteIcon size={18} />
            {busy === 'files' ? 'Importing…' : 'Import backup files'}
          </button>
          <button type="button" className="btn btn--outline" onClick={() => void runImport('folder')} disabled={busy !== null}>
            {busy === 'folder' ? 'Importing…' : 'Import backup folder'}
          </button>
          <span className="settings-summary">
            Select one or more .zip / .json backups (for example both Spotify exports at once), or a folder of JSON files.
          </span>
        </div>

        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}

        {imports.backups.length > 0 ? (
          <ul className="source-list" aria-label="Imported backups">
            {imports.backups.map((backup) => (
              <li key={`${backup.kind}-${backup.backupName}-${backup.sourceLabel}`} className="source-list__item">
                <div className="source-list__main">
                  <strong>
                    {backup.backupName}
                    <span className="source-list__kind">{backup.kind}</span>
                  </strong>
                  <span className="source-list__source selectable">{backup.sourceLabel}</span>
                </div>
                <div className="source-list__meta">
                  <span>
                    +{backup.tracksAdded} tracks{backup.tracksUpdated ? `, ${backup.tracksUpdated} updated` : ''} • +
                    {backup.playlistsCreated} playlists
                    {backup.likedAdded ? ` • +${backup.likedAdded} liked` : ''}
                  </span>
                  <span>{backup.importedAt ? formatRelativeTime(backup.importedAt) : ''}</span>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <div className="settings-callout">
            <span className="settings-callout__icon" aria-hidden="true">
              <MusicNoteIcon size={22} />
            </span>
            <div>
              <strong>No Spotify backup imported yet</strong>
              <p>
                Imported tracks stay metadata-only until you add audio by importing local files, downloading from the cloud
                archive, or using Telegram. Playlists and Liked Songs from the backup are merged into your library without
                deleting anything you already have.
              </p>
            </div>
          </div>
        )}

        <p className="settings-footnote settings-footnote--row">
          <span>
            Last import: {imports.lastImportAt ? formatRelativeTime(imports.lastImportAt) : 'Never'}
          </span>
          <span>Metadata only — raw backup files are never copied into your library</span>
        </p>
      </div>
    </section>
  );
}
