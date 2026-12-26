/**
 * Holds the room, either ours while a tab is shared or someone else's we've
 * joined to add songs (guest.ts), and sends a tab's sound to FeatherTune for
 * its Discord bot (tabAudio.ts). Each tab in use has its own queue
 * (tabPlayer.ts).
 */
import { hostRoom, type HostedRoom } from '../src/room/host'
import { roomLink, type RoomState } from '../src/room/protocol'
import { EMPTY_QUEUE } from '../src/room/queue'
import { joinToQueue, type QueueGuest } from './guest'
import type { DiscordTab, Message, RoomSettings, RoomStatus } from './messages'
import { sendTab, type TabSender } from './tabAudio'
import { TabPlayer } from './tabPlayer'
import { searchYouTube } from './youtubeSearch'

const HEARTBEAT_MS = 5_000
const SEEK_THRESHOLD = 2.5

let guest: QueueGuest | null = null
let room: HostedRoom | null = null
let settings: RoomSettings | null = null
let tabId: number | null = null
const players = new Map<number, TabPlayer>()
let lastSent: { position: number; at: number; playing: boolean } | null = null
let listeners: string[] = []
/** The tab playing in Discord; `sender` is null while it connects. */
let discord: { tabId: number; sender: TabSender | null } | null = null

const report = (status: Partial<RoomStatus>) =>
  void chrome.runtime.sendMessage({ type: 'status', status } satisfies Message).catch(() => undefined)

/** The queue of a tab, made when it's first needed. */
function playerOf(id: number) {
  let player = players.get(id)
  if (!player) {
    player = new TabPlayer(
      (command) =>
        void chrome.runtime
          .sendMessage({ type: 'to-tab', tabId: id, ...command } satisfies Message)
          .catch(() => undefined),
      () => {
        if (id === tabId) {
          broadcast()
          report({ song: roomQueue().current?.title ?? null })
        }
        if (id === discord?.tabId) updateDiscord()
      },
    )
    players.set(id, player)
  }
  return player
}

/** Forgets the queues of tabs that are no longer used. */
function forgetUnused() {
  for (const id of players.keys()) {
    if (id !== tabId && id !== discord?.tabId) players.delete(id)
  }
}

const roomPlayer = () => (tabId === null ? undefined : players.get(tabId))
const roomQueue = () => roomPlayer()?.queue ?? EMPTY_QUEUE

function snapshot(): Omit<RoomState, 'sentAt'> {
  const queue = roomQueue()
  return {
    song: queue.current,
    playing: queue.playing && Boolean(queue.current),
    position: roomPlayer()?.position ?? 0,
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
    request: (request) => roomPlayer()?.request(request),
  })
  report({
    phase: 'live',
    tabId,
    link: roomLink(next.roomId),
    listeners: [],
    problem: null,
    song: roomQueue().current?.title ?? null,
  })
  broadcast()
}

const reportDiscord = (status: Partial<DiscordTab>) =>
  void chrome.runtime
    .sendMessage({ type: 'discord-tab', status } satisfies Message)
    .catch(() => undefined)

function updateDiscord() {
  const queue = discord && players.get(discord.tabId)?.queue
  if (!discord?.sender || !queue) return
  discord.sender.update(queue)
  reportDiscord({
    ...(queue.current && { title: queue.current.title }),
    upcoming: queue.upcoming.map((song) => song.title),
  })
}

function startDiscord(source: number, streamId: string, title: string) {
  discord?.sender?.stop()
  const mine: typeof discord = { tabId: source, sender: null }
  discord = mine
  playerOf(source)
  const ended = (problem: string) => {
    if (discord !== mine) return
    discord = null
    forgetUnused()
    reportDiscord({ phase: 'off', problem: problem || null })
  }
  sendTab(streamId, title, {
    live: () => reportDiscord({ phase: 'live' }),
    request: (request) => playerOf(source).request(request),
    search: searchYouTube,
    ended,
  }).then(
    (sender) => {
      // Stopped while it was still connecting.
      if (discord !== mine) sender.stop()
      else {
        mine.sender = sender
        updateDiscord()
      }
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
      forgetUnused()
      return true
    case 'offscreen-tab-start':
      startDiscord(message.tabId, message.streamId, message.title)
      respond(true)
      return
    case 'offscreen-tab-stop':
      discord?.sender?.stop()
      discord = null
      forgetUnused()
      respond(true)
      return
    case 'offscreen-start':
      tabId = message.tabId
      playerOf(tabId)
      forgetUnused()
      start(message.settings)
      respond(true)
      return
    case 'offscreen-settings':
      start(message.settings)
      respond(true)
      return
    case 'tab-state': {
      const id = sender.tab?.id
      const player = id === undefined ? undefined : players.get(id)
      if (!player) return
      player.report(message)
      if (id !== tabId || !lastSent) return
      // Someone jumped to another part of the song.
      const expected = lastSent.playing
        ? lastSent.position + (performance.now() - lastSent.at) / 1000
        : lastSent.position
      if (Math.abs(player.position - expected) > SEEK_THRESHOLD) broadcast()
      return
    }
    case 'tab-ended':
      if (sender.tab?.id !== undefined) players.get(sender.tab.id)?.ended()
      return
  }
})

setInterval(broadcast, HEARTBEAT_MS)
