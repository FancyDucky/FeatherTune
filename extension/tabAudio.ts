/**
 * Sends a tab's sound to FeatherTune on this PC, whose Discord bot plays it
 * (see src-tauri/src/tab_audio.rs). While a tab is captured it's silent here.
 */
import type { TabCommand, TabState } from './messages'

/** FeatherTune listens here; nothing leaves this PC. */
const ADDRESS = 'ws://127.0.0.1:47823'
const SAMPLE_RATE = 48_000
/** With this much unsent, FeatherTune is stuck; skip sound instead of piling up. */
const MAX_UNSENT_BYTES = 200_000

export interface TabSender {
  /** Reports what the tab plays now. */
  update(state: TabState): void
  stop(): void
}

interface Events {
  live(): void
  command(command: TabCommand): void
  /** It stopped by itself; the reason is empty when there's nothing to explain. */
  ended(problem: string): void
}

function describe(title: string, state: TabState | null) {
  return JSON.stringify({
    type: 'state',
    title: state?.song?.title || title,
    artist: state?.song?.artist ?? '',
    url: state?.song ? `https://www.youtube.com/watch?v=${state.song.id}` : '',
    thumbnail: state?.song?.thumbnail ?? '',
    playing: state?.playing ?? true,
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
  const tell = (state: TabState | null) => {
    const text = describe(title, state)
    if (text === lastSent || open.readyState !== WebSocket.OPEN) return
    lastSent = text
    open.send(text)
  }

  open.onmessage = ({ data }) => {
    const message = JSON.parse(String(data)) as {
      type: string
      problem?: string
      command?: string
    }
    if (message.type === 'ready') {
      live = true
      events.live()
    } else if (message.type === 'end') {
      finish(message.problem ?? '')
    } else if (message.type === 'command') {
      const { command } = message
      if (command === 'play' || command === 'pause' || command === 'next' || command === 'previous') {
        events.command({ command })
      }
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
