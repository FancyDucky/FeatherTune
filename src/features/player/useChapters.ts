import { useEffect, useState } from 'react'
import { api } from '../../api'
import type { Chapter } from '../../types'
import type { useAudioPlayer } from './useAudioPlayer'

const NONE: Chapter[] = []

/**
 * The playing song's chapters; empty when it has none, or while `disabled`
 * (listening to someone else's room, where only the host can skip around).
 */
export function useChapters(player: ReturnType<typeof useAudioPlayer>, disabled: boolean) {
  const [loaded, setLoaded] = useState<{ songId: string; chapters: Chapter[] } | null>(null)
  const songId = player.current?.id ?? null
  // Wait until it plays: finding the stream finds the chapters too.
  const ready =
    !disabled && player.status === 'playing' && songId !== null && loaded?.songId !== songId

  useEffect(() => {
    if (!ready || songId === null) return
    let cancelled = false
    void api
      .songChapters(songId)
      // Without them the song just plays as usual.
      .catch(() => NONE)
      .then((chapters) => {
        if (!cancelled) setLoaded({ songId, chapters: chapters.length ? chapters : NONE })
      })
    return () => {
      cancelled = true
    }
  }, [ready, songId])

  return !disabled && loaded?.songId === songId ? loaded.chapters : NONE
}
