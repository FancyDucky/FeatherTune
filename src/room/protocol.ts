/**
 * The "listen together" room protocol, shared by the FeatherTune app (the
 * host) and the web app on GitHub Pages (the guests).
 *
 * Rooms are peer-to-peer WebRTC connections made with Trystero. Free public
 * Nostr relays only introduce the peers; the room ID doubles as the password
 * that encrypts that introduction, so a room can only be found with its link.
 *
 * Hosts are the FeatherTune app, the web app (pasted links) or the browser
 * extension (whatever plays in a YouTube tab). The host is the one source of
 * truth. The host sends its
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
  /**
   * False when the host can't search YouTube and only takes links (the web
   * app). Missing means it can, as older FeatherTune versions could.
   */
  canSearch?: boolean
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

/** Keeps only the parts of a song from someone else that are safe to use. */
export function cleanRoomSong(song: unknown): RoomSong | null {
  if (!song || typeof song !== 'object') return null
  const raw = song as Partial<Record<keyof RoomSong, unknown>>
  if (typeof raw.id !== 'string' || !isYouTubeId(raw.id)) return null
  const text = (value: unknown, fallback: string) =>
    typeof value === 'string' && value.trim() ? value.slice(0, 300) : fallback
  return {
    id: raw.id,
    title: text(raw.title, 'YouTube video'),
    artist: text(raw.artist, ''),
    thumbnail:
      typeof raw.thumbnail === 'string' && raw.thumbnail.startsWith('https://')
        ? raw.thumbnail
        : null,
    duration:
      typeof raw.duration === 'number' && Number.isFinite(raw.duration) && raw.duration > 0
        ? raw.duration
        : null,
    playable: true,
  }
}

/**
 * Turns a song a guest sent back into a full song for the host's queue,
 * keeping only fields that are safe to take from someone else. Returns null
 * for anything that isn't a YouTube video.
 */
export function fromRoomSong(song: RoomSong | undefined | null): Song | null {
  const clean = cleanRoomSong(song)
  if (!clean) return null
  return {
    id: clean.id,
    title: clean.title,
    artist: clean.artist,
    thumbnail: clean.thumbnail,
    duration: clean.duration,
    webpageUrl: `https://www.youtube.com/watch?v=${clean.id}`,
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

/** The YouTube video IDs in the links in some pasted text. */
export function youTubeIdsIn(text: string): string[] {
  const ids: string[] = []
  for (const word of text.split(/[\s,]+/)) {
    if (!/youtu\.?be/i.test(word)) continue
    let id: string | null = null
    try {
      const url = new URL(/^https?:\/\//i.test(word) ? word : `https://${word}`)
      const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, '')
      if (host === 'youtu.be') id = url.pathname.slice(1, 12)
      else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
        id =
          url.searchParams.get('v') ??
          /^\/(?:shorts|embed|live|v)\/([^/?#]{11})/.exec(url.pathname)?.[1] ??
          null
      }
    } catch {
      id = null
    }
    if (id && isYouTubeId(id) && !ids.includes(id)) ids.push(id)
  }
  return ids
}

/** Looks up a video's title and channel with YouTube's public oEmbed. */
export async function lookUpYouTube(id: string): Promise<RoomSong> {
  const fallback: RoomSong = {
    id,
    title: 'YouTube video',
    artist: '',
    thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    duration: null,
    playable: true,
  }
  try {
    const watch = encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)
    const response = await fetch(`https://www.youtube.com/oembed?url=${watch}&format=json`)
    if (!response.ok) return fallback
    const data = (await response.json()) as { title?: string; author_name?: string }
    return cleanRoomSong({ ...fallback, title: data.title, artist: data.author_name }) ?? fallback
  } catch {
    return fallback
  }
}

/**
 * A new room ID: 128 random bits, URL-safe. The rare few that wouldn't look
 * like a code when pasted on their own are skipped.
 */
export function newRoomId(): string {
  for (;;) {
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    const id = btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    if (looksLikeRoomCode(id)) return id
  }
}

/** Random codes mix cases and nearly always have a digit or symbol too. */
function looksLikeRoomCode(value: string) {
  const uppercase = value.replace(/[^A-Z]/g, '').length
  return (
    /^[A-Za-z0-9_-]{22}$/.test(value) &&
    /[a-z]/.test(value) &&
    uppercase >= 1 &&
    (/[0-9_-]/.test(value) || uppercase >= 4)
  )
}

export function roomLink(id: string) {
  return `${WEB_APP_URL}#room=${id}`
}

/** The room ID in a link's #room=… part, if it has one. */
export function roomIdFromHash(hash: string) {
  const match = /(?:^#|&)room=([A-Za-z0-9_-]{16,64})/.exec(hash)
  return match ? match[1] : null
}

/**
 * The room in something pasted: a room link, or just its code. Codes are the
 * 22 characters newRoomId makes; plain words never look like one.
 */
export function roomIdFromText(text: string) {
  const value = text.trim()
  const hash = value.indexOf('#')
  if (hash >= 0 && /room=/.test(value)) return roomIdFromHash(value.slice(hash))
  return looksLikeRoomCode(value) ? value : null
}

/** Where the song is now, given a state and the offset to the host's clock. */
export function positionNow(state: RoomState, clockOffset: number, now = Date.now()) {
  if (!state.playing) return state.position
  const elapsed = Math.max(0, (now + clockOffset - state.sentAt) / 1000)
  const position = state.position + elapsed
  return state.song?.duration ? Math.min(position, state.song.duration) : position
}
