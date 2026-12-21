/**
 * YouTube's official IFrame player, the only way a web page may play YouTube.
 * https://developers.google.com/youtube/iframe_api_reference
 */

export interface YouTubePlayer {
  loadVideoById(options: { videoId: string; startSeconds?: number }): void
  cueVideoById(options: { videoId: string; startSeconds?: number }): void
  playVideo(): void
  pauseVideo(): void
  stopVideo(): void
  seekTo(seconds: number, allowSeekAhead: boolean): void
  getCurrentTime(): number
  getDuration(): number
  /** isLive is set for live streams, whose times differ between players. */
  getVideoData?(): { video_id?: string; isLive?: boolean }
  getPlayerState(): number
  setVolume(volume: number): void
  mute(): void
  unMute(): void
  destroy(): void
}

interface YouTubeNamespace {
  Player: new (
    element: HTMLElement,
    options: {
      width?: string | number
      height?: string | number
      playerVars?: Record<string, string | number>
      events?: {
        onReady?: () => void
        onStateChange?: (event: { data: number }) => void
        onError?: (event: { data: number }) => void
      }
    },
  ) => YouTubePlayer
}

declare global {
  interface Window {
    YT?: YouTubeNamespace
    onYouTubeIframeAPIReady?: () => void
  }
}

/** Player states from the IFrame API. */
export const PLAYER_STATE = {
  ENDED: 0,
  PLAYING: 1,
  PAUSED: 2,
  BUFFERING: 3,
  CUED: 5,
} as const

let loading: Promise<YouTubeNamespace> | null = null

/** Loads the IFrame API script once. */
export function loadYouTube(): Promise<YouTubeNamespace> {
  if (window.YT?.Player) return Promise.resolve(window.YT)
  loading ??= new Promise((resolve, reject) => {
    const previous = window.onYouTubeIframeAPIReady
    window.onYouTubeIframeAPIReady = () => {
      previous?.()
      if (window.YT) resolve(window.YT)
    }
    const script = document.createElement('script')
    script.src = 'https://www.youtube.com/iframe_api'
    script.onerror = () => {
      loading = null
      reject(new Error("Couldn't load YouTube's player. Is something blocking youtube.com?"))
    }
    document.head.append(script)
  })
  return loading
}

/** What a player error code means, in plain words. */
export function describePlayerError(code: number) {
  switch (code) {
    case 100:
      return 'This video was removed or made private.'
    case 101:
    case 150:
    case 153:
      return "This song's owner doesn't allow it to play outside YouTube, so it can't play here. The others still hear it."
    default:
      return "YouTube couldn't play this song here."
  }
}
