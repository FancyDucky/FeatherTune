import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  positionNow,
  roomIdFromHash,
  type RoomRequest,
  type RoomSong,
  type RoomState,
} from '../src/room/protocol'
import { useRoomGuest, type GuestPhase } from './useRoomGuest'
import { useWebHost, type WebHost } from './useWebHost'
import {
  PLAYER_STATE,
  describePlayerError,
  loadYouTube,
  type YouTubePlayer,
} from './youtube'

const RELEASES = 'https://github.com/FancyDucky/FeatherTune/releases'
const EXTENSION_ZIP = './feathertune-extension.zip'

/** What the room page needs, whether this browser is a guest or the host. */
interface RoomController {
  phase: GuestPhase
  state: RoomState | null
  clockOffset: number
  send: (action: RoomRequest['action'], song?: RoomSong, position?: number) => void
  searchSongs: (query: string) => Promise<RoomSong[]>
}

type Route = { kind: 'landing' } | { kind: 'host' } | { kind: 'room'; roomId: string }

function routeFrom(hash: string): Route {
  if (/^#host\b/.test(hash)) return { kind: 'host' }
  const roomId = roomIdFromHash(hash)
  return roomId ? { kind: 'room', roomId } : { kind: 'landing' }
}
/** Seconds the web player may drift from the host before it catches up. */
const DRIFT_SECONDS = 1.5

export function WebApp() {
  const [route, setRoute] = useState(() => routeFrom(window.location.hash))
  const [name, setName] = useState(() => localStorage.getItem('feathertune-name') ?? '')
  const [joined, setJoined] = useState(false)

  useEffect(() => {
    const onHash = () => {
      setRoute(routeFrom(window.location.hash))
      setJoined(false)
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  if (route.kind === 'landing') return <Landing />
  if (route.kind === 'host') return <HostRoom />
  if (!joined) {
    return (
      <Join
        name={name}
        onJoin={(chosen) => {
          localStorage.setItem('feathertune-name', chosen)
          setName(chosen)
          setJoined(true)
        }}
      />
    )
  }
  return <GuestRoom roomId={route.roomId} name={name} />
}

function Brand() {
  return (
    <a className="brand" href="./">
      <img src="./icon.svg" alt="" width={34} height={34} />
      <span>FeatherTune</span>
    </a>
  )
}

function Landing() {
  return (
    <main className="page narrow">
      <Brand />
      <section className="card hero">
        <h1>Listen together</h1>
        <p>
          FeatherTune rooms play the same song for everyone at the same moment: in the
          FeatherTune app, here in the browser, and in Discord voice through the FeatherTune
          bot.
        </p>
        <p>
          <strong>Got a room link?</strong> Open it and you'll land in the room.
        </p>
      </section>
      <section className="card hero">
        <h2>Host a room</h2>
        <div className="host-options">
          <div>
            <h3>Right here</h3>
            <p>Paste YouTube links to build a queue. Keep this tab open while you host.</p>
            <a className="button" href="#host">
              Host in this browser
            </a>
          </div>
          <div>
            <h3>From YouTube in Chrome or Edge</h3>
            <p>
              Share whatever you play on YouTube, and let guests search for songs. It can also
              join a room and add the videos you have open. Unzip it,
              open <code>chrome://extensions</code>, turn on Developer mode and choose
              <em> Load unpacked</em>.
            </p>
            <a className="button secondary" href={EXTENSION_ZIP} download>
              Get the extension
            </a>
          </div>
          <div>
            <h3>From the FeatherTune app</h3>
            <p>Search everything, play your downloads, and bring the Discord bot along.</p>
            <a className="button secondary" href={RELEASES}>
              Get FeatherTune for Windows
            </a>
          </div>
        </div>
      </section>
    </main>
  )
}

function Join({ name, onJoin }: { name: string; onJoin: (name: string) => void }) {
  const [value, setValue] = useState(name)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    onJoin(value.trim().slice(0, 40) || 'Guest')
  }
  return (
    <main className="page narrow">
      <Brand />
      <form className="card hero" onSubmit={submit}>
        <h1>Join the room</h1>
        <p>You'll hear what the room is playing, in sync with everyone else.</p>
        <label className="field">
          Your name
          <input
            value={value}
            onChange={(event) => setValue(event.target.value)}
            placeholder="So others know who added a song"
            maxLength={40}
            autoFocus
          />
        </label>
        <button className="button" type="submit">
          Join and listen
        </button>
      </form>
    </main>
  )
}

function useListenPrefs() {
  const [listening, setListening] = useState(true)
  const [volume, setVolume] = useState(() =>
    Number(localStorage.getItem('feathertune-volume') ?? 80),
  )
  useEffect(() => {
    localStorage.setItem('feathertune-volume', String(volume))
  }, [volume])
  return { listening, setListening, volume, setVolume }
}

type ListenPrefs = ReturnType<typeof useListenPrefs>

function GuestRoom({ roomId, name }: { roomId: string; name: string }) {
  const room = useRoomGuest(roomId, name)
  const prefs = useListenPrefs()
  const playback = useSyncedPlayer(room.state, room.clockOffset, prefs.listening, prefs.volume)
  return <RoomView room={room} playback={playback} prefs={prefs} />
}

function HostRoom() {
  const prefs = useListenPrefs()
  const host = useWebHost(prefs.listening, prefs.volume)
  return <RoomView room={host} playback={host.playback} prefs={prefs} host={host} />
}

function RoomView({
  room,
  playback,
  prefs,
  host,
}: {
  room: RoomController
  playback: { mount: (element: HTMLDivElement | null) => void; problem: string | null }
  prefs: ListenPrefs
  host?: WebHost
}) {
  const { state, clockOffset, phase, send } = room
  const { listening, setListening, volume, setVolume } = prefs
  const control = Boolean(host) || (Boolean(state?.guestControl) && phase === 'connected')

  useEffect(() => {
    document.title = state?.song ? `${state.song.title} · FeatherTune` : 'FeatherTune · Listen together'
  }, [state?.song])

  return (
    <main className="page">
      <header className="room-header">
        <Brand />
        <div className="room-title">
          <strong>{state?.hostName || 'FeatherTune room'}</strong>
          {host ? (
            <span className="pill connected">
              Hosting · {host.listeners.length} listening
            </span>
          ) : (
            <span className={`pill ${phase}`}>
              {phase === 'connected'
                ? 'Connected'
                : phase === 'connecting'
                  ? 'Connecting…'
                  : 'Host offline'}
            </span>
          )}
        </div>
      </header>

      {!host && phase === 'host-missing' && (
        <p className="banner">
          The host isn't reachable right now. Their FeatherTune app, hosting tab or extension
          needs to stay open. This page keeps trying.
        </p>
      )}

      {host && <HostPanel host={host} />}

      <section className="card now-playing">
        <div className="video">
          <div ref={playback.mount} />
          {!state?.song && <div className="video-empty">♪</div>}
        </div>
        <div className="details">
          <span className="eyebrow">{state?.playing ? 'Now playing' : 'Paused'}</span>
          <h1>{state?.song?.title ?? 'Nothing playing'}</h1>
          <p className="artist">{state?.song?.artist}</p>
          {state?.song && <Progress state={state} clockOffset={clockOffset} />}
          {playback.problem && <p className="warning">{playback.problem}</p>}
          {state?.song && !state.song.playable && (
            <p className="warning">
              This song is a file on the host's computer, so it can't play in the browser.
            </p>
          )}
          <div className="controls">
            <IconButton label="Previous" disabled={!control} onClick={() => send('previous')}>
              <path d="M6 5h2.5v14H6zM19 6v12a1 1 0 0 1-1.5.9L9.8 12.9a1 1 0 0 1 0-1.8l7.7-6A1 1 0 0 1 19 6z" />
            </IconButton>
            <IconButton
              label={state?.playing ? 'Pause' : 'Play'}
              primary
              disabled={!control}
              onClick={() => send(state?.playing ? 'pause' : 'resume')}
            >
              {state?.playing ? (
                <path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" />
              ) : (
                <path d="M8 5.5v13a1 1 0 0 0 1.5.9l10-6.5a1 1 0 0 0 0-1.8l-10-6.5A1 1 0 0 0 8 5.5z" />
              )}
            </IconButton>
            <IconButton label="Next" disabled={!control} onClick={() => send('skip')}>
              <path d="M15.5 5H18v14h-2.5zM5 6v12a1 1 0 0 0 1.5.9l7.7-6a1 1 0 0 0 0-1.8l-7.7-6A1 1 0 0 0 5 6z" />
            </IconButton>
            <IconButton label="Stop" disabled={!control} onClick={() => send('stop')}>
              <rect x="6" y="6" width="12" height="12" rx="2" />
            </IconButton>
            <IconButton
              label={state?.shuffle ? 'Turn shuffle off' : 'Turn shuffle on'}
              active={state?.shuffle}
              disabled={!control}
              onClick={() => send(state?.shuffle ? 'shuffleOff' : 'shuffleOn')}
              stroke
            >
              <path d="M3 7h3c2.5 0 3.8 1 5.2 3.5l1.6 3c1.4 2.5 2.7 3.5 5.2 3.5h2M3 17h3c1.7 0 3-.7 4-2M14 9c1-1.3 2.3-2 4-2h3M18.5 4.5 21 7l-2.5 2.5M18.5 14.5 21 17l-2.5 2.5" />
            </IconButton>
          </div>
          <div className="listen">
            <button
              className={`listen-toggle ${listening ? 'on' : ''}`}
              onClick={() => setListening((value) => !value)}
            >
              {listening ? '🔊 Playing on this device' : host ? '🔇 Muted here' : '🔇 Not playing here'}
            </button>
            <input
              type="range"
              min={0}
              max={100}
              value={volume}
              disabled={!listening}
              onChange={(event) => setVolume(Number(event.target.value))}
              aria-label="Volume on this device"
            />
          </div>
          {!control && phase === 'connected' && (
            <p className="hint">The host has turned off listener controls.</p>
          )}
          {host && (
            <p className="hint">
              Everyone follows the player here, so keep this tab open. Muting it is fine.
            </p>
          )}
        </div>
      </section>

      <div className="columns">
        {control && <Search room={room} linksOnly={state?.canSearch === false} />}
        <UpNext state={state} control={control} send={send} />
      </div>
    </main>
  )
}

function IconButton({
  label,
  onClick,
  disabled,
  primary,
  active,
  stroke,
  children,
}: {
  label: string
  onClick: () => void
  disabled?: boolean
  primary?: boolean
  active?: boolean
  stroke?: boolean
  children: ReactNode
}) {
  return (
    <button
      className={`icon-button ${primary ? 'primary' : ''} ${active ? 'active' : ''}`}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      <svg
        viewBox="0 0 24 24"
        width="20"
        height="20"
        aria-hidden="true"
        fill={stroke ? 'none' : 'currentColor'}
        stroke={stroke ? 'currentColor' : 'none'}
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {children}
      </svg>
    </button>
  )
}

function clock(seconds: number) {
  const total = Math.max(0, Math.floor(seconds))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor(total / 60) % 60
  const rest = String(total % 60).padStart(2, '0')
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`
}

function Progress({ state, clockOffset }: { state: RoomState; clockOffset: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [])
  const position = positionNow(state, clockOffset, now)
  const duration = state.song?.duration ?? 0
  return (
    <div className="progress">
      <span>{clock(position)}</span>
      <div className="bar">
        <div style={{ width: duration ? `${Math.min(100, (position / duration) * 100)}%` : 0 }} />
      </div>
      <span>{duration ? clock(duration) : ''}</span>
    </div>
  )
}

function SongLine({ song, index }: { song: RoomSong; index?: number }) {
  return (
    <div className="song-line">
      {index !== undefined && <span className="number">{index + 1}</span>}
      {song.thumbnail ? <img src={song.thumbnail} alt="" loading="lazy" /> : <span className="thumb">♪</span>}
      <div>
        <strong>{song.title}</strong>
        <small>
          {song.artist}
          {song.duration ? ` · ${clock(song.duration)}` : ''}
        </small>
      </div>
    </div>
  )
}

function HostPanel({ host }: { host: WebHost }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    await navigator.clipboard.writeText(host.link)
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }
  return (
    <section className="card host-panel">
      <div className="host-link">
        <label className="field">
          Room link: share it with whoever you want to listen
          <span className="search">
            <input readOnly value={host.link} onFocus={(event) => event.target.select()} />
            <button className="button" onClick={() => void copy()}>
              {copied ? 'Copied ✓' : 'Copy'}
            </button>
          </span>
        </label>
        {host.notice && <p className="hint">{host.notice}</p>}
      </div>
      <div className="host-settings">
        <label className="field">
          Room name
          <input
            value={host.hostName}
            maxLength={40}
            onChange={(event) => host.setHostName(event.target.value)}
          />
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={host.guestControl}
            onChange={(event) => host.setGuestControl(event.target.checked)}
          />
          Listeners can control the music
        </label>
        <p className="hint">
          {host.listeners.length
            ? `Listening: ${host.listeners.map((listener) => listener.name).join(', ')}`
            : 'No one else is here yet.'}
        </p>
        <div className="row-actions">
          <button
            onClick={() => {
              if (window.confirm('Make a new link? The old one stops working.')) host.newLink()
            }}
          >
            New link
          </button>
          <a className="row-link" href="#">
            Stop hosting
          </a>
        </div>
      </div>
    </section>
  )
}

function Search({ room, linksOnly }: { room: RoomController; linksOnly: boolean }) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<RoomSong[]>([])
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [added, setAdded] = useState<string | null>(null)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!query.trim()) return
    setBusy(true)
    setProblem(null)
    try {
      const songs = await room.searchSongs(query.trim())
      setResults(songs)
      if (!songs.length) {
        setProblem(
          linksOnly
            ? 'Paste a YouTube link, like youtube.com/watch?v=… or youtu.be/…'
            : 'No songs found.',
        )
      }
    } catch {
      setProblem("The host didn't answer. Try again in a moment.")
    } finally {
      setBusy(false)
    }
  }

  const add = (song: RoomSong, next: boolean) => {
    room.send(next ? 'playNext' : 'play', song)
    setAdded(song.id)
    window.setTimeout(() => setAdded((current) => (current === song.id ? null : current)), 2000)
  }

  return (
    <section className="card">
      <h2>Add a song</h2>
      <form className="search" onSubmit={(event) => void submit(event)}>
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={linksOnly ? 'Paste YouTube links' : 'Search YouTube or paste a link'}
          aria-label={linksOnly ? 'YouTube links' : 'Search for a song'}
        />
        <button className="button" type="submit" disabled={busy}>
          {busy ? '…' : linksOnly ? 'Find' : 'Search'}
        </button>
      </form>
      {problem && <p className="hint">{problem}</p>}
      {linksOnly && !problem && !results.length && (
        <p className="hint">This room takes YouTube links. Paste one or several.</p>
      )}
      <ul className="list">
        {results.map((song) => (
          <li key={song.id}>
            <SongLine song={song} />
            <div className="row-actions">
              {added === song.id ? (
                <span className="done">Added ✓</span>
              ) : (
                <>
                  <button onClick={() => add(song, true)} title="Play it after the current song">
                    Play next
                  </button>
                  <button className="accent" onClick={() => add(song, false)}>
                    Add
                  </button>
                </>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}

function UpNext({
  state,
  control,
  send,
}: {
  state: RoomState | null
  control: boolean
  send: RoomController['send']
}) {
  const upcoming = state?.upcoming ?? []
  return (
    <section className="card">
      <h2>Up next</h2>
      {!upcoming.length && <p className="hint">Nothing queued.</p>}
      <ul className="list">
        {upcoming.map((song, index) => (
          <li key={`${song.id}-${index}`}>
            <SongLine song={song} index={index} />
            {control && (
              <div className="row-actions compact">
                <button onClick={() => send('jump', song)} title="Play now" aria-label="Play now">
                  ▶
                </button>
                <button
                  onClick={() => send('moveUp', song)}
                  disabled={index === 0}
                  title="Move up"
                  aria-label="Move up"
                >
                  ▲
                </button>
                <button
                  onClick={() => send('moveDown', song)}
                  disabled={index === upcoming.length - 1}
                  title="Move down"
                  aria-label="Move down"
                >
                  ▼
                </button>
                <button
                  className="danger"
                  onClick={() => send('remove', song)}
                  title="Remove"
                  aria-label="Remove"
                >
                  ✕
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

/**
 * Plays the room's song in YouTube's player and keeps it within a second or
 * so of the host.
 */
function useSyncedPlayer(
  state: RoomState | null,
  clockOffset: number,
  listening: boolean,
  volume: number,
) {
  const host = useRef<HTMLDivElement | null>(null)
  /** Set only once YouTube says the player is ready to take commands. */
  const player = useRef<YouTubePlayer | null>(null)
  const creating = useRef(false)
  const [ready, setReady] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const loaded = useRef<string | null>(null)
  const lastSeek = useRef(0)
  const live = useRef({ state, clockOffset, listening })
  live.current = { state, clockOffset, listening }

  const mount = useCallback((element: HTMLDivElement | null) => {
    host.current = element
    // React may attach this more than once; make exactly one player.
    if (!element || creating.current) return
    creating.current = true
    // YouTube swaps the element it's given for an iframe, so give it one
    // React doesn't manage.
    const target = document.createElement('div')
    element.append(target)
    loadYouTube()
      .then((YT) => {
        const created: YouTubePlayer = new YT.Player(target, {
          width: '100%',
          height: '100%',
          playerVars: {
            playsinline: 1,
            controls: 0,
            disablekb: 1,
            rel: 0,
            iv_load_policy: 3,
            fs: 0,
          },
          events: {
            onReady: () => {
              player.current = created
              if (import.meta.env.DEV) Object.assign(window, { ftPlayer: created })
              setReady(true)
            },
            onError: (event) => setProblem(describePlayerError(event.data)),
          },
        })
      })
      .catch((error: Error) => {
        creating.current = false
        setProblem(error.message)
      })
  }, [])

  const expected = () => {
    const { state: current, clockOffset: offset } = live.current
    return current ? positionNow(current, offset) : 0
  }

  // Follow song changes and play/pause.
  const songId = state?.song?.playable ? state.song.id : null
  const playing = Boolean(state?.playing)
  useEffect(() => {
    const yt = player.current
    if (!ready || !yt) return
    if (!songId || !listening) {
      if (loaded.current) yt.pauseVideo()
      if (!songId) {
        yt.stopVideo()
        loaded.current = null
      }
      return
    }
    if (loaded.current !== songId) {
      loaded.current = songId
      setProblem(null)
      const options = { videoId: songId, startSeconds: expected() }
      if (playing) yt.loadVideoById(options)
      else yt.cueVideoById(options)
      lastSeek.current = performance.now()
      return
    }
    if (playing) yt.playVideo()
    else {
      yt.pauseVideo()
      if (!yt.getVideoData?.().isLive) yt.seekTo(expected(), true)
    }
  }, [ready, songId, playing, listening])

  useEffect(() => {
    player.current?.setVolume(volume)
  }, [ready, volume])

  // Catch up when the host seeks, or when this player falls behind.
  useEffect(() => {
    if (!ready) return
    const timer = window.setInterval(() => {
      const yt = player.current
      const { state: current, listening: on } = live.current
      if (!yt || !on || !current?.playing || !current.song?.playable) return
      if (yt.getPlayerState() !== PLAYER_STATE.PLAYING) {
        if (yt.getPlayerState() === PLAYER_STATE.PAUSED) yt.playVideo()
        return
      }
      // Live streams just play live: their times can't be compared.
      if (yt.getVideoData?.().isLive) return
      const target = expected()
      const drift = Math.abs(yt.getCurrentTime() - target)
      if (drift > DRIFT_SECONDS && performance.now() - lastSeek.current > 3_000) {
        yt.seekTo(target, true)
        lastSeek.current = performance.now()
      }
    }, 1_000)
    return () => window.clearInterval(timer)
  }, [ready])

  return { mount, problem }
}
