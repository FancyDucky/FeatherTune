/**
 * Messages between the parts of the extension:
 *
 * - content.js runs in the shared YouTube tab: it reports what plays there
 *   and carries out commands (play, pause, open a video).
 * - offscreen.ts holds the room, since WebRTC can't run in a service worker.
 * - background.ts starts and stops the room and passes commands to the tab.
 * - popup.ts is the toolbar button's panel.
 */
import type { RoomSong } from '../src/room/protocol'

/** What the shared tab is playing, reported about once a second. */
export interface TabState {
  type: 'tab-state'
  song: RoomSong | null
  playing: boolean
  position: number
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

/** Shown in the popup; kept in chrome.storage.session. */
export interface RoomStatus {
  phase: 'off' | 'starting' | 'live'
  tabId: number | null
  link: string | null
  listeners: string[]
  song: string | null
  problem: string | null
}

export const STATUS_OFF: RoomStatus = {
  phase: 'off',
  tabId: null,
  link: null,
  listeners: [],
  song: null,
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
  // background → offscreen
  | { type: 'offscreen-start'; settings: RoomSettings; tabId: number }
  | { type: 'offscreen-settings'; settings: RoomSettings }
  // offscreen → background
  | { type: 'status'; status: Partial<RoomStatus> }
  | ({ type: 'to-tab' } & TabCommand)
