import { useCallback, useEffect, useRef, useState } from 'react'
import { joinRoom } from 'trystero'
import {
  ACTIONS,
  ROOM_APP_ID,
  type RoomHello,
  type RoomRequest,
  type RoomSong,
  type RoomState,
} from '../src/room/protocol'

type TrysteroRoom = ReturnType<typeof joinRoom>

export type GuestPhase = 'connecting' | 'connected' | 'host-missing'

/** How long to wait for the host before saying it seems to be offline. */
const HOST_TIMEOUT_MS = 20_000

/**
 * Joins a FeatherTune room as a guest: follows what the host plays and sends
 * requests back to it.
 */
export function useRoomGuest(roomId: string, name: string) {
  const [phase, setPhase] = useState<GuestPhase>('connecting')
  const [state, setState] = useState<RoomState | null>(null)
  /** Add to Date.now() to get the host's clock. */
  const [clockOffset, setClockOffset] = useState(0)
  const host = useRef<string | null>(null)
  const actions = useRef<{
    request: (request: RoomRequest, to: string) => void
    search: (query: string, to: string) => Promise<RoomSong[]>
  } | null>(null)
  const nameRef = useRef(name)
  nameRef.current = name

  useEffect(() => {
    let room: TrysteroRoom | null = null
    let cancelled = false
    const hostTimer = window.setTimeout(() => setPhase('host-missing'), HOST_TIMEOUT_MS)

    room = joinRoom({ appId: ROOM_APP_ID, password: roomId }, roomId)
    const stateAction = room.makeAction<RoomState>(ACTIONS.state)
    const request = room.makeAction<RoomRequest>(ACTIONS.request)
    const hello = room.makeAction<RoomHello>(ACTIONS.hello)
    const search = room.makeAction<string, RoomSong[]>(ACTIONS.search, { kind: 'request' })
    const clock = room.makeAction<number, number>(ACTIONS.clock, { kind: 'request' })
    actions.current = {
      request: (value, to) => void request.send(value, { target: to }),
      search: (query, to) => search.request(query, { target: to, timeoutMs: 20_000 }),
    }

    /** Estimates the host's clock: the fastest of a few round trips wins. */
    const syncClock = async (peer: string) => {
      let best: { rtt: number; offset: number } | null = null
      for (let i = 0; i < 5 && !cancelled; i++) {
        const sent = Date.now()
        try {
          const hostNow = await clock.request(sent, { target: peer, timeoutMs: 4_000 })
          const received = Date.now()
          const rtt = received - sent
          if (typeof hostNow === 'number' && (!best || rtt < best.rtt)) {
            best = { rtt, offset: hostNow - (sent + received) / 2 }
          }
        } catch {
          // Try again; one lost round trip doesn't matter.
        }
      }
      if (best && !cancelled) setClockOffset(best.offset)
    }

    stateAction.onMessage((data, { peerId }) => {
      if (!data || typeof data !== 'object' || !Array.isArray(data.upcoming)) return
      if (host.current !== peerId) {
        host.current = peerId
        void hello.send({ name: nameRef.current }, { target: peerId })
        void syncClock(peerId)
      }
      window.clearTimeout(hostTimer)
      setPhase('connected')
      setState(data)
    })
    room.onPeerLeave(({ peerId }) => {
      if (peerId !== host.current) return
      host.current = null
      setState((current) => (current ? { ...current, playing: false } : current))
      setPhase('host-missing')
    })

    return () => {
      cancelled = true
      window.clearTimeout(hostTimer)
      actions.current = null
      host.current = null
      void room?.leave()
    }
  }, [roomId])

  const send = useCallback(
    (action: RoomRequest['action'], song?: RoomSong, position?: number) => {
      if (!host.current || !actions.current) return
      actions.current.request({ action, song, position, by: nameRef.current }, host.current)
    },
    [],
  )

  const searchSongs = useCallback(async (query: string) => {
    if (!host.current || !actions.current) return []
    return actions.current.search(query, host.current)
  }, [])

  return { phase, state, clockOffset, send, searchSongs }
}
