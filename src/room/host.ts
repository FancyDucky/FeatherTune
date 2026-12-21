/**
 * Hosting a room, without React or Tauri, so the FeatherTune app, the web
 * app and the browser extension all host the same way.
 */
import { joinRoom } from 'trystero'
import {
  ACTIONS,
  ROOM_APP_ID,
  cleanRoomSong,
  type RoomHello,
  type RoomRequest,
  type RoomSong,
  type RoomState,
} from './protocol'

export interface Listener {
  peerId: string
  name: string
}

/** A guest's request after checking: a known action, a safe song, a name. */
export interface HostRequest {
  action: RoomRequest['action']
  song: RoomSong | null
  position?: number
  by: string
}

export interface HostHandlers {
  /** What's playing now; the room adds the time it was sent. */
  state(): Omit<RoomState, 'sentAt'>
  /** Whether guests may change the music right now. */
  guestControl(): boolean
  request(request: HostRequest): void
  search(query: string): Promise<RoomSong[]>
  listeners(list: Listener[]): void
  /** Someone new said who they are. */
  joined?(name: string): void
  problem(message: string | null): void
}

export interface HostedRoom {
  /** Sends the current state to everyone, or to one guest. */
  broadcast(to?: string): RoomState
  leave(): Promise<void>
}

const ACTIONS_WITHOUT_SONG = new Set<RoomRequest['action']>([
  'resume',
  'pause',
  'skip',
  'previous',
  'stop',
  'clear',
  'shuffleOn',
  'shuffleOff',
])
const ACTIONS_WITH_SONG = new Set<RoomRequest['action']>([
  'play',
  'jump',
  'playNext',
  'moveUp',
  'moveDown',
  'move',
  'remove',
])
const SEARCH_RESULTS = 12

/** Checks a request from a guest; null if it isn't one we take. */
export function cleanRequest(data: unknown): HostRequest | null {
  if (!data || typeof data !== 'object') return null
  const raw = data as Partial<RoomRequest>
  const action = raw.action as RoomRequest['action']
  if (!ACTIONS_WITHOUT_SONG.has(action) && !ACTIONS_WITH_SONG.has(action)) return null
  const song = cleanRoomSong(raw.song)
  if (ACTIONS_WITH_SONG.has(action) && !song) return null
  const by = typeof raw.by === 'string' && raw.by.trim() ? raw.by.trim().slice(0, 40) : 'A guest'
  const position =
    typeof raw.position === 'number' && Number.isFinite(raw.position) && raw.position >= 0
      ? Math.floor(raw.position)
      : undefined
  return { action, song: ACTIONS_WITH_SONG.has(action) ? song : null, position, by }
}

/** Opens a room and answers its guests. */
export function hostRoom(roomId: string, handlers: HostHandlers): HostedRoom {
  const room = joinRoom({ appId: ROOM_APP_ID, password: roomId }, roomId)
  const state = room.makeAction<RoomState>(ACTIONS.state)
  const requests = room.makeAction<RoomRequest>(ACTIONS.request)
  const hello = room.makeAction<RoomHello>(ACTIONS.hello)
  const search = room.makeAction<string, RoomSong[]>(ACTIONS.search, { kind: 'request' })
  const clock = room.makeAction<number, number>(ACTIONS.clock, { kind: 'request' })
  let listeners: Listener[] = []

  const setListeners = (next: Listener[]) => {
    listeners = next
    handlers.listeners(next)
  }
  const broadcast = (to?: string) => {
    const value: RoomState = { ...handlers.state(), sentAt: Date.now() }
    void state.send(value, to ? { target: to } : undefined)
    return value
  }

  room.onPeerJoin(({ peerId }) => {
    if (!listeners.some((item) => item.peerId === peerId)) {
      setListeners([...listeners, { peerId, name: 'Someone' }])
    }
    broadcast(peerId)
  })
  room.onPeerLeave(({ peerId }) =>
    setListeners(listeners.filter((item) => item.peerId !== peerId)),
  )
  hello.onMessage((data, { peerId }) => {
    const name = typeof data?.name === 'string' ? data.name.trim().slice(0, 40) : ''
    if (!name) return
    const known = listeners.some((item) => item.peerId === peerId)
    if (!known) handlers.joined?.(name)
    setListeners(
      known
        ? listeners.map((item) => (item.peerId === peerId ? { ...item, name } : item))
        : [...listeners, { peerId, name }],
    )
  })
  clock.onRequest(() => Date.now())
  search.onRequest(async (query) => {
    if (typeof query !== 'string' || !query.trim() || !handlers.guestControl()) return []
    const songs = await handlers.search(query.trim().slice(0, 200))
    return songs.filter((song) => song.playable).slice(0, SEARCH_RESULTS)
  })
  requests.onMessage((data) => {
    if (!handlers.guestControl()) return
    const request = cleanRequest(data)
    if (request) handlers.request(request)
  })
  room.onError((error) => {
    if (error.code === 'relay-failed') {
      handlers.problem("Couldn't reach the room relays. Check your internet connection.")
    }
  })

  return {
    broadcast,
    leave: async () => {
      setListeners([])
      await room.leave()
    },
  }
}
