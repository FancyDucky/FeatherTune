import { describe, expect, it } from 'vitest'
import {
  fromRoomSong,
  isYouTubeId,
  newRoomId,
  positionNow,
  roomIdFromHash,
  roomIdFromText,
  roomLink,
  toRoomSong,
  type RoomState,
} from './protocol'
import type { Song } from '../types'

const song: Song = {
  id: 'dQw4w9WgXcQ',
  title: 'A song',
  artist: 'An artist',
  thumbnail: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
  duration: 200,
  webpageUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  genres: ['Pop'],
  rating: 5,
  favorite: true,
  playCount: 3,
  skipCount: 0,
  lastPlayedAt: null,
  localPath: null,
  hidden: false,
  disliked: false,
}

describe('room protocol', () => {
  it('makes links that read back', () => {
    const id = newRoomId()
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(roomIdFromHash(new URL(roomLink(id)).hash)).toBe(id)
    expect(roomIdFromHash('#room=short')).toBeNull()
    expect(roomIdFromHash('')).toBeNull()
  })

  it('spots pasted room links and codes', () => {
    const id = newRoomId()
    expect(roomIdFromText(` ${roomLink(id)} `)).toBe(id)
    expect(roomIdFromText(id)).toBe(id)
    expect(roomIdFromText('Ku0DMt8cgNPWq12uBPYnPg')).toBe('Ku0DMt8cgNPWq12uBPYnPg')
    // Searches stay searches.
    expect(roomIdFromText('daft punk around the world')).toBeNull()
    expect(roomIdFromText('supercalifragilisticex')).toBeNull()
    expect(roomIdFromText('SupercalifragilisticEx')).toBeNull()
    expect(roomIdFromText('lofi2024chillbeatsmixx')).toBeNull()
    // Every code newRoomId makes is recognised.
    for (let i = 0; i < 2000; i++) {
      const code = newRoomId()
      expect(roomIdFromText(code)).toBe(code)
    }
    expect(roomIdFromText('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBeNull()
  })

  it('shares only what guests need', () => {
    const shared = toRoomSong(song)
    expect(shared).toEqual({
      id: song.id,
      title: song.title,
      artist: song.artist,
      thumbnail: song.thumbnail,
      duration: 200,
      playable: true,
    })
    expect(toRoomSong({ ...song, localPath: 'C:\\Music\\a.mp3' }).playable).toBe(false)
  })

  it('cleans up songs guests send', () => {
    const back = fromRoomSong({ ...toRoomSong(song), title: 'x'.repeat(1000) })
    expect(back?.localPath).toBeNull()
    expect(back?.webpageUrl).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
    expect(back?.title).toHaveLength(300)
    expect(back?.favorite).toBe(false)
    // Anything that isn't a YouTube video ID is refused.
    expect(fromRoomSong({ ...toRoomSong(song), id: '../../etc' })).toBeNull()
    expect(fromRoomSong({ ...toRoomSong(song), thumbnail: 'javascript:alert(1)' })?.thumbnail).toBeNull()
    expect(isYouTubeId('dQw4w9WgXcQ')).toBe(true)
    expect(isYouTubeId('dQw4w9WgXc')).toBe(false)
  })

  it('works out where the song is now', () => {
    const state: RoomState = {
      song: toRoomSong(song),
      playing: true,
      position: 10,
      sentAt: 1_000_000,
      upcoming: [],
      shuffle: false,
      guestControl: true,
      hostName: 'Test',
    }
    // Host clock is 2 s ahead of ours; 3 s of host time have passed.
    expect(positionNow(state, 2_000, 1_001_000)).toBeCloseTo(13)
    expect(positionNow({ ...state, playing: false }, 2_000, 1_001_000)).toBe(10)
    expect(positionNow(state, 0, 2_000_000)).toBe(200)
  })
})
