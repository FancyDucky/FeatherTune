/**
 * Messages between the parts of the extension:
 *
 * - content.js runs in the shared YouTube tab: it reports what plays there
 *   and carries out commands (play, pause, open a video).
 * - offscreen.ts holds the room, since WebRTC can't run in a service worker.
 * - background.ts starts and stops the room and passes commands to the tab.
 * - popup.ts is the toolbar button's panel.
 *
 * The extension either shares a tab in its own room or is in someone else's
 * room to add songs (guest.ts), never both. Separately, one tab's sound can
 * play in Discord through FeatherTune on this PC (tabAudio.ts).
 */
import type { GuestPhase } from '../src/room/guest'
import type { RoomSong } from '../src/room/protocol'

/** What the shared tab is playing, reported about once a second. */
export interface TabState {
  type: 'tab-state'
  song: RoomSong | null
  playing: boolean
  position: number
  /** YouTube shows an error instead of the video. */
  failed?: boolean
}

export interface TabEnded {
  type: 'tab-ended'
}

/** Things the room asks the shared tab to do. */
export type TabCommand =
  | { command: 'play' }
  | { command: 'pause' }
  | { command: 'restart' }
  | { command: 'next' }
  | { command: 'load'; videoId: string }

export interface RoomSettings {
  roomId: string
  guestControl: boolean
  hostName: string
}

/** A YouTube video open in a tab. */
export interface OpenVideo {
  id: string
  /** The tab's title, for videos YouTube won't describe. */
  title: string
}

/** Someone else's room we're in. */
export interface JoinedStatus {
  roomId: string
  phase: GuestPhase
  hostName: string | null
  /** The title of what the room is playing. */
  song: string | null
  /** Whether the host lets listeners add songs. */
  canAdd: boolean
  /** IDs of what's playing and up next, to mark videos already added. */
  queued: string[]
}

/** Shown in the popup; kept in chrome.storage.session. */
export interface RoomStatus {
  /** 'joined' means in someone else's room; the others are about our own. */
  phase: 'off' | 'starting' | 'live' | 'joined'
  tabId: number | null
  link: string | null
  listeners: string[]
  song: string | null
  problem: string | null
  joined: JoinedStatus | null
}

export const STATUS_OFF: RoomStatus = {
  phase: 'off',
  tabId: null,
  link: null,
  listeners: [],
  song: null,
  problem: null,
  joined: null,
}

/** The tab whose sound plays in Discord; also in chrome.storage.session. */
export interface DiscordTab {
  phase: 'off' | 'starting' | 'live'
  tabId: number | null
  title: string | null
  /** Titles of the songs up next. */
  upcoming: string[]
  problem: string | null
}

export const DISCORD_OFF: DiscordTab = {
  phase: 'off',
  tabId: null,
  title: null,
  upcoming: [],
  problem: null,
}

export type Message =
  | TabState
  | TabEnded
  // content.js asks whether its tab is the one being shared.
  | { type: 'am-i-shared' }
  // background → content.js
  | { type: 'shared'; shared: boolean }
  | ({ type: 'command' } & TabCommand)
  // popup → background
  | { type: 'share-tab'; tabId: number }
  | { type: 'stop-sharing' }
  | { type: 'change-settings'; guestControl?: boolean; hostName?: string; newLink?: boolean }
  | { type: 'join-room'; roomId: string; name: string }
  | { type: 'leave-room' }
  | { type: 'play-in-discord'; tabId: number }
  | { type: 'stop-in-discord' }
  // popup → offscreen, which answers with how many songs it sent
  | { type: 'add-to-room'; videos: OpenVideo[] }
  // background → offscreen
  | { type: 'offscreen-join'; roomId: string; name: string }
  | { type: 'offscreen-leave' }
  | { type: 'offscreen-stop' }
  | { type: 'offscreen-tab-start'; tabId: number; streamId: string; title: string }
  | { type: 'offscreen-tab-stop' }
  | { type: 'offscreen-start'; settings: RoomSettings; tabId: number }
  | { type: 'offscreen-settings'; settings: RoomSettings }
  // offscreen → background
  | { type: 'status'; status: Partial<RoomStatus> }
  | { type: 'discord-tab'; status: Partial<DiscordTab> }
  // to the shared tab, or the one named
  | ({ type: 'to-tab'; tabId?: number } & TabCommand)
