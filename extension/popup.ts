import { roomIdFromText, roomLink, youTubeIdsIn } from '../src/room/protocol'
import {
  DISCORD_OFF,
  STATUS_OFF,
  type DiscordTab,
  type JoinedStatus,
  type Message,
  type OpenVideo,
  type RoomSettings,
  type RoomStatus,
} from './messages'

const app = document.getElementById('app')!

const send = (message: Message) => chrome.runtime.sendMessage(message).catch(() => undefined)

/** Builds an element; text is always set as text, never as HTML. */
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  Object.assign(node, props)
  node.append(...children)
  return node
}

const isYouTube = (url?: string) =>
  Boolean(url && /^https:\/\/(www|music)\.youtube\.com\//.test(url))

/** What was last typed in the Join form, kept for next time. */
interface GuestSettings {
  room: string
  name: string
}

const DEFAULT_NAME = 'Extension listener'
/** Videos being sent, and ones sent that the room hasn't shown yet. */
const sending = new Set<string>()
const sent = new Set<string>()
let addProblem: string | null = null

interface VideoTab extends OpenVideo {
  active: boolean
}

/** The YouTube videos open in any window, the tab in front first. */
async function openVideos(activeId?: number): Promise<VideoTab[]> {
  const tabs = await chrome.tabs.query({
    url: ['https://www.youtube.com/*', 'https://music.youtube.com/*'],
  })
  tabs.sort((a, b) => Number(b.id === activeId) - Number(a.id === activeId))
  const videos: VideoTab[] = []
  for (const tab of tabs) {
    const [id] = youTubeIdsIn(tab.url ?? '')
    if (!id || videos.some((video) => video.id === id)) continue
    const title = (tab.title ?? '').replace(/^\(\d+\)\s*/, '').replace(/ - YouTube( Music)?$/, '')
    // While a tab loads, its title is empty or its address.
    const loading = !title || /^(https?:\/\/)?((www|music)\.)?youtube\.com\//.test(title)
    videos.push({ id, title: loading ? 'YouTube video' : title, active: tab.id === activeId })
  }
  return videos
}

async function addVideos(videos: VideoTab[]) {
  addProblem = null
  for (const video of videos) sending.add(video.id)
  void render()
  const count = Number(
    await send({ type: 'add-to-room', videos: videos.map(({ id, title }) => ({ id, title })) }),
  )
  videos.forEach((video, index) => {
    sending.delete(video.id)
    if (index < count) sent.add(video.id)
  })
  if (!(count >= videos.length)) {
    addProblem = "Some songs weren't added. Check that the host is still there, then try again."
  }
  void render()
}

/** The form for joining someone else's room. */
function joinForm(saved: GuestSettings) {
  const link = el('input', {
    type: 'text',
    value: saved.room,
    placeholder: 'Room link or code',
    spellcheck: false,
  })
  const name = el('input', { type: 'text', value: saved.name, maxLength: 40, placeholder: DEFAULT_NAME })
  const problem = el('p', { className: 'problem', hidden: true })
  const form = el(
    'form',
    { className: 'join' },
    el('strong', { textContent: "Join someone's room" }),
    el('p', { textContent: 'Add the YouTube videos you have open to their queue.' }),
    el('label', {}, 'Room', link),
    el('label', {}, 'Your name', name),
    problem,
    el('button', { type: 'submit', textContent: 'Join room' }),
  )
  form.onsubmit = async (event) => {
    event.preventDefault()
    const roomId = roomIdFromText(link.value)
    if (!roomId) {
      problem.textContent = "That doesn't look like a room link or code."
      problem.hidden = false
      return
    }
    ;(document.activeElement as HTMLElement | null)?.blur()
    const shownName = name.value.trim()
    app.replaceChildren(el('p', { textContent: 'Joining the room…' }))
    await chrome.storage.local.set({
      guest: { room: roomId, name: shownName } satisfies GuestSettings,
    })
    await send({ type: 'join-room', roomId, name: shownName || DEFAULT_NAME })
    void render()
  }
  return form
}

function joinedView(joined: JoinedStatus | null, videos: VideoTab[]) {
  const connected = joined?.phase === 'connected'
  const canAdd = connected && joined.canAdd
  const queued = new Set(joined?.queued)
  const fresh = videos.filter(
    (video) => !queued.has(video.id) && !sending.has(video.id) && !sent.has(video.id),
  )

  app.append(
    el(
      'div',
      { className: 'now' },
      el('span', {
        className: 'eyebrow',
        textContent: connected
          ? `In ${joined.hostName || 'the room'}`
          : joined?.phase === 'host-missing'
            ? 'Host offline'
            : 'Joining…',
      }),
      el('strong', {
        textContent: connected
          ? (joined.song ?? 'Nothing playing')
          : joined?.phase === 'host-missing'
            ? "The host isn't reachable"
            : 'Looking for the host…',
      }),
      el('span', {
        textContent: connected
          ? joined.canAdd
            ? 'Add songs below. The room plays them, not this browser.'
            : "The host doesn't let listeners add songs."
          : joined?.phase === 'host-missing'
            ? 'It reconnects by itself when they come back.'
            : 'This can take a few seconds.',
      }),
    ),
  )
  if (addProblem) app.append(el('p', { className: 'problem', textContent: addProblem }))

  if (!videos.length) {
    app.append(
      el('p', { textContent: 'Open a video on YouTube or YouTube Music and it shows up here.' }),
    )
  } else {
    app.append(
      el(
        'ul',
        { className: 'videos' },
        ...videos.map((video) => {
          const label = queued.has(video.id)
            ? 'In queue'
            : sending.has(video.id)
              ? 'Adding…'
              : sent.has(video.id)
                ? 'Added ✓'
                : 'Add'
          const button = el('button', {
            textContent: label,
            disabled: !canAdd || label !== 'Add',
            onclick: () => void addVideos([video]),
          })
          button.setAttribute('aria-label', `${label}: ${video.title}`)
          return el(
            'li',
            {},
            el(
              'span',
              { className: 'title', title: video.title },
              video.title,
              ...(video.active ? [el('small', { textContent: 'This tab' })] : []),
            ),
            button,
          )
        }),
      ),
    )
    if (fresh.length > 1) {
      app.append(
        el('button', {
          className: 'primary',
          textContent: `Add all ${fresh.length}`,
          disabled: !canAdd,
          onclick: () => void addVideos(fresh),
        }),
      )
    }
  }

  app.append(
    el(
      'div',
      { className: 'actions' },
      el('button', {
        textContent: 'Listen in a tab',
        disabled: !joined,
        onclick: () => joined && void chrome.tabs.create({ url: roomLink(joined.roomId) }),
      }),
      el('button', {
        className: 'danger',
        textContent: 'Leave',
        onclick: async () => {
          sent.clear()
          addProblem = null
          await send({ type: 'leave-room' })
          void render()
        },
      }),
    ),
  )
}

/** Playing a tab through FeatherTune's Discord bot, beside whatever the room does. */
function discordSection(discord: DiscordTab, active?: chrome.tabs.Tab) {
  const section = el('div', { className: 'join' }, el('strong', { textContent: 'Discord' }))
  if (discord.problem) section.append(el('p', { className: 'problem', textContent: discord.problem }))
  if (discord.phase !== 'off') {
    section.append(
      el(
        'div',
        { className: 'now' },
        el('span', {
          className: 'eyebrow',
          textContent: discord.phase === 'live' ? 'Playing in Discord' : 'Connecting…',
        }),
        el('strong', { textContent: discord.title ?? 'Browser tab' }),
        el('span', {
          textContent: discord.upcoming.length
            ? `Up next: ${discord.upcoming[0]}${discord.upcoming.length > 1 ? ` and ${discord.upcoming.length - 1} more` : ''}`
            : 'People in the call can add songs with "play".',
        }),
      ),
      el('button', {
        className: 'danger',
        textContent: 'Stop playing in Discord',
        onclick: () => void send({ type: 'stop-in-discord' }),
      }),
    )
    return section
  }
  const tabId = isYouTube(active?.url) ? active?.id : undefined
  if (tabId === undefined) return discord.problem ? section : null
  section.append(
    el('p', {
      textContent:
        "Sends this tab's sound to the bot in FeatherTune on this PC. The tab itself goes quiet, and songs added in Discord play here.",
    }),
    el('button', {
      textContent: 'Play this tab in Discord',
      onclick: () => void send({ type: 'play-in-discord', tabId }),
    }),
  )
  return section
}

async function render() {
  const status: RoomStatus = { ...STATUS_OFF, ...(await chrome.storage.session.get('status')).status }
  const settings = (await chrome.storage.local.get('settings')).settings as RoomSettings | undefined
  const discord: DiscordTab = {
    ...DISCORD_OFF,
    ...(await chrome.storage.session.get('discord')).discord,
  }
  const saved = (await chrome.storage.local.get('guest')).guest as Partial<GuestSettings> | undefined
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true })
  const videos = status.phase === 'joined' ? await openVideos(active?.id) : []
  // Don't rebuild while someone is typing a room name.
  if (document.activeElement instanceof HTMLInputElement && document.activeElement.type === 'text') return
  app.replaceChildren()
  roomView(status, settings, saved, active, videos)
  const section = discordSection(discord, active)
  if (section) app.append(section)
}

function roomView(
  status: RoomStatus,
  settings: RoomSettings | undefined,
  saved: Partial<GuestSettings> | undefined,
  active: chrome.tabs.Tab | undefined,
  videos: VideoTab[],
) {
  if (status.problem) app.append(el('p', { className: 'problem', textContent: status.problem }))

  if (status.phase === 'joined') {
    joinedView(status.joined, videos)
    return
  }

  if (status.phase === 'off') {
    if (isYouTube(active?.url) && active?.id !== undefined) {
      const tabId = active.id
      app.append(
        el('p', {
          textContent:
            'Share this tab in a room: everyone with the link hears what plays here, in sync, and can add songs.',
        }),
        el('button', {
          className: 'primary',
          textContent: 'Share this tab',
          onclick: async () => {
            app.replaceChildren(el('p', { textContent: 'Opening the room…' }))
            await send({ type: 'share-tab', tabId })
            void render()
          },
        }),
      )
    } else {
      app.append(
        el('p', { textContent: 'Open a video on YouTube or YouTube Music, then click this button again to share it.' }),
        el('button', {
          className: 'primary',
          textContent: 'Open YouTube',
          onclick: () => void chrome.tabs.create({ url: 'https://www.youtube.com/' }),
        }),
      )
    }
    app.append(joinForm({ room: saved?.room ?? '', name: saved?.name ?? '' }))
    return
  }

  if (status.phase === 'starting') {
    app.append(el('p', { textContent: 'Opening the room…' }))
    return
  }

  const link = status.link ?? ''
  const copy = el('button', { textContent: 'Copy' })
  copy.onclick = async () => {
    await navigator.clipboard.writeText(link)
    copy.textContent = 'Copied ✓'
    setTimeout(() => (copy.textContent = 'Copy'), 1500)
  }

  app.append(
    el(
      'div',
      { className: 'now' },
      el('span', { className: 'eyebrow', textContent: 'Sharing' }),
      el('strong', { textContent: status.song ?? 'Nothing playing yet' }),
      el('span', {
        textContent: status.listeners.length
          ? `${status.listeners.length} listening: ${status.listeners.join(', ')}`
          : 'No one else is here yet.',
      }),
    ),
    el(
      'label',
      {},
      'Room link: share it with whoever you want to listen',
      el('span', { className: 'row' }, el('input', { readOnly: true, value: link }), copy),
    ),
    el(
      'label',
      {},
      'Room name',
      el('input', {
        type: 'text',
        value: settings?.hostName ?? '',
        maxLength: 40,
        onchange: (event: Event) =>
          void send({ type: 'change-settings', hostName: (event.target as HTMLInputElement).value }),
      }),
    ),
    el(
      'label',
      { className: 'check' },
      el('input', {
        type: 'checkbox',
        checked: settings?.guestControl ?? true,
        onchange: (event: Event) =>
          void send({
            type: 'change-settings',
            guestControl: (event.target as HTMLInputElement).checked,
          }),
      }),
      'Listeners can control the music',
    ),
    el(
      'div',
      { className: 'actions' },
      el('button', {
        textContent: 'Go to the tab',
        onclick: async () => {
          if (status.tabId === null) return
          const tab = await chrome.tabs.update(status.tabId, { active: true })
          await chrome.windows.update(tab.windowId, { focused: true })
        },
      }),
      el('button', {
        textContent: 'New link',
        title: 'The old link stops working',
        onclick: () => void send({ type: 'change-settings', newLink: true }),
      }),
      el('button', {
        className: 'danger',
        textContent: 'Stop',
        onclick: () => void send({ type: 'stop-sharing' }),
      }),
    ),
  )
}

chrome.storage.onChanged.addListener(() => void render())
// Videos opened or finished loading while the popup is open.
chrome.tabs.onUpdated.addListener((_tabId, change) => {
  if (change.title || change.url) void render()
})
void render()
