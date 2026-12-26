import type { Chapter } from '../../types'

/** Going back restarts a chapter that has played longer than this (seconds). */
const RESTART_SECONDS = 3

/** Which chapter is playing at `time`. */
export function chapterAt(chapters: Chapter[], time: number) {
  return Math.max(0, chapters.findLastIndex((chapter) => chapter.start <= time))
}

/** Where the next chapter begins, or null in the last one. */
export function nextChapterStart(chapters: Chapter[], time: number) {
  return chapters[chapterAt(chapters, time) + 1]?.start ?? null
}

/** Where "previous chapter" goes: this chapter's start, or the one before it. */
export function previousChapterStart(chapters: Chapter[], time: number) {
  const index = chapterAt(chapters, time)
  const current = chapters[index]
  if (!current) return null
  if (time - current.start > RESTART_SECONDS) return current.start
  return chapters[Math.max(0, index - 1)].start
}
