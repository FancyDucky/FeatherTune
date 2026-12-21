import { describe, expect, it } from 'vitest'
import { cleanRequest, type HostRequest } from './host'
import { youTubeIdsIn, type RoomSong } from './protocol'
import { EMPTY_QUEUE, advance, applyQueueRequest, playingElsewhere, type RoomQueue } from './queue'

const song = (id: string): RoomSong => ({
  id: id.padEnd(11, '_'),
  title: id,
  artist: '',
  thumbnail: null,
  duration: 100,
  playable: true,
})
const a = song('a')
const b = song('b')
const c = song('c')
const request = (action: HostRequest['action'], item: RoomSong | null = null, position?: number) => ({
  action,
  song: item,
  position,
  by: 'Test',
})
const run = (queue: RoomQueue, ...requests: HostRequest[]) =>
  requests.reduce(applyQueueRequest, queue)
const titles = (queue: RoomQueue) => queue.upcoming.map((item) => item.title).join('')

describe('browser host queue', () => {
  it('plays the first song and queues the rest', () => {
    const queue = run(EMPTY_QUEUE, request('play', a), request('play', b), request('playNext', c))
    expect(queue.current?.title).toBe('a')
    expect(queue.playing).toBe(true)
    expect(titles(queue)).toBe('cb')
  })

  it('skips, goes back, and stops at the end', () => {
    let queue = run(EMPTY_QUEUE, request('play', a), request('play', b))
    const firstPlay = queue.playId
    queue = run(queue, request('skip'))
    expect(queue.current?.title).toBe('b')
    expect(queue.playId).toBe(firstPlay + 1)
    queue = run(queue, request('previous'))
    expect(queue.current?.title).toBe('a')
    expect(titles(queue)).toBe('b')
    queue = advance(advance(queue))
    expect(queue.current).toBeNull()
    expect(queue.playing).toBe(false)
  })

  it('restarts the song when there is nothing to go back to', () => {
    const queue = run(EMPTY_QUEUE, request('play', a))
    const again = run(queue, request('previous'))
    expect(again.current?.title).toBe('a')
    expect(again.playId).toBe(queue.playId + 1)
  })

  it('edits what is up next', () => {
    let queue = run(EMPTY_QUEUE, request('play', a), request('play', b), request('play', c))
    queue = run(queue, request('moveUp', c))
    expect(titles(queue)).toBe('cb')
    queue = run(queue, request('move', c, 1))
    expect(titles(queue)).toBe('bc')
    queue = run(queue, request('remove', b))
    expect(titles(queue)).toBe('c')
    queue = run(queue, request('jump', c))
    expect(queue.current?.title).toBe('c')
    expect(queue.upcoming).toHaveLength(0)
    expect(run(queue, request('play', a), request('clear')).upcoming).toHaveLength(0)
  })

  it('shuffles by picking any song up next', () => {
    const queue = run(
      EMPTY_QUEUE,
      request('play', a),
      request('play', b),
      request('play', c),
      request('shuffleOn'),
    )
    expect(advance(queue, () => 0.99).current?.title).toBe('c')
  })

  it('follows a tab that changed videos by itself', () => {
    let queue = run(EMPTY_QUEUE, request('play', a), request('play', b))
    // The tab moved on to the queued song: it's no longer up next.
    queue = playingElsewhere(queue, b, true)
    expect(queue.current?.title).toBe('b')
    expect(queue.upcoming).toHaveLength(0)
    // YouTube autoplayed something else.
    queue = playingElsewhere(queue, c, false)
    expect(queue.current?.title).toBe('c')
    expect(queue.history.map((item) => item.title)).toEqual(['a', 'b'])
  })
})

describe('guest requests', () => {
  it('takes only known actions with safe songs', () => {
    expect(cleanRequest({ action: 'skip', by: 'Sam' })).toEqual({
      action: 'skip',
      song: null,
      position: undefined,
      by: 'Sam',
    })
    expect(cleanRequest({ action: 'play', by: 'Sam' })).toBeNull()
    expect(cleanRequest({ action: 'deleteEverything', by: 'Sam' })).toBeNull()
    expect(cleanRequest({ action: 'play', song: { id: '../x' }, by: 'Sam' })).toBeNull()
    expect(cleanRequest({ action: 'move', song: a, position: -3 })?.position).toBeUndefined()
    expect(cleanRequest({ action: 'pause', by: 'x'.repeat(99) })?.by).toHaveLength(40)
  })
})

describe('pasted links', () => {
  it('finds video IDs in links', () => {
    expect(
      youTubeIdsIn(
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10 youtu.be/4xDzrJKXOOY, ' +
          'https://music.youtube.com/watch?v=jfKfPfyJRdk https://youtube.com/shorts/abcdefghijk',
      ),
    ).toEqual(['dQw4w9WgXcQ', '4xDzrJKXOOY', 'jfKfPfyJRdk', 'abcdefghijk'])
  })

  it('ignores words and other sites', () => {
    expect(youTubeIdsIn('synthesizer lofi beats')).toEqual([])
    expect(youTubeIdsIn('https://example.com/watch?v=dQw4w9WgXcQ')).toEqual([])
  })
})
