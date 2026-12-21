import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../../api'
import { joinAsGuest, type GuestPhase, type JoinedRoom } from '../../room/guest'
import {
  fromRoomSong,
  positionNow,
  roomLink,
  toRoomSong,
  type RoomRequest,
  type RoomState,
} from '../../room/protocol'
import type { Song } from '../../types'
import type { useAudioPlayer } from '../player/useAudioPlayer'

type Player = ReturnType<typeof useAudioPlayer>

/** Seconds FeatherTune may drift from the host before it catches up. */
const DRIFT_SECONDS = 2
/** After a seek or a new song, give playback this long to settle. */
const SETTLE_MS = 4_000

/**
 * Listens to someone else's room in FeatherTune: plays what the host plays,
 * in sync (and so does the Discord bot, which mirrors FeatherTune), and turns
 * FeatherTune's own controls into requests to the host.
 */
export function useRoomListener(audio: Player, onNotice: (message: string) => void) {
  const [roomId, setRoomId] = useState<string | null>(null)
  const [phase, setPhase] = useState<GuestPhase>('connecting')
  const [state, setState] = useState<RoomState | null>(null)
  const [clockOffset, setClockOffset] = useState(0)
  const joined = useRef<JoinedRoom | null>(null)
  const name = useRef('FeatherTune listener')
  const audioRef = useRef(audio)
  audioRef.current = audio
  const live = useRef({ state, clockOffset })
  live.current = { state, clockOffset }
  const settledAt = useRef(0)
  /** Your own queue, put back when you leave. */
  const ownQueue = useRef<{ items: Song[]; index: number } | null>(null)
  const noticeRef = useRef(onNotice)
  noticeRef.current = onNotice

  useEffect(() => {
    void api.getSetting('room_host_name').then((value) => {
      if (value?.trim()) name.current = value.trim().slice(0, 40)
    })
  }, [])

  /** Leaves the room; keepDiscordLink when your own room takes over the panel. */
  const leave = useCallback(async (keepDiscordLink = false) => {
    const current = joined.current
    if (!current) return
    joined.current = null
    setRoomId(null)
    setState(null)
    const player = audioRef.current
    player.setFollowing(false)
    if (current) {
      player.stop()
      const saved = ownQueue.current
      ownQueue.current = null
      if (saved) player.restoreQueue(saved.items, saved.index)
    }
    if (!keepDiscordLink) void api.discordSetRoom(null).catch(() => undefined)
    if (current) await current.leave()
  }, [])

  const join = useCallback(
    async (id: string) => {
      if (joined.current) await joined.current.leave()
      else {
        const player = audioRef.current
        ownQueue.current = { items: player.queue, index: player.currentIndex }
      }
      audioRef.current.setFollowing(true)
      setState(null)
      setClockOffset(0)
      setRoomId(id)
      joined.current = joinAsGuest(id, {
        phase: setPhase,
        state: setState,
        clockOffset: setClockOffset,
        name: () => name.current,
      })
      // People in the Discord call can listen in the browser too.
      void api.discordSetRoom(roomLink(id)).catch(() => undefined)
    },
    [],
  )

  useEffect(
    () => () => {
      void joined.current?.leave()
      joined.current = null
    },
    [],
  )

  const active = roomId !== null
  const song = active ? (state?.song ?? null) : null
  const playable = Boolean(song?.playable)
  const hostPlaying = Boolean(state?.playing) && phase === 'connected'
  const upcoming = useMemo(
    () =>
      (state?.upcoming ?? [])
        .map((item) => fromRoomSong(item))
        .filter((item): item is Song => item !== null),
    [state?.upcoming],
  )

  // Play the host's song.
  const songId = playable ? song!.id : null
  const unplayableTitle = song && !playable ? song.title : null
  useEffect(() => {
    if (!active) return
    const player = audioRef.current
    if (!songId) {
      if (player.status === 'playing' || player.status === 'loading') player.stop()
      return
    }
    if (player.current?.id === songId) return
    const full = fromRoomSong(live.current.state?.song)
    if (!full) return
    settledAt.current = performance.now() + SETTLE_MS
    const queued = player.queue.findIndex((item) => item.id === songId)
    if (queued >= 0) player.playQueueIndex(queued)
    else player.playFromList(full, [full])
  }, [active, songId])

  useEffect(() => {
    if (unplayableTitle) {
      noticeRef.current(
        `"${unplayableTitle}" is a file on the host's computer, so it can't play here.`,
      )
    }
  }, [unplayableTitle])

  // Show the room's Up next as FeatherTune's queue.
  const upcomingKey = upcoming.map((item) => item.id).join(',')
  const currentId = audio.current?.id ?? null
  useEffect(() => {
    if (active && songId && currentId === songId) audioRef.current.setUpcoming(upcoming)
    // upcomingKey stands for upcoming.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, songId, currentId, upcomingKey])

  // Play and pause with the host.
  const status = audio.status
  useEffect(() => {
    if (!active || !songId || currentId !== songId) return
    const player = audioRef.current
    if (hostPlaying && (status === 'paused' || status === 'idle')) player.toggle()
    if (!hostPlaying && status === 'playing') player.toggle()
  }, [active, songId, currentId, hostPlaying, status])

  // Catch up when the host seeks, or when FeatherTune falls behind.
  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => {
      const player = audioRef.current
      const { state: current, clockOffset: offset } = live.current
      if (!current?.playing || !current.song?.duration || player.status !== 'playing') return
      if (player.current?.id !== current.song.id || performance.now() < settledAt.current) return
      const target = positionNow(current, offset)
      if (Math.abs(player.currentTime - target) > DRIFT_SECONDS) {
        settledAt.current = performance.now() + SETTLE_MS
        player.seek(target)
      }
    }, 1_000)
    return () => window.clearInterval(timer)
  }, [active])

  const send = useCallback(
    (action: RoomRequest['action'], target?: Song, position?: number) => {
      const room = joined.current
      if (!room) return
      if (!live.current.state?.guestControl) {
        noticeRef.current('The host has turned off listener controls.')
        return
      }
      if (!room.send({ action, song: target ? toRoomSong(target) : undefined, position })) {
        noticeRef.current("The host isn't connected right now.")
      }
    },
    [],
  )

  /**
   * FeatherTune's own controls while listening: they ask the host instead of
   * changing this queue, which only mirrors the room.
   */
  const controls = useMemo((): Partial<Player> => {
    const upcomingAt = (index: number) => audioRef.current.queue[index]
    const add = (target: Song) => {
      send('play', target)
      noticeRef.current(`Asked the room to add "${target.title}".`)
    }
    return {
      toggle: () => send(live.current.state?.playing ? 'pause' : 'resume'),
      next: () => send('skip'),
      previous: () => send('previous'),
      stop: () => send('stop'),
      // Only the host moves through a song.
      seek: () => noticeRef.current('Only the host can skip around in a song.'),
      toggleShuffle: () => send(live.current.state?.shuffle ? 'shuffleOff' : 'shuffleOn'),
      shuffle: Boolean(live.current.state?.shuffle),
      playFromList: (target: Song) => add(target),
      addToQueue: (target: Song) => {
        add(target)
        return true
      },
      requestSongs: (songs: Song[]) => songs.forEach(add),
      playNext: (target: Song) => {
        send('playNext', target)
        noticeRef.current(`Asked the room to play "${target.title}" next.`)
      },
      playQueueIndex: (index: number) => {
        const target = upcomingAt(index)
        if (target) send('jump', target)
      },
      moveInQueue: (from: number, to: number) => {
        const target = upcomingAt(from)
        // The queue here is [current, ...Up next], so Up next starts at 1.
        if (target) send('move', target, Math.max(0, to - 1))
      },
      removeFromQueue: (index: number) => {
        const target = upcomingAt(index)
        if (target) send('remove', target)
      },
      clearUpcoming: () => send('clear'),
      clearQueue: () => send('clear'),
    }
    // state.shuffle is read through live; recompute when it changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [send, state?.shuffle])

  return {
    active,
    roomId,
    phase,
    state,
    hostName: state?.hostName ?? null,
    join,
    leave,
    controls,
  }
}

export type RoomListener = ReturnType<typeof useRoomListener>
