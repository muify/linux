# 03 — Playback, Queue, Lyrics and Media Integration

## Playable source resolution

- **PLAY-01** Before playing a track, resolve audio in this order:
  1. Local file at `track.path` (exists and readable) → serve via app media protocol with
     HTTP Range support.
  2. Downloaded copy belonging to a cloud/remote track (local path already stored) → local.
  3. Cloud-linked track with `audioAvailable` and connected cloud provider → stream with
     provider auth and Range support.
  4. Otherwise the track is **not playable**. Do not pass metadata-only rows to the audio
     engine. UI shows the track's status and offers the relevant acquisition action
     (download, smart download, attach file, open source).
- **PLAY-02** Playable state MUST update reactively when settings change (cloud
  connected/disconnected, downloads complete, files deleted/missing).
- **PLAY-03** Local/remote media is addressed by validated IDs through app-owned URLs
  (`muify://audio/<trackId>` etc.), never by exposing arbitrary filesystem paths or tokens
  to renderer URLs. Range requests (`bytes=…`) return 206 with correct
  `Content-Range`/`Accept-Ranges` and support HEAD.
- **PLAY-04** On decode/read/network failure: show a clear error, mark the track failed for
  this attempt and **auto-skip to the next playable track**; stop after consecutive failures
  (guard against loops, e.g. entire queue broken). Never crash or hang the queue.

## Queue model

- Queue entries are `{ uid, trackId }`; `uid` makes duplicate tracks in the queue
  independent. State persists `{ queue, currentIndex, shuffle, repeat, volume, muted,
  positionMs, recentlyPlayed }` (`PersistedPlaybackState v1`).

- **PLAY-05** Queue operations: play now (single track/list with context), Play next (insert
  after current), Add to queue (append), remove entry, move/reorder entry, jump to entry,
  replace queue, clear queue/manual-added section.
- **PLAY-06** **Shuffle** is deterministic given a seed/order: toggling on randomises
  upcoming order while keeping the current track; toggling off restores original queue
  order (or documented consistent order) and preserves current position. Next/previous in
  shuffle follow the shuffled order and history.
- **PLAY-07** **Repeat** modes `off`, `all`, `one`: `one` repeats current track; `all`
  wraps at end; `off` stops at end (queue remains). Previous after >3 s seeks to start,
  otherwise goes to previous track.
- **PLAY-08** Queue must show the source context (album/playlist/mix/artist/search) and
  keep context metadata so "up next" can be rebuilt where applicable.
- **PLAY-09** Volume 0–1 with mute toggle; persist; media keys and OS volume changes update
  UI. Persist playback position and restore on next launch in a safe paused state.
- **PLAY-10** Queue size limit accommodates very large libraries (at least 100,000
  entries) with bounded render cost in UI.

## Gapless playback and crossfade

- **PLAY-11** Gapless playback MUST be the default: preload/buffer the next queue entry
  before the current track ends and start it at the exact end of the current track without
  user-perceptible silence or a cut. Works for consecutive local files and streamed tracks
  (buffer enough when network allows); if the next track is unplayable, skip resolution
  errors gracefully.
- **PLAY-12** When `crossfadeSeconds > 0` (recommended range 0–12 s), overlap the end of the
  current track with the start of the next over that duration using gain curves
  ([equal-power](https://en.wikipedia.org/wiki/Equal-power_panning) recommended). 0 means
  pure gapless with no overlap. Do not crossfade across manual seek/stop, repeat-one
  restart, or when next track is unavailable; handle pause/resume consistently.
- **PLAY-13** Crossfade/gapless MUST NOT break seeking, accurate position display, queue
  skip, or track-end history recording. Current time resets to 0 for the newly active track.
- **PLAY-14** A single audio engine abstraction should own current/next deck, volume,
  equalizer/normalization chain, speed and output; UI binds to it, not raw elements.

## Sound controls

- **PLAY-15** Playback speed 0.5×–2× (step 0.05 or presets) persisted as default preference
  and adjustable in Now Playing; pitch preservation enabled where API supports it.
- **PLAY-16** Normalize volume (loudness/ReplayGain-style leveling or compressor fallback)
  toggle applies consistently to all tracks and persists.
- **PLAY-17** Equalizer presets: `flat`, `bass`, `rock`, `pop`, `vocal`, `electronic`;
  applied via Web Audio Biquad filters on supported platforms, with bypass fallback when
  unavailable. Preset persists in settings.
- **PLAY-18** Sleep timer (15/30/45/60 min or end-of-track) pauses playback when expired and
  is cancellable; not persisted across restart unless explicitly stated.
- **PLAY-19** Output device selection: desktop shows current/system default output info;
  browser/Electron uses system default unless platform API supports sink selection. Never
  claim device switching that is not implemented.

## Lyrics

- **LYR-01** Lyrics resolution order: embedded track lyrics (when present) → online provider
  (LRCLIB) lookup by artist/title/album/duration → "no lyrics" state. Online lookup is
  cached in memory (bounded LRU, e.g. 32 entries) and may be persisted.
- **LYR-02** Parse LRC timestamps into ordered lines; support multiple timestamps, metadata
  tags, optional translation/plain text. Choose the best candidate by artist/title match
  and closest duration (±2 s preferred, then ±5 s), rejecting instrumentals for normal
  tracks unless marked.
- **LYR-03** Synced mode highlights current line based on playback time, auto-scrolls
  smoothly, and lets the user tap a line to seek. Plain mode shows readable text. Show
  provider attribution and retry on error; handle instrumental (`instrumental: true`) with
  an explanatory empty state.
- **LYR-04** Lyrics panel MUST keep working offline for embedded lyrics; online fetch
  failures never interrupt playback.

## Media keys, OS integration and metadata

- **PLAY-20** Play/pause, next, previous and stop MUST work from hardware media keys and
  system media controls. Register global shortcuts where platform permits and add a
  focused-window key fallback (e.g. Electron `before-input-event`) so keys work even when
  registration is denied; skip standard inputs/text fields.
- **PLAY-21** Publish now-playing metadata to the OS media session/MPRIS/Now Playing:
  title, artist, album, artwork, duration, playback state, position; handle play, pause,
  next, previous, seek, stop actions from OS controls. Clear metadata on stop/close.
- **PLAY-22** Update OS taskbar/dock badge/progress only where supported and tied to the
  installed desktop identity (see platform spec).
- **PLAY-23** Handle audio output interruption/focus loss gracefully on mobile; resume
  per platform policy.
- **PLAY-24** Media keys/actions MUST not fire while a modal text field/dialog owns the
  key where it would conflict with text editing.

## Player UI state contract

- **PLAY-25** UI state exposes: current entry/track, isPlaying, isBuffering/isLoading,
  durationMs, positionMs, volume, muted, shuffle, repeat, queue, queue source, error.
- **PLAY-26** Recording history happens once when a track becomes the active playing track
  (not on every resume). Downloaded audio updates the downloaded state and playlists
  immediately after the download is imported into the library.
- **PLAY-27** Keyboard/mouse on seek slider updates position optimistically (scrubbing)
  and commits accurately on release; range slider supports keyboard arrows and has
  accessible current/max labels.
- **PLAY-28** On app quit, persist queue/current/position and flush audio state; on restart
  restore queue and position paused, never autoplay unexpectedly without user action.
