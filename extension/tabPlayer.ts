/**
 * The queue for one YouTube tab. What plays in the tab is the truth; songs
 * people add wait here and play before YouTube's own autoplay. A room and
 * Discord can use the same tab, and then they share its queue.
 */
import type { HostRequest } from '../src/room/host'
import { cleanRoomSong } from '../src/room/protocol'
import {
  EMPTY_QUEUE,
  advance,
  applyQueueRequest,
  playingElsewhere,
  type RoomQueue,
} from '../src/room/queue'
import type { TabCommand, TabState } from './messages'

/** How long a tab may take to open a video. */
const OPENING_MS = 10_000
/** Previous starts the song over once it's this far in, as in FeatherTune. */
const RESTART_AFTER_SECONDS = 5
/** A song that changes by itself this close to its end has finished. */
const ENDING_SECONDS = 4

export class TabPlayer {
  queue: RoomQueue = EMPTY_QUEUE
  /** Where the tab was, and when we heard. */
  private last = { position: 0, at: Date.now() }
  /** A video we told the tab to open; until it has, reports about others are stale. */
  private opening: { id: string; until: number } | null = null
  private send: (command: TabCommand) => void
  private changed: () => void

  constructor(send: (command: TabCommand) => void, changed: () => void) {
    this.send = send
    this.changed = changed
  }

  get position() {
    const since = this.queue.playing ? (Date.now() - this.last.at) / 1000 : 0
    return this.last.position + since
  }

  /** Carries out what someone in a room or in Discord asked for. */
  request(request: HostRequest) {
    const { action } = request
    if (action === 'skip' && !this.queue.upcoming.length) {
      // With nothing queued, Next means YouTube's own next video.
      this.send({ command: 'next' })
    } else if (action === 'stop') {
      this.queue = { ...this.queue, playing: false }
      this.send({ command: 'pause' })
      this.changed()
    } else if (action === 'previous' && this.position > RESTART_AFTER_SECONDS) {
      this.last = { position: 0, at: Date.now() }
      this.send({ command: 'restart' })
      this.changed()
    } else {
      this.follow(applyQueueRequest(this.queue, request))
    }
  }

  /** The tab says what it plays. */
  report(state: TabState) {
    const song = cleanRoomSong(state.song)
    let opened = false
    if (this.opening) {
      if (song?.id !== this.opening.id && Date.now() < this.opening.until) return
      opened = song?.id === this.opening.id
      this.opening = null
    }
    const { current, upcoming } = this.queue
    if (upcoming.length && song && current) {
      // YouTube can't play this one, so don't wait on it for ever.
      if (song.id === current.id && state.failed) return this.next()
      // YouTube Music, and autoplay, move on without saying the song ended.
      const length = current.duration ?? 0
      if (song.id !== current.id && length > 0 && this.position > length - ENDING_SECONDS) {
        return this.next()
      }
    }
    const before = this.queue
    this.queue = playingElsewhere(before, song, Boolean(state.playing))
    this.last = {
      position: Number.isFinite(state.position) ? state.position : 0,
      at: Date.now(),
    }
    // Browsers sometimes open a video paused; it was meant to play.
    if (opened && !state.playing && !state.failed) this.send({ command: 'play' })
    if (
      before.current?.id !== this.queue.current?.id ||
      before.current?.title !== this.queue.current?.title ||
      before.playing !== this.queue.playing
    ) {
      this.changed()
    }
  }

  /** The tab's video played to its end. */
  ended() {
    if (!this.opening && this.queue.upcoming.length) this.next()
  }

  private next() {
    this.follow(advance(this.queue))
  }

  /** Makes the tab play what the queue now says. */
  private follow(queue: RoomQueue) {
    const before = this.queue
    if (queue === before) return
    this.queue = queue
    if (!queue.current) {
      if (before.current) this.send({ command: 'pause' })
    } else if (queue.playId !== before.playId) {
      if (queue.current.id === before.current?.id) this.send({ command: 'restart' })
      else {
        this.opening = { id: queue.current.id, until: Date.now() + OPENING_MS }
        this.send({ command: 'load', videoId: queue.current.id })
      }
      // Until the tab reports back, listeners should start the song from the top.
      this.last = { position: 0, at: Date.now() }
    } else if (queue.playing !== before.playing) {
      this.send({ command: queue.playing ? 'play' : 'pause' })
    }
    this.changed()
  }
}
