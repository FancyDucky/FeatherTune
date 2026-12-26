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
- Chapter buttons for long mixes and videos with chapters, in the app and in Discord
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

## Listen together

FeatherTune can open a **room** (the **Listen together** tab) and share a link
like `https://fancyducky.github.io/FeatherTune/#room=…`. Anyone who opens it
hears the same song at the same moment in their browser, with no install, and
can search, add songs and edit the queue if the host allows it. If the Discord
bot is in a call, its panel gets a "Listen in browser" button with the link.

Rooms can be hosted three ways, and guests always just open the link:

- **The FeatherTune app** (the Listen together tab): full search, your
  downloads, and the Discord bot in the same room.
- **The web app** ("Host in this browser"): paste YouTube links to build a
  queue. Keep the tab open; everyone follows its player.
- **The FeatherTune Rooms extension** for Chrome, Edge and other Chromium
  browsers: shares whatever plays in a YouTube or YouTube Music tab, and lets
  guests search YouTube. Songs guests add play before YouTube's autoplay.
  Download `feathertune-extension.zip` from the web app, unzip it, open
  `chrome://extensions`, turn on Developer mode and choose Load unpacked. Build
  it yourself with `npm run build:extension` (output in `dist-extension`).
  It can also **join** any room, to add the YouTube videos you have open to its
  queue.
  **Play this tab in Discord** sends a YouTube tab's sound to the bot in
  FeatherTune on the same PC, for videos the bot can't play itself. The bot must
  already be in a voice channel. Everything in Discord then works on the tab:
  `play` adds songs to its queue, and they play before YouTube's own next video.

To **listen** to someone else's room in the FeatherTune app, paste its link or
code into the search box: Search turns into Join. FeatherTune then plays the
room in sync (so does the Discord bot), its buttons and queue ask the host
instead of changing your own queue, and Leave puts your queue back. In
Discord, `join <room link or code>` does the same and `leave room` goes back,
so the bot can play a room hosted in a browser or the extension.

How it works:

- The host is the one source of truth, as the app is for the Discord bot.
  Guests receive its state and send requests back. All three hosts share
  `src/room/host.ts`; the browser hosts keep their queue with
  `src/room/queue.ts`.
- Guests connect straight to the host over WebRTC using
  [Trystero](https://github.com/dmotz/trystero). Free public Nostr relays only
  introduce the peers; the room ID doubles as the password that encrypts that
  introduction. There is no FeatherTune server.
- The web app plays songs through YouTube's official embedded player and keeps
  within about a second of the host. Songs whose owners block embedding, and
  the host's local files, can't play in the browser.
- The web app lives in `web/` and is published to GitHub Pages by
  `.github/workflows/pages.yml`. Run it locally with `npm run web`.

Set `FEATHERTUNE_NO_DISCORD=1` to run a development copy without connecting the
Discord bot, so it doesn't clash with an installed copy.

## Keyboard shortcuts

| Keys | Action |
| --- | --- |
| Space | Play / pause |
| Ctrl + → / ← | Next / previous song |
| → / ← | Seek 5 seconds |
| Shift + → / ← | Next / previous chapter (in videos with chapters) |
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
