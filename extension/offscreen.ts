/**
 * Holds the room, either ours while a tab is shared or someone else's we've
 * joined to add songs (guest.ts).
 *
 * While a tab is shared, what plays in it is the truth; guests' requests
 * become commands for the tab, and songs they add wait in a queue that plays
 * before YouTube's own autoplay.
 *
 * It also sends a tab's sound to FeatherTune for its Discord bot (tabAudio.ts).
 */
import { hostRoom, type HostRequest, type HostedRoom } from '../src/room/host'
import { cleanRoomSong, roomLink, type RoomState } from '../src/room/protocol'
import { EMPTY_QUEUE, advance, applyQueueRequest, playingElsewhere, type RoomQueue } from '../src/room/queue'
import { joinToQueue, type QueueGuest } from './guest'
import type { DiscordTab, Message, RoomSettings, RoomStatus, TabCommand } from './messages'
import { sendTab, type TabSender } from './tabAudio'
import { searchYouTube } from './youtubeSearch'

const HEARTBEAT_MS = 5_000
const SEEK_THRESHOLD = 2.5

let guest: QueueGuest | null = null
let room: HostedRoom | null = null
let settings: RoomSettings | null = null
let tabId: number | null = null
let queue: RoomQueue = EMPTY_QUEUE
/** Where the tab was, and when we heard. */
let tab = { position: 0, at: Date.now() }
let lastSent: { position: number; at: number; playing: boolean } | null = null
let listeners: string[] = []
/** A video we told the tab to open; until it has, reports about others are stale. */
let opening: { id: string; until: number } | null = null

/** The tab playing in Discord; `sender` is null while it connects. */
let discord: { tabId: number; sender: TabSender | null } | null = null

const report = (status: Partial<RoomStatus>) =>
  void chrome.runtime.sendMessage({ type: 'status', status } satisfies Message).catch(() => undefined)

const toTab = (command: TabCommand) =>
  void chrome.runtime.sendMessage({ type: 'to-tab', ...command } satisfies Message).catch(() => undefined)

function position() {
  return queue.playing ? tab.position + (Date.now() - tab.at) / 1000 : tab.position
}

function snapshot(): Omit<RoomState, 'sentAt'> {
  return {
    song: queue.current,
    playing: queue.playing && Boolean(queue.current),
    position: position(),
    upcoming: queue.upcoming.slice(0, 20),
    shuffle: queue.shuffle,
    guestControl: settings?.guestControl ?? true,
    hostName: settings?.hostName ?? 'YouTube room',
    canSearch: true,
  }
}

function broadcast() {
  if (!room) return
  const sent = room.broadcast()
  lastSent = { position: sent.position, at: performance.now(), playing: sent.playing }
}

/** Makes the tab play what the queue now says. */
function follow(before: RoomQueue) {
  if (!queue.current) {
    if (before.current) toTab({ command: 'pause' })
  } else if (queue.playId !== before.playId) {
    if (queue.current.id === before.current?.id) toTab({ command: 'restart' })
    else {
      opening = { id: queue.current.id, until: Date.now() + 10_000 }
      toTab({ command: 'load', videoId: queue.current.id })
    }
    // Until the tab reports back, guests should start the new song from the top.
    tab = { position: 0, at: Date.now() }
  } else if (queue.playing !== before.playing) {
    toTab({ command: queue.playing ? 'play' : 'pause' })
  }
  broadcast()
  report({ song: queue.current?.title ?? null })
}

function onRequest(request: HostRequest) {
  const before = queue
  // With nothing queued, Next means YouTube's own next video.
  if (request.action === 'skip' && !queue.upcoming.length) {
    toTab({ command: 'next' })
    return
  }
  if (request.action === 'stop') {
    queue = { ...queue, playing: false }
    toTab({ command: 'pause' })
    broadcast()
    return
  }
  queue = applyQueueRequest(queue, request)
  follow(before)
}

function start(next: RoomSettings) {
  const reopen = !room || settings?.roomId !== next.roomId
  settings = next
  if (!reopen) {
    broadcast()
    return
  }
  void room?.leave()
  listeners = []
  room = hostRoom(next.roomId, {
    state: snapshot,
    guestControl: () => settings?.guestControl ?? true,
    listeners: (list) => {
      listeners = list.map((item) => item.name)
      report({ listeners })
    },
    problem: (problem) => report({ problem }),
    search: searchYouTube,
    request: onRequest,
  })
  report({
    phase: 'live',
    tabId,
    link: roomLink(next.roomId),
    listeners: [],
    problem: null,
    song: queue.current?.title ?? null,
  })
  broadcast()
}

const reportDiscord = (status: Partial<DiscordTab>) =>
  void chrome.runtime
    .sendMessage({ type: 'discord-tab', status } satisfies Message)
    .catch(() => undefined)

function startDiscord(source: number, streamId: string, title: string) {
  discord?.sender?.stop()
  const mine: typeof discord = { tabId: source, sender: null }
  discord = mine
  const ended = (problem: string) => {
    if (discord !== mine) return
    discord = null
    reportDiscord({ phase: 'off', problem: problem || null })
  }
  sendTab(streamId, title, {
    live: () => reportDiscord({ phase: 'live' }),
    command: (command) =>
      void chrome.runtime
        .sendMessage({ type: 'to-tab', tabId: source, ...command } satisfies Message)
        .catch(() => undefined),
    ended,
  }).then(
    (sender) => {
      // Stopped while it was still connecting.
      if (discord !== mine) sender.stop()
      else mine.sender = sender
    },
    (error: Error) => ended(error.message || "This tab's sound couldn't be captured."),
  )
}

chrome.runtime.onMessage.addListener((message: Message, sender, respond) => {
  switch (message?.type) {
    case 'offscreen-join':
      guest ??= joinToQueue(message.roomId, message.name, (joined) => report({ joined }))
      guest.setName(message.name)
      respond(true)
      return
    case 'offscreen-leave':
      void Promise.resolve(guest?.leave()).finally(() => respond(true))
      return true
    case 'add-to-room':
      // Only the popup adds songs, never a script in a web page.
      if (!guest || !sender.url?.startsWith(chrome.runtime.getURL(''))) return
      guest.add(message.videos).then(respond, () => respond(0))
      return true
    case 'offscreen-stop':
      void Promise.allSettled([room?.leave(), guest?.leave()]).then(() => respond(true))
      room = null
      guest = null
      settings = null
      tabId = null
      queue = EMPTY_QUEUE
      return true
    case 'offscreen-tab-start':
      startDiscord(message.tabId, message.streamId, message.title)
      respond(true)
      return
    case 'offscreen-tab-stop':
      discord?.sender?.stop()
      discord = null
      respond(true)
      return
    case 'offscreen-start':
      tabId = message.tabId
      queue = EMPTY_QUEUE
      start(message.settings)
      respond(true)
      return
    case 'offscreen-settings':
      start(message.settings)
      respond(true)
      return
    case 'tab-state': {
      if (discord?.sender && sender.tab?.id === discord.tabId) {
        discord.sender.update(message)
        if (message.song) reportDiscord({ title: message.song.title })
      }
      if (sender.tab?.id !== tabId) return
      if (opening) {
        if (message.song?.id !== opening.id && Date.now() < opening.until) return
        opening = null
      }
      const before = queue
      queue = playingElsewhere(queue, cleanRoomSong(message.song), Boolean(message.playing))
      const reported = Number.isFinite(message.position) ? message.position : 0
      const expected = lastSent
        ? lastSent.playing
          ? lastSent.position + (performance.now() - lastSent.at) / 1000
          : lastSent.position
        : 0
      tab = { position: reported, at: Date.now() }
      if (
        before.current?.id !== queue.current?.id ||
        before.current?.title !== queue.current?.title ||
        before.playing !== queue.playing ||
        Math.abs(reported - expected) > SEEK_THRESHOLD
      ) {
        broadcast()
        report({ song: queue.current?.title ?? null })
      }
      return
    }
    case 'tab-ended': {
      if (sender.tab?.id !== tabId || !queue.upcoming.length) return
      const before = queue
      queue = advance(queue)
      follow(before)
      return
    }
  }
})

setInterval(broadcast, HEARTBEAT_MS)
