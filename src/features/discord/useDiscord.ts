import { useCallback, useEffect, useRef, useState } from 'react'
import { listen } from '@tauri-apps/api/event'
import { api, errorMessage } from '../../api'
import type { Chapter, DiscordRequest, DiscordSnapshot, DiscordStatus } from '../../types'
import type { useAudioPlayer } from '../player/useAudioPlayer'
import { applyRemoteRequest } from '../remote/applyRequest'

type Player = ReturnType<typeof useAudioPlayer>

/** How often the bot is reminded where the song is, so it can't drift far. */
const HEARTBEAT_MS = 10_000
/** A jump in position bigger than this (seconds) was a seek. */
const SEEK_THRESHOLD = 2.5

/**
 * Keeps FeatherTune's Discord bot in step with the player: reports what is
 * playing while the bot is in a voice channel, mutes this PC if asked, and
 * carries out requests posted in Discord chat.
 */
export function useDiscord(
  player: Player,
  chapters: Chapter[],
  onNotice: (message: string) => void,
  /** Pauses FeatherTune's own music, for when a browser tab takes over the bot. */
  pause: () => void,
) {
  const pauseRef = useRef(pause)
  pauseRef.current = pause
  const [status, setStatus] = useState<DiscordStatus | null>(null)
  const [muteLocal, setMuteLocalState] = useState(true)
  const [volume, setVolumeState] = useState(0.5)
  const lastAudibleVolume = useRef(0.5)
  const volumeSave = useRef<number | null>(null)
  const playerRef = useRef(player)
  playerRef.current = player
  const chaptersRef = useRef(chapters)
  chaptersRef.current = chapters
  const noticeRef = useRef(onNotice)
  noticeRef.current = onNotice
  const lastSent = useRef<{ position: number; at: number; playing: boolean } | null>(null)

  const refresh = useCallback(async () => {
    try {
      const next = await api.discordStatus()
      setStatus(next)
      // Only adopt the saved volume while nobody is dragging the slider.
      if (volumeSave.current === null) {
        setVolumeState(next.volume)
        if (next.volume > 0) lastAudibleVolume.current = next.volume
      }
    } catch {
      // The status is shown again on the next event.
    }
  }, [])

  useEffect(() => {
    void refresh()
    void api.getSetting('discord_mute_local').then((value) => {
      if (value !== null) setMuteLocalState(value !== 'false')
    })
    let timer: number | null = null
    const statusEvent = listen('discord-status', () => {
      // Voice updates arrive in bursts; fetch once they settle.
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        timer = null
        void refresh()
      }, 150)
    })
    const noticeEvent = listen<string>('discord-notice', (event) => {
      noticeRef.current(event.payload)
    })
    const tabEvent = listen<string>('discord-tab', (event) => {
      pauseRef.current()
      noticeRef.current(`Playing "${event.payload}" from your browser in Discord.`)
    })
    const requestEvent = listen<DiscordRequest>('discord-request', (event) => {
      applyRemoteRequest(playerRef.current, event.payload, noticeRef.current)
    })
    return () => {
      if (timer !== null) window.clearTimeout(timer)
      for (const pending of [statusEvent, noticeEvent, tabEvent, requestEvent]) {
        void pending.then((unlisten) => unlisten())
      }
    }
  }, [refresh])

  const inVoice = Boolean(status?.voice)
  const playing = player.status === 'playing' || player.status === 'loading'
  const songId = player.current?.id ?? null

  const send = useCallback(() => {
    const current = playerRef.current
    const index = current.currentIndex
    const snapshot: DiscordSnapshot = {
      song: current.current,
      playing: current.status === 'playing' || current.status === 'loading',
      position: current.currentTime,
      duration: current.duration,
      upcoming: current.queue.slice(index + 1, index + 11),
      shuffle: current.shuffle,
      chapters: chaptersRef.current,
    }
    lastSent.current = {
      position: snapshot.position,
      at: performance.now(),
      playing: snapshot.playing,
    }
    void api.discordSync(snapshot).catch(() => undefined)
  }, [])

  // The song, its chapters, play/pause state, shuffle, or upcoming list changed.
  const shuffle = player.shuffle
  const upcomingKey = player.queue
    .slice(player.currentIndex + 1, player.currentIndex + 11)
    .map((song) => song.id)
    .join(',')
  useEffect(() => {
    send()
  }, [send, songId, playing, inVoice, upcomingKey, shuffle, chapters])

  // Seeks: the position jumped away from where it should be by now.
  useEffect(() => {
    const last = lastSent.current
    if (!inVoice || !last) return
    const expected =
      last.position + (last.playing ? (performance.now() - last.at) / 1000 : 0)
    if (Math.abs(player.currentTime - expected) > SEEK_THRESHOLD) send()
  }, [inVoice, player.currentTime, send])

  useEffect(() => {
    if (!inVoice || !playing) return
    const timer = window.setInterval(send, HEARTBEAT_MS)
    return () => window.clearInterval(timer)
  }, [inVoice, playing, send])

  // This PC stays quiet while the bot plays, unless the user wants both.
  const { setOutputMuted } = player
  useEffect(() => {
    setOutputMuted(inVoice && muteLocal)
  }, [inVoice, muteLocal, setOutputMuted])

  /** How loud the bot plays in Discord, 0–1. */
  const setVolume = useCallback((value: number) => {
    const safe = Math.min(1, Math.max(0, Math.round(value * 100) / 100))
    setVolumeState(safe)
    if (safe > 0) lastAudibleVolume.current = safe
    // Sliders fire constantly while dragged; send once they pause.
    if (volumeSave.current !== null) window.clearTimeout(volumeSave.current)
    volumeSave.current = window.setTimeout(() => {
      volumeSave.current = null
      void api.discordSetVolume(safe)
    }, 60)
  }, [])

  const toggleBotMute = useCallback(() => {
    setVolume(volume > 0 ? 0 : lastAudibleVolume.current)
  }, [setVolume, volume])

  const setMuteLocal = useCallback((value: boolean) => {
    setMuteLocalState(value)
    void api.setSetting('discord_mute_local', String(value))
  }, [])

  /** Runs a bot action and shows its result, reporting failures as notices. */
  const run = useCallback(
    async (action: () => Promise<DiscordStatus | void>) => {
      try {
        const next = await action()
        if (next) setStatus(next)
        return true
      } catch (caught) {
        noticeRef.current(errorMessage(caught))
        void refresh()
        return false
      }
    },
    [refresh],
  )

  return {
    status,
    refresh,
    run,
    muteLocal,
    setMuteLocal,
    volume,
    setVolume,
    toggleBotMute,
  }
}

export type DiscordController = ReturnType<typeof useDiscord>
