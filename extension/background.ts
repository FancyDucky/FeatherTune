/**
 * Starts and stops the room, and passes the room's commands to the shared
 * tab. The room itself lives in the offscreen document: service workers
 * can't use WebRTC, and they're stopped when idle.
 */
import { newRoomId } from '../src/room/protocol'
import { STATUS_OFF, type Message, type RoomSettings, type RoomStatus } from './messages'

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

async function openOffscreen() {
  if (await hasOffscreen()) return
  await chrome.offscreen.createDocument({
    url: OFFSCREEN,
    reasons: ['WEB_RTC'],
    justification: 'Holds the peer-to-peer connections of the listen-together room.',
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
  if (previous.tabId !== null && previous.tabId !== tabId) {
    await tellTab(previous.tabId, { type: 'shared', shared: false })
  }
  await setStatus({ ...STATUS_OFF, phase: 'starting', tabId })
  await openOffscreen()
  await toOffscreen({ type: 'offscreen-start', settings: await settings(), tabId })
  await tellTab(tabId, { type: 'shared', shared: true })
}

async function stop() {
  const current = await status()
  await tellTab(current.tabId, { type: 'shared', shared: false })
  if (await hasOffscreen()) {
    // Say goodbye first, so the host sees us go right away.
    if (current.phase === 'joined') {
      await chrome.runtime
        .sendMessage({ type: 'offscreen-leave' } satisfies Message)
        .catch(() => undefined)
    }
    await chrome.offscreen.closeDocument()
  }
  await setStatus(STATUS_OFF)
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
    case 'change-settings':
      void changeSettings(message).then(() => respond({ ok: true }))
      return true
    case 'am-i-shared':
      void status().then((current) =>
        respond({ shared: current.phase !== 'off' && current.tabId === sender.tab?.id }),
      )
      return true
    case 'status':
      // Only the offscreen document (an extension page, not a tab) reports.
      if (!sender.tab) void setStatus(message.status)
      return
    case 'to-tab': {
      if (sender.tab) return
      const { type: _type, ...command } = message
      void status().then((current) => tellTab(current.tabId, { type: 'command', ...command }))
      return
    }
  }
})

// Closing the shared tab ends the room.
chrome.tabs.onRemoved.addListener((tabId) => {
  void status().then((current) => {
    if (current.tabId === tabId) void stop()
  })
})
