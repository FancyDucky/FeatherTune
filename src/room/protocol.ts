/**
 * The "listen together" room protocol, shared by the FeatherTune app (the
 * host) and the web app on GitHub Pages (the guests).
 *
 * Rooms are peer-to-peer WebRTC connections made with Trystero. Free public
 * Nostr relays only introduce the peers; the room ID doubles as the password
 * that encrypts that introduction, so a room can only be found with its link.
 *
 * The host's FeatherTune queue is the one source of truth. The host sends its
 * state to guests; guests send requests back, the same ones the Discord bot
 * sends, and the host carries them out.
 */
import type { DiscordRequest, Song } from '../types'

export const ROOM_APP_ID = 'github.com/FancyDucky/FeatherTune'
export const WEB_APP_URL = 'https://fancyducky.github.io/FeatherTune/'

/** Action names (Trystero keeps them short). */
export const ACTIONS = {
  state: 'state',
  request: 'req',
  search: 'search',
  clock: 'clock',
  hello: 'hello',
} as const

/** The parts of a song a guest needs: never local paths or library data. */
export interface RoomSong {
  id: string
  title: string
  artist: string
  thumbnail: string | null
  duration: number | null
  /** False for the host's local files, which guests can't play. */
  playable: boolean
}

/** What the host is playing, sent whenever it changes and every few seconds. */
export interface RoomState {
  song: RoomSong | null
  playing: boolean
  /** Seconds into the song when this was sent. */
  position: number
  /** The host's clock (Date.now()) when this was sent. */
  sentAt: number
  upcoming: RoomSong[]
  shuffle: boolean
  /** Whether guests may change what plays. */
  guestControl: boolean
  /** Shown to guests, e.g. "Jay's FeatherTune". */
  hostName: string
}

/** A guest asking the host to do something. */
export interface RoomRequest {
  action: DiscordRequest['action']
  /** The song it's about: from search results or the Up next list. */
  song?: RoomSong
  /** For 'move': the new place in Up next, counting from 0. */
  position?: number
  by: string
}

export interface RoomHello {
  name: string
}

/** YouTube video IDs are 11 characters of A–Z, a–z, 0–9, - and _. */
export function isYouTubeId(id: string) {
  return /^[A-Za-z0-9_-]{11}$/.test(id)
}

export function toRoomSong(song: Song): RoomSong {
  return {
    id: song.id,
    title: song.title,
    artist: song.artist,
    thumbnail: song.thumbnail?.startsWith('https://') ? song.thumbnail : null,
    duration: song.duration,
    playable: !song.localPath && isYouTubeId(song.id),
  }
}

/**
 * Turns a song a guest sent back into a full song for the host's queue,
 * keeping only fields that are safe to take from someone else. Returns null
 * for anything that isn't a YouTube video.
 */
export function fromRoomSong(song: RoomSong | undefined): Song | null {
  if (!song || typeof song.id !== 'string' || !isYouTubeId(song.id)) return null
  const text = (value: unknown, fallback: string) =>
    typeof value === 'string' && value.trim() ? value.slice(0, 300) : fallback
  return {
    id: song.id,
    title: text(song.title, 'YouTube video'),
    artist: text(song.artist, ''),
    thumbnail:
      typeof song.thumbnail === 'string' && song.thumbnail.startsWith('https://')
        ? song.thumbnail
        : null,
    duration:
      typeof song.duration === 'number' && Number.isFinite(song.duration)
        ? song.duration
        : null,
    webpageUrl: `https://www.youtube.com/watch?v=${song.id}`,
    genres: [],
    rating: null,
    favorite: false,
    playCount: 0,
    skipCount: 0,
    lastPlayedAt: null,
    localPath: null,
    hidden: false,
    disliked: false,
  }
}

/** A new room ID: 128 random bits, URL-safe. */
export function newRoomId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

export function roomLink(id: string) {
  return `${WEB_APP_URL}#room=${id}`
}

/** The room ID in a link's #room=… part, if it has one. */
export function roomIdFromHash(hash: string) {
  const match = /(?:^#|&)room=([A-Za-z0-9_-]{16,64})/.exec(hash)
  return match ? match[1] : null
}

/** Where the song is now, given a state and the offset to the host's clock. */
export function positionNow(state: RoomState, clockOffset: number, now = Date.now()) {
  if (!state.playing) return state.position
  const elapsed = Math.max(0, (now + clockOffset - state.sentAt) / 1000)
  const position = state.position + elapsed
  return state.song?.duration ? Math.min(position, state.song.duration) : position
}
