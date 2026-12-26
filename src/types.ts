export interface Song {
  id: string
  title: string
  artist: string
  thumbnail: string | null
  duration: number | null
  webpageUrl: string
  genres: string[]
  rating: number | null
  favorite: boolean
  playCount: number
  skipCount: number
  lastPlayedAt: string | null
  localPath: string | null
  hidden: boolean
  disliked: boolean
}

export interface FeedbackUpdate {
  song: Song
  rating: number | null
  favorite: boolean
  genres: string[]
  hidden?: boolean
  disliked?: boolean
}

export interface QueueState {
  items: Song[]
  currentIndex: number
}

export interface StreamInfo {
  streamUrl: string
  playbackMode: 'direct' | 'youtube'
  song: Song
  chapters: Chapter[]
}

/** A named part of a long video, such as one song in a mix. */
export interface Chapter {
  title: string
  /** Where it begins, in seconds. */
  start: number
}

export interface Suggestion {
  song: Song
  score: number
  reason: string
}

export interface ToolStatus {
  available: boolean
  version: string | null
  message: string
}

export interface DownloadResult {
  path: string
  title: string
}

export interface DownloadProgress {
  songId: string
  percent: number
  status: string
}

export interface Playlist {
  id: number
  name: string
  /** 'local' playlists live only on this PC; the rest are on YouTube. */
  privacy: 'public' | 'private' | 'unlisted' | 'local'
  youtubePlaylistId: string
  songCount: number
  createdAt: string
}

export interface OAuthConfig {
  clientId: string
  clientSecret: string
}

export interface YouTubeAuthStatus {
  configured: boolean
  connected: boolean
  accountName: string | null
  message: string
}

export type LibraryFilter = 'all' | 'favorites' | 'history'

export interface ArtistOverview {
  name: string
  library: Song[]
  popular: Song[]
  related: string[]
}

export interface ImportTrack {
  title: string
  artist: string
  duration: number | null
}

export interface ImportPreview {
  name: string
  source: string
  tracks: ImportTrack[]
  songs: Song[]
}

export interface ImportProgress {
  done: number
  total: number
  current: string
}

export interface ImportResult {
  playlist: Playlist
  added: number
  missing: ImportTrack[]
  cancelled: boolean
}

export interface DiscordVoiceChannel {
  id: string
  name: string
  listeners: string[]
}

export interface DiscordServer {
  id: string
  name: string
  channels: DiscordVoiceChannel[]
}

export interface DiscordStatus {
  configured: boolean
  enabled: boolean
  phase: 'off' | 'connecting' | 'online' | 'error'
  message: string | null
  botName: string | null
  inviteUrl: string | null
  servers: DiscordServer[]
  voice: {
    serverId: string
    serverName: string
    channelId: string
    channelName: string
  } | null
  volume: number
  /** What a browser tab is playing through the bot, if one is. */
  tabTitle: string | null
}

export interface DiscordSnapshot {
  song: Song | null
  playing: boolean
  position: number
  duration: number
  upcoming: Song[]
  shuffle: boolean
  chapters: Chapter[]
}

export interface DiscordRequest {
  action:
    | 'play'
    | 'jump'
    | 'resume'
    | 'pause'
    | 'skip'
    | 'previous'
    | 'stop'
    | 'playNext'
    | 'moveUp'
    | 'moveDown'
    | 'move'
    | 'remove'
    | 'clear'
    | 'shuffleOn'
    | 'shuffleOff'
    | 'seek'
  songs: Song[]
  requestedBy: string
  /** For 'move': the new place in Up next, counting from 0. */
  position?: number
  /** For 'seek': where to go in the song, in seconds. */
  seconds?: number
}
