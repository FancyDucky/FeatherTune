import { useCallback, useEffect, useRef, useState } from 'react'
import { convertFileSrc } from '@tauri-apps/api/core'
import { api, errorMessage } from '../../api'
import type { Song, StreamInfo } from '../../types'
import {
  AudioEngine,
  EQ_BANDS,
  EQ_LIMIT_DB,
  EQ_PRESETS,
  createAudioElement,
  playableUrl,
} from './audioEngine'

export type PlaybackStatus = 'idle' | 'loading' | 'playing' | 'paused'
export type RepeatMode = 'off' | 'all' | 'one'

const STREAM_TTL_MS = 25 * 60 * 1000
/** YouTube's own player is a stand-in; look for a real stream again sooner. */
const EMBED_TTL_MS = 10 * 60 * 1000
const PRELOAD_REMAINING_SECONDS = 28
/** Unplayable songs in a row to pass over before stopping to say so. */
const MAX_FAILURES_IN_A_ROW = 3
/** Finding and opening a song may take this long. */
const LOADING_MS = 60_000
/** A stream standing still this long gets a fresh start from the same spot. */
const STALLED_MS = 12_000
/** Playing this long since the last hiccup earns a song all its retries back. */
const STEADY_MS = 60_000
// A manual skip this close to the end counts as a finished listen, not a skip.
const COMPLETED_FRACTION = 0.9
// With crossfade off, the next song still starts a moment before the current
// one ends, so there is no gap between them.
const GAPLESS_OVERLAP_SECONDS = 0.12
export const MAX_CROSSFADE_SECONDS = 12
// Autoplay adds up to this many similar songs when the queue runs out.
const RADIO_BATCH = 8

function shuffled<T>(items: T[]) {
  const copy = [...items]
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1))
    ;[copy[index], copy[swap]] = [copy[swap], copy[index]]
  }
  return copy
}

/** Puts `first` at the front and shuffles everything else behind it. */
function shuffleAround(first: Song, items: Song[]) {
  return [first, ...shuffled(items.filter((item) => item.id !== first.id))]
}

function isAbortError(error: unknown) {
  return error instanceof DOMException && error.name === 'AbortError'
}

function mediaErrorMessage(audio: HTMLAudioElement) {
  switch (audio.error?.code) {
    case MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED:
      // Chromium reports a refused (403) or expired stream URL this way too.
      return 'The audio stream was refused or has expired. Press play to try again; if it keeps happening, use Settings → Playback tool → Check for update.'
    case MediaError.MEDIA_ERR_NETWORK:
      return 'The audio stream could not be loaded.'
    default:
      return audio.error?.message || 'This audio stream stopped working. Try playing the song again.'
  }
}

function waitForCanPlay(audio: HTMLAudioElement, token: { current: number }, requestId: number) {
  if (audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
    return Promise.resolve()
  }
  return new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      cleanup()
      resolve()
    }, 8000)
    const onReady = () => {
      cleanup()
      resolve()
    }
    const onError = () => {
      cleanup()
      reject(new Error(mediaErrorMessage(audio)))
    }
    const cleanup = () => {
      window.clearTimeout(timeout)
      audio.removeEventListener('canplay', onReady)
      audio.removeEventListener('loadeddata', onReady)
      audio.removeEventListener('error', onError)
    }
    audio.addEventListener('canplay', onReady, { once: true })
    audio.addEventListener('loadeddata', onReady, { once: true })
    audio.addEventListener('error', onError, { once: true })
    if (token.current !== requestId) {
      cleanup()
      resolve()
    }
  })
}

function parseEqualizer(value: string | null) {
  try {
    const parsed: unknown = JSON.parse(value ?? '')
    if (Array.isArray(parsed) && parsed.length === EQ_BANDS.length) {
      return parsed.map((gain) =>
        Math.min(EQ_LIMIT_DB, Math.max(-EQ_LIMIT_DB, Number(gain) || 0)),
      )
    }
  } catch {
    // Fall through to flat.
  }
  return null
}

export function useAudioPlayer() {
  const [engine] = useState(() => new AudioEngine())
  const [elements] = useState(() => [createAudioElement(), createAudioElement()] as const)
  const playingRef = useRef<HTMLAudioElement>(elements[0])
  const preloadRef = useRef<HTMLAudioElement>(elements[1])
  const [queue, setQueue] = useState<Song[]>([])
  const [currentIndex, setCurrentIndex] = useState(0)
  const [status, setStatus] = useState<PlaybackStatus>('idle')
  const [volume, setVolumeState] = useState(0.75)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [repeatMode, setRepeatModeState] = useState<RepeatMode>('off')
  const [shuffle, setShuffleState] = useState(false)
  const [autoplay, setAutoplayState] = useState(true)
  const [crossfade, setCrossfadeState] = useState(0)
  const [leveling, setLevelingState] = useState(true)
  const [equalizer, setEqualizerState] = useState<number[]>(EQ_PRESETS.Flat)
  const [radioIds, setRadioIds] = useState<ReadonlySet<string>>(new Set())
  const [radioLoading, setRadioLoading] = useState(false)
  const repeatRef = useRef<RepeatMode>('off')
  const crossfadeRef = useRef(0)
  const unshuffledOrder = useRef<Song[] | null>(null)
  const lastAudibleVolume = useRef(0.75)
  const timeRef = useRef(0)
  const durationRef = useRef(0)
  const statusRef = useRef<PlaybackStatus>('idle')
  // True while resolveAndPlay is choosing a source; it reports its own errors.
  const resolving = useRef(false)
  const resolvingSince = useRef(0)
  const queueRef = useRef(queue)
  const indexRef = useRef(currentIndex)
  const requestId = useRef(0)
  // How many times each song's stream has been re-fetched after failing
  // mid-song. YouTube sometimes hands out URLs that stop after the first
  // megabyte; a fresh URL almost always works.
  const recoveries = useRef(new Map<string, number>())
  const lastRecovery = useRef(0)
  /** Songs in a row that couldn't be played, and what to say about them. */
  const failures = useRef(0)
  const skippedNotice = useRef<string | null>(null)
  /** The song that stopped because this PC was offline. */
  const waitingForNetwork = useRef<{ song: Song; position: number } | null>(null)
  const failedRef = useRef<(song: Song, message: string) => void>(() => undefined)
  /** The next song that couldn't be fetched ahead of time. */
  const preloadFailed = useRef<string | null>(null)
  const hydrated = useRef(false)
  const shouldAutoPlay = useRef(false)
  const youtubeFrame = useRef<HTMLIFrameElement | null>(null)
  const playbackMode = useRef<'direct' | 'youtube'>('direct')
  const youtubeTimeout = useRef<number | null>(null)
  const volumeRef = useRef(volume)
  /** Silences this PC (e.g. while a Discord bot plays the music instead). */
  const outputMuted = useRef(false)
  const streamCache = useRef(new Map<string, { info: StreamInfo; at: number }>())
  const preloadingId = useRef<string | null>(null)
  const lastTimeUpdate = useRef(0)
  const transitionTimer = useRef<number | null>(null)
  const equalizerSave = useRef<number | null>(null)
  // Autoplay: the song it last fetched for, songs it ever added, and the
  // request still running (so the end of the queue can wait for it).
  const radioFor = useRef<string | null>(null)
  /** Following someone else's room: their queue decides what comes next. */
  const following = useRef(false)
  const radioSeen = useRef(new Set<string>())
  const radioPending = useRef<Promise<number> | null>(null)
  const moveToRef = useRef<(index: number, countSkip: boolean) => void>(() => undefined)

  const current = queue[currentIndex] ?? null
  queueRef.current = queue
  indexRef.current = currentIndex
  volumeRef.current = volume
  repeatRef.current = repeatMode
  crossfadeRef.current = crossfade
  timeRef.current = currentTime
  durationRef.current = duration
  statusRef.current = status

  useEffect(() => {
    engine.attach(elements[0])
    engine.attach(elements[1])
  }, [engine, elements])

  const applyVolume = useCallback(() => {
    engine.setVolume(outputMuted.current ? 0 : volumeRef.current, [
      playingRef.current,
      preloadRef.current,
    ])
  }, [engine])

  const cancelTransition = useCallback(() => {
    if (transitionTimer.current !== null) {
      window.clearTimeout(transitionTimer.current)
      transitionTimer.current = null
    }
  }, [])

  const replaceQueue = useCallback((items: Song[], index: number) => {
    // Keep refs in step so several queue edits in one tick see each other.
    queueRef.current = items
    indexRef.current = index
    setQueue(items)
    setCurrentIndex(index)
  }, [])

  /** Index that follows `from`, wrapping when repeat-all is on; -1 when the queue ends. */
  const followingIndex = useCallback((from: number) => {
    const length = queueRef.current.length
    if (from + 1 < length) return from + 1
    return repeatRef.current === 'all' && length > 0 ? 0 : -1
  }, [])

  const youtubeCommand = useCallback((func: string, args: unknown[] = []) => {
    youtubeFrame.current?.contentWindow?.postMessage(
      JSON.stringify({ event: 'command', func, args }),
      '*',
    )
  }, [])

  const cacheStream = useCallback((songId: string, info: StreamInfo) => {
    streamCache.current.set(songId, { info, at: Date.now() })
  }, [])

  const getCachedStream = useCallback((songId: string) => {
    const cached = streamCache.current.get(songId)
    const lifetime = cached?.info.playbackMode === 'youtube' ? EMBED_TTL_MS : STREAM_TTL_MS
    if (!cached || Date.now() - cached.at > lifetime) {
      streamCache.current.delete(songId)
      return null
    }
    return cached.info
  }, [])

  const resolveStream = useCallback(
    async (song: Song) => {
      const cached = getCachedStream(song.id)
      if (cached) return cached
      const info = await api.resolveStream(song)
      cacheStream(song.id, info)
      return info
    },
    [cacheStream, getCachedStream],
  )

  /** True when the spare element holds `song` and can start it at once. */
  const isPreloaded = useCallback(
    (song: Song | undefined) => {
      if (!song) return false
      const preload = preloadRef.current
      return (
        preload.dataset.songId === song.id &&
        preload.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA &&
        preload.error === null &&
        (Boolean(song.localPath) || getCachedStream(song.id)?.playbackMode === 'direct')
      )
    },
    [getCachedStream],
  )

  const attachSource = useCallback(async (audio: HTMLAudioElement, url: string, token: number) => {
    if (audio.src === url && audio.error === null && audio.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
      return
    }
    audio.pause()
    audio.src = url
    audio.preload = 'auto'
    audio.load()
    await waitForCanPlay(audio, requestId, token)
  }, [])

  const playDirect = useCallback(
    async (url: string, token: number, songId: string, startAt = 0) => {
      playbackMode.current = 'direct'
      cancelTransition()
      youtubeCommand('stopVideo')
      if (youtubeTimeout.current !== null) {
        window.clearTimeout(youtubeTimeout.current)
        youtubeTimeout.current = null
      }
      const audio = playingRef.current
      try {
        await attachSource(audio, playableUrl(url), token)
        if (token !== requestId.current) return
        audio.dataset.songId = songId
        if (startAt > 0) audio.currentTime = startAt
        engine.prepare(audio, songId)
        applyVolume()
        await engine.resume()
        await audio.play()
        setStatus('playing')
      } catch (caught) {
        if (token !== requestId.current || isAbortError(caught)) return
        streamCache.current.delete(queueRef.current[indexRef.current]?.id ?? '')
        throw caught
      }
    },
    [applyVolume, attachSource, cancelTransition, engine, youtubeCommand],
  )

  const playEmbedded = useCallback((song: Song, embedUrl: string) => {
    playbackMode.current = 'youtube'
    cancelTransition()
    playingRef.current.pause()
    playingRef.current.removeAttribute('src')
    const frame = youtubeFrame.current
    if (!frame) throw new Error('The YouTube fallback player is unavailable.')
    frame.src = `${embedUrl}?autoplay=1&enablejsapi=1&controls=0&playsinline=1`
    if (youtubeTimeout.current !== null) {
      window.clearTimeout(youtubeTimeout.current)
    }
    youtubeTimeout.current = window.setTimeout(() => {
      youtubeTimeout.current = null
      failedRef.current(
        song,
        `"${song.title}" could not be played. YouTube blocked the audio stream and the embedded player could not start it either. Try Settings → Playback tool → Check for update.`,
      )
    }, 15000)
  }, [cancelTransition])

  const resolveAndPlay = useCallback(
    /** Plays `song`; `startAt` resumes it at that position after a failure. */
    async (song: Song, startAt = 0) => {
      if (startAt === 0) recoveries.current.clear()
      const token = ++requestId.current
      resolving.current = true
      cancelTransition()
      waitingForNetwork.current = null
      preloadFailed.current = null
      resolvingSince.current = performance.now()
      // Keep saying why the song before this one was passed over.
      setError(skippedNotice.current)
      skippedNotice.current = null
      setStatus('loading')
      const isYouTubeSong = /^[\w-]{11}$/.test(song.id) && Boolean(song.webpageUrl)
      try {
        if (song.localPath) {
          try {
            await playDirect(convertFileSrc(song.localPath), token, song.id, startAt)
            return
          } catch (caught) {
            // The MP3 was moved or deleted; stream it instead when we can.
            if (token !== requestId.current || isAbortError(caught) || !isYouTubeSong) throw caught
          }
        }
        let stream = await resolveStream(song)
        if (token !== requestId.current) return
        setQueue((items) =>
          items.map((item) => (item.id === song.id ? { ...stream.song, localPath: item.localPath } : item)),
        )
        if (stream.playbackMode === 'youtube') {
          playEmbedded(song, stream.streamUrl)
          return
        }
        try {
          await playDirect(stream.streamUrl, token, song.id, startAt)
        } catch (firstFailure) {
          if (token !== requestId.current || isAbortError(firstFailure)) return
          // Stream URLs expire, so try one fresh URL before giving up on it.
          streamCache.current.delete(song.id)
          stream = await resolveStream(song)
          if (token !== requestId.current) return
          try {
            if (stream.playbackMode === 'youtube') throw firstFailure
            await playDirect(stream.streamUrl, token, song.id, startAt)
          } catch (secondFailure) {
            if (token !== requestId.current || isAbortError(secondFailure)) return
            if (!isYouTubeSong) throw secondFailure
            // YouTube refused the direct audio stream (usually an outdated
            // yt-dlp). Its official embedded player still works, so use it
            // and remember that choice for this song.
            const embedUrl = `https://www.youtube.com/embed/${song.id}`
            cacheStream(song.id, { ...stream, playbackMode: 'youtube', streamUrl: embedUrl })
            playEmbedded(song, embedUrl)
          }
        }
      } catch (caught) {
        if (token !== requestId.current || isAbortError(caught)) return
        if (!navigator.onLine) waitingForNetwork.current = { song, position: startAt }
        failedRef.current(song, errorMessage(caught))
      } finally {
        if (token === requestId.current) resolving.current = false
      }
    },
    [cacheStream, cancelTransition, playDirect, playEmbedded, resolveStream],
  )

  const moveTo = useCallback((nextIndex: number, countSkip: boolean) => {
    cancelTransition()
    const active = queueRef.current[indexRef.current]
    if (active && countSkip) {
      const audio = playingRef.current
      const position =
        playbackMode.current === 'youtube' ? timeRef.current : audio.currentTime
      const length =
        playbackMode.current === 'youtube'
          ? durationRef.current
          : Number.isFinite(audio.duration)
            ? audio.duration
            : 0
      const nearlyDone = length > 0 && position / length >= COMPLETED_FRACTION
      void api.recordListen(active, nearlyDone, !nearlyDone)
    }
    if (nextIndex < 0 || nextIndex >= queueRef.current.length) {
      playingRef.current.pause()
      youtubeCommand('stopVideo')
      playingRef.current.removeAttribute('src')
      setCurrentTime(0)
      // Autoplay may still be finding songs to continue with.
      const pending = radioPending.current
      if (pending) {
        setStatus('loading')
        void pending.then((added) => {
          if (added > 0 && indexRef.current + 1 < queueRef.current.length) {
            moveToRef.current(indexRef.current + 1, false)
          } else {
            setStatus('idle')
          }
        })
        return
      }
      setStatus('idle')
      return
    }
    const nextSong = queueRef.current[nextIndex]
    const sameSong = nextIndex === indexRef.current
    if (!sameSong && nextSong && isPreloaded(nextSong)) {
      const previous = playingRef.current
      const preload = preloadRef.current
      previous.pause()
      previous.removeAttribute('src')
      previous.load()
      delete previous.dataset.songId
      playingRef.current = preload
      preloadRef.current = previous
      indexRef.current = nextIndex
      setCurrentIndex(nextIndex)
      playbackMode.current = 'direct'
      skippedNotice.current = null
      youtubeCommand('stopVideo')
      engine.prepare(preload, nextSong.id)
      applyVolume()
      void engine
        .resume()
        .then(() => preload.play())
        .then(() => setStatus('playing'))
        .catch((caught) => {
          if (isAbortError(caught)) return
          shouldAutoPlay.current = false
          void resolveAndPlay(nextSong)
        })
      preloadingId.current = null
      return
    }
    setCurrentIndex(nextIndex)
    if (sameSong) {
      // Same song again (repeat-all on a one-song queue): the effect below
      // won't fire because `current` doesn't change, so start it directly.
      if (nextSong) void resolveAndPlay(nextSong)
      return
    }
    shouldAutoPlay.current = true
  }, [applyVolume, cancelTransition, engine, isPreloaded, resolveAndPlay, youtubeCommand])
  moveToRef.current = moveTo

  /** A song can't be played: go on with the next, so the music doesn't stop. */
  failedRef.current = (song, message) => {
    failures.current += 1
    const next = followingIndex(indexRef.current)
    if (
      !navigator.onLine ||
      following.current ||
      next < 0 ||
      next === indexRef.current ||
      failures.current > MAX_FAILURES_IN_A_ROW
    ) {
      failures.current = 0
      setStatus('paused')
      setError(
        navigator.onLine ? message : "You're offline. The music carries on when the connection is back.",
      )
      return
    }
    skippedNotice.current = message.includes(song.title)
      ? `Skipped a song. ${message}`
      : `Skipped "${song.title}": ${message}`
    setError(skippedNotice.current)
    moveTo(next, false)
  }

  /** Starts the preloaded next song while the current one fades out. */
  const startTransition = useCallback(() => {
    transitionTimer.current = null
    const outgoing = playingRef.current
    if (playbackMode.current !== 'direct' || repeatRef.current === 'one' || outgoing.paused) return
    const nextIndex = followingIndex(indexRef.current)
    const nextSong = queueRef.current[nextIndex]
    if (!nextSong || nextIndex === indexRef.current || !isPreloaded(nextSong)) return
    const active = queueRef.current[indexRef.current]
    if (active) void api.recordListen(active, true, false)
    const seconds = engine.active
      ? Math.max(crossfadeRef.current, GAPLESS_OVERLAP_SECONDS)
      : 0
    const incoming = preloadRef.current
    const outgoingId = outgoing.dataset.songId
    playingRef.current = incoming
    preloadRef.current = outgoing
    preloadingId.current = null
    indexRef.current = nextIndex
    setCurrentIndex(nextIndex)
    setCurrentTime(0)
    engine.prepare(incoming, nextSong.id, seconds > 0 ? 0 : 1)
    applyVolume()
    void incoming
      .play()
      .then(() => setStatus('playing'))
      .catch((caught) => {
        if (isAbortError(caught)) return
        void resolveAndPlay(nextSong)
      })
    void engine.fade(incoming, 1, seconds)
    void engine.fade(outgoing, 0, seconds).then(() => {
      // By now the element may already be preloading the song after next.
      if (outgoing === playingRef.current || outgoing.dataset.songId !== outgoingId) return
      outgoing.pause()
      outgoing.removeAttribute('src')
      outgoing.load()
      delete outgoing.dataset.songId
    })
  }, [applyVolume, engine, followingIndex, isPreloaded, resolveAndPlay])

  /** Gets a fresh stream and carries on from the same spot; false after too many tries. */
  const recoverRef = useRef<(song: Song, audio: HTMLAudioElement) => boolean>(() => false)
  recoverRef.current = (song, audio) => {
    const position = audio.currentTime || timeRef.current
    if (!navigator.onLine) {
      waitingForNetwork.current = { song, position }
      audio.pause()
      setStatus('paused')
      setError("You're offline. The music carries on when the connection is back.")
      return true
    }
    if (performance.now() - lastRecovery.current > STEADY_MS) recoveries.current.delete(song.id)
    const tries = recoveries.current.get(song.id) ?? 0
    if (tries >= 2) return false
    recoveries.current.set(song.id, tries + 1)
    lastRecovery.current = performance.now()
    streamCache.current.delete(song.id)
    // Otherwise the same dead stream would count as already loaded.
    audio.removeAttribute('src')
    // Never exactly 0: that means a fresh play, with all its retries back.
    void resolveAndPlay(song, Math.max(position, 0.01))
    return true
  }

  // Streams can stop without an error, for example after the PC slept.
  useEffect(() => {
    let last = { time: -1, at: performance.now() }
    const timer = window.setInterval(() => {
      const audio = playingRef.current
      const now = performance.now()
      // Timers stop during sleep; give the stream a moment afterwards.
      const slept = now - last.at > STALLED_MS * 3
      const stuck = queueRef.current[indexRef.current]
      if (resolving.current && stuck && !following.current && !slept && now - resolvingSince.current > LOADING_MS) {
        requestId.current += 1
        resolving.current = false
        failedRef.current(stuck, `"${stuck.title}" took too long to load.`)
        return
      }
      const waiting =
        statusRef.current === 'playing' &&
        playbackMode.current === 'direct' &&
        !resolving.current &&
        !audio.paused &&
        !audio.ended
      if (!waiting || slept || audio.currentTime !== last.time) {
        last = { time: audio.currentTime, at: now }
        return
      }
      if (now - last.at < STALLED_MS) return
      last.at = now
      const song = queueRef.current[indexRef.current]
      if (song && !song.localPath && !recoverRef.current(song, audio)) {
        audio.pause()
        failedRef.current(song, `"${song.title}" keeps stopping.`)
      }
    }, 2000)
    const onOnline = () => {
      const waiting = waitingForNetwork.current
      if (!waiting || statusRef.current === 'playing') return
      waitingForNetwork.current = null
      if (queueRef.current[indexRef.current]?.id !== waiting.song.id) return
      streamCache.current.delete(waiting.song.id)
      void resolveAndPlay(waiting.song, waiting.position)
    }
    window.addEventListener('online', onOnline)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('online', onOnline)
    }
  }, [resolveAndPlay])

  const handleTrackEnded = useCallback(() => {
    const active = queueRef.current[indexRef.current]
    if (active) void api.recordListen(active, true, false)
    if (repeatRef.current === 'one' && active) {
      if (playbackMode.current === 'youtube') {
        youtubeCommand('seekTo', [0, true])
        youtubeCommand('playVideo')
      } else {
        const audio = playingRef.current
        audio.currentTime = 0
        void audio.play().catch(() => resolveAndPlay(active))
      }
      return
    }
    moveTo(followingIndex(indexRef.current), false)
  }, [followingIndex, moveTo, resolveAndPlay, youtubeCommand])

  const preloadNext = useCallback(async () => {
    if (repeatRef.current === 'one') return
    const nextSong = queueRef.current[followingIndex(indexRef.current)]
    if (!nextSong || nextSong.id === preloadingId.current) return
    // Asking again every moment only makes YouTube refuse more.
    if (preloadFailed.current === nextSong.id) return
    const preload = preloadRef.current
    if (
      preload.dataset.songId === nextSong.id &&
      preload.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA &&
      preload.error === null
    ) {
      return
    }
    // Still fading out the previous song; try again on the next tick.
    if (!preload.paused) return
    preloadingId.current = nextSong.id
    try {
      if (nextSong.localPath) {
        preload.dataset.songId = nextSong.id
        preload.preload = 'auto'
        preload.src = convertFileSrc(nextSong.localPath)
        preload.load()
        return
      }
      const stream = await resolveStream(nextSong)
      if (preloadingId.current !== nextSong.id) return
      if (stream.playbackMode !== 'direct') {
        delete preload.dataset.songId
        return
      }
      preload.dataset.songId = nextSong.id
      preload.preload = 'auto'
      preload.src = playableUrl(stream.streamUrl)
      preload.load()
    } catch {
      preloadFailed.current = nextSong.id
      if (preloadingId.current === nextSong.id) preloadingId.current = null
    }
  }, [followingIndex, resolveStream])

  useEffect(() => {
    const frame = document.createElement('iframe')
    frame.className = 'youtube-fallback-frame'
    frame.allow = 'autoplay; encrypted-media'
    frame.title = 'YouTube audio fallback'
    frame.tabIndex = -1
    youtubeFrame.current = frame
    document.body.appendChild(frame)
    const handleLoad = () => {
      frame.contentWindow?.postMessage(
        JSON.stringify({ event: 'listening', id: 'feathertune-player' }),
        '*',
      )
      youtubeCommand('addEventListener', ['onStateChange'])
      youtubeCommand('addEventListener', ['onError'])
      youtubeCommand('setVolume', [outputMuted.current ? 0 : volumeRef.current * 100])
      youtubeCommand('playVideo')
    }
    frame.addEventListener('load', handleLoad)

    const handleMessage = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow) return
      let message: {
        event?: string
        info?: number | { currentTime?: number; duration?: number; playerState?: number }
      }
      try {
        message =
          typeof event.data === 'string' ? JSON.parse(event.data) : event.data
      } catch {
        return
      }
      if (message.event === 'onReady') {
        youtubeCommand('setVolume', [outputMuted.current ? 0 : volumeRef.current * 100])
        youtubeCommand('playVideo')
        return
      }
      if (playbackMode.current !== 'youtube') return
      if (message.event === 'onError') {
        // Removed, private, or not allowed outside youtube.com.
        const song = queueRef.current[indexRef.current]
        if (youtubeTimeout.current !== null) window.clearTimeout(youtubeTimeout.current)
        youtubeTimeout.current = null
        if (song) failedRef.current(song, `"${song.title}" can only be played on YouTube's own site.`)
        return
      }
      const info = message.info
      const playerState =
        typeof info === 'number'
          ? info
          : info && typeof info === 'object'
            ? info.playerState
            : undefined
      if (info && typeof info === 'object') {
        if (typeof info.currentTime === 'number') setCurrentTime(info.currentTime)
        if (typeof info.duration === 'number') setDuration(info.duration)
      }
      if (playerState === 1) {
        if (youtubeTimeout.current !== null) {
          window.clearTimeout(youtubeTimeout.current)
          youtubeTimeout.current = null
        }
        setStatus('playing')
      } else if (playerState === 2) {
        setStatus('paused')
      } else if (playerState === 0) {
        handleTrackEnded()
      }
    }

    window.addEventListener('message', handleMessage)
    return () => {
      if (youtubeTimeout.current !== null) {
        window.clearTimeout(youtubeTimeout.current)
      }
      window.removeEventListener('message', handleMessage)
      frame.removeEventListener('load', handleLoad)
      frame.remove()
      youtubeFrame.current = null
    }
  }, [handleTrackEnded, youtubeCommand])

  useEffect(() => {
    const onTime = (event: Event) => {
      const audio = event.target as HTMLAudioElement
      if (audio !== playingRef.current) return
      const now = performance.now()
      const length = Number.isFinite(audio.duration) ? audio.duration : 0
      const remaining = length - (audio.currentTime || 0)
      if (now - lastTimeUpdate.current < 200 && remaining > 1) return
      lastTimeUpdate.current = now
      setCurrentTime(audio.currentTime || 0)
      setDuration(length)
      if (length <= 0 || remaining <= 0) return
      if (remaining <= Math.max(PRELOAD_REMAINING_SECONDS, crossfadeRef.current + 20)) {
        void preloadNext()
      }
      // Line up the crossfade (or the gapless hand-over) with the song's end.
      const lead = engine.active
        ? Math.max(crossfadeRef.current, GAPLESS_OVERLAP_SECONDS)
        : GAPLESS_OVERLAP_SECONDS
      if (
        transitionTimer.current === null &&
        playbackMode.current === 'direct' &&
        repeatRef.current !== 'one' &&
        !audio.paused &&
        remaining <= lead + 1.5 &&
        length > lead * 2 &&
        isPreloaded(queueRef.current[followingIndex(indexRef.current)])
      ) {
        transitionTimer.current = window.setTimeout(
          startTransition,
          Math.max(0, (remaining - lead) * 1000),
        )
      }
    }
    const onPlay = (event: Event) => {
      if (event.target !== playingRef.current) return
      failures.current = 0
      setStatus('playing')
    }
    const onPause = (event: Event) => {
      if (event.target !== playingRef.current) return
      setStatus((value) => (value === 'loading' ? value : 'paused'))
    }
    const onEnded = (event: Event) => {
      if (event.target !== playingRef.current) return
      handleTrackEnded()
    }
    const onError = (event: Event) => {
      const audio = event.target as HTMLAudioElement
      if (audio !== playingRef.current) {
        // The preloaded song failed: forget it, so it is fetched again.
        const failedId = audio.dataset.songId
        if (!failedId || !audio.getAttribute('src')) return
        streamCache.current.delete(failedId)
        delete audio.dataset.songId
        audio.removeAttribute('src')
        audio.load()
        if (preloadingId.current === failedId) preloadingId.current = null
        return
      }
      if (!audio.getAttribute('src') || resolving.current) return
      const song = queueRef.current[indexRef.current]
      if (song && playbackMode.current === 'direct' && recoverRef.current(song, audio)) return
      if (song) failedRef.current(song, mediaErrorMessage(audio))
      else {
        setStatus('paused')
        setError(mediaErrorMessage(audio))
      }
    }
    const bind = (audio: HTMLAudioElement) => {
      audio.addEventListener('timeupdate', onTime)
      audio.addEventListener('durationchange', onTime)
      audio.addEventListener('play', onPlay)
      audio.addEventListener('pause', onPause)
      audio.addEventListener('ended', onEnded)
      audio.addEventListener('error', onError)
    }
    const unbind = (audio: HTMLAudioElement) => {
      audio.removeEventListener('timeupdate', onTime)
      audio.removeEventListener('durationchange', onTime)
      audio.removeEventListener('play', onPlay)
      audio.removeEventListener('pause', onPause)
      audio.removeEventListener('ended', onEnded)
      audio.removeEventListener('error', onError)
    }
    bind(elements[0])
    bind(elements[1])
    return () => {
      unbind(elements[0])
      unbind(elements[1])
    }
  }, [elements, engine, followingIndex, handleTrackEnded, isPreloaded, preloadNext, resolveAndPlay, startTransition])

  // Stop audio when the app unmounts (also covers React's dev double-mount).
  useEffect(
    () => () => {
      elements[0].pause()
      elements[1].pause()
    },
    [elements],
  )

  useEffect(() => {
    void Promise.all([
      api.loadQueue(),
      api.getSetting('volume'),
      api.getSetting('repeat_mode'),
      api.getSetting('shuffle'),
      api.getSetting('autoplay'),
      api.getSetting('crossfade'),
      api.getSetting('volume_leveling'),
      api.getSetting('equalizer'),
    ])
      .then(
        ([
          savedQueue,
          savedVolume,
          savedRepeat,
          savedShuffle,
          savedAutoplay,
          savedCrossfade,
          savedLeveling,
          savedEqualizer,
        ]) => {
          if (savedRepeat === 'all' || savedRepeat === 'one') {
            repeatRef.current = savedRepeat
            setRepeatModeState(savedRepeat)
          }
          if (savedShuffle === 'true') setShuffleState(true)
          if (savedAutoplay === 'false') setAutoplayState(false)
          const fade = Number(savedCrossfade)
          if (savedCrossfade !== null && Number.isFinite(fade)) {
            const seconds = Math.min(MAX_CROSSFADE_SECONDS, Math.max(0, fade))
            crossfadeRef.current = seconds
            setCrossfadeState(seconds)
          }
          const levelingOn = savedLeveling !== 'false'
          setLevelingState(levelingOn)
          engine.setLeveling(levelingOn)
          const gains = parseEqualizer(savedEqualizer)
          if (gains) {
            setEqualizerState(gains)
            engine.setEqualizer(gains)
          }
          setQueue(savedQueue.items)
          setCurrentIndex(
            Math.min(savedQueue.currentIndex, Math.max(savedQueue.items.length - 1, 0)),
          )
          const parsed = Number(savedVolume)
          if (savedVolume !== null && Number.isFinite(parsed)) {
            const safeVolume = Math.min(1, Math.max(0, parsed))
            volumeRef.current = safeVolume
            setVolumeState(safeVolume)
            if (safeVolume > 0) lastAudibleVolume.current = safeVolume
          }
          applyVolume()
        },
      )
      .catch((caught) => setError(errorMessage(caught)))
      .finally(() => {
        hydrated.current = true
      })
  }, [applyVolume, engine])

  useEffect(() => {
    // A room's queue isn't yours: keep your own saved while listening.
    if (!hydrated.current || following.current) return
    void api.saveQueue({ items: queue, currentIndex }).catch((caught) =>
      setError(errorMessage(caught)),
    )
  }, [queue, currentIndex])

  useEffect(() => {
    if (current && shouldAutoPlay.current) {
      shouldAutoPlay.current = false
      void resolveAndPlay(current)
    }
  }, [current, resolveAndPlay])

  // Autoplay: once the last song in the queue is playing, add similar songs
  // so the music keeps going.
  useEffect(() => {
    if (!autoplay || following.current || repeatMode !== 'off' || status !== 'playing') return
    const song = queue[currentIndex]
    if (!song || currentIndex < queue.length - 1 || radioFor.current === song.id) return
    radioFor.current = song.id
    setRadioLoading(true)
    const exclude = [...new Set([...queueRef.current.map((item) => item.id), ...radioSeen.current])]
    const request: Promise<number> = api
      .radio(song, exclude.slice(-400))
      .then((songs) => {
        const present = new Set(queueRef.current.map((item) => item.id))
        const fresh = songs.filter((item) => !present.has(item.id)).slice(0, RADIO_BATCH)
        if (fresh.length) {
          for (const item of fresh) radioSeen.current.add(item.id)
          replaceQueue([...queueRef.current, ...fresh], indexRef.current)
          setRadioIds((ids) => new Set([...ids, ...fresh.map((item) => item.id)]))
        }
        return fresh.length
      })
      .catch(() => 0)
      .finally(() => {
        if (radioPending.current === request) {
          radioPending.current = null
          setRadioLoading(false)
        }
      })
    radioPending.current = request
  }, [autoplay, currentIndex, queue, repeatMode, replaceQueue, status])

  const playFromList = useCallback(
    (song: Song, songs: Song[]) => {
      const list = songs.length ? songs : [song]
      shouldAutoPlay.current = false
      radioFor.current = null
      if (shuffle) {
        unshuffledOrder.current = list
        replaceQueue(shuffleAround(song, list), 0)
      } else {
        unshuffledOrder.current = null
        replaceQueue(
          list,
          Math.max(0, list.findIndex((item) => item.id === song.id)),
        )
      }
      void resolveAndPlay(song)
    },
    [replaceQueue, resolveAndPlay, shuffle],
  )

  /** Jump to a song that is already in the queue without reordering it. */
  const playQueueIndex = useCallback(
    (index: number) => {
      const song = queueRef.current[index]
      if (!song) return
      shouldAutoPlay.current = false
      indexRef.current = index
      setCurrentIndex(index)
      void resolveAndPlay(song)
    },
    [resolveAndPlay],
  )

  const toggle = useCallback(() => {
    if (!current) return
    if (playbackMode.current === 'youtube') {
      youtubeCommand(status === 'playing' ? 'pauseVideo' : 'playVideo')
      return
    }
    const audio = playingRef.current
    if (!audio.src || audio.error !== null) {
      // Nothing loaded, or the stream died (e.g. its URL expired): fetch anew.
      const died = audio.error !== null
      if (died) streamCache.current.delete(current.id)
      // Pick up where it broke off.
      void resolveAndPlay(current, died ? timeRef.current : 0)
    } else if (audio.paused) {
      void engine
        .resume()
        .then(() => audio.play())
        .catch((caught) => {
          const message = errorMessage(caught).toLowerCase()
          if (isAbortError(caught) || message.includes('no supported sources') || message.includes('no source')) {
            void resolveAndPlay(current)
            return
          }
          setError(errorMessage(caught))
        })
    } else {
      cancelTransition()
      audio.pause()
    }
  }, [cancelTransition, current, engine, resolveAndPlay, status, youtubeCommand])

  const stop = useCallback(() => {
    requestId.current += 1
    waitingForNetwork.current = null
    cancelTransition()
    playingRef.current.pause()
    // A song that is still fading out after a crossfade stops too.
    preloadRef.current.pause()
    youtubeCommand('stopVideo')
    playingRef.current.currentTime = 0
    setCurrentTime(0)
    setStatus('idle')
  }, [cancelTransition, youtubeCommand])

  const next = useCallback(
    () => moveTo(followingIndex(indexRef.current), true),
    [followingIndex, moveTo],
  )

  const previous = useCallback(() => {
    const audio = playingRef.current
    const activeTime =
      playbackMode.current === 'youtube' ? currentTime : audio.currentTime
    const atStart = indexRef.current === 0
    const wrap = atStart && repeatRef.current === 'all' && queueRef.current.length > 1
    // Restart the song when it has been playing a while, or when there is
    // nothing before it (previously this stopped playback entirely).
    if (activeTime > 5 || (atStart && !wrap)) {
      cancelTransition()
      if (playbackMode.current === 'youtube') {
        youtubeCommand('seekTo', [0, true])
      } else {
        audio.currentTime = 0
      }
      setCurrentTime(0)
      return
    }
    moveTo(wrap ? queueRef.current.length - 1 : indexRef.current - 1, false)
  }, [cancelTransition, currentTime, moveTo, youtubeCommand])

  const setVolume = useCallback(
    (nextVolume: number) => {
      const safeVolume = Math.min(1, Math.max(0, nextVolume))
      volumeRef.current = safeVolume
      applyVolume()
      youtubeCommand('setVolume', [outputMuted.current ? 0 : safeVolume * 100])
      setVolumeState(safeVolume)
      if (safeVolume > 0) lastAudibleVolume.current = safeVolume
      void api.setSetting('volume', String(safeVolume))
    },
    [applyVolume, youtubeCommand],
  )

  const toggleMute = useCallback(() => {
    setVolume(volumeRef.current > 0 ? 0 : lastAudibleVolume.current || 0.75)
  }, [setVolume])

  const setRepeatMode = useCallback((mode: RepeatMode) => {
    repeatRef.current = mode
    setRepeatModeState(mode)
    void api.setSetting('repeat_mode', mode)
  }, [])

  const cycleRepeat = useCallback(() => {
    const order: RepeatMode[] = ['off', 'all', 'one']
    setRepeatMode(order[(order.indexOf(repeatRef.current) + 1) % order.length])
  }, [setRepeatMode])

  const toggleShuffle = useCallback(() => {
    const items = queueRef.current
    const active = items[indexRef.current]
    if (!shuffle) {
      if (active && items.length > 1) {
        unshuffledOrder.current = items
        replaceQueue(shuffleAround(active, items), 0)
      }
    } else if (unshuffledOrder.current) {
      // Restore the original order, dropping removed songs and keeping any
      // songs that were added while shuffled at the end.
      const present = new Set(items.map((item) => item.id))
      const restored = unshuffledOrder.current.filter((item) => present.has(item.id))
      const restoredIds = new Set(restored.map((item) => item.id))
      const ordered = [...restored, ...items.filter((item) => !restoredIds.has(item.id))]
      const index = active ? ordered.findIndex((item) => item.id === active.id) : 0
      replaceQueue(ordered, Math.max(0, index))
      unshuffledOrder.current = null
    }
    setShuffleState(!shuffle)
    void api.setSetting('shuffle', String(!shuffle))
  }, [replaceQueue, shuffle])

  const setAutoplay = useCallback((enabled: boolean) => {
    setAutoplayState(enabled)
    if (enabled) radioFor.current = null
    void api.setSetting('autoplay', String(enabled))
  }, [])

  const setCrossfade = useCallback(
    (seconds: number) => {
      const safe = Math.min(MAX_CROSSFADE_SECONDS, Math.max(0, Math.round(seconds)))
      crossfadeRef.current = safe
      setCrossfadeState(safe)
      cancelTransition()
      void api.setSetting('crossfade', String(safe))
    },
    [cancelTransition],
  )

  const setLeveling = useCallback(
    (enabled: boolean) => {
      engine.setLeveling(enabled)
      setLevelingState(enabled)
      void api.setSetting('volume_leveling', String(enabled))
    },
    [engine],
  )

  const setEqualizer = useCallback(
    (gains: number[]) => {
      const safe = EQ_BANDS.map((_, index) =>
        Math.min(EQ_LIMIT_DB, Math.max(-EQ_LIMIT_DB, gains[index] ?? 0)),
      )
      engine.setEqualizer(safe)
      setEqualizerState(safe)
      // Sliders fire constantly while dragged; save once they settle.
      if (equalizerSave.current !== null) window.clearTimeout(equalizerSave.current)
      equalizerSave.current = window.setTimeout(() => {
        equalizerSave.current = null
        void api.setSetting('equalizer', JSON.stringify(safe))
      }, 400)
    },
    [engine],
  )

  const seek = useCallback(
    (nextTime: number) => {
      if (!Number.isFinite(nextTime)) return
      cancelTransition()
      const length = durationRef.current
      const target = Math.max(0, length > 0 ? Math.min(nextTime, length) : nextTime)
      if (playbackMode.current === 'youtube') {
        youtubeCommand('seekTo', [target, true])
      } else {
        playingRef.current.currentTime = target
      }
      setCurrentTime(target)
      if ('mediaSession' in navigator && length > 0) {
        try {
          navigator.mediaSession.setPositionState({
            duration: length,
            position: target,
            playbackRate: 1,
          })
        } catch {
          // Position updates are optional.
        }
      }
    },
    [cancelTransition, youtubeCommand],
  )

  /** Appends a song to the end of the queue. Returns false if it was already queued. */
  const addToQueue = useCallback(
    (song: Song) => {
      const items = queueRef.current
      if (items.some((item) => item.id === song.id)) return false
      replaceQueue([...items, song], items.length ? indexRef.current : 0)
      return true
    },
    [replaceQueue],
  )

  /** Moves (or inserts) a song so it plays right after the current one. */
  const playNext = useCallback(
    (song: Song) => {
      const items = queueRef.current
      let index = indexRef.current
      if (!items.length) {
        replaceQueue([song], 0)
        return
      }
      if (items[index]?.id === song.id) return
      const existing = items.findIndex((item) => item.id === song.id)
      const rest = existing === -1 ? [...items] : items.filter((_, i) => i !== existing)
      if (existing !== -1 && existing < index) index -= 1
      rest.splice(index + 1, 0, song)
      replaceQueue(rest, index)
    },
    [replaceQueue],
  )

  /** Moves the queue entry at `from` to position `to`; the playing song keeps playing. */
  const moveInQueue = useCallback(
    (from: number, to: number) => {
      const items = queueRef.current
      if (from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) return
      const reordered = [...items]
      const [moved] = reordered.splice(from, 1)
      reordered.splice(to, 0, moved)
      const active = items[indexRef.current]
      replaceQueue(reordered, Math.max(0, active ? reordered.indexOf(active) : 0))
    },
    [replaceQueue],
  )

  const removeFromQueue = useCallback(
    (index: number) => {
      const items = queueRef.current
      if (index < 0 || index >= items.length || index === indexRef.current) return
      replaceQueue(
        items.filter((_, i) => i !== index),
        index < indexRef.current ? indexRef.current - 1 : indexRef.current,
      )
    },
    [replaceQueue],
  )

  const setOutputMuted = useCallback(
    (muted: boolean) => {
      if (outputMuted.current === muted) return
      outputMuted.current = muted
      applyVolume()
      youtubeCommand('setVolume', [muted ? 0 : volumeRef.current * 100])
    },
    [applyVolume, youtubeCommand],
  )

  /**
   * Adds songs someone asked for (e.g. from Discord chat). When nothing is
   * playing the first one starts now; otherwise they wait their turn after
   * earlier requests, ahead of any autoplay picks.
   */
  const requestSongs = useCallback(
    (songs: Song[]) => {
      const active = queueRef.current[indexRef.current]
      const seen = new Set(active ? [active.id] : [])
      const fresh = songs.filter((song) => !seen.has(song.id) && seen.add(song.id))
      const stopped = statusRef.current !== 'playing' && statusRef.current !== 'loading'
      if (!fresh.length) {
        // They asked for the song that is already loaded: just play it.
        if (active && stopped && songs.some((song) => song.id === active.id)) void resolveAndPlay(active)
        return
      }
      const freshIds = new Set(fresh.map((song) => song.id))
      // A requested song that is already queued moves to its new place.
      const items = queueRef.current.filter((item) => item === active || !freshIds.has(item.id))
      const index = active ? items.indexOf(active) : -1
      // Paused or stopped counts as idle: the request starts right away.
      const idle = !active || stopped
      if (idle) {
        const at = index + 1
        replaceQueue([...items.slice(0, at), ...fresh, ...items.slice(at)], at)
        shouldAutoPlay.current = false
        void resolveAndPlay(fresh[0])
        return
      }
      let at = index + 1
      while (at < items.length && !radioIds.has(items[at].id)) at += 1
      replaceQueue([...items.slice(0, at), ...fresh, ...items.slice(at)], index)
    },
    [radioIds, replaceQueue, resolveAndPlay],
  )

  /** Drops every song after the current one; the current song keeps playing. */
  const clearUpcoming = useCallback(() => {
    const items = queueRef.current
    const index = indexRef.current
    if (index + 1 >= items.length) return
    replaceQueue(items.slice(0, index + 1), index)
  }, [replaceQueue])

  /** Replaces what comes after the current song, without interrupting it. */
  const setUpcoming = useCallback(
    (songs: Song[]) => {
      const active = queueRef.current[indexRef.current]
      if (!active) return
      const upcoming = songs.filter((song) => song.id !== active.id)
      const now = queueRef.current.slice(indexRef.current + 1)
      if (now.map((song) => song.id).join() === upcoming.map((song) => song.id).join()) return
      unshuffledOrder.current = null
      replaceQueue([active, ...upcoming], 0)
    },
    [replaceQueue],
  )

  const setFollowing = useCallback((value: boolean) => {
    following.current = value
  }, [])

  /** Puts back a queue saved earlier, without starting it. */
  const restoreQueue = useCallback(
    (items: Song[], index: number) => {
      unshuffledOrder.current = null
      radioFor.current = null
      replaceQueue(items, items.length ? Math.min(Math.max(0, index), items.length - 1) : 0)
    },
    [replaceQueue],
  )

  const clearQueue = useCallback(() => {
    stop()
    unshuffledOrder.current = null
    radioFor.current = null
    replaceQueue([], 0)
  }, [replaceQueue, stop])

  // Windows media keys, the volume flyout, and the lock screen all read the
  // Media Session, so wire it to the player.
  useEffect(() => {
    if (!('mediaSession' in navigator)) return
    navigator.mediaSession.metadata = current
      ? new MediaMetadata({
          title: current.title,
          artist: current.artist,
          artwork: current.thumbnail ? [{ src: current.thumbnail }] : [],
        })
      : null
  }, [current])

  useEffect(() => {
    if (!('mediaSession' in navigator)) return
    navigator.mediaSession.playbackState =
      status === 'playing' ? 'playing' : status === 'idle' ? 'none' : 'paused'
    if (duration > 0 && Number.isFinite(duration)) {
      try {
        navigator.mediaSession.setPositionState({
          duration,
          position: Math.min(timeRef.current, duration),
          playbackRate: 1,
        })
      } catch {
        // Some hosts reject position updates; the controls still work.
      }
    }
  }, [status, duration])

  useEffect(() => {
    if (!('mediaSession' in navigator)) return
    const session = navigator.mediaSession
    const handlers: [MediaSessionAction, MediaSessionActionHandler][] = [
      ['play', () => statusRef.current !== 'playing' && toggle()],
      ['pause', () => statusRef.current === 'playing' && toggle()],
      ['stop', () => stop()],
      ['nexttrack', () => next()],
      ['previoustrack', () => previous()],
      ['seekto', (details) => details.seekTime !== undefined && seek(details.seekTime)],
      ['seekbackward', (details) => seek(Math.max(0, timeRef.current - (details.seekOffset ?? 10)))],
      ['seekforward', (details) => seek(timeRef.current + (details.seekOffset ?? 10))],
    ]
    for (const [action, handler] of handlers) {
      try {
        session.setActionHandler(action, handler)
      } catch {
        // Action not supported by this WebView version.
      }
    }
    return () => {
      for (const [action] of handlers) {
        try {
          session.setActionHandler(action, null)
        } catch {
          // Ignore unsupported actions.
        }
      }
    }
  }, [next, previous, seek, stop, toggle])

  const updateSong = useCallback((updated: Song) => {
    setQueue((items) =>
      items.map((item) =>
        item.id === updated.id
          ? { ...updated, localPath: updated.localPath ?? item.localPath }
          : item,
      ),
    )
  }, [])

  return {
    queue,
    current,
    currentIndex,
    status,
    volume,
    currentTime,
    duration,
    error,
    setError,
    repeatMode,
    shuffle,
    autoplay,
    crossfade,
    leveling,
    equalizer,
    audioEngineAvailable: engine.available,
    radioIds,
    radioLoading,
    playFromList,
    playQueueIndex,
    toggle,
    stop,
    next,
    previous,
    setVolume,
    toggleMute,
    cycleRepeat,
    toggleShuffle,
    setAutoplay,
    setCrossfade,
    setLeveling,
    setEqualizer,
    seek,
    addToQueue,
    playNext,
    moveInQueue,
    removeFromQueue,
    clearQueue,
    clearUpcoming,
    updateSong,
    setOutputMuted,
    requestSongs,
    setUpcoming,
    setFollowing,
    restoreQueue,
  }
}
