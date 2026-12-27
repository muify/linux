# Muify for Linux

Muify is a polished, local-first desktop music client for Linux. It brings the familiar
four-zone desktop music layout — library sidebar, main content, Now Playing panel and a
persistent playback bar — to the music you already own, without an account, ads, telemetry
or a connection.

Built with Electron, React, TypeScript and Vite. Version **1.0.0**.

![Muify home screen with the sample library playing](docs/screenshots/home.png)

## Features

- **Four-zone desktop shell** — sidebar with Home, Search, Your Library, playlists, Create
  playlist and Add music; top bar with back/forward history, live search and Add music; a
  toggleable Now Playing panel (Queue, Lyrics, Info); and an 88 px playback bar with
  transport, seek, shuffle, repeat, volume/mute, queue, output info and Liked Songs.
- **Screens** — Home (time-aware greeting, quick tiles, Jump back in, Made for you mixes,
  your playlists and a polished first-run empty state), Search (live results across songs,
  albums, artists and playlists, plus Browse categories), Your Library (Playlists, Artists
  and Albums tabs), Playlist detail, Album detail, Artist detail, Liked Songs, generated
  mixes and Settings (Music library, Software updates, About).
- **Playback** — HTML5 Audio in the renderer serving local files through the `muify://`
  protocol with HTTP Range support for reliable seeking. Play/pause, next/previous, seek,
  shuffle, repeat off/all/one, volume/mute, play next, add to queue, queue reorder/remove,
  Liked Songs, Space to toggle playback, hardware media keys (globalShortcut with a
  `before-input-event` fallback) and graceful decode/play error handling with auto-skip.
- **Formats** — MP3, FLAC, M4A, OGG, Opus, WAV and WebM through Chromium's audio stack.
- **Local library** — add folders with the native picker or drag and drop anywhere in the
  window. Muify scans recursively, reads title/artist/album/album artist/track/disc/year/
  genre/duration/bitrate/sample rate/embedded lyrics and embedded cover art with
  `music-metadata`, and falls back to folder art (`cover`/`folder`/`front`/`album`/
  `artwork` images). Covers are cached by content hash in `userData/covers`.
- **Incremental rescans** — unchanged files are skipped, new files are added, changed files
  are refreshed while keeping their original `addedAt`, and only missing files (or tracks
  from removed folders) are dropped. Tracks from an unavailable folder are kept. Playlists
  and library metadata are never wiped by a rescan.
- **Playlists** — create, rename, describe, delete, add/remove tracks, four-cover mosaic
  artwork, drag-free track picking with search, full context menus (right-click, ⋯ button
  or Shift+F10) and Liked Songs.
- **Accessible** — real buttons, `aria-label`/`aria-pressed`/`aria-current` states, visible
  focus rings, semantic tables/tabs/menus, native `<dialog>` modals with focus trapping and
  Escape handling, keyboard-navigable context menus (Shift+F10 / ContextMenu key on track
  lists and cards), and reduced-motion support.
- **In-app updates** — public GitHub Releases of [`muify/linux`](https://github.com/muify/linux)
  with SemVer comparison, AppImage-over-deb asset selection, release notes, download
  progress, SHA-256 verification and self-replacing AppImage installs.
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
it as `~/.local/bin/muify`, and adds the Muify desktop entry and icon under
`~/.local/share`. Re-run the same command to update. It never touches your library
(`~/.config/Muify`). Pass `MUIFY_VERSION=v1.0.0` to pin a release, or
`MUIFY_INSTALL_DIR=~/bin` to choose another location.

### Manual AppImage

```bash
chmod +x muify-linux-v1.0.0.AppImage
./muify-linux-v1.0.0.AppImage
```

### Debian / Ubuntu (.deb)

```bash
sudo apt install ./muify-linux-v1.0.0.deb
muify
```

Release checksums are published alongside every build as `sha256sums.txt` and per-asset
`.sha256` files:

```bash
sha256sum -c muify-linux-v1.0.0.AppImage.sha256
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
npm test             # Vitest unit suite (104 tests across 8 files)
npm run dist         # build + electron-builder AppImage and .deb into release/
npm run dist:dir     # unpacked Linux build only
```

### What the tests cover

- `tests/queue.test.ts` — queue creation, shuffle, repeat off/all/one, next/previous,
  play-next, add-to-queue, remove/reorder/clear upcoming, pruning missing tracks.
- `tests/search.test.ts` — multi-token, accent-insensitive search and ranking across songs,
  albums, artists, playlists and genres, top-result selection.
- `tests/playlists.test.ts` — playlist validation, create/edit/delete, add/remove/reorder
  tracks, Liked Songs toggles.
- `tests/library.test.ts` — formatting and album/artist/genre/mix/stats selectors.
- `tests/store-library.test.ts` — atomic JSON store + reload/corruption recovery, real
  scanning of the CC sample MP3s, deterministic IDs, cover caching/pruning, incremental
  rescans, unavailable folders, folder removal and external folder art.
- `tests/validation.test.ts` — IPC payload validation, path containment, playback-state
  sanitisation and the `openExternal` allowlist.
- `tests/update-core.test.ts` — SemVer parsing/precedence, release evaluation (drafts,
  prereleases, invalid payloads), AppImage-over-deb selection, checksums, path planning
  and install instructions.
- `tests/update-manager.test.ts` — mocked GitHub check/download/verify/install flows,
  checksum mismatch cleanup, atomic AppImage replacement, and proof that update operations
  never modify `library.json`, `playlists.json`, `state.json`, `settings.json` or covers.

## In-app updates

Settings → **Software updates** checks
`https://api.github.com/repos/muify/linux/releases/latest` with a descriptive
`User-Agent: Muify/<version> (Linux)`. Automatic checks run at most once every 24 hours
when Muify starts; they can be turned off with **Check automatically once a day**. Manual
checks always run immediately. Draft and pre-release releases are ignored.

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
     `sudo apt install '/path/to/muify-linux-v1.2.0-x64.deb'`, with a Copy button. A `.deb`
     is never written over a running AppImage.

Updates only write inside `<userData>/updates` and the AppImage's own directory. Update
checks also update the last-check timestamp in `settings.json`; library, playlists,
playback state and covers are never touched by an update check or install.

## Privacy and security

- **Local-first**: no accounts, no telemetry, no analytics, no ads, no remote content and no
  credentials. The only network request the app makes is the GitHub Releases API check for
  updates (automatic checks can be disabled). External links open in the system browser
  through `shell.openExternal` and are restricted to HTTPS pages under
  `github.com/muify/linux`.
- **Renderer isolation**: `contextIsolation: true`, `nodeIntegration: false`,
  `sandbox: true`, `webSecurity: true`, `webviewTag: false`, navigation and popups denied,
  permission requests denied. The renderer talks to the main process only through the
  typed `window.muify` bridge exposed by `src/preload/preload.ts`.
- **Content Security Policy**: `default-src 'self'` with `connect-src 'none'`; media and
  artwork load only through the custom `muify://` protocol, which serves only IDs that
  exist in the current library or cached covers after strict ID validation.
- **Validated IPC**: playlists, settings, playback state, folder paths and update actions
  are validated in `src/main/validation.ts`; asset names and update URLs are validated
  against traversal and non-GitHub hosts. Atomic JSON writes use temp files, `fsync` and
  rename.

## How it works

```
┌──────────────────────────── Electron main process ───────────────────────────┐
│ main.ts        window, IPC, CSP/session hardening, media keys, relaunch       │
│ library.ts     recursive scan, metadata + covers, incremental rescans         │
│ store.ts       atomic JSON store (serialized writes, corrupt-file recovery)   │
│ updates.ts     GitHub Releases check / download / verify / atomic install     │
│ validation.ts  IPC schemas, path helpers, external URL allowlist              │
└───────────────▲───────────────────────────────────────────────┬───────────────┘
        typed IPC (contextBridge, sandboxed preload)            │ muify:// protocol
┌───────────────┴──────────────── React renderer ───────────────▼───────────────┐
│ AppShell       four-zone grid, Space/drag-drop, overlays                      │
│ state/         library + playlists, player (reducer + audio), updates, nav, UI │
│ components/    Sidebar, TopBar, NowPlayingPanel, PlaybackBar, TrackList, cards,│
│                context menu, native-dialog modals, toasts, cover art           │
│ screens/       Home, Search, Library, Playlist, Liked, Mix, Album, Artist,     │
│                Settings                                                        │
│ shared/        types, queue, search, playlists, library selectors, update-core │
└───────────────────────────────────────────────────────────────────────────────┘
```

- **Shared pure modules** (`src/shared`) hold all queue, search, playlist, selector and
  update logic with no DOM or Node APIs, so the same code powers the UI and the tests.
- **Playback**: `src/renderer/src/state/player.tsx` owns one hidden `HTMLAudioElement`.
  Queue entries carry stable `uid`s so duplicates are allowed. Shuffle keeps the current
  track first and randomizes what's next; repeat supports off/all/one; ended tracks advance
  automatically; failures are reported via toast + player banner and skipped up to the queue
  length so a broken folder cannot loop forever. Queue, current entry, position, shuffle,
  repeat, volume, mute and recently played are persisted to `state.json` (structural
  changes immediately, position throttled to ~2.5 s, flushed on pause/unload).
- **Media protocol**: `muify://audio/<trackId>` and `muify://cover/<coverId>` are served by
  `protocol.handle` with Range (206) support for audio seeking. Track paths are part of the
  library data the renderer displays; media bytes and covers are read in the main process
  and served only by validated ID through the custom protocol.
- **Data directory** (`app.getPath('userData')`, typically `~/.config/Muify`):
  `library.json`, `playlists.json`, `settings.json`, `state.json`, `covers/`, `updates/`.
  Every write is atomic.

### Project layout

```
build/                  branding: icons (16–512 px + SVG) and Figtree fonts
samples/                CC-licensed demo library (see samples/ATTRIBUTION.md)
docs/screenshots/       real screenshots captured from the Electron app
src/main/               Electron main process modules
src/preload/            sandboxed contextBridge preload (single file, only requires electron)
src/renderer/           React UI (index.html, src/App.tsx, components, screens, state, styles)
src/shared/             pure shared logic and types
tests/                  Vitest unit tests
.github/workflows/      tag-triggered release pipeline
```

## Releasing

The version lives in `package.json` (`1.0.0`). Pushing a tag `v1.0.0` runs
`.github/workflows/release.yml`, which:

1. verifies the tag matches `package.json`,
2. runs `npm test`,
3. builds main + renderer,
4. packages the AppImage and `.deb` with electron-builder,
5. renames them to `muify-linux-v1.0.0.AppImage` and `muify-linux-v1.0.0.deb`, writes
   `sha256sums.txt` plus per-asset `.sha256` files,
6. creates the GitHub Release with `gh release create` and uploads the artifacts.

The in-app updater discovers that release through GitHub's public API; the `.AppImage`
asset is preferred, and its `.sha256` sibling is used for verification.

## Known limitations

- Local folders only: there is no streaming provider, casting, remote device switching or
  online metadata/lyrics lookup. The audio-output popover explains that playback uses the
  system default output.
- Lyrics appear only when embedded in file tags (shown unsynced).
- In-app downloads cannot be resumed or cancelled once started; a failed download can be
  retried from Settings.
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
