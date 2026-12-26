/**
 * The queue a browser host keeps (the web app and the extension), changed by
 * the same requests FeatherTune takes from Discord and from rooms.
 */
import type { HostRequest } from './host'
import type { RoomSong } from './protocol'

export interface RoomQueue {
  current: RoomSong | null
  upcoming: RoomSong[]
  /** Songs already played, most recent last, for Previous. */
  history: RoomSong[]
  playing: boolean
  shuffle: boolean
  /**
   * Goes up whenever a song should start from the beginning, even the same
   * song again (Previous with nothing before it). Players watch this.
   */
  playId: number
}

export const EMPTY_QUEUE: RoomQueue = {
  current: null,
  upcoming: [],
  history: [],
  playing: false,
  shuffle: false,
  playId: 0,
}

const HISTORY = 50
const UPCOMING = 200

function start(queue: RoomQueue, song: RoomSong, upcoming = queue.upcoming): RoomQueue {
  return {
    ...queue,
    current: song,
    upcoming,
    history: queue.current ? [...queue.history, queue.current].slice(-HISTORY) : queue.history,
    playing: true,
    playId: queue.playId + 1,
  }
}

/** Moves on to the next song, or stops when there's none. */
export function advance(queue: RoomQueue, random = Math.random): RoomQueue {
  if (!queue.upcoming.length) {
    return {
      ...queue,
      current: null,
      history: queue.current ? [...queue.history, queue.current].slice(-HISTORY) : queue.history,
      playing: false,
    }
  }
  const index = queue.shuffle ? Math.floor(random() * queue.upcoming.length) : 0
  return start(
    queue,
    queue.upcoming[index],
    queue.upcoming.filter((_, at) => at !== index),
  )
}

/** Says what the host is playing when it changed outside the queue (the extension). */
export function playingElsewhere(queue: RoomQueue, song: RoomSong | null, playing: boolean): RoomQueue {
  if (song?.id === queue.current?.id) {
    return song && song !== queue.current
      ? { ...queue, current: { ...queue.current, ...song }, playing }
      : { ...queue, playing }
  }
  if (!song) return { ...queue, current: null, playing: false }
  // If it was the next song in the queue, it's not up next any more.
  const upcoming = queue.upcoming[0]?.id === song.id ? queue.upcoming.slice(1) : queue.upcoming
  return { ...start(queue, song, upcoming), playing, playId: queue.playId }
}

function move(list: RoomSong[], from: number, to: number) {
  const next = [...list]
  const [item] = next.splice(from, 1)
  next.splice(Math.max(0, Math.min(next.length, to)), 0, item)
  return next
}

/** Carries out a request from a guest (or the host's own buttons). */
export function applyQueueRequest(queue: RoomQueue, request: HostRequest): RoomQueue {
  const { action, song, position } = request
  const index = song ? queue.upcoming.findIndex((item) => item.id === song.id) : -1
  switch (action) {
    case 'play':
      if (!song) return queue
      if (!queue.current) return start(queue, song)
      return { ...queue, upcoming: [...queue.upcoming, song].slice(0, UPCOMING) }
    case 'playNext':
      if (!song) return queue
      if (!queue.current) return start(queue, song)
      return {
        ...queue,
        upcoming: [song, ...queue.upcoming.filter((item) => item.id !== song.id)].slice(
          0,
          UPCOMING,
        ),
      }
    case 'jump':
      if (!song) return queue
      return start(
        queue,
        index >= 0 ? queue.upcoming[index] : song,
        index >= 0 ? queue.upcoming.filter((_, at) => at !== index) : queue.upcoming,
      )
    case 'moveUp':
      return index > 0 ? { ...queue, upcoming: move(queue.upcoming, index, index - 1) } : queue
    case 'moveDown':
      return index >= 0 && index < queue.upcoming.length - 1
        ? { ...queue, upcoming: move(queue.upcoming, index, index + 1) }
        : queue
    case 'move':
      return index >= 0
        ? { ...queue, upcoming: move(queue.upcoming, index, position ?? 0) }
        : queue
    case 'remove':
      return index >= 0
        ? { ...queue, upcoming: queue.upcoming.filter((_, at) => at !== index) }
        : queue
    case 'clear':
      return { ...queue, upcoming: [] }
    case 'shuffleOn':
    case 'shuffleOff':
      return { ...queue, shuffle: action === 'shuffleOn' }
    case 'resume':
      return queue.current ? { ...queue, playing: true } : advance(queue)
    case 'pause':
      return { ...queue, playing: false }
    case 'skip':
      return advance(queue)
    case 'previous': {
      const previous = queue.history.at(-1)
      if (!previous || !queue.current) {
        return queue.current ? { ...queue, playing: true, playId: queue.playId + 1 } : queue
      }
      return {
        ...queue,
        current: previous,
        history: queue.history.slice(0, -1),
        upcoming: [queue.current, ...queue.upcoming],
        playing: true,
        playId: queue.playId + 1,
      }
    }
    case 'seek':
      // Rooms don't take these: only the host moves through a song.
      return queue
    case 'stop':
      return { ...queue, playing: false, current: null }
  }
}
