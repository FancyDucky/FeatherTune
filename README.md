# FeatherTune

FeatherTune is a small, local-first Windows music player. It resolves audio from
YouTube with a bundled `yt-dlp` sidecar, plays it without a video surface, and
stores your queue and taste profile in a local SQLite database.

## Features

- A Home screen with recently played quick picks, mixes built from your
  favorites and top artists, a Discovery mix, and your most-played songs
- Search by song, artist, or YouTube URL
- Play, pause, stop, previous, next, seek, mute, and volume controls
- Shuffle and repeat (queue or single song), remembered between sessions
- Queue management: add to queue, play next (Shift+click), remove songs, and
  drag (or Alt+↑/↓) to reorder
- Autoplay: when the queue runs out, similar songs are added automatically
- Volume leveling, so loud and quiet songs play at a similar volume
- Crossfade (up to 12 seconds) or gapless song changes
- A 10-band equaliser with presets
- Keyboard shortcuts, hardware media keys, and the Windows media overlay
- Persistent queue, favorites, ratings, genres, and listening history
- Infinite suggestions with All and genre tabs plus a short reason for each result
- Artist pages with their popular songs, the songs of theirs you have played,
  artist radio, and related artists
- Dislike and “do not show again” controls for shaping the suggestion feed
- Infinite search results
- Next-track preload for smoother song changes
- MP3 downloads to Windows Downloads or a folder selected in Settings
- A Downloads library with offline playback and local-file deletion
- Optional authenticated retries using Edge, Chrome, Firefox, Brave, or Vivaldi cookies
- Netscape cookies.txt fallback for Chromium DPAPI failures
- Recursive MP3 folder scanning, collapsible queue, and live download progress
- Playlists kept on this PC (no account needed) with play, shuffle, rename,
  and drag-to-reorder
- Import playlists from a Spotify link (first 100 songs), a YouTube playlist
  link, a pasted list of songs, or a CSV export (for example from Exportify)
- Public, unlisted, and private YouTube playlists through Google OAuth
- Playlist and individual-song deletion synchronized with YouTube
- Persistent interface scaling, multiple color themes, and scrolling long titles
- No account, cloud sync, telemetry, or API key

## Keyboard shortcuts

| Keys | Action |
| --- | --- |
| Space | Play / pause |
| Ctrl + → / ← | Next / previous song |
| → / ← | Seek 5 seconds |
| Ctrl + ↑ / ↓ | Volume up / down |
| M | Mute / unmute |
| Alt + ↑ / ↓ | Move a song in the queue or a playlist |
| Ctrl + F or / | Focus search |
| Esc | Close dialogs |

## Development

Requirements are Node.js 22+, Rust stable, Visual Studio C++ tools, CMake
(for the Discord bot's Opus encoder), and WebView2.

The `yt-dlp`, `ffmpeg`, and `ffprobe` tools are too big for Git. Download them
into `src-tauri/binaries/` once with:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\get-tools.ps1
```

YouTube playlist creation also requires YouTube Data API v3 and a Google Desktop
OAuth client. Enter the client ID and secret in Settings; do not commit personal
OAuth credentials to the source tree.

```powershell
npm install
npm run desktop
```

Validation and packaging:

```powershell
npm run build
npm run lint
npm test
cargo test --manifest-path src-tauri/Cargo.toml
npm run package
```

## How suggestions work

The recommendation engine is intentionally small and inspectable:

1. Ratings, favorites, play count, completion rate, skips, artists, and selected
   genres become local preference weights.
2. The strongest artists and genres create a few YouTube search seeds.
3. Candidates gain points for matching those preferences and for novelty.
4. Recent tracks and disliked or repeatedly skipped tracks are penalized.
5. Results are deduplicated and limited to two songs per artist for diversity.

There is no remote profile or opaque machine-learning service. New feedback
affects the next suggestion refresh.

## Important

YouTube does not officially support hidden audio-only playback. This personal-use
integration may break and may not comply with YouTube's platform terms. The
YouTube adapter is isolated in `src-tauri/src/youtube.rs` so it can be replaced
without changing the player or library.
