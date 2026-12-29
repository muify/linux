import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { BootstrapData } from '../../../shared/api';
import {
  formatBytes,
  formatDate,
  formatRelativeTime,
  songCountLabel
} from '../../../shared/library';
import type { UpdateReason } from '../../../shared/update-core';
import {
  AlertIcon,
  CheckCircleIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FolderIcon,
  FolderPlusIcon,
  InboxIcon,
  InfoIcon,
  MusicNoteIcon,
  RefreshIcon,
  ShieldIcon,
  TrashIcon
} from '../components/Icons';
import { useActivity } from '../state/activity';
import { useLibrary } from '../state/library';
import { CloudArchiveCard, SpotifyImportCard, TelegramCard } from '../components/SourceSettings';
import {
  ArchiveDiscoverySettings,
  EnrichmentPanel,
  PlaybackDownloadsSettings,
  TorrentSettingsCard
} from '../components/SettingsExtras';
import { useNavigation } from '../state/navigation';
import { useToast } from '../state/toast';
import { useUI } from '../state/ui';
import { useUpdates } from '../state/updates';
import {
  ISSUES_URL,
  LICENSE_URL,
  PROJECT_URL,
  RELEASES_URL,
  cx,
  safeExternalLink
} from '../utils';

const DAY_MS = 24 * 60 * 60 * 1000;

function baseName(filePath: string): string {
  const parts = filePath.split('/');
  return parts[parts.length - 1] || filePath;
}

function pathIsInside(child: string, parent: string): boolean {
  const prefix = parent.endsWith('/') ? parent : `${parent}/`;
  return child === parent || child.startsWith(prefix);
}

function ignoredReasonText(reason: UpdateReason | null, latestVersion: string | null): string {
  switch (reason) {
    case 'draft':
      return 'The latest release is still a draft, so Muify skipped it.';
    case 'prerelease':
      return 'The latest release is a pre-release, so Muify skipped it.';
    case 'no-compatible-asset':
      return latestVersion
        ? `v${latestVersion} was published, but it doesn’t include an AppImage or .deb package yet. Try again once the packages finish uploading.`
        : 'The latest release doesn’t include an AppImage or .deb package yet.';
    case 'invalid-version':
      return 'The latest release is not a valid version number, so Muify skipped it.';
    case 'invalid-current-version':
      return 'Muify could not read its own version number.';
    default:
      return 'The latest release was skipped.';
  }
}

function phaseLabel(phase: string): string {
  switch (phase) {
    case 'discovering':
      return 'Finding audio files';
    case 'reading':
      return 'Reading tags and cover art';
    case 'saving':
      return 'Saving your library';
    case 'done':
      return 'Scan complete';
    case 'error':
      return 'Scan failed';
    default:
      return 'Scanning';
  }
}

export function SettingsScreen() {
  const {
    library,
    tracks,
    stats,
    isAddingFolder,
    addFolders,
    rescan,
    settings,
    setAutoCheckUpdates,
    updateSettings,
    verifyLibraryFiles
  } = useLibrary();
  const { scan, isScanning } = useActivity();
  const { updateState, installError, checkNow, downloadNow, installNow, clearInstallError } = useUpdates();
  const { route } = useNavigation();
  const { openModal } = useUI();
  const { toast } = useToast();
  const [info, setInfo] = useState<BootstrapData | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let alive = true;
    window.muify
      .bootstrap()
      .then((data) => {
        if (alive) setInfo(data);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const libraryRef = useRef<HTMLElement>(null);
  const downloadsRef = useRef<HTMLDivElement>(null);
  const sourcesRef = useRef<HTMLDivElement>(null);
  const updatesRef = useRef<HTMLElement>(null);
  const aboutRef = useRef<HTMLElement>(null);
  const [verifying, setVerifying] = useState(false);

  useEffect(() => {
    if (route.name !== 'settings' || !route.section) return;
    const map: Record<string, { current: Element | null } | undefined> = {
      library: libraryRef,
      downloads: downloadsRef,
      sources: sourcesRef,
      updates: updatesRef,
      about: aboutRef
    };
    const target = map[route.section];
    const timer = window.setTimeout(() => target?.current?.scrollIntoView({ block: 'start' }), 0);
    return () => window.clearTimeout(timer);
  }, [route]);

  const folderCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const folder of library.folders) {
      let count = 0;
      for (const track of tracks) {
        if (pathIsInside(track.path, folder.path)) count += 1;
      }
      counts.set(folder.path, count);
    }
    return counts;
  }, [library.folders, tracks]);

  const scrollTo = (target: { current: Element | null }) => {
    target.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const scrollToId = (id: string) => {
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const scanPercent =
    scan && scan.phase === 'reading' && scan.total > 0
      ? Math.round((scan.processed / scan.total) * 100)
      : scan && (scan.phase === 'saving' || scan.phase === 'done')
        ? 100
        : 0;

  const {
    checking,
    checkedAt,
    result,
    error,
    download,
    install,
    appImagePath,
    currentVersion
  } = updateState;
  const lastChecked = checkedAt ?? settings.lastUpdateCheckAt;
  const autoCheckDue =
    settings.autoCheckUpdates && (lastChecked === null || Date.now() - lastChecked >= DAY_MS);

  const handleAutoCheck = async (enabled: boolean) => {
    const ok = await setAutoCheckUpdates(enabled);
    if (ok) toast(enabled ? 'Automatic update checks are on.' : 'Automatic update checks are off.', 'info');
  };

  const handleDownload = () => {
    clearInstallError();
    void downloadNow();
  };

  const handleInstall = () => {
    clearInstallError();
    void installNow();
  };

  const handleCopy = async (text: string) => {
    const ok = await window.muify.copyText(text);
    if (ok) {
      setCopied(true);
      toast('Command copied to clipboard.', 'success');
      window.setTimeout(() => setCopied(false), 2000);
    } else {
      toast('The command couldn’t be copied. Select it and copy manually.', 'error');
    }
  };

  let updateStatusPanel: ReactNode;
  if (error) {
    updateStatusPanel = (
      <div className="update-panel update-panel--error" role="status">
        <span className="update-panel__icon" aria-hidden="true">
          <AlertIcon size={22} />
        </span>
        <div className="update-panel__text">
          <strong>Couldn’t check for updates</strong>
          <p>{error}</p>
        </div>
        <button type="button" className="btn btn--outline btn--sm" onClick={() => void checkNow()} disabled={checking}>
          Try again
        </button>
      </div>
    );
  } else if (result?.status === 'available' && result.release && result.asset && result.kind) {
    const { release, asset, kind } = result;
    const sizeBytes = asset.size > 0 ? asset.size : download?.total ?? 0;
    const isReady = download?.status === 'ready';
    updateStatusPanel = (
      <div className="release-card">
        <div className="release-card__head">
          <div>
            <span className="release-card__badge">Update available</span>
            <h3 className="release-card__title">{release.title}</h3>
            <p className="release-card__meta">
              Version {release.versionString}
              {release.publishedAt ? ` • Released ${formatDate(release.publishedAt)}` : ''}
            </p>
          </div>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => safeExternalLink(release.htmlUrl)}
            title="Open this release on GitHub"
          >
            <ExternalLinkIcon size={16} />
            View on GitHub
          </button>
        </div>

        {release.notes.trim().length > 0 ? (
          <div className="release-notes">
            <h4>What’s new</h4>
            <div className="release-notes__body selectable">{release.notes.trim().slice(0, 6000)}</div>
          </div>
        ) : null}

        <div className="release-asset">
          <span className="release-asset__icon" aria-hidden="true">
            <DownloadIcon size={20} />
          </span>
          <div className="release-asset__text">
            <strong>{asset.name}</strong>
            <span>
              {kind === 'appimage' ? 'AppImage package' : 'Debian package'}
              {sizeBytes > 0 ? ` • ${formatBytes(sizeBytes)}` : ''}
            </span>
          </div>
        </div>

        {!download ? (
          <div className="release-download">
            <button type="button" className="btn btn--primary" onClick={handleDownload}>
              <DownloadIcon size={18} />
              Download update
            </button>
            <p className="release-hint">
              Downloads are stored in your Muify data folder and checked against the release’s SHA-256 checksum when one
              is published.
            </p>
          </div>
        ) : download.status === 'downloading' || download.status === 'verifying' ? (
          <div className="download-panel" role="status" aria-live="polite">
            <div className="download-panel__row">
              <strong>
                {download.status === 'verifying' ? 'Verifying SHA-256 checksum…' : `Downloading ${download.fileName}…`}
              </strong>
              <span>{download.status === 'verifying' ? '100%' : `${Math.round(download.percent)}%`}</span>
            </div>
            <div
              className="progress-bar progress-bar--green"
              role="progressbar"
              aria-label="Update download progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={download.total > 0 ? Math.round(download.percent) : undefined}
            >
              <span
                className={cx('progress-bar__fill', download.total <= 0 && download.status === 'downloading' && 'progress-bar__fill--indeterminate')}
                style={{ width: download.total > 0 ? `${Math.max(2, download.percent)}%` : '35%' }}
              />
            </div>
            <p className="download-panel__detail">
              {download.total > 0
                ? `${formatBytes(download.received)} of ${formatBytes(download.total)}`
                : `${formatBytes(download.received)} downloaded`}
            </p>
          </div>
        ) : download.status === 'error' ? (
          <div className="update-panel update-panel--error" role="alert">
            <span className="update-panel__icon" aria-hidden="true">
              <AlertIcon size={22} />
            </span>
            <div className="update-panel__text">
              <strong>The update wasn’t downloaded</strong>
              <p>{download.error ?? 'The download failed. Please try again.'}</p>
            </div>
            <button type="button" className="btn btn--outline btn--sm" onClick={handleDownload}>
              Try again
            </button>
          </div>
        ) : isReady ? (
          <div className="download-ready">
            <div className={cx('verify-banner', download.verified ? 'verify-banner--ok' : 'verify-banner--warn')}>
              <span className="verify-banner__icon" aria-hidden="true">
                {download.verified ? <CheckCircleIcon size={20} /> : <InfoIcon size={20} />}
              </span>
              <div>
                <strong>{download.verified ? 'Download complete and SHA-256 verified' : 'Download complete'}</strong>
                <p>
                  {download.verified
                    ? 'The file matches the checksum published with this release.'
                    : 'No checksum was published for this asset, so Muify couldn’t verify the file automatically.'}
                </p>
              </div>
            </div>

            {install?.action === 'revealed' ? (
              <div className="install-result" role="status">
                <strong>{install.message}</strong>
                {install.instructions ? (
                  <>
                    <p className="install-result__title">{install.instructions.title}</p>
                    <ol className="install-steps">
                      {install.instructions.steps.map((step) => (
                        <li key={step}>{step}</li>
                      ))}
                    </ol>
                    <div className="command-box">
                      <code className="command-box__code selectable">{install.instructions.command}</code>
                      <button
                        type="button"
                        className="btn btn--outline btn--sm command-box__copy"
                        onClick={() => void handleCopy(install.instructions!.command)}
                      >
                        <CopyIcon size={16} />
                        {copied ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                  </>
                ) : null}
              </div>
            ) : install?.action === 'replaced' ? (
              <div className="install-result" role="status">
                <strong>{install.message}</strong>
                <p className="install-result__hint">Muify is restarting from the updated AppImage.</p>
              </div>
            ) : (
              <>
                <div className="release-download">
                  {appImagePath ? (
                    <>
                      <button type="button" className="btn btn--primary" onClick={handleInstall}>
                        <RefreshIcon size={18} />
                        Install and restart
                      </button>
                      <p className="release-hint">
                        Muify will atomically replace the AppImage at{' '}
                        <span className="selectable">{baseName(appImagePath)}</span> and relaunch it. Your library,
                        playlists and playback state are not touched.
                      </p>
                    </>
                  ) : (
                    <>
                      <button type="button" className="btn btn--primary" onClick={handleInstall}>
                        <FolderIcon size={18} />
                        {kind === 'deb' ? 'Show package and install steps' : 'Show download and install steps'}
                      </button>
                      <p className="release-hint">
                        Muify will reveal the downloaded file in your file manager and show the exact command to install
                        it. Your library, playlists and playback state are not touched.
                      </p>
                    </>
                  )}
                </div>
                {installError ? (
                  <div className="update-panel update-panel--error" role="alert">
                    <span className="update-panel__icon" aria-hidden="true">
                      <AlertIcon size={22} />
                    </span>
                    <div className="update-panel__text">
                      <strong>The update couldn’t be installed</strong>
                      <p>{installError}</p>
                    </div>
                  </div>
                ) : null}
              </>
            )}
            <p className="release-hint release-hint--small">
              Downloaded to <span className="selectable">{download.fileName}</span> in your Muify data folder.
            </p>
          </div>
        ) : null}
      </div>
    );
  } else if (result?.status === 'up-to-date') {
    updateStatusPanel = (
      <div className="update-panel update-panel--success" role="status">
        <span className="update-panel__icon" aria-hidden="true">
          <CheckCircleIcon size={22} />
        </span>
        <div className="update-panel__text">
          <strong>You’re on the latest version</strong>
          <p>
            Muify {currentVersion} is up to date
            {result.latestVersion ? ` — the latest release is v${result.latestVersion}.` : '.'}
          </p>
        </div>
      </div>
    );
  } else if (result?.status === 'ignored') {
    updateStatusPanel = (
      <div className="update-panel update-panel--info" role="status">
        <span className="update-panel__icon" aria-hidden="true">
          <InfoIcon size={22} />
        </span>
        <div className="update-panel__text">
          <strong>No installable update right now</strong>
          <p>{ignoredReasonText(result.reason, result.latestVersion)}</p>
        </div>
      </div>
    );
  } else if (checking) {
    updateStatusPanel = (
      <div className="update-panel update-panel--info" role="status">
        <span className="update-panel__icon spin" aria-hidden="true">
          <RefreshIcon size={22} />
        </span>
        <div className="update-panel__text">
          <strong>Checking GitHub for the latest release…</strong>
          <p>This usually takes a couple of seconds.</p>
        </div>
      </div>
    );
  } else {
    updateStatusPanel = (
      <div className="update-panel update-panel--info" role="status">
        <span className="update-panel__icon" aria-hidden="true">
          <InfoIcon size={22} />
        </span>
        <div className="update-panel__text">
          <strong>{autoCheckDue ? 'Ready to check for updates' : 'Automatic checks are on'}</strong>
          <p>
            {lastChecked
              ? `Last checked ${formatRelativeTime(lastChecked)}. Muify checks GitHub Releases once every 24 hours.`
              : 'Muify checks GitHub Releases for new versions once every 24 hours. Use “Check for updates” to look right now.'}
          </p>
        </div>
      </div>
    );
  }

  const electronVersion = info?.electronVersion ?? '—';
  const chromeVersion = info?.chromeVersion ?? '—';
  const nodeVersion = info?.nodeVersion ?? '—';
  const dataPath = info?.userDataPath ?? '';

  return (
    <div className="screen settings-screen">
      <header className="settings-head">
        <p className="eyebrow">Preferences</p>
        <h1 className="page-title">Settings</h1>
        <p className="page-sub">Manage your music sources, music folders, software updates and app details.</p>
      </header>

      <nav className="settings-nav" aria-label="Settings sections">
        <button type="button" className="pill-tab" onClick={() => scrollTo(sourcesRef)}>
          <ShieldIcon size={16} /> Music sources
        </button>
        <button type="button" className="pill-tab" onClick={() => scrollTo(downloadsRef)}>
          <DownloadIcon size={16} /> Playback &amp; downloads
        </button>
        <button type="button" className="pill-tab" onClick={() => scrollTo(libraryRef)}>
          <FolderIcon size={16} /> Music library
        </button>
        <button type="button" className="pill-tab" onClick={() => scrollTo(updatesRef)}>
          <DownloadIcon size={16} /> Software updates
        </button>
        <button type="button" className="pill-tab" onClick={() => scrollTo(aboutRef)}>
          <InfoIcon size={16} /> About
        </button>
      </nav>

      <div className="settings-group" id="settings-sources" ref={sourcesRef}>
        <CloudArchiveCard />
        <TelegramCard />
        <SpotifyImportCard />
        <ArchiveDiscoverySettings />
        <TorrentSettingsCard />
      </div>

      <div ref={downloadsRef}>
        <PlaybackDownloadsSettings />
      </div>

      <section className="settings-card" id="settings-library" ref={libraryRef} aria-labelledby="settings-library-title">
        <header className="settings-card__head">
          <span className="settings-card__icon" aria-hidden="true">
            <FolderIcon size={22} />
          </span>
          <div>
            <h2 id="settings-library-title">Music library</h2>
            <p>Folders Muify scans for music. Your files are read where they are — never moved, edited or uploaded.</p>
          </div>
        </header>
        <div className="settings-card__body">
          {library.folders.length === 0 ? (
            <div className="settings-callout">
              <span className="settings-callout__icon" aria-hidden="true">
                <FolderPlusIcon size={22} />
              </span>
              <div>
                <strong>No music folders yet</strong>
                <p>Add a folder of MP3, FLAC, M4A, OGG, Opus, WAV or WebM files. Muify will read the tags and cover art automatically.</p>
              </div>
            </div>
          ) : (
            <ul className="folder-list" aria-label="Music folders">
              {library.folders.map((folder) => {
                const count = folderCounts.get(folder.path) ?? 0;
                return (
                  <li key={folder.path} className="folder-row">
                    <span className="folder-row__icon" aria-hidden="true">
                      <FolderIcon size={20} />
                    </span>
                    <div className="folder-row__text">
                      <span className="folder-row__path selectable" title={folder.path}>
                        {folder.path}
                      </span>
                      <span className="folder-row__meta">
                        {songCountLabel(count)} •{' '}
                        {folder.lastScanAt ? `Last scanned ${formatRelativeTime(folder.lastScanAt)}` : 'Waiting for first scan'}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn btn--outline btn--sm folder-row__remove"
                      onClick={() => openModal({ type: 'removeFolder', folderPath: folder.path })}
                      aria-label={`Remove folder ${folder.path}`}
                      title="Stop scanning this folder (files are not deleted)"
                    >
                      <TrashIcon size={16} />
                      Remove
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          <div className="settings-actions">
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => {
                if (!isAddingFolder) void addFolders();
              }}
              disabled={isAddingFolder}
            >
              <FolderPlusIcon size={18} />
              {isAddingFolder ? 'Opening…' : 'Add music folder'}
            </button>
            <button
              type="button"
              className="btn btn--outline"
              onClick={() => void rescan()}
              disabled={isScanning || library.folders.length === 0}
              title={library.folders.length === 0 ? 'Add a music folder first' : 'Check folders for new, changed or removed files'}
            >
              <RefreshIcon size={18} className={isScanning ? 'spin' : undefined} />
              {isScanning ? 'Scanning…' : 'Rescan library'}
            </button>
            <button
              type="button"
              className="btn btn--outline"
              disabled={verifying || tracks.filter((track) => track.path).length === 0}
              onClick={() => {
                setVerifying(true);
                void verifyLibraryFiles().finally(() => setVerifying(false));
              }}
              title="Check that local audio files are present and readable"
            >
              <CheckCircleIcon size={18} />
              {verifying ? 'Verifying…' : 'Verify files'}
            </button>
            <span className="settings-summary">
              {stats.trackCount > 0
                ? `${songCountLabel(stats.trackCount)} • ${stats.albumCount} ${stats.albumCount === 1 ? 'album' : 'albums'} • ${stats.artistCount} ${stats.artistCount === 1 ? 'artist' : 'artists'}`
                : 'No songs indexed yet'}
            </span>
          </div>

          {scan && scan.phase !== 'done' ? (
            <div className="scan-panel" role="status" aria-live="polite">
              <div className="scan-panel__row">
                <strong>
                  {phaseLabel(scan.phase)}
                  {scan.phase === 'discovering' && scan.found > 0 ? ` — ${scan.found} audio files found so far` : ''}
                </strong>
                <span>{scan.phase === 'discovering' ? '' : `${scanPercent}%`}</span>
              </div>
              <div
                className="progress-bar progress-bar--green"
                role="progressbar"
                aria-label="Library scan progress"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={scan.phase === 'discovering' ? undefined : scanPercent}
              >
                <span
                  className={cx('progress-bar__fill', scan.phase === 'discovering' && 'progress-bar__fill--indeterminate')}
                  style={{ width: scan.phase === 'discovering' ? '35%' : `${Math.max(3, scanPercent)}%` }}
                />
              </div>
              <p className="scan-panel__detail">
                {scan.phase === 'reading'
                  ? `Reading ${scan.processed} of ${scan.total} files${scan.currentFile ? ` — ${baseName(scan.currentFile)}` : ''}`
                  : scan.phase === 'saving'
                    ? 'Writing your library index and tidying cached artwork…'
                    : scan.phase === 'error'
                      ? scan.warnings[scan.warnings.length - 1] ?? 'The scan stopped unexpectedly.'
                      : 'Walking through your folders. Large libraries can take a moment.'}
              </p>
              {scan.added + scan.updated + scan.removed > 0 ? (
                <p className="scan-panel__counts">
                  {scan.added} added • {scan.updated} updated • {scan.removed} removed
                </p>
              ) : null}
              {scan.warnings.length > 0 && scan.phase !== 'error' ? (
                <ul className="scan-panel__warnings">
                  {scan.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : scan && scan.phase === 'done' && scan.finishedAt ? (
            <p className="settings-footnote">
              Last scan finished {formatRelativeTime(scan.finishedAt)}: {scan.added} added, {scan.updated} updated,{' '}
              {scan.removed} removed. Rescanning only removes files that are missing; your playlists and metadata are kept.
              {scan.warnings.length > 0 ? ` ${scan.warnings[0]}` : ''}
            </p>
          ) : null}

          <label className="switch-row">
            <span className="switch-row__text">
              <strong>Watch music folders for changes</strong>
              <span>Automatically rescan changed, added or removed files (with a periodic fallback check every 15 minutes).</span>
            </span>
            <input
              type="checkbox"
              role="switch"
              className="switch"
              checked={settings.autoWatchFolders}
              onChange={(event) => void updateSettings({ autoWatchFolders: event.target.checked })}
              aria-label="Watch music folders for changes"
            />
          </label>

          <label className="switch-row">
            <span className="switch-row__text">
              <strong>Auto-enrich after import or download</strong>
              <span>Fill missing years, genres, labels and artwork for up to 25 newly imported tracks using open metadata providers.</span>
            </span>
            <input
              type="checkbox"
              role="switch"
              className="switch"
              checked={settings.autoEnrichOnImport}
              onChange={(event) => void updateSettings({ autoEnrichOnImport: event.target.checked })}
              aria-label="Auto-enrich after import or download"
            />
          </label>

          <EnrichmentPanel />
        </div>
      </section>

      <section className="settings-card" id="settings-updates" ref={updatesRef} aria-labelledby="settings-updates-title">
        <header className="settings-card__head">
          <span className="settings-card__icon" aria-hidden="true">
            <DownloadIcon size={22} />
          </span>
          <div>
            <h2 id="settings-updates-title">Software updates</h2>
            <p>
              Muify checks the public GitHub Releases of <span className="selectable">muify/linux</span> for new versions.
              When one is available, a small update card slides up from the bottom — swipe it away to dismiss it, or
              choose <strong>Update</strong> to jump here. Updates never clear your library, playlists or settings.
            </p>
          </div>
        </header>
        <div className="settings-card__body">
          <div className="update-current">
            <div className="update-current__brand">
              <img src="./icons/muify-icon.svg" alt="" width={44} height={44} draggable={false} />
              <div className="update-current__text">
                <strong>Muify {currentVersion}</strong>
                <span>
                  {appImagePath
                    ? 'Running as an AppImage — new versions install in place and restart automatically.'
                    : 'Downloads are verified and revealed for installation with clear steps.'}
                </span>
              </div>
            </div>
            <button
              type="button"
              className="btn btn--outline update-current__check"
              onClick={() => void checkNow()}
              disabled={checking}
            >
              <RefreshIcon size={18} className={checking ? 'spin' : undefined} />
              {checking ? 'Checking…' : 'Check for updates'}
            </button>
          </div>

          <label className="switch-row">
            <span className="switch-row__text">
              <strong>Check automatically once a day</strong>
              <span>
                When Muify starts and every six hours while it stays open, it quietly asks GitHub for the latest release
                if 24 hours have passed since the last check.
              </span>
            </span>
            <input
              type="checkbox"
              role="switch"
              className="switch"
              checked={settings.autoCheckUpdates}
              onChange={(event) => void handleAutoCheck(event.target.checked)}
              aria-label="Check for updates automatically once a day"
            />
          </label>

          {updateStatusPanel}

          <p className="settings-footnote settings-footnote--row">
            <span>
              Last checked: {lastChecked ? `${formatRelativeTime(lastChecked)} (${formatDate(lastChecked)})` : 'Never'}
            </span>
            <span>
              {appImagePath ? 'Update mode: AppImage self-replace' : 'Update mode: download and manual install'}
            </span>
          </p>
        </div>
      </section>

      <section className="settings-card" id="settings-about" ref={aboutRef} aria-labelledby="settings-about-title">
        <header className="settings-card__head">
          <span className="settings-card__icon" aria-hidden="true">
            <InfoIcon size={22} />
          </span>
          <div>
            <h2 id="settings-about-title">About Muify</h2>
            <p>A local-first desktop music client for Linux, built with Electron and open web technology.</p>
          </div>
        </header>
        <div className="settings-card__body">
          <div className="about-hero">
            <img className="about-hero__logo" src="./icons/muify-icon.svg" alt="Muify icon" width={72} height={72} draggable={false} />
            <div>
              <h3>Muify</h3>
              <p className="about-hero__version">Version {currentVersion} • MIT License</p>
              <p className="about-hero__desc">
                A fast, private home for your music collection. Import your folders, build playlists, and play MP3, FLAC,
                M4A, OGG, Opus, WAV and WebM files with queues, shuffle, repeat and media-key support — all offline.
              </p>
            </div>
          </div>

          <dl className="about-grid">
            <div>
              <dt>Version</dt>
              <dd>{currentVersion}</dd>
            </div>
            <div>
              <dt>License</dt>
              <dd>MIT</dd>
            </div>
            <div>
              <dt>Electron</dt>
              <dd>{electronVersion}</dd>
            </div>
            <div>
              <dt>Chromium</dt>
              <dd>{chromeVersion}</dd>
            </div>
            <div>
              <dt>Node.js</dt>
              <dd>{nodeVersion}</dd>
            </div>
            <div>
              <dt>Data folder</dt>
              <dd className="selectable" title={dataPath || undefined}>
                {dataPath || '—'}
              </dd>
            </div>
          </dl>

          <div className="privacy-panel">
            <span className="privacy-panel__icon" aria-hidden="true">
              <ShieldIcon size={22} />
            </span>
            <div>
              <strong>Private by default</strong>
              <p>
                No account, no ads, no telemetry and no analytics. Your library, playlists, queue, history and enrichment
                profiles stay in the data folder above. Muify contacts GitHub’s public Releases API for update checks (which
                you can turn off). It only contacts a cloud archive, Telegram, metadata catalogues (MusicBrainz, Wikipedia,
                Deezer, iTunes, Cover Art Archive, LRCLIB), Internet Archive, torrent indexes or a direct URL when you use
                those features — tokens stay in the local data folder, and Spotify backup import makes no network requests.
              </p>
            </div>
          </div>

          <div className="about-links">
            <button type="button" className="btn btn--outline btn--sm" onClick={() => safeExternalLink(PROJECT_URL)}>
              <ExternalLinkIcon size={16} />
              GitHub repository
            </button>
            <button type="button" className="btn btn--outline btn--sm" onClick={() => safeExternalLink(RELEASES_URL)}>
              <ExternalLinkIcon size={16} />
              Releases
            </button>
            <button type="button" className="btn btn--outline btn--sm" onClick={() => safeExternalLink(ISSUES_URL)}>
              <ExternalLinkIcon size={16} />
              Report an issue
            </button>
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => safeExternalLink(LICENSE_URL)}>
              <ExternalLinkIcon size={16} />
              MIT License
            </button>
          </div>

          <p className="about-credits">
            This app is an independent project and is not affiliated with any streaming service. The demo tracks in the
            repository are by Kai Engel and Jason Shaw (Audionautix), used under Creative Commons Attribution 3.0 — see{' '}
            <span className="selectable">samples/ATTRIBUTION.md</span>.
          </p>
        </div>
      </section>
    </div>
  );
}
