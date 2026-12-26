/** Just the parts of the Chrome extension API that FeatherTune Rooms uses. */
declare namespace chrome {
  namespace runtime {
    interface MessageSender {
      tab?: tabs.Tab
      url?: string
    }
    function sendMessage<T = unknown>(message: unknown): Promise<T>
    function getURL(path: string): string
    function getContexts(filter: { contextTypes: string[] }): Promise<unknown[]>
    const onMessage: {
      addListener(
        callback: (
          message: any,
          sender: MessageSender,
          sendResponse: (response?: unknown) => void,
        ) => boolean | void,
      ): void
    }
  }
  namespace tabs {
    interface Tab {
      id?: number
      url?: string
      title?: string
      active?: boolean
      windowId: number
    }
    function query(query: {
      active?: boolean
      currentWindow?: boolean
      url?: string[]
    }): Promise<Tab[]>
    function get(tabId: number): Promise<Tab>
    function sendMessage(tabId: number, message: unknown): Promise<unknown>
    function create(properties: { url: string }): Promise<Tab>
    function update(tabId: number, properties: { active?: boolean }): Promise<Tab>
    const onUpdated: {
      addListener(callback: (tabId: number, change: { title?: string; url?: string }) => void): void
    }
    const onRemoved: { addListener(callback: (tabId: number) => void): void }
  }
  namespace windows {
    function update(windowId: number, properties: { focused?: boolean }): Promise<unknown>
  }
  namespace tabCapture {
    function getMediaStreamId(options: { targetTabId: number }): Promise<string>
  }
  namespace offscreen {
    function createDocument(options: {
      url: string
      reasons: string[]
      justification: string
    }): Promise<void>
    function closeDocument(): Promise<void>
  }
  namespace storage {
    interface Area {
      get(keys?: string | string[] | null): Promise<Record<string, any>>
      set(items: Record<string, unknown>): Promise<void>
    }
    const local: Area
    const session: Area
    const onChanged: {
      addListener(
        callback: (changes: Record<string, { newValue?: any }>, area: string) => void,
      ): void
    }
  }
}
