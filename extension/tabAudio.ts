/**
 * Sends a tab's sound to FeatherTune on this PC, whose Discord bot plays it
 * (see src-tauri/src/tab_audio.rs). While a tab is captured it's silent here.
 */
import type { HostRequest } from '../src/room/host'
import { cleanRoomSong, type RoomSong } from '../src/room/protocol'
import type { RoomQueue } from '../src/room/queue'

/** FeatherTune listens here; nothing leaves this PC. */
const ADDRESS = 'ws://127.0.0.1:47823'
const SAMPLE_RATE = 48_000
/** With this much unsent, FeatherTune is stuck; skip sound instead of piling up. */
const MAX_UNSENT_BYTES = 200_000

export interface TabSender {
  /** Reports what the tab plays now, and what's up next. */
  update(queue: RoomQueue): void
  stop(): void
}

interface Events {
  live(): void
  /** Someone in Discord asked for something. */
  request(request: HostRequest): void
  search(query: string): Promise<RoomSong[]>
  /** It stopped by itself; the reason is empty when there's nothing to explain. */
  ended(problem: string): void
}

/** What FeatherTune may ask for; the bot sends nothing else. */
const ACTIONS = new Set<HostRequest['action']>([
  'play', 'playNext', 'jump', 'moveUp', 'moveDown', 'move', 'remove', 'clear',
  'shuffleOn', 'shuffleOff', 'resume', 'pause', 'skip', 'previous',
])
/** What FeatherTune 0.10 calls them. */
const OLD_COMMANDS: Record<string, HostRequest['action']> = {
  play: 'resume',
  pause: 'pause',
  next: 'skip',
  previous: 'previous',
}
/** Songs up next that Discord gets to see. */
const SHOWN = 100

function describe(title: string, queue: RoomQueue | null) {
  const song = queue?.current
  return JSON.stringify({
    type: 'state',
    id: song?.id ?? '',
    title: song?.title || title,
    artist: song?.artist ?? '',
    url: song ? `https://www.youtube.com/watch?v=${song.id}` : '',
    thumbnail: song?.thumbnail ?? '',
    playing: queue?.playing ?? true,
    queue: true,
    upcoming: queue?.upcoming.slice(0, SHOWN) ?? [],
    shuffle: queue?.shuffle ?? false,
  })
}

function connect() {
  return new Promise<WebSocket>((resolve, reject) => {
    const socket = new WebSocket(ADDRESS)
    socket.binaryType = 'arraybuffer'
    socket.onopen = () => resolve(socket)
    socket.onerror = () =>
      reject(new Error("FeatherTune isn't running on this PC, or it needs an update."))
  })
}

export async function sendTab(streamId: string, title: string, events: Events): Promise<TabSender> {
  // The stream ID only works for a few seconds, so use it first.
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
  } as unknown as MediaStreamConstraints)
  const release = () => stream.getTracks().forEach((track) => track.stop())
  let context: AudioContext | null = null
  let socket: WebSocket | null = null
  try {
    socket = await connect()
    context = new AudioContext({ sampleRate: SAMPLE_RATE })
    await context.audioWorklet.addModule('./tab-worklet.js')
  } catch (error) {
    release()
    socket?.close()
    void context?.close()
    throw error
  }
  const open = socket
  const audio = context
  let live = false
  let finished = false
  let lastSent = ''

  const finish = (problem: string | null) => {
    if (finished) return
    finished = true
    release()
    void audio.close()
    open.close()
    if (problem !== null) events.ended(problem)
  }
  const tell = (queue: RoomQueue | null) => {
    const text = describe(title, queue)
    if (text === lastSent || open.readyState !== WebSocket.OPEN) return
    lastSent = text
    open.send(text)
  }

  open.onmessage = ({ data }) => {
    const message = JSON.parse(String(data)) as {
      type: string
      problem?: string
      command?: string
      action?: HostRequest['action']
      songs?: unknown[]
      position?: number | null
      id?: number
      query?: string
    }
    if (message.type === 'ready') {
      live = true
      events.live()
    } else if (message.type === 'end') {
      finish(message.problem ?? '')
    } else if (message.type === 'command') {
      const action = OLD_COMMANDS[message.command ?? '']
      if (action) events.request({ action, song: null, by: 'Discord' })
    } else if (message.type === 'request' && message.action && ACTIONS.has(message.action)) {
      const { action } = message
      const position = message.position ?? undefined
      const songs = (message.songs ?? []).map(cleanRoomSong).filter((song) => song !== null)
      // A playlist arrives as one request with many songs.
      for (const song of songs.length ? songs : [null]) {
        events.request({ action, song, position, by: 'Discord' })
      }
    } else if (message.type === 'search') {
      const { id, query } = message
      void events
        .search(query ?? '')
        .catch(() => [])
        .then((songs) => {
          if (open.readyState === WebSocket.OPEN) {
            open.send(JSON.stringify({ type: 'found', id, songs }))
          }
        })
    }
  }
  open.onclose = () => finish('FeatherTune closed the connection.')
  stream.getAudioTracks()[0]?.addEventListener('ended', () => finish(''))

  const source = audio.createMediaStreamSource(stream)
  const collector = new AudioWorkletNode(audio, 'tab-sound', {
    channelCount: 2,
    channelCountMode: 'explicit',
    outputChannelCount: [2],
  })
  collector.port.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => {
    if (live && open.readyState === WebSocket.OPEN && open.bufferedAmount < MAX_UNSENT_BYTES) {
      open.send(data)
    }
  }
  // Its output is silent; being connected keeps it running.
  source.connect(collector).connect(audio.destination)
  await audio.resume()
  tell(null)

  return { update: tell, stop: () => finish(null) }
}
