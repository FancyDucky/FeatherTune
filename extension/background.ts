/**
 * Starts and stops the room, and passes the room's commands to the shared
 * tab. The room itself lives in the offscreen document: service workers
 * can't use WebRTC, and they're stopped when idle.
 */
import { newRoomId } from '../src/room/protocol'
import {
  DISCORD_OFF,
  STATUS_OFF,
  type DiscordTab,
  type Message,
  type RoomSettings,
  type RoomStatus,
} from './messages'

const OFFSCREEN = 'offscreen.html'

async function settings(): Promise<RoomSettings> {
  const saved = (await chrome.storage.local.get('settings')).settings as Partial<RoomSettings> | undefined
  const value: RoomSettings = {
    roomId: saved?.roomId ?? newRoomId(),
    guestControl: saved?.guestControl ?? true,
    hostName: saved?.hostName ?? 'YouTube room',
  }
  if (!saved?.roomId) await chrome.storage.local.set({ settings: value })
  return value
}

async function status(): Promise<RoomStatus> {
  return { ...STATUS_OFF, ...(await chrome.storage.session.get('status')).status }
}

/** One change at a time, so two reports close together can't undo each other. */
let changing: Promise<unknown> = Promise.resolve()

function setStatus(change: Partial<RoomStatus>) {
  const result = changing.then(async () => {
    await chrome.storage.session.set({ status: { ...(await status()), ...change } })
  })
  changing = result.catch(() => undefined)
  return result
}

async function discordTab(): Promise<DiscordTab> {
  return { ...DISCORD_OFF, ...(await chrome.storage.session.get('discord')).discord }
}

function setDiscordTab(change: Partial<DiscordTab>) {
  const result = changing.then(async () => {
    await chrome.storage.session.set({ discord: { ...(await discordTab()), ...change } })
  })
  changing = result.catch(() => undefined)
  return result
}

/** Whether a tab should report what it plays: for the room, Discord, or both. */
async function isUsed(tabId: number | undefined) {
  const [room, discord] = [await status(), await discordTab()]
  return (
    tabId !== undefined &&
    ((room.phase !== 'off' && room.tabId === tabId) ||
      (discord.phase !== 'off' && discord.tabId === tabId))
  )
}

async function hasOffscreen() {
  return (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length > 0
}

/** Sends to the offscreen document, waiting for it to be ready after it's made. */
async function toOffscreen(message: Message) {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      if (await chrome.runtime.sendMessage<boolean>(message)) return
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error("The room didn't start.")
}

async function tellTab(tabId: number | null, message: Message) {
  if (tabId === null) return
  await chrome.tabs.sendMessage(tabId, message).catch(() => undefined)
}

/** Tells a tab whether it's (still) used, after the status has changed. */
async function refreshTab(tabId: number | null) {
  if (tabId !== null) await tellTab(tabId, { type: 'shared', shared: await isUsed(tabId) })
}

async function openOffscreen() {
  if (await hasOffscreen()) return
  await chrome.offscreen.createDocument({
    url: OFFSCREEN,
    reasons: ['WEB_RTC', 'USER_MEDIA'],
    justification:
      "Holds the listen-together room's peer-to-peer connections, and passes a tab's sound to FeatherTune.",
  })
}

/** Joins someone else's room to add songs to it, instead of sharing a tab. */
async function join(roomId: string, name: string) {
  await stop()
  await setStatus({ ...STATUS_OFF, phase: 'joined' })
  await openOffscreen()
  await toOffscreen({ type: 'offscreen-join', roomId, name })
}

async function share(tabId: number) {
  if ((await status()).phase === 'joined') await stop()
  const previous = await status()
  await setStatus({ ...STATUS_OFF, phase: 'starting', tabId })
  if (previous.tabId !== tabId) await refreshTab(previous.tabId)
  await openOffscreen()
  await toOffscreen({ type: 'offscreen-start', settings: await settings(), tabId })
  await refreshTab(tabId)
}

async function stop() {
  const current = await status()
  if (await hasOffscreen()) {
    // Say goodbye first, so the host sees us go right away.
    if (current.phase === 'joined') {
      await chrome.runtime
        .sendMessage({ type: 'offscreen-leave' } satisfies Message)
        .catch(() => undefined)
    }
    // It also carries the tab playing in Discord, if there is one.
    if ((await discordTab()).phase === 'off') await chrome.offscreen.closeDocument()
    else await toOffscreen({ type: 'offscreen-stop' })
  }
  await setStatus(STATUS_OFF)
  await refreshTab(current.tabId)
}

/** Plays a tab's sound through FeatherTune's Discord bot. */
async function playInDiscord(tabId: number) {
  await stopInDiscord()
  const tab = await chrome.tabs.get(tabId)
  const title = (tab.title ?? '').replace(/^\(\d+\)\s*/, '').replace(/ - YouTube( Music)?$/, '')
  await setDiscordTab({ ...DISCORD_OFF, phase: 'starting', tabId, title: title || 'Browser tab' })
  await openOffscreen()
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId })
  await toOffscreen({ type: 'offscreen-tab-start', tabId, streamId, title: title || 'Browser tab' })
  await refreshTab(tabId)
}

async function stopInDiscord(problem: string | null = null) {
  const current = await discordTab()
  if (current.phase !== 'off' && (await hasOffscreen())) {
    if ((await status()).phase === 'off') await chrome.offscreen.closeDocument()
    else await toOffscreen({ type: 'offscreen-tab-stop' })
  }
  await setDiscordTab({ ...DISCORD_OFF, problem })
  await refreshTab(current.tabId)
}

async function changeSettings(change: Extract<Message, { type: 'change-settings' }>) {
  const value = await settings()
  if (typeof change.guestControl === 'boolean') value.guestControl = change.guestControl
  if (typeof change.hostName === 'string') value.hostName = change.hostName.slice(0, 40)
  if (change.newLink) value.roomId = newRoomId()
  await chrome.storage.local.set({ settings: value })
  if ((await status()).phase === 'live') {
    await toOffscreen({ type: 'offscreen-settings', settings: value })
  }
}

chrome.runtime.onMessage.addListener((message: Message, sender, respond) => {
  switch (message?.type) {
    case 'share-tab':
      share(message.tabId).then(
        () => respond({ ok: true }),
        (error: Error) => {
          void setStatus({ phase: 'off', problem: error.message })
          respond({ ok: false })
        },
      )
      return true
    case 'join-room':
      join(message.roomId, message.name).then(
        () => respond({ ok: true }),
        (error: Error) => {
          void stop().then(() => setStatus({ problem: error.message }))
          respond({ ok: false })
        },
      )
      return true
    case 'leave-room':
    case 'stop-sharing':
      void stop().then(() => respond({ ok: true }))
      return true
    case 'play-in-discord':
      playInDiscord(message.tabId).then(
        () => respond({ ok: true }),
        (error: Error) => void stopInDiscord(error.message).then(() => respond({ ok: false })),
      )
      return true
    case 'stop-in-discord':
      void stopInDiscord().then(() => respond({ ok: true }))
      return true
    case 'discord-tab':
      if (sender.tab) return
      // It ended by itself, or never started.
      if (message.status.phase === 'off') void stopInDiscord(message.status.problem ?? null)
      else void setDiscordTab(message.status)
      return
    case 'change-settings':
      void changeSettings(message).then(() => respond({ ok: true }))
      return true
    case 'am-i-shared':
      void isUsed(sender.tab?.id).then((shared) => respond({ shared }))
      return true
    case 'status':
      // Only the offscreen document (an extension page, not a tab) reports.
      if (!sender.tab) void setStatus(message.status)
      return
    case 'to-tab': {
      if (sender.tab) return
      const { type: _type, tabId, ...command } = message
      void status().then((current) =>
        tellTab(tabId ?? current.tabId, { type: 'command', ...command }),
      )
      return
    }
  }
})

// Closing the tab ends its room, and its sound in Discord.
chrome.tabs.onRemoved.addListener((tabId) => {
  void status().then((current) => {
    if (current.tabId === tabId) void stop()
  })
  void discordTab().then((current) => {
    if (current.tabId === tabId) void stopInDiscord()
  })
})
