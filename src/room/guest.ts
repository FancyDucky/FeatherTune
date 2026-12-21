/**
 * Joining a room as a listener, without React, so the web app and the
 * FeatherTune app join the same way.
 */
import { joinRoom } from 'trystero'
import {
  ACTIONS,
  ROOM_APP_ID,
  type RoomHello,
  type RoomRequest,
  type RoomSong,
  type RoomState,
} from './protocol'

export type GuestPhase = 'connecting' | 'connected' | 'host-missing'

export interface GuestHandlers {
  phase(phase: GuestPhase): void
  state(state: RoomState): void
  /** Add to Date.now() to get the host's clock. */
  clockOffset(offset: number): void
  /** The name to show the host; read each time it's sent. */
  name(): string
}

export interface JoinedRoom {
  send(request: Omit<RoomRequest, 'by'>): boolean
  search(query: string): Promise<RoomSong[]>
  leave(): Promise<void>
}

/** How long to wait for the host before saying it seems to be offline. */
const HOST_TIMEOUT_MS = 20_000

export function joinAsGuest(roomId: string, handlers: GuestHandlers): JoinedRoom {
  let host: string | null = null
  let left = false
  handlers.phase('connecting')
  const hostTimer = setTimeout(() => handlers.phase('host-missing'), HOST_TIMEOUT_MS)

  const room = joinRoom({ appId: ROOM_APP_ID, password: roomId }, roomId)
  const stateAction = room.makeAction<RoomState>(ACTIONS.state)
  const request = room.makeAction<RoomRequest>(ACTIONS.request)
  const hello = room.makeAction<RoomHello>(ACTIONS.hello)
  const search = room.makeAction<string, RoomSong[]>(ACTIONS.search, { kind: 'request' })
  const clock = room.makeAction<number, number>(ACTIONS.clock, { kind: 'request' })

  /** Estimates the host's clock: the fastest of a few round trips wins. */
  const syncClock = async (peer: string) => {
    let best: { rtt: number; offset: number } | null = null
    for (let i = 0; i < 5 && !left; i++) {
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
    if (best && !left) handlers.clockOffset(best.offset)
  }

  stateAction.onMessage((data, { peerId }) => {
    if (left || !data || typeof data !== 'object' || !Array.isArray(data.upcoming)) return
    if (host !== peerId) {
      host = peerId
      void hello.send({ name: handlers.name() }, { target: peerId })
      void syncClock(peerId)
    }
    clearTimeout(hostTimer)
    handlers.phase('connected')
    handlers.state(data)
  })
  room.onPeerLeave(({ peerId }) => {
    if (peerId !== host || left) return
    host = null
    handlers.phase('host-missing')
  })

  return {
    send: (value) => {
      if (!host) return false
      void request.send({ ...value, by: handlers.name() }, { target: host })
      return true
    },
    search: async (query) => (host ? search.request(query, { target: host, timeoutMs: 20_000 }) : []),
    leave: async () => {
      left = true
      clearTimeout(hostTimer)
      host = null
      await room.leave()
    },
  }
}
