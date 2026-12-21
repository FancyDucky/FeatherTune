import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../../api'
import { hostRoom, type HostedRoom, type Listener } from '../../room/host'
import { fromRoomSong, newRoomId, roomLink, toRoomSong, type RoomState } from '../../room/protocol'
import type { useAudioPlayer } from '../player/useAudioPlayer'
import { applyRemoteRequest } from '../remote/applyRequest'

type Player = ReturnType<typeof useAudioPlayer>

/** How often guests are reminded where the song is. */
const HEARTBEAT_MS = 5_000
/** A jump in position bigger than this (seconds) was a seek. */
const SEEK_THRESHOLD = 2.5

export type { Listener }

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
  const room = useRef<HostedRoom | null>(null)
  const lastSent = useRef<{ position: number; at: number; playing: boolean } | null>(null)

  const snapshot = useCallback((): Omit<RoomState, 'sentAt'> => {
    const current = playerRef.current
    const index = current.currentIndex
    const playing = current.status === 'playing' || current.status === 'loading'
    return {
      song: current.current ? toRoomSong(current.current) : null,
      playing,
      position: current.currentTime,
      upcoming: current.queue.slice(index + 1, index + 21).map(toRoomSong),
      shuffle: current.shuffle,
      guestControl: settings.current.guestControl,
      hostName: settings.current.hostName,
      canSearch: true,
    }
  }, [])

  const broadcast = useCallback(
    (to?: string) => {
      if (!room.current) return
      const state = room.current.broadcast(to)
      lastSent.current = { position: state.position, at: performance.now(), playing: state.playing }
    },
    [],
  )

  const stop = useCallback(async () => {
    const current = room.current
    room.current = null
    setListeners([])
    setPhase('off')
    void api.setSetting('room_active', 'false')
    void api.discordSetRoom(null).catch(() => undefined)
    if (current) await current.leave()
  }, [])

  const start = useCallback(
    async (id?: string) => {
      if (room.current) await room.current.leave()
      room.current = null
      const roomKey = id ?? (await api.getSetting('room_id')) ?? newRoomId()
      void api.setSetting('room_id', roomKey)
      void api.setSetting('room_active', 'true')
      setRoomId(roomKey)
      setProblem(null)
      setPhase('starting')
      try {
        room.current = hostRoom(roomKey, {
          state: snapshot,
          guestControl: () => settings.current.guestControl,
          listeners: setListeners,
          joined: (name) => noticeRef.current(`${name} joined your room.`),
          problem: setProblem,
          search: async (query) =>
            (await api.search(query, 0)).map(toRoomSong).filter((song) => song.playable),
          request: ({ action, song, position, by }) => {
            const full = fromRoomSong(song)
            applyRemoteRequest(
              playerRef.current,
              { action, songs: full ? [full] : [], requestedBy: by, position },
              noticeRef.current,
              'the room',
            )
          },
        })
        setPhase('live')
        void api.discordSetRoom(roomLink(roomKey)).catch(() => undefined)
      } catch (caught) {
        room.current = null
        setPhase('error')
        setProblem(caught instanceof Error ? caught.message : String(caught))
      }
    },
    [snapshot],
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
      void room.current?.leave()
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
