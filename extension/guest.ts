/**
 * Being in someone else's room from the extension: it plays nothing itself,
 * it only shows what the room plays and adds songs to its queue.
 */
import { joinAsGuest, type JoinedRoom } from '../src/room/guest'
import { lookUpYouTube, type RoomSong } from '../src/room/protocol'
import type { JoinedStatus, OpenVideo } from './messages'

/** Hosts take songs one at a time; a gap lets each land before the next. */
const ADD_GAP_MS = 400

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export interface QueueGuest {
  setName(name: string): void
  /** Asks the host to add these in order; how many were sent. */
  add(videos: OpenVideo[]): Promise<number>
  leave(): Promise<void>
}

async function describe({ id, title }: OpenVideo): Promise<RoomSong> {
  const song = await lookUpYouTube(id)
  // YouTube won't describe some videos; the tab's title is better than nothing.
  return song.title === 'YouTube video' && title ? { ...song, title } : song
}

export function joinToQueue(
  roomId: string,
  firstName: string,
  report: (joined: JoinedStatus) => void,
): QueueGuest {
  let name = firstName
  let joined: JoinedStatus = {
    roomId,
    phase: 'connecting',
    hostName: null,
    song: null,
    canAdd: false,
    queued: [],
  }
  const change = (next: Partial<JoinedStatus>) => {
    const before = JSON.stringify(joined)
    joined = { ...joined, ...next }
    if (JSON.stringify(joined) !== before) report(joined)
  }
  report(joined)

  const room: JoinedRoom = joinAsGuest(roomId, {
    phase: (phase) => change({ phase }),
    state: (state) =>
      change({
        hostName: typeof state.hostName === 'string' ? state.hostName.slice(0, 40) : null,
        song: typeof state.song?.title === 'string' ? state.song.title.slice(0, 300) : null,
        canAdd: state.guestControl === true,
        queued: [state.song, ...state.upcoming]
          .map((song) => song?.id)
          .filter((id): id is string => typeof id === 'string'),
      }),
    clockOffset: () => undefined,
    name: () => name,
  })

  // One batch at a time, so songs keep the order they were added in.
  let adding: Promise<unknown> = Promise.resolve()
  const addAll = async (videos: OpenVideo[]) => {
    const songs = await Promise.all(videos.map(describe))
    let sent = 0
    for (const song of songs) {
      if (sent) await wait(ADD_GAP_MS)
      if (!joined.canAdd || !room.send({ action: 'play', song })) break
      sent += 1
    }
    return sent
  }

  return {
    setName: (value) => {
      name = value
    },
    add: (videos) => {
      const result = adding.then(() => addAll(videos))
      adding = result.catch(() => undefined)
      return result
    },
    leave: () => room.leave(),
  }
}
