import { convertFileSrc } from '@tauri-apps/api/core'

/** Centre frequencies of the 10-band equaliser, in Hz. */
export const EQ_BANDS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]
export const EQ_LIMIT_DB = 12

export const EQ_PRESETS: Record<string, number[]> = {
  Flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  'Bass boost': [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
  'Treble boost': [0, 0, 0, 0, 0, 1, 2, 4, 5, 6],
  Vocal: [-2, -2, -1, 1, 3, 4, 3, 1, 0, -1],
  Rock: [4, 3, 2, 0, -1, -1, 1, 3, 4, 4],
  Electronic: [5, 4, 1, 0, -2, 1, 0, 2, 4, 5],
  Acoustic: [3, 2, 1, 1, 2, 2, 3, 2, 2, 1],
  Loudness: [5, 3, 0, 0, -1, 0, 0, 1, 3, 4],
}

export function presetName(gains: number[]) {
  return (
    Object.entries(EQ_PRESETS).find(([, preset]) =>
      preset.every((value, index) => value === gains[index]),
    )?.[0] ?? 'Custom'
  )
}

export function formatBand(hz: number) {
  return hz >= 1000 ? `${hz / 1000}k` : String(hz)
}

/**
 * YouTube's media servers send no CORS headers, and the audio engine only
 * hears silence from such streams, so they are fetched through the app's own
 * `ftstream` relay instead.
 */
export function playableUrl(url: string) {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'https:' && parsed.hostname.endsWith('.googlevideo.com')) {
      return convertFileSrc(url, 'ftstream')
    }
  } catch {
    // Not an absolute URL (e.g. already converted); use it as it is.
  }
  return url
}

export function createAudioElement() {
  const audio = new Audio()
  // Required for the audio engine to read the samples (relay and local files
  // both send the matching CORS header).
  audio.crossOrigin = 'anonymous'
  audio.preload = 'auto'
  return audio
}

// Volume leveling aims every song at this average loudness (RMS, dBFS).
const TARGET_DB = -15
const MAX_BOOST_DB = 8
const MAX_CUT_DB = -10
// Quieter moments than this are ignored when measuring.
const SILENCE_DB = -55
const MEASURE_INTERVAL_MS = 300
// About 3 s of sound before the first adjustment, 20 s before it is saved.
const MIN_BLOCKS = 10
const SAVE_BLOCKS = 66
const STORE_KEY = 'feathertune.levels'
const STORE_LIMIT = 3000

const dbToGain = (db: number) => 10 ** (db / 20)
const clamp = (value: number, low: number, high: number) =>
  Math.min(high, Math.max(low, value))

function loadLevels(): Record<string, number> {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORE_KEY) || '{}')
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

interface Channel {
  analyser: AnalyserNode
  level: GainNode
  fade: GainNode
  songId: string | null
  energy: number
  blocks: number
  saved: boolean
}

export class AudioEngine {
  private context: AudioContext | null = null
  private channels = new Map<HTMLAudioElement, Channel>()
  private filters: BiquadFilterNode[] = []
  private master: GainNode | null = null
  private samples = new Float32Array(4096)
  private timer: number | null = null
  private levels = loadLevels()
  private leveling = false
  private gains = EQ_PRESETS.Flat.slice()
  private volume = 0.75
  /** False when the WebView has no usable Web Audio; playback still works. */
  available = true

  /** Routes an audio element through the engine. Safe to call repeatedly. */
  attach(audio: HTMLAudioElement) {
    if (!this.available || this.channels.has(audio)) return
    try {
      const context = this.ensureContext()
      const source = context.createMediaElementSource(audio)
      const analyser = context.createAnalyser()
      analyser.fftSize = 4096
      const level = context.createGain()
      const fade = context.createGain()
      source.connect(analyser)
      source.connect(level).connect(fade).connect(this.filters[0])
      this.channels.set(audio, {
        analyser,
        level,
        fade,
        songId: null,
        energy: 0,
        blocks: 0,
        saved: false,
      })
      audio.volume = 1
    } catch (error) {
      console.warn('Audio engine unavailable; using plain playback.', error)
      this.available = false
      audio.volume = this.volume
    }
  }

  get active() {
    return this.available && this.context !== null
  }

  private ensureContext() {
    if (this.context) return this.context
    const context = new AudioContext({ latencyHint: 'playback' })
    this.filters = EQ_BANDS.map((frequency, index) => {
      const filter = context.createBiquadFilter()
      filter.type =
        index === 0 ? 'lowshelf' : index === EQ_BANDS.length - 1 ? 'highshelf' : 'peaking'
      filter.frequency.value = frequency
      filter.Q.value = 1.1
      filter.gain.value = this.gains[index] ?? 0
      return filter
    })
    for (let index = 0; index < this.filters.length - 1; index += 1) {
      this.filters[index].connect(this.filters[index + 1])
    }
    this.master = context.createGain()
    this.master.gain.value = this.volume
    // A limiter, so boosted songs and EQ never clip.
    const limiter = context.createDynamicsCompressor()
    limiter.threshold.value = -1.5
    limiter.knee.value = 0
    limiter.ratio.value = 20
    limiter.attack.value = 0.003
    limiter.release.value = 0.25
    this.filters[this.filters.length - 1].connect(this.master).connect(limiter).connect(context.destination)
    this.context = context
    this.timer = window.setInterval(() => this.measure(), MEASURE_INTERVAL_MS)
    return context
  }

  async resume() {
    if (this.context?.state === 'suspended') {
      try {
        await this.context.resume()
      } catch {
        // Resumes on the next user gesture instead.
      }
    }
  }

  setVolume(value: number, elements: HTMLAudioElement[]) {
    this.volume = value
    if (this.active && this.master && this.context) {
      this.master.gain.setTargetAtTime(value, this.context.currentTime, 0.02)
      for (const audio of elements) if (this.channels.has(audio)) audio.volume = 1
    } else {
      for (const audio of elements) audio.volume = value
    }
  }

  setEqualizer(gains: number[]) {
    this.gains = EQ_BANDS.map((_, index) => clamp(gains[index] ?? 0, -EQ_LIMIT_DB, EQ_LIMIT_DB))
    if (!this.context) return
    this.filters.forEach((filter, index) =>
      filter.gain.setTargetAtTime(this.gains[index], this.context!.currentTime, 0.05),
    )
  }

  setLeveling(enabled: boolean) {
    this.leveling = enabled
    if (!this.context) return
    for (const channel of this.channels.values()) {
      const db = enabled && channel.songId ? (this.levels[channel.songId] ?? 0) : 0
      channel.level.gain.setTargetAtTime(dbToGain(db), this.context.currentTime, 0.4)
    }
  }

  /** Call when an element starts a new song; restores its saved level. */
  prepare(audio: HTMLAudioElement, songId: string, fadeFrom?: number) {
    const channel = this.channels.get(audio)
    if (!channel || !this.context) return
    const now = this.context.currentTime
    if (channel.songId !== songId) {
      channel.songId = songId
      channel.energy = 0
      channel.blocks = 0
      channel.saved = songId in this.levels
      const db = this.leveling ? (this.levels[songId] ?? 0) : 0
      channel.level.gain.cancelScheduledValues(now)
      channel.level.gain.setValueAtTime(dbToGain(db), now)
    }
    channel.fade.gain.cancelScheduledValues(now)
    channel.fade.gain.setValueAtTime(fadeFrom ?? 1, now)
  }

  /** Ramps an element's own volume (for crossfades); resolves when done. */
  fade(audio: HTMLAudioElement, to: number, seconds: number) {
    const channel = this.channels.get(audio)
    if (!channel || !this.context) return Promise.resolve()
    const now = this.context.currentTime
    const gain = channel.fade.gain
    gain.cancelScheduledValues(now)
    gain.setValueAtTime(gain.value, now)
    // Equal-power-ish curve: linear ramps of each side dip in the middle.
    gain.linearRampToValueAtTime(to, now + Math.max(0.01, seconds))
    return new Promise<void>((resolve) => window.setTimeout(resolve, seconds * 1000 + 60))
  }

  private measure() {
    if (!this.context || !this.leveling) return
    for (const [audio, channel] of this.channels) {
      if (audio.paused || audio.seeking || !channel.songId) continue
      channel.analyser.getFloatTimeDomainData(this.samples)
      let sum = 0
      for (const sample of this.samples) sum += sample * sample
      const meanSquare = sum / this.samples.length
      if (10 * Math.log10(meanSquare || 1e-12) < SILENCE_DB) continue
      channel.energy += meanSquare
      channel.blocks += 1
      if (channel.blocks < MIN_BLOCKS) continue
      const loudness = 10 * Math.log10(channel.energy / channel.blocks)
      const db = clamp(TARGET_DB - loudness, MAX_CUT_DB, MAX_BOOST_DB)
      // Ease in slowly so the change is not noticeable.
      channel.level.gain.setTargetAtTime(dbToGain(db), this.context.currentTime, 1.5)
      if (!channel.saved && channel.blocks >= SAVE_BLOCKS) {
        channel.saved = true
        this.remember(channel.songId, Math.round(db * 10) / 10)
      }
    }
  }

  private remember(songId: string, db: number) {
    delete this.levels[songId]
    this.levels[songId] = db
    const keys = Object.keys(this.levels)
    for (const key of keys.slice(0, Math.max(0, keys.length - STORE_LIMIT))) {
      delete this.levels[key]
    }
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(this.levels))
    } catch {
      // Storage full or unavailable; levels are re-measured next time.
    }
  }

  dispose() {
    if (this.timer !== null) window.clearInterval(this.timer)
    void this.context?.close()
  }
}
