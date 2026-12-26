import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RoomSong } from '../src/room/protocol'
import type { TabCommand } from './messages'
import { TabPlayer } from './tabPlayer'

const song = (name: string): RoomSong => ({
  id: name.padEnd(11, '_'),
  title: name,
  artist: '',
  thumbnail: null,
  duration: 100,
  playable: true,
})
const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(song)
let sent: TabCommand[]
let player: TabPlayer
const plays = (item: RoomSong, position = 1, more = {}) =>
  player.report({ type: 'tab-state', song: item, playing: true, position, ...more })
const ask = (action: 'play' | 'skip' | 'previous' | 'clear', item: RoomSong | null = null) =>
  player.request({ action, song: item, by: 'Test' })
const opened = () => sent.flatMap((s) => (s.command === 'load' ? [s.videoId[0]] : [])).join('')

beforeEach(() => {
  vi.useFakeTimers()
  sent = []
  player = new TabPlayer((command) => sent.push(command), () => undefined)
  plays(a)
})

describe('a tab with a queue', () => {
  it('plays added songs in order, then leaves it to YouTube', () => {
    ask('play', b)
    ask('play', c)
    expect(opened()).toBe('')
    player.ended()
    // The old video's last words, and a second "ended", change nothing.
    plays(a, 100)
    player.ended()
    expect(player.queue.current?.id).toBe(b.id)
    plays(b)
    ask('skip')
    plays(c)
    ask('skip')
    expect(opened()).toBe('bc')
    expect(sent.at(-1)).toEqual({ command: 'next' })
  })

  it('takes over when YouTube moves on by itself at the end', () => {
    ask('play', b)
    plays(a, 99)
    vi.advanceTimersByTime(1000)
    plays(d, 0)
    expect(opened()).toBe('b')
  })

  it('leaves the queue alone when someone opens another video', () => {
    ask('play', b)
    plays(d, 0)
    expect(opened()).toBe('')
    expect(player.queue.current?.id).toBe(d.id)
    expect(player.queue.upcoming).toHaveLength(1)
  })

  it('passes over a video YouTube refuses, and starts one that opened paused', () => {
    ask('play', b)
    ask('play', c)
    ask('skip')
    plays(b, 0, { playing: false, failed: true })
    expect(opened()).toBe('bc')
    plays(c, 0, { playing: false })
    expect(sent.at(-1)).toEqual({ command: 'play' })
  })

  it('goes back to the song before, or to the start', () => {
    ask('play', b)
    ask('skip')
    plays(b, 1)
    ask('previous')
    expect(opened()).toBe('ba')
    plays(a, 30)
    ask('previous')
    expect(sent.at(-1)).toEqual({ command: 'restart' })
  })
})
