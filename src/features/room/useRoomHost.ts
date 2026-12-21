import { useCallback, useEffect, useRef, useState } from 'react'
import { joinRoom } from 'trystero'
import { api } from '../../api'
import {
  ACTIONS,
  ROOM_APP_ID,
  fromRoomSong,
  newRoomId,
  roomLink,
  toRoomSong,
  type RoomHello,
  type RoomRequest,
  type RoomSong,
  type RoomState,
} from '../../room/protocol'
import type { useAudioPlayer } from '../player/useAudioPlayer'
import { applyRemoteRequest } from '../remote/applyRequest'

type Player = ReturnType<typeof useAudioPlayer>
type TrysteroRoom = ReturnType<typeof joinRoom>

/** How often guests are reminded where the song is. */
const HEARTBEAT_MS = 5_000
/** A jump in position bigger than this (seconds) was a seek. */
const SEEK_THRESHOLD = 2.5
const SEARCH_RESULTS = 12

export interface Listener {
  peerId: string
  name: string
}

export type RoomPhase = 'off' | 'starting' | 'live' | 'error'

/**
 * Hosts a "listen together" room: FeatherTune shares what it plays with
 * guests on the web app, and carries out their requests like Discord's.
 */
export function useRoomHost(player: Player, onNotice: (message: string) => void) {
  const [phase, setPhase] = useState<RoomPhase>('off')
  const [problem, setProblem] = useState<string | null>(null)
  const [roomId, setRoomId] = useState<string | null>(null)
  const [listeners, setListeners] = useState<Listener[]>([])
  const [guestControl, setGuestControlState] = useState(true)
  const [hostName, setHostNameState] = useState('FeatherTune')
  const playerRef = useRef(player)
  playerRef.current = player
  const noticeRef = useRef(onNotice)
  noticeRef.current = onNotice
  const settings = useRef({ guestControl: true, hostName: 'FeatherTune' })
  settings.current = { guestControl, hostName }
  const room = useRef<{ room: TrysteroRoom; send: (state: RoomState, to?: string) => void } | null>(
    null,
  )
  const lastSent = useRef<{ position: number; at: number; playing: boolean } | null>(null)

  const snapshot = useCallback((): RoomState => {
    const current = playerRef.current
    const index = current.currentIndex
    const playing = current.status === 'playing' || current.status === 'loading'
    return {
      song: current.current ? toRoomSong(current.current) : null,
      playing,
      position: current.currentTime,
      sentAt: Date.now(),
      upcoming: current.queue.slice(index + 1, index + 21).map(toRoomSong),
      shuffle: current.shuffle,
      guestControl: settings.current.guestControl,
      hostName: settings.current.hostName,
    }
  }, [])

  const broadcast = useCallback(
    (to?: string) => {
      if (!room.current) return
      const state = snapshot()
      lastSent.current = { position: state.position, at: performance.now(), playing: state.playing }
      room.current.send(state, to)
    },
    [snapshot],
  )

  const stop = useCallback(async () => {
    const current = room.current
    room.current = null
    setListeners([])
    setPhase('off')
    void api.setSetting('room_active', 'false')
    void api.discordSetRoom(null).catch(() => undefined)
    if (current) await current.room.leave()
  }, [])

  const start = useCallback(
    async (id?: string) => {
      if (room.current) await room.current.room.leave()
      room.current = null
      const roomKey = id ?? (await api.getSetting('room_id')) ?? newRoomId()
      void api.setSetting('room_id', roomKey)
      void api.setSetting('room_active', 'true')
      setRoomId(roomKey)
      setProblem(null)
      setPhase('starting')
      try {
        const joined = joinRoom({ appId: ROOM_APP_ID, password: roomKey }, roomKey)
        const state = joined.makeAction<RoomState>(ACTIONS.state)
        const requests = joined.makeAction<RoomRequest>(ACTIONS.request)
        const hello = joined.makeAction<RoomHello>(ACTIONS.hello)
        const search = joined.makeAction<string, RoomSong[]>(ACTIONS.search, {
          kind: 'request',
        })
        const clock = joined.makeAction<number, number>(ACTIONS.clock, { kind: 'request' })

        room.current = {
          room: joined,
          send: (value, to) => void state.send(value, to ? { target: to } : undefined),
        }
        joined.onPeerJoin(({ peerId }) => {
          setListeners((list) =>
            list.some((item) => item.peerId === peerId)
              ? list
              : [...list, { peerId, name: 'Someone' }],
          )
          broadcast(peerId)
        })
        joined.onPeerLeave(({ peerId }) =>
          setListeners((list) => list.filter((item) => item.peerId !== peerId)),
        )
        hello.onMessage((data, { peerId }) => {
          const name = typeof data?.name === 'string' ? data.name.trim().slice(0, 40) : ''
          if (!name) return
          setListeners((list) => {
            const known = list.some((item) => item.peerId === peerId)
            if (!known) noticeRef.current(`${name} joined your room.`)
            return known
              ? list.map((item) => (item.peerId === peerId ? { ...item, name } : item))
              : [...list, { peerId, name }]
          })
        })
        clock.onRequest(() => Date.now())
        search.onRequest(async (query) => {
          if (typeof query !== 'string' || !query.trim() || !settings.current.guestControl)
            return []
          const songs = await api.search(query.trim().slice(0, 200), 0)
          return songs
            .map(toRoomSong)
            .filter((song) => song.playable)
            .slice(0, SEARCH_RESULTS)
        })
        requests.onMessage((data) => {
          if (!settings.current.guestControl || !data || typeof data.action !== 'string') return
          const by =
            typeof data.by === 'string' && data.by.trim() ? data.by.trim().slice(0, 40) : 'A guest'
          const song = fromRoomSong(data.song)
          const needsSong = !['resume', 'pause', 'skip', 'previous', 'stop', 'clear', 'shuffleOn', 'shuffleOff'].includes(
            data.action,
          )
          if (needsSong && !song) return
          applyRemoteRequest(
            playerRef.current,
            {
              action: data.action,
              songs: song ? [song] : [],
              requestedBy: by,
              position:
                typeof data.position === 'number' && data.position >= 0
                  ? Math.floor(data.position)
                  : undefined,
            },
            noticeRef.current,
            'the room',
          )
        })
        joined.onError((error) => {
          if (error.code === 'relay-failed') {
            setProblem("Couldn't reach the room relays. Check your internet connection.")
          }
        })
        setPhase('live')
        void api.discordSetRoom(roomLink(roomKey)).catch(() => undefined)
      } catch (caught) {
        room.current = null
        setPhase('error')
        setProblem(caught instanceof Error ? caught.message : String(caught))
      }
    },
    [broadcast],
  )

  /** Makes a fresh link, so the old one stops working. */
  const newLink = useCallback(async () => {
    const id = newRoomId()
    await api.setSetting('room_id', id)
    if (room.current) await start(id)
    else setRoomId(id)
  }, [start])

  const setGuestControl = useCallback((value: boolean) => {
    setGuestControlState(value)
    void api.setSetting('room_guest_control', String(value))
  }, [])

  const setHostName = useCallback((value: string) => {
    setHostNameState(value)
    void api.setSetting('room_host_name', value)
  }, [])

  // Restore settings, and reopen the room if it was open when FeatherTune closed.
  useEffect(() => {
    void Promise.all([
      api.getSetting('room_id'),
      api.getSetting('room_active'),
      api.getSetting('room_guest_control'),
      api.getSetting('room_host_name'),
    ]).then(([id, active, control, name]) => {
      if (id) setRoomId(id)
      if (control !== null) setGuestControlState(control !== 'false')
      if (name) setHostNameState(name)
      if (active === 'true' && id) void start(id)
    })
    return () => {
      void room.current?.room.leave()
      room.current = null
    }
  }, [start])

  // Tell guests whenever something they can see changes.
  const playing = player.status === 'playing' || player.status === 'loading'
  const songId = player.current?.id ?? null
  const upcomingKey = player.queue
    .slice(player.currentIndex + 1, player.currentIndex + 21)
    .map((song) => song.id)
    .join(',')
  const live = phase === 'live'
  useEffect(() => {
    if (live) broadcast()
  }, [broadcast, live, songId, playing, upcomingKey, player.shuffle, guestControl, hostName])

  // Seeks, plus a regular reminder so guests never drift far.
  const position = player.currentTime
  useEffect(() => {
    if (!live) return
    const last = lastSent.current
    if (!last) return
    const expected = last.playing
      ? last.position + (performance.now() - last.at) / 1000
      : last.position
    if (Math.abs(position - expected) > SEEK_THRESHOLD) broadcast()
  }, [broadcast, live, position])
  useEffect(() => {
    if (!live) return
    const timer = window.setInterval(() => broadcast(), HEARTBEAT_MS)
    return () => window.clearInterval(timer)
  }, [broadcast, live])

  return {
    phase,
    problem,
    roomId,
    link: roomId ? roomLink(roomId) : null,
    listeners,
    guestControl,
    setGuestControl,
    hostName,
    setHostName,
    start,
    stop,
    newLink,
  }
}

export type RoomHost = ReturnType<typeof useRoomHost>
