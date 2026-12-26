import { describe, expect, it } from 'vitest'
import { chapterAt, nextChapterStart, previousChapterStart } from './chapters'

const chapters = [
  { title: 'One', start: 0 },
  { title: 'Two', start: 100 },
  { title: 'Three', start: 200 },
]

describe('chapters', () => {
  it('knows which chapter is playing', () => {
    expect([0, 99.9, 100, 500].map((time) => chapterAt(chapters, time))).toEqual([0, 0, 1, 2])
  })

  it('finds the next chapter, and none after the last', () => {
    expect(nextChapterStart(chapters, 50)).toBe(100)
    expect(nextChapterStart(chapters, 250)).toBeNull()
    expect(nextChapterStart([], 0)).toBeNull()
  })

  it('goes back to the start of a chapter first, then to the one before', () => {
    expect(previousChapterStart(chapters, 150)).toBe(100)
    expect(previousChapterStart(chapters, 101)).toBe(0)
    expect(previousChapterStart(chapters, 1)).toBe(0)
    expect(previousChapterStart([], 5)).toBeNull()
  })
})
