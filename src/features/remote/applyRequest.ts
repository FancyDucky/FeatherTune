import type { DiscordRequest } from '../../types'
import type { useAudioPlayer } from '../player/useAudioPlayer'

type Player = ReturnType<typeof useAudioPlayer>

/** Something a listener asked for, from Discord or from a room. */
export type RemoteRequest = DiscordRequest

/**
 * Carries out a request from someone listening elsewhere: Discord chat and
 * buttons, or a web listener in a room. FeatherTune's own queue stays the one
 * source of truth; requests only ever change it through the player.
 */
export function applyRemoteRequest(
  current: Player,
  request: RemoteRequest,
  onNotice: (message: string) => void,
  /** Where the request came from, for the notice: "Discord" or "the room". */
  source = 'Discord',
) {
  const { action, songs, requestedBy, position } = request
  // Where a requested song sits in the queue, looking only after the
  // current song, as Discord only sees what's up next.
  const queued = () =>
    current.queue.findIndex(
      (song, at) => at > current.currentIndex && song.id === songs[0]?.id,
    )
  const first = current.currentIndex + 1
  switch (action) {
    case 'playNext':
      if (songs[0]) current.playNext(songs[0])
      break
    case 'moveUp': {
      const index = queued()
      if (index > first) current.moveInQueue(index, index - 1)
      break
    }
    case 'moveDown': {
      const index = queued()
      if (index >= 0 && index < current.queue.length - 1)
        current.moveInQueue(index, index + 1)
      break
    }
    case 'move': {
      const index = queued()
      const to = Math.min(current.queue.length - 1, first + (position ?? 0))
      if (index >= 0) current.moveInQueue(index, to)
      break
    }
    case 'remove': {
      const index = queued()
      if (index >= 0) current.removeFromQueue(index)
      break
    }
    case 'clear':
      current.clearUpcoming()
      break
    case 'shuffleOn':
    case 'shuffleOff':
      if (current.shuffle !== (action === 'shuffleOn')) current.toggleShuffle()
      break
    case 'play':
      current.requestSongs(songs)
      onNotice(
        songs.length === 1
          ? `${requestedBy} added "${songs[0].title}" from ${source}.`
          : `${requestedBy} added ${songs.length} songs from ${source}.`,
      )
      break
    case 'jump': {
      // Play a song that's already queued, without moving it.
      const index = current.queue.findIndex(
        (song, at) => at > current.currentIndex && song.id === songs[0]?.id,
      )
      if (index >= 0) current.playQueueIndex(index)
      else current.requestSongs(songs)
      break
    }
    case 'seek':
      // Only if that song is still the one playing.
      if (request.seconds !== undefined && current.current?.id === songs[0]?.id)
        current.seek(request.seconds)
      break
    case 'skip':
      current.next()
      break
    case 'previous':
      current.previous()
      break
    case 'pause':
      if (current.status === 'playing') current.toggle()
      break
    case 'resume':
      if (current.status !== 'playing' && current.status !== 'loading') current.toggle()
      break
    case 'stop':
      current.stop()
      break
  }
}
