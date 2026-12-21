import { useCallback, useEffect, useRef, useState } from 'react'
import { hostRoom, type HostRequest, type HostedRoom, type Listener } from '../src/room/host'
import {
  lookUpYouTube,
  newRoomId,
  roomLink,
  youTubeIdsIn,
  type RoomRequest,
  type RoomSong,
  type RoomState,
} from '../src/room/protocol'
import { EMPTY_QUEUE, advance, applyQueueRequest, type RoomQueue } from '../src/room/queue'
import { PLAYER_STATE, describePlayerError, loadYouTube, type YouTubePlayer } from './youtube'

const STORAGE_KEY = 'feathertune-host'
const HEARTBEAT_MS = 5_000
const SEEK_THRESHOLD = 2.5
const MAX_LINKS = 10

interface Saved {
  roomId: string
  guestControl: boolean
  hostName: string
  queue: RoomQueue
  position: number
}

function load(): Saved {
  const name = localStorage.getItem('feathertune-name')
  const fallback: Saved = {
    roomId: newRoomId(),
    guestControl: true,
    hostName: name ? `${name}'s room` : 'FeatherTune room',
    queue: EMPTY_QUEUE,
    position: 0,
  }
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as Partial<Saved> | null
    if (!saved) return fallback
    return {
      ...fallback,
      ...saved,
      // Never start playing on its own after a reload: browsers block that.
      queue: { ...EMPTY_QUEUE, ...saved.queue, playing: false },
    }
  } catch {
    return fallback
  }
}

/** Pasted links to songs, looked up for their titles. */
export async function songsFromLinks(text: string): Promise<RoomSong[]> {
  const ids = youTubeIdsIn(text).slice(0, MAX_LINKS)
  return Promise.all(ids.map(lookUpYouTube))
}

/**
 * Hosts a room from this browser tab. YouTube's player here is the one
 * everyone follows; songs come from pasted links, since a web page can't
 * search YouTube.
 */
export function useWebHost(listening: boolean, volume: number) {
  const [saved] = useState(load)
  const [roomId, setRoomId] = useState(saved.roomId)
  const [queue, setQueue] = useState<RoomQueue>(saved.queue)
  const [guestControl, setGuestControl] = useState(saved.guestControl)
  const [hostName, setHostName] = useState(saved.hostName)
  const [listeners, setListeners] = useState<Listener[]>([])
  const [problem, setProblem] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [state, setState] = useState<RoomState | null>(null)

  const player = useRef<YouTubePlayer | null>(null)
  const creating = useRef(false)
  const [ready, setReady] = useState(false)
  const loadedPlay = useRef<number | null>(null)
  /** Until then, play/pause reports are YouTube reacting to our own commands. */
  const settling = useRef(0)
  const startAt = useRef(saved.position)
  const room = useRef<HostedRoom | null>(null)
  const lastSent = useRef<{ position: number; at: number; playing: boolean } | null>(null)

  const live = useRef({ queue, guestControl, hostName })
  live.current = { queue, guestControl, hostName }

  const position = useCallback(() => {
    const yt = player.current
    const current = live.current.queue
    if (!yt || !current.current || loadedPlay.current !== current.playId) return startAt.current
    const time = yt.getCurrentTime()
    return Number.isFinite(time) ? time : 0
  }, [])

  const snapshot = useCallback((): Omit<RoomState, 'sentAt'> => {
    const { queue: current, guestControl: control, hostName: name } = live.current
    return {
      song: current.current,
      playing: current.playing && Boolean(current.current),
      position: position(),
      upcoming: current.upcoming.slice(0, 20),
      shuffle: current.shuffle,
      guestControl: control,
      hostName: name,
      canSearch: false,
    }
  }, [position])

  const broadcast = useCallback(() => {
    const value = room.current?.broadcast() ?? { ...snapshot(), sentAt: Date.now() }
    lastSent.current = { position: value.position, at: performance.now(), playing: value.playing }
    setState(value)
  }, [snapshot])

  const apply = useCallback((request: HostRequest) => {
    setQueue((current) => applyQueueRequest(current, request))
  }, [])

  // Open the room for as long as this page is hosting.
  useEffect(() => {
    const hosted = hostRoom(roomId, {
      state: snapshot,
      guestControl: () => live.current.guestControl,
      listeners: setListeners,
      joined: (name) => setNotice(`${name} joined.`),
      problem: setProblem,
      search: songsFromLinks,
      request: (request) => {
        if (request.action === 'play' && request.song) {
          setNotice(`${request.by} added "${request.song.title}".`)
        }
        apply(request)
      },
    })
    room.current = hosted
    return () => {
      room.current = null
      void hosted.leave()
    }
  }, [apply, roomId, snapshot])

  // Remember everything, so a reload carries on where it was.
  useEffect(() => {
    const save = () =>
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ roomId, guestControl, hostName, queue, position: position() }),
      )
    save()
    const timer = window.setInterval(save, 5_000)
    return () => window.clearInterval(timer)
  }, [guestControl, hostName, position, queue, roomId])

  const mount = useCallback((element: HTMLDivElement | null) => {
    if (!element || creating.current) return
    creating.current = true
    const target = document.createElement('div')
    element.append(target)
    loadYouTube()
      .then((YT) => {
        const created: YouTubePlayer = new YT.Player(target, {
          width: '100%',
          height: '100%',
          playerVars: { playsinline: 1, rel: 0, iv_load_policy: 3, fs: 0, disablekb: 1 },
          events: {
            onReady: () => {
              player.current = created
              if (import.meta.env.DEV) Object.assign(window, { ftPlayer: created })
              setReady(true)
            },
            onStateChange: ({ data }) => {
              if (data === PLAYER_STATE.ENDED) setQueue((current) => advance(current))
              // Someone pressed play or pause on the video itself.
              if (
                (data === PLAYER_STATE.PLAYING || data === PLAYER_STATE.PAUSED) &&
                performance.now() > settling.current
              ) {
                const playing = data === PLAYER_STATE.PLAYING
                setQueue((current) =>
                  current.current && current.playing !== playing ? { ...current, playing } : current,
                )
              }
              if (data === PLAYER_STATE.PLAYING) {
                const duration = created.getDuration()
                setQueue((current) =>
                  current.current && !current.current.duration && duration > 0
                    ? { ...current, current: { ...current.current, duration } }
                    : current,
                )
              }
            },
            onError: ({ data }) => {
              setProblem(`${describePlayerError(data)} Skipping it.`)
              // Guests can't play it either, so move on.
              window.setTimeout(() => setQueue((current) => advance(current)), 2_500)
            },
          },
        })
      })
      .catch((error: Error) => {
        creating.current = false
        setProblem(error.message)
      })
  }, [])

  // Play what the queue says.
  const songId = queue.current?.id ?? null
  useEffect(() => {
    const yt = player.current
    if (!ready || !yt) return
    settling.current = performance.now() + 2_000
    if (!songId) {
      if (loadedPlay.current !== null) yt.stopVideo()
      loadedPlay.current = null
      return
    }
    if (loadedPlay.current !== queue.playId) {
      loadedPlay.current = queue.playId
      setProblem(null)
      const options = { videoId: songId, startSeconds: startAt.current }
      startAt.current = 0
      if (queue.playing) yt.loadVideoById(options)
      else yt.cueVideoById(options)
      return
    }
    if (queue.playing) yt.playVideo()
    else yt.pauseVideo()
  }, [ready, songId, queue.playId, queue.playing])

  useEffect(() => {
    const yt = player.current
    if (!ready || !yt) return
    yt.setVolume(volume)
    if (listening) yt.unMute()
    else yt.mute()
  }, [ready, listening, volume])

  // Tell guests about changes, seeks, and remind them every few seconds.
  const upcomingKey = queue.upcoming.map((song) => song.id).join(',')
  useEffect(() => {
    broadcast()
  }, [broadcast, songId, queue.playId, queue.playing, queue.shuffle, upcomingKey, guestControl, hostName])
  useEffect(() => {
    let beat = 0
    const timer = window.setInterval(() => {
      const last = lastSent.current
      const expected = last
        ? last.playing
          ? last.position + (performance.now() - last.at) / 1000
          : last.position
        : 0
      beat += 1
      if (!last || Math.abs(position() - expected) > SEEK_THRESHOLD || beat * 1000 >= HEARTBEAT_MS) {
        beat = 0
        broadcast()
      }
    }, 1_000)
    return () => window.clearInterval(timer)
  }, [broadcast, position])

  const send = useCallback(
    (action: RoomRequest['action'], song?: RoomSong, at?: number) =>
      apply({ action, song: song ?? null, position: at, by: 'You' }),
    [apply],
  )

  return {
    // The same shape as a guest's room, so both use one page.
    phase: 'connected' as const,
    state,
    clockOffset: 0,
    send,
    searchSongs: songsFromLinks,
    playback: { mount, problem },
    // Host only.
    link: roomLink(roomId),
    listeners,
    notice,
    guestControl,
    setGuestControl,
    hostName,
    setHostName,
    newLink: () => setRoomId(newRoomId()),
  }
}

export type WebHost = ReturnType<typeof useWebHost>
