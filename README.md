# Muify for Linux

Muify is a polished, local-first desktop music client for Linux. It brings the familiar
four-zone desktop music layout — library sidebar, main content, Now Playing panel and a
persistent playback bar — to the music you already own, without an account, ads or telemetry.
It works fully offline; metadata enrichment, Internet Archive discovery, container downloads
(HTTP/direct/cloud), opt-in torrents, the cloud archive, Telegram bot inbox and backup imports
are optional features you configure or invoke yourself. Implementation-neutral client specs
live in [`docs/specs/`](docs/specs/README.md).

Built with Electron, React, TypeScript and Vite. Version **1.3.13**.

![Muify home screen with the sample library playing](docs/screenshots/home.png)

## Features

- **Four-zone desktop shell** — sidebar with Home, Search, Your Library, Downloads,
  playlists, Create playlist and Add music; top bar with back/forward history, live search
  and Add music; a toggleable Now Playing panel (Queue, synced Lyrics, Info, speed/sleep
  timer); and an 88 px playback bar with transport, seek, shuffle, repeat, volume/mute,
  queue, output info and Liked Songs.
- **Screens** — Home (greeting, content chips, quick tiles, Jump back in, Recent plays,
  Downloaded albums, Made for you mixes, playlists, Internet Archive discover card and a
  polished first-run empty state), Search (local results, recent searches, filter chips,
  Cloud Archive, open catalogue and Internet Archive results), Your Library (Playlists, Artists, Albums and
  Downloaded tabs with search, sort and grid/list views), Playlist detail, Album detail,
  Artist detail + artist Liked/Downloaded collections, Internet Archive search and release
  screens, Downloads, Liked Songs, generated mixes and Settings (Music sources, Playback &
  downloads, Music library, Software updates, About).
- **Playback** — Lossless audio quality is on by default: same-format queues decode FLAC/PCM at
  their native sample rate with channels and bit depth preserved, trim only edge near-silence at
  the native format (zero leading pre-roll, internal pauses untouched), and schedule same-rate
  consecutive tracks sample-continuously on one Web Audio timeline so medleys join without dead
  air. Mixed-format or mixed-rate queues automatically switch to the Android-matched normalized
  medley pipeline (48 kHz 16-bit stereo, edge-only silence trimming); turning the setting off
  uses that normalized pipeline for every queue. When a queue mixes downloaded tracks with
  cloud-streamed tracks, the streamed tracks are fetched/decoded into the same Web Audio timeline
  so cloud → downloaded boundaries are sample-continuous rather than cut by an engine switch;
  cloud-only queues keep progressive HTMLAudio streaming. Long decoded tracks are protected by a
  projected-PCM memory budget that skips next-track prefetch and falls back to streaming through
  the same Web Audio chain.
  Audio is served through the `muify://` protocol with HTTP Range support and CORS headers for
  Web Audio. Includes playback speed (0.5–2×), equalizer presets, optional volume normalisation,
  sleep timer (including end-of-track), play/pause, next/previous, seek, shuffle, repeat
  off/all/one, volume/mute, play next, add to queue, queue reorder/remove, Liked Songs, Space to
  toggle playback, hardware media keys (globalShortcut with a `before-input-event` fallback), OS
  media-session metadata/actions, recent-play recording, and graceful decode/play error handling
  with auto-skip.
- **Lyrics** — embedded lyrics (synced LRC or plain) plus LRCLIB lookup with duration-aware
  matching, synced line highlighting, tap-a-line-to-seek, plain fallback, instrumental
  detection and an in-memory LRU cache; embedded lyrics work offline.
- **Formats** — MP3, FLAC, M4A/AAC/M4B, OGG/Opus, WAV and WebM through Chromium's audio stack.
- **Local library** — add folders with the native picker or drag and drop anywhere in the
  window. Muify scans recursively, reads title/artist/album/album artist/track/disc/year/
  genre/duration/bitrate/sample rate/embedded lyrics and embedded cover art with
  `music-metadata`, and falls back to folder art (`cover`/`folder`/`front`/`album`/
  `artwork` images). Covers are cached by content hash in `userData/covers`; remote covers
  are lazily fetched over HTTPS and cached by URL-derived ID. Optional folder watching
  rescans changes automatically with a 15-minute fallback poll, and **Verify files** checks
  local tracks for missing/unreadable files.
- **Incremental rescans** — unchanged files are skipped, new files are added, changed files
  are refreshed while keeping their original `addedAt`, and only missing files (or tracks
  from removed folders) are dropped. Tracks from an unavailable folder are kept. Playlists
  and library metadata are never wiped by a rescan.
- **Playlists & history** — Liked Songs, user playlists with pinning (up to 4, pinned first),
  sort modes (title/artist/album/recently added/duration), drag/arrow reorder, full context
  menus and automatic system playlists: **Local Files**, **Recent Plays** (unique newest-
  first, max 100), **Recently Downloaded**, **Cloud Archive** and **Telegram Files**.
  Automatic playlists are read-only and update as you listen, download or sync. Recent
  searches (max 12, debounced, deduplicated) appear on the empty Search screen.
- **Metadata enrichment & complete albums/artists** — keyless MusicBrainz, Wikipedia,
  Deezer, iTunes, Cover Art Archive and LRCLIB providers. Opening an album auto-completes
  its full tracklist, adds metadata-only catalogue rows for missing songs, shows label,
  genres, type, description and More by artist, and offers Download missing, Refresh
  metadata and Download best matches. Artist pages auto-enrich with image, bio, members,
  genres, source links, discography (up to 40), popular tracks, and Liked/Downloaded count
  bars opening an artist collection screen. Enrichment never overwrites user tags, is
  idempotent/fresh for ~7 days, prioritises liked tracks, auto-runs for up to 25 newly
  imported tracks, and has progress/cancel/Enrich missing controls in Settings.
- **Search & discovery** — instant offline search across songs, albums, artists, playlists
  and mixes with fuzzy/diacritic-insensitive matching, top result, type filters and recent
  searches; remote **From the Cloud Archive**, **From open catalogues** and **From the
  Internet Archive** sections are separately debounced/cancelled with independent errors.
  Cloud Archive results search the authenticated provider's `/v1/search` live; opening an
  artist or album (or adding a track) imports its metadata into your library on demand as
  pinned cloud-linked entries that later syncs and unavailable-track pruning keep, so the
  full metadata-only archive does not need to be mirrored locally. Selecting an unplayable
  track starts smart download instead of failing.
- **Downloads & legal sources** — resumable HTTP Range download queue (2 workers, atomic
  `.part` files, HTML/JSON/plain rejection, filename sanitising) with pause/resume/stop/
  retry/remove, bulk queue controls, storage summary and a Downloads screen grouped by
  active/paused/failed/completed. Direct HTTPS links require a rights confirmation.
  Smart download resolves best direct/cloud/Internet Archive matches (and torrents only
  when enabled) with strict match scoring and manual legal-source finder.
- **Internet Archive** — keyless search over CC/public-domain netlabel audio (licence URL
  required by default, opt-in broader filter), release screen with metadata/tracks/licence
  and attribution, per-track and whole-release download with four row states
  (Playable/Downloading/Failed/Remote).
- **Torrents (opt-in, off by default)** — multi-index search (Torrents-CSV, BT4G, Knaben,
  apibay) with quality/seed ranking and junk filtering; add `.torrent` file, magnet or URL;
  audio-only file selection; persistent tasks with pause/resume/cancel/remove and bulk
  controls; completed audio imports into Local Files. A confirmation screen explains legal
  responsibility; all torrent entry points stay hidden until explicitly enabled.
- **Desktop integration** — the app identity, Wayland `app_id`, X11 `WM_CLASS` and installed
  desktop entry all use `com.muify.linux`; icons ship from 16–512 px plus SVG, the installer
  always writes the desktop entry with a vector fallback, and startup migrates v1.0.0
  `muify.desktop` entries so GNOME can show the icon and pin Muify to the Dash. When launched
  from an AppImage, startup also repairs/refreshes the canonical `Muify` entry and icons to
  point at the running AppImage path (fixing dead launchers left by moves/updates).
- **Performance** — local search uses a cached pre-normalized index with a cached collator
  (thousands of tracks search in a few milliseconds after index warm-up), typing search no
  longer re-renders the whole app, route screens load lazily, download/torrent/enrichment/
  scan progress lives in an isolated activity context, large album grids paginate, and data
  files use compact atomic JSON. Cloud sync no longer mirrors archive audio in the
  background, cloud downloads are on-demand only, and hardware acceleration is disabled
  (software compositing) which roughly halves idle Electron memory and avoids the
  Wayland/Vulkan startup path. The packaged runtime drops locale files other than en-US,
  source maps, non-Linux native prebuilds, unused stream polyfill builds and the
  libdatachannel/WebRTC native addon (WebTorrent uses TCP/uTP), and uses normal gzip
  compression for AppImages so the FUSE runtime boots in ~1–2 seconds instead of ~35 seconds
  with XZ (the AppImage is ~25 MB larger).
- **Languages** — Persian (فارسی) is the default interface, fully translated with an RTL
  layout and the bundled Vazirmatn typeface; English (Figtree) is one click away in
  Settings → Language. The choice is saved in `settings.json` next to every other setting and
  migrates safely from older versions, so updates preserve it.
- **Accessible** — real buttons, `aria-label`/`aria-pressed`/`aria-current` states, visible
  focus rings, semantic tables/tabs/menus, native `<dialog>` modals with focus trapping and
  Escape handling, keyboard-navigable context menus (Shift+F10 / ContextMenu key on track
  lists and cards), and reduced-motion support.
- **Cloud archive (optional)** — Settings → Cloud archive connects to the built-in Muify Cloud
  service (no server-URL box). Sign in or create an account with a username and password
  (confirmation required) entirely in the app; Google is shown but disabled while the server
  has no OAuth credentials. The session token is encrypted with Electron's `safeStorage` when
  available (never in the library), and no manual API-key box is shown.
  Sync merges the archive manifests (`/v1/archive/{artists,albums,tracks}`) into the library
  with cloud precedence on conflicts while keeping local-only tracks, folders and playlists.
  Cloud-linked tracks stream through the `muify://` protocol with bearer auth and Range
  support, can be downloaded locally, or requested through `POST /v1/requests`. A system
  **Cloud Archive** playlist collects linked tracks (up to 250,000 entries), and syncs every
  10 minutes while connected. By default sync links only archive tracks that actually have
  audio, keeping the library fast; an explicit **Include unavailable archive tracks** switch
  opts into the full metadata-only catalogue. Existing unavailable placeholders are pruned
  during startup, and manifest paging discards unavailable track records early. Cloud sync
  never mirrors archive audio in the background. With **Use cloud for missing downloads**
  enabled (default), Download and Download missing check the cloud archive first: available
  audio downloads immediately, missing tracks are queued through `POST /v1/requests` and show
  **Queued in Cloud archive** inline, and a track the archive cannot queue shows **Not found
  in Cloud archive** (or the exact provider error) instead of a generic failure. Large first
  syncs report live per-page progress and can be stopped from the Cloud archive card without
  blocking the download toggle.
- **Telegram bot inbox (optional)** — Settings → Telegram connects your own @BotFather bot
  (token stored locally). The app polls the official Bot API or an optional self-hosted local
  Bot API server, tracks chats the bot joined, dedupes by `file_unique_id`, and imports posted
  audio into the library and a **Telegram Files** playlist. Files over 20 MB (cloud API) are
  parked pending for a local Bot API server (up to 2 GB); syncs every 5 minutes. An optional
  HTTP(S) proxy URL (for example `http://127.0.0.1:10808`) can be configured for Telegram
  only — API checks and Telegram file downloads use it while every other feature connects
  directly.
- **Spotify backup import** — Settings → Spotify backup import reads metadata only from
  Spotify Account Data exports (`Playlist1.json`, `YourLibrary.json`,
  `StreamingHistory_music_*.json`), Spotify Extended Streaming History exports
  (`Streaming_History_Audio_*.json`), Muify's `muify-import-v1` bundles and Spotify Web API
  `playlists.json` backups. `.zip` files, JSON files and folders are accepted; each backup gets
  its own name, native history playlists, imported playlists and Liked Songs merge without
  touching existing local music, and no network request is made. Empty-name Spotify Account
  Data playlist records (for example repeated generated/recommended collections) are skipped
  and counted in the import report; tracks that only appear in them are still imported as
  metadata-only library tracks. Previously imported unnamed playlists can be previewed,
  backed up, and cleaned up reversibly with `npm run recovery:spotify -- --profile
  <profile-dir> --export <spotify-export-path>` (dry-run by default; see `--help` for
  `--apply` and `--restore`).
- **In-app updates** — public GitHub Releases of [`muify/linux`](https://github.com/muify/linux)
  with SemVer comparison, AppImage-over-deb asset selection, release notes, download
  progress, SHA-256 verification and self-replacing AppImage installs. A compact update
  card slides up from the bottom when a new version is found; swipe it away or choose
  **Update**, and automatic checks keep running while the app stays open.
- **Branding** — the Muify green rounded-square note icon and Figtree typeface are used
  throughout: window icon, UI, favicon, installer icons, desktop entry and AppImage.

| First run | Search |
| --- | --- |
| ![First-run empty state](docs/screenshots/first-run.png) | ![Search](docs/screenshots/search.png) |

| Your Library | Playlist |
| --- | --- |
| ![Your Library](docs/screenshots/library.png) | ![Playlist detail](docs/screenshots/playlist.png) |

| Album | Artist |
| --- | --- |
| ![Album detail](docs/screenshots/album.png) | ![Artist detail](docs/screenshots/artist.png) |

| Settings · Software updates | Context menu | Add to playlist |
| --- | --- | --- |
| ![Settings updates](docs/screenshots/settings-updates.png) | ![Track context menu](docs/screenshots/context-menu.png) | ![Add to playlist](docs/screenshots/add-to-playlist.png) |

## Install

### One-command install (recommended)

```bash
curl -fsSL https://raw.githubusercontent.com/muify/linux/main/install.sh | bash
```

This downloads the latest GitHub Release AppImage, verifies its SHA-256 checksum, installs
it as `~/.local/bin/muify`, and adds the Muify desktop entry (`com.muify.linux.desktop`)
and icons under `~/.local/share`. Re-run the same command to update. It never touches your
library (`~/.config/Muify`). Pass `MUIFY_VERSION=v1.3.13` to pin a release, or
`MUIFY_INSTALL_DIR=~/bin` to choose another location.

The desktop entry identity matches Electron's Wayland app ID and X11 `WM_CLASS`
(`com.muify.linux`), so Ubuntu/GNOME groups the running window with the launcher icon and
lets you pin Muify to the Dash. Release builds ship raster icons from 16 to 512 px plus a
vector fallback, and upgrades/removes the legacy v1.0.0 `muify.desktop` entry. If you
installed v1.0.0, re-run the installer (or reinstall the 1.3.13 `.deb`) and refresh the
desktop database with `update-desktop-database ~/.local/share/applications` if your
launcher still shows the old entry.

### Manual AppImage

```bash
chmod +x muify-linux-v1.3.13.AppImage
./muify-linux-v1.3.13.AppImage
```

### Debian / Ubuntu (.deb)

```bash
sudo apt install ./muify-linux-v1.3.13.deb
muify
```

Release checksums are published alongside every build as `sha256sums.txt` and per-asset
`.sha256` files:

```bash
sha256sum -c muify-linux-v1.3.13.AppImage.sha256
```

### From source

Requirements: Node.js 24+, npm, and a Linux desktop with GTK 3 (the usual Electron runtime
libraries: `libgtk-3-0`, `libnss3`, `libasound2`, `libgbm1`, `libxss1`, `libxtst6`,
`libatk-bridge2.0-0`, `libcups2`, `xdg-utils`).

```bash
npm install
npm start            # builds main + renderer, then launches Electron
```

If Chromium's sandbox cannot start on your host (containers, some CI images), run
`npx electron . --no-sandbox` after `npm run build`. Never ship with `--no-sandbox`.

### Try it with the bundled Creative Commons sample library

The repository includes seven CC-licensed tracks under [`samples/`](samples/ATTRIBUTION.md)
(Kai Engel — *The Run*; Jason Shaw / Audionautix — *Audionautix: Acoustic*). Use
**Add music folder** (or drag and drop the folder anywhere in the window) and pick
`samples/` to populate Muify with two albums, two artists, seven songs and real cover art.
See [`samples/ATTRIBUTION.md`](samples/ATTRIBUTION.md) for license details.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Space` | Play / pause (ignored while typing, on sliders, or inside dialogs/menus) |
| `/` or `Ctrl+K` | Focus the search box |
| `Tab` / `Shift+Tab` | Move focus through all controls |
| `Enter` / `Space` | Activate focused buttons, cards, tabs and dialogs |
| `↑` / `↓` / `Home` / `End` | Navigate context menus; `←` / `→` switch Library and Now Playing tabs |
| `Esc` | Close menus, dialogs, the device popover or clear search |
| `Shift+F10` / context-menu key | Open the context menu from a focused ⋯ button |
| Media keys | Play/pause, next, previous, stop via `globalShortcut` (falls back to in-app key handling) |

Seek and volume sliders support the usual arrow, Page Up/Down, Home and End keys.

## Build, test and package

```bash
npm run typecheck    # tsc for renderer (src/renderer, src/shared) and main/preload
npm run build        # tsc main/preload -> dist, Vite renderer -> dist/renderer
npm test             # Vitest unit suite (300 tests across 39 files)
npm run dist         # build + electron-builder AppImage and .deb into release/
npm run dist:dir     # unpacked Linux build only
```

### What the tests cover

- `tests/queue.test.ts` — queue creation, shuffle, repeat off/all/one, next/previous,
  play-next, add-to-queue, remove/reorder/clear upcoming, pruning missing tracks.
- `tests/search.test.ts` — multi-token, accent-insensitive search and ranking across songs,
  albums, artists, playlists and genres, top-result selection.
- `tests/seamless-audio.test.ts` — Android-matched 48 kHz stereo downmix matrices and
  edge-silence trimmer (no leading pre-roll, 35 ms tail, internal pauses preserved).
- `tests/playlists.test.ts`, `tests/playlist-organization.test.ts` — playlist validation,
  create/edit/delete, add/remove/reorder tracks, Liked Songs toggles, pin limits/ordering
  and playlist sort modes.
- `tests/library.test.ts` — formatting and album/artist/genre/mix/stats selectors.
- `tests/history.test.ts`, `tests/history-service.test.ts` — recent plays/downloads,
  recent-search dedupe/limits, system playlists (Local Files, Recent Plays, Recently
  Downloaded) and serialized persistence.
- `tests/enrichment.test.ts`, `tests/enrichment-service.test.ts`, `tests/catalog-client.test.ts` —
  enrichment missing-only/idempotent merges, album tracklist completion with metadata-only
  catalogue tracks, artist profiles/discography, provider parsing (MusicBrainz, Wikipedia,
  Deezer, iTunes, Cover Art Archive, LRCLIB), album/artist/queue freshness and progress.
- `tests/archive-client.test.ts`, `tests/download-core.test.ts`, `tests/download-service.test.ts`,
  `tests/lyrics-service.test.ts` — Internet Archive search/item/licence/track rules, resumable
  HTTP queue with pause/resume/stop/retry and safe URL validation, direct links, smart
  download matching/fallbacks, archive downloads, storage summary, LRCLIB lyrics selection
  and caching.
- `tests/torrent.test.ts`, `tests/torrent-service.test.ts` — magnet/bencode inspection,
  index parsing/ranking/junk filtering, opt-in gating, task lifecycle and audio-only import.
- `tests/packaging.test.ts`, `tests/desktop-entry.test.ts` — release/desktop identity, icon
  set completeness, installer fallback, legacy `muify.desktop` migration, and canonical
  launcher repair for moved/updated AppImages.
- `tests/store-library.test.ts` — atomic JSON store + reload/corruption recovery, real
  scanning of the CC sample MP3s, deterministic IDs, cover caching/pruning, incremental
  rescans, unavailable folders, folder removal and external folder art.
- `tests/cloud-client.test.ts`, `tests/cloud-service.test.ts`, `tests/cloud-merge.test.ts`,
  `tests/covers.test.ts` — cloud API client pagination/auth/errors and unavailable-item
  filtering, sync/merge/playlist/placeholder-pruning behavior, on-demand cloud downloads,
  cloud-first queue/not-found statuses, state sanitizing and remote cover ids.
- `tests/telegram.test.ts`, `tests/telegram-client.test.ts`, `tests/telegram-service.test.ts` —
  token/server policy, update parsing/planning, Bot API errors, file downloads and limits,
  Telegram Files imports and pending-large retries.
- `tests/spotify-import.test.ts`, `tests/import-service.test.ts`, `tests/spotify-recovery.test.ts`,
  `tests/zip.test.ts`, `tests/library-external.test.ts`, `tests/playlist-service.test.ts` —
  both Spotify backup schemas, backup naming, skipped unnamed playlist reporting, metadata-only
  imports, ZIP reading limits, external track preservation across rescans, serialized
  playlist writes, and provenance-verified, reversible Spotify playlist cleanup/restore.
- `tests/validation.test.ts` — IPC payload validation, path containment, playback-state
  sanitisation and the `openExternal` allowlist.
- `tests/update-core.test.ts` — SemVer parsing/precedence, release evaluation (drafts,
  prereleases, invalid payloads), AppImage-over-deb selection, checksums, path planning,
  install instructions and update-card swipe dismissal rules.
- `tests/update-manager.test.ts` — mocked GitHub check/download/verify/install flows,
  checksum mismatch cleanup, atomic AppImage replacement, and proof that update operations
  never modify `library.json`, `playlists.json`, `state.json`, `settings.json` or covers.

## In-app updates

Settings → **Software updates** checks
`https://api.github.com/repos/muify/linux/releases/latest` with a descriptive
`User-Agent: Muify/<version> (Linux)`. When **Check automatically once an hour** is on,
automatic checks run at most once every hour: on startup and every hour while
Muify stays open, so a release published during a long session is still noticed. Turn the
toggle off to disable automatic checks. Manual checks always run immediately. Draft and
pre-release releases are ignored.

When a newer release with a compatible asset is available, a small update card slides up
from the bottom of the window above the playback bar and stays visible across screens. It
is announced politely, can be swiped left, right or down with mouse or touch (or dismissed
with its close button), and stays hidden for that version until a newer release arrives. **Update** opens Settings → **Software updates** so you can review
release notes, download and install. The card respects reduced motion and shifts toasts
upward so notifications never overlap it.

The pure update logic lives in `src/shared/update-core.ts`; the Electron-independent
manager is `src/main/updates.ts`; `src/main/main.ts` only wires dialogs, `shell` and the
`muify://`/IPC boundary.

1. **Evaluate** — compare the release tag against the running version with SemVer 2.0.0
   precedence (a leading `v` is accepted). Only newer releases with a compatible asset
   produce an update.
2. **Select asset** — prefer `.AppImage`, otherwise `.deb`.
3. **Download** — stream into `<userData>/updates/<asset>` with progress events shown in
   Settings.
4. **Verify** — if a checksum asset is published (`<asset>.sha256`, or a `sha256sums.txt`
   fallback), download it and compare SHA-256; otherwise fall back to GitHub's `digest`
   field. If no checksum exists the download is marked unverified and is not installable.
   A mismatch deletes the download and reports an error.
5. **Install**
   - **Running as an AppImage and the update is an AppImage** (`process.env.APPIMAGE` is set,
     with or without an `.AppImage` suffix — the one-command installer uses
     `~/.local/bin/muify`): copy the verified file to a random exclusivity-checked staging
     path next to the running AppImage, `fsync`, `chmod 0755`, then `rename(2)` over the
     AppImage atomically. Muify then spawns the new AppImage detached and quits.
   - **Otherwise** (`.deb`, or an AppImage running outside the AppImage runtime): reveal
     the downloaded file in the file manager and show the exact command, e.g.
     `sudo apt install '/path/to/muify-linux-v1.3.13-x64.deb'`, with a Copy button. A `.deb`
     is never written over a running AppImage.

Updates only write inside `<userData>/updates`, a small `update-state.json` cache, and the
AppImage's own directory. Update checks also update the last-check timestamp in
`settings.json`; library, playlists, playback state and covers are never touched by an
update check or install.

## Privacy and security

- **Local-first**: no account is required, no telemetry, no ads and no developer-operated server.
  Muify starts fully offline and only makes network requests for features you configure or
  invoke explicitly: GitHub Releases update checks (automatic checks can be disabled),
  metadata/catalogue enrichment, LRCLIB lyrics, Internet Archive search/downloads, direct
  audio downloads, a configured cloud archive or Telegram bot, and opt-in torrent indexes.
  External links open in the system browser
  through `shell.openExternal` and are restricted to HTTPS pages under `github.com/muify/linux`;
  source/licence pages use a separate `openWebUrl` check allowing only safe HTTPS hosts.
  Optional online features (metadata providers, LRCLIB lyrics, Internet Archive, catalogue
  search, updates, configured cloud/Telegram, opt-in torrents, direct downloads) make
  requests only when configured or used; Spotify backup import never touches the network.
- **Renderer isolation**: `contextIsolation: true`, `nodeIntegration: false`,
  `sandbox: true`, `webSecurity: true`, `webviewTag: false`, navigation and popups denied,
  permission requests denied. The renderer talks to the main process only through the
  typed `window.muify` bridge exposed by `src/preload/preload.ts`.
- **Content Security Policy**: `default-src 'self'` with `connect-src 'none'`; media and
  artwork load only through the custom `muify://` protocol, which serves only IDs that
  exist in the current library/cached covers or remote cover URLs present in library/
  enrichment profiles after strict ID validation and HTTPS/private-host filtering.
- **Validated IPC**: playlists, settings, playback state, folder paths, direct URLs,
  torrent options, archive matches and update actions are validated in
  `src/main/validation.ts` and shared network helpers; asset names and update URLs are
  validated against traversal and non-GitHub hosts. Zip import validates entry paths/sizes,
  downloaded audio rejects HTML/plain/JSON responses, filenames are sanitised, and tokens
  live only in mode-0600 local JSON files. Atomic JSON writes use temp files, `fsync` and
  rename.

## How it works

```
┌──────────────────────────── Electron main process ───────────────────────────┐
│ main.ts        window, IPC, CSP/session hardening, media keys, protocol      │
│ library.ts     recursive scan, metadata + covers, incremental rescans        │
│ store.ts       atomic JSON store (serialized writes, corrupt-file recovery)  │
│ history, enrichment/catalog, archive, downloads, torrents, cloud, telegram,  │
│ imports, updates, validation, desktop-entry migration                        │
└───────────────▲───────────────────────────────────────────────┬───────────────┘
        typed IPC (contextBridge, sandboxed preload)            │ muify:// protocol
┌───────────────┴──────────────── React renderer ───────────────▼───────────────┐
│ AppShell       four-zone grid, Space/drag-drop, overlays                     │
│ state/         library + playlists/history/enrichment/downloads, player,      │
│                updates, navigation, UI                                       │
│ components/    Sidebar, TopBar, NowPlayingPanel, PlaybackBar, TrackList, cards,│
│                context menu, native-dialog modals, source settings, toasts   │
│ screens/       Home, Search, Library, Playlist, Liked, Mix, Album, Artist,    │
│                Artist collection, Archive search/release, Downloads, Settings │
│ shared/        types, queue, search, playlists, library, history, enrichment, │
│                downloads, torrent, archive, catalog, lyrics, cloud, telegram, │
│                smart-match, covers, seamless-audio, update-core              │
└───────────────────────────────────────────────────────────────────────────────┘
```

- **Shared pure modules** (`src/shared`) hold queue, search, playlist, history,
  enrichment/merge, download/torrent/archive/catalog/lyrics parsing, matching, validation
  and update logic with no DOM or Node APIs, so the same code powers UI and tests and serves
  as the portable contract documented in [`docs/specs/`](docs/specs/README.md).
- **Playback**: `src/renderer/src/state/player.tsx` owns the queue/UI state while
  `seamless-engine.ts` runs local playback: in lossless mode each track is decoded in an
  AudioContext matching its native rate (FLAC STREAMINFO first, then metadata, else system
  default), channels are preserved, only edge near-silence is trimmed at the native rate (zero
  leading pre-roll; internal pauses kept), and same-rate tracks including mono/stereo siblings
  are scheduled on one shared AudioContext bus through the volume/EQ/optional-normalisation
  chain. Over-budget tracks stream through an `HTMLAudioElement` routed into that chain instead
  of materializing a huge `AudioBuffer`, and next-track prefetch respects the combined PCM
  budget. Same-format queues stay in this native lossless path; mixed-format or mixed-rate
  queues (or turning lossless audio off) automatically use the normalized 48 kHz stereo,
  edge-trimmed seamless medley pipeline. A queue containing both downloaded and cloud-streamed
  tracks routes every track through this decoded timeline (cloud tracks are fetched through
  `muify://audio` and prefetched immediately), so downloaded ↔ cloud medley boundaries stay
  sample-continuous; cloud-only queues and over-budget tracks use `streaming-engine.ts`, which
  streams progressively and sniffs native sample-rate contexts for FLAC in uniform-format
  lossless queues. Pause suspends the AudioContext, seek and
  queue changes reschedule cleanly, and repeat one/all remain seamless; toggling the quality
  setting restarts the current track at its position in the new mode. Queue entries carry stable
  `uid`s so duplicates are allowed. Shuffle keeps the current track first and randomizes what's
  next; failures are reported via toast + player banner and skipped up to the queue length so a
  broken folder cannot loop forever. Queue, current entry, position, shuffle, repeat, volume,
  mute and recently played persist to `state.json` (structural changes immediately, position
  throttled to ~2.5 s, flushed on pause/unload).
- **Media protocol**: `muify://audio/<trackId>` and `muify://cover/<coverId>` are served by
  `protocol.handle` with Range (206) support for audio seeking, CORS headers so Web Audio can
  decode/play without tainting, cloud bearer streaming and lazy HTTPS remote-cover
  fetching/caching. Track paths are part of the library data the renderer displays; media
  bytes and covers are read in the main process and served only by validated ID through the
  custom protocol.
- **Data directory** (`app.getPath('userData')`, typically `~/.config/Muify`):
  `library.json`, `playlists.json`, `settings.json`, `state.json`, `history.json`,
  `enrichment.json`, `downloads.json`, `torrents.json`, `cloud.json`, `telegram.json`,
  `imports.json`, plus `covers/`, `downloads/`, `torrents/`, `updates/`. Every write is
  atomic and permission-restricted.

### Project layout

```
build/                  branding: icons (16–512 px + SVG) and Figtree fonts
samples/                CC-licensed demo library (see samples/ATTRIBUTION.md)
docs/screenshots/       real screenshots captured from the Electron app
docs/specs/             portable feature specs for any Muify client (start at README.md)
src/main/               Electron main process modules
src/preload/            sandboxed contextBridge preload (single file, only requires electron)
src/renderer/           React UI (index.html, src/App.tsx, components, screens, state, styles)
src/shared/             pure shared logic and types
tests/                  Vitest unit tests
.github/workflows/      tag-triggered release pipeline
```

## Releasing

The version lives in `package.json` (`1.3.13`). Pushing a tag `v1.3.13` runs
`.github/workflows/release.yml`, which:

1. verifies the tag matches `package.json`,
2. runs `npm test`,
3. builds main + renderer,
4. packages the AppImage and `.deb` with electron-builder,
5. renames them to `muify-linux-v1.3.13.AppImage` and `muify-linux-v1.3.13.deb`, writes
   `sha256sums.txt` plus per-asset `.sha256` files,
6. creates the GitHub Release with `gh release create` and uploads the artifacts.

The in-app updater discovers that release through GitHub's public API; the `.AppImage`
asset is preferred, and its `.sha256` sibling is used for verification.

## Known limitations

- Folder watching uses filesystem events plus a 15-minute fallback poll and **Verify files**
  checks presence/readability; unlike Android SAF folder sync it does not keep an ownership
  manifest or run per-file SHA-256 deep verification.
- Opting into **Include unavailable archive tracks** imports the full metadata-only cloud
  catalogue and can add tens of thousands of non-playable rows; leave it off unless you need
  that metadata and accept slower startup on very large archives (search-and-import from the
  Cloud Archive section works on demand without enabling it).
- Volume normalisation uses a gentle Web Audio compressor rather than EBU R128 loudness
  scanning; equalizer processing needs Web Audio support (Chromium provides it).
- Playback speed uses the Web Audio buffer playback rate, so pitch follows speed (gapless
  medley scheduling prioritises sample continuity at normal speed).
- Audio-output selection uses the system default device; the output popover explains how to
  switch devices in system settings.
- Complete album tracklists, artist profiles, remote search and LRCLIB lyrics need network
  access on first view; embedded lyrics and cached profiles continue to work offline.
- Internet Archive licences are uploader-supplied and should be verified on the source page.
- Torrent archives inside RAR/7z are not extracted; only loose audio files are imported.
  Torrent search is off by default and requires explicit confirmation.
- Automatic AppImage replacement needs write permission in the AppImage's directory;
  otherwise Muify reports the error and suggests a writable location or the `.deb`.
- Non-AppImage installs reveal the verified file and show the exact install command rather
  than invoking `sudo` themselves.
- Media key behaviour depends on the desktop environment/global shortcut availability;
  in-app `before-input-event` handling covers focused-window use when global registration
  fails.
- Prebuilt releases target x86_64 Linux (AppImage and `.deb`). Build from source on other
  architectures with `npm run dist` (packaging tools download on first run).

## License

[MIT](LICENSE) © Muify contributors. Demo music under `samples/` is licensed separately
under Creative Commons Attribution 3.0 — see [`samples/ATTRIBUTION.md`](samples/ATTRIBUTION.md).
Figtree is bundled under the SIL Open Font License 1.1 — see
[`build/fonts/OFL.txt`](build/fonts/OFL.txt).
Muify is an independent project and is not affiliated with any streaming service.
