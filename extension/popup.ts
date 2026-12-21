import { STATUS_OFF, type Message, type RoomSettings, type RoomStatus } from './messages'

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

async function render() {
  const status: RoomStatus = { ...STATUS_OFF, ...(await chrome.storage.session.get('status')).status }
  const settings = (await chrome.storage.local.get('settings')).settings as RoomSettings | undefined
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true })
  // Don't rebuild while someone is typing a room name.
  if (document.activeElement instanceof HTMLInputElement && document.activeElement.type === 'text') return
  app.replaceChildren()

  if (status.problem) app.append(el('p', { className: 'problem', textContent: status.problem }))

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
void render()
