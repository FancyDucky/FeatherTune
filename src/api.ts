import { invoke } from '@tauri-apps/api/core'
import type {
  ArtistOverview,
  Chapter,
  FeedbackUpdate,
  ImportPreview,
  ImportResult,
  ImportTrack,
  DiscordSnapshot,
  DiscordStatus,
  DownloadResult,
  LibraryFilter,
  OAuthConfig,
  Playlist,
  QueueState,
  Song,
  StreamInfo,
  Suggestion,
  ToolStatus,
  YouTubeAuthStatus,
} from './types'

export const api = {
  search: (query: string, page = 0) =>
    invoke<Song[]>('search_youtube', { query, page }),
  resolveStream: (song: Song) =>
    invoke<StreamInfo>('resolve_stream', { videoId: song.id, song }),
  songChapters: (videoId: string) =>
    invoke<Chapter[]>('song_chapters', { videoId }),
  saveFeedback: (update: FeedbackUpdate) =>
    invoke<Song>('save_feedback', { update }),
  recordListen: (song: Song, completed: boolean, skipped: boolean) =>
    invoke<void>('record_listen', { song, completed, skipped }),
  listTracks: (filter: LibraryFilter) =>
    invoke<Song[]>('list_tracks', { filter }),
  saveQueue: (queue: QueueState) => invoke<void>('save_queue', { queue }),
  loadQueue: () => invoke<QueueState>('load_queue'),
  setSetting: (key: string, value: string) =>
    invoke<void>('set_setting', { key, value }),
  getSetting: (key: string) =>
    invoke<string | null>('get_setting', { key }),
  recommendations: (
    genre: string | null,
    page: number,
    excludeIds: string[],
  ) =>
    invoke<Suggestion[]>('get_recommendations', {
      genre,
      page,
      excludeIds,
    }),
  toolStatus: () => invoke<ToolStatus>('playback_tool_status'),
  updateTool: () => invoke<ToolStatus>('update_playback_tool'),
  getDownloadDirectory: () => invoke<string>('get_download_directory'),
  setDownloadDirectory: (directory: string) =>
    invoke<void>('set_download_directory', { directory }),
  downloadSong: (song: Song) =>
    invoke<DownloadResult>('download_song', { song }),
  cancelDownload: (songId: string) =>
    invoke<boolean>('cancel_download', { songId }),
  listDownloadedSongs: () =>
    invoke<Song[]>('list_downloaded_songs'),
  deleteDownloadedSong: (songId: string) =>
    invoke<void>('delete_downloaded_song', { songId }),
  getYouTubeOAuthConfig: () =>
    invoke<OAuthConfig>('get_youtube_oauth_config'),
  saveYouTubeOAuthConfig: (config: OAuthConfig) =>
    invoke<void>('save_youtube_oauth_config', { config }),
  youtubeAuthStatus: () =>
    invoke<YouTubeAuthStatus>('youtube_auth_status'),
  connectYouTube: () => invoke<YouTubeAuthStatus>('connect_youtube'),
  disconnectYouTube: () =>
    invoke<YouTubeAuthStatus>('disconnect_youtube'),
  listPlaylists: () => invoke<Playlist[]>('list_playlists'),
  listPlaylistTracks: (playlistId: number) =>
    invoke<Song[]>('list_playlist_tracks', { playlistId }),
  createPlaylist: (name: string, privacy: Playlist['privacy']) =>
    invoke<Playlist>('create_youtube_playlist', { name, privacy }),
  addSongToPlaylist: (playlistId: number, song: Song) =>
    invoke<void>('add_song_to_playlist', { playlistId, song }),
  removeSongFromPlaylist: (playlistId: number, songId: string) =>
    invoke<void>('remove_song_from_playlist', { playlistId, songId }),
  deletePlaylist: (playlistId: number) =>
    invoke<void>('delete_youtube_playlist', { playlistId }),
  createLocalPlaylist: (name: string) =>
    invoke<Playlist>('create_local_playlist', { name }),
  renamePlaylist: (playlistId: number, name: string) =>
    invoke<void>('rename_playlist', { playlistId, name }),
  movePlaylistTrack: (playlistId: number, songId: string, toIndex: number) =>
    invoke<void>('move_playlist_track', { playlistId, songId, toIndex }),
  radio: (seed: Song, excludeIds: string[]) =>
    invoke<Song[]>('get_radio', { seed, excludeIds }),
  artistOverview: (artist: string) =>
    invoke<ArtistOverview>('artist_overview', { artist }),
  previewImport: (source: string) =>
    invoke<ImportPreview>('preview_import', { source }),
  importPlaylist: (name: string, tracks: ImportTrack[], songs: Song[]) =>
    invoke<ImportResult>('import_playlist', { name, tracks, songs }),
  cancelImport: () => invoke<void>('cancel_import'),
  discordStatus: () => invoke<DiscordStatus>('discord_status'),
  discordConnect: (token?: string) =>
    invoke<DiscordStatus>('discord_connect', { token: token ?? null }),
  discordDisconnect: () => invoke<DiscordStatus>('discord_disconnect'),
  discordForget: () => invoke<DiscordStatus>('discord_forget'),
  discordJoin: (serverId: string, channelId: string) =>
    invoke<DiscordStatus>('discord_join', { serverId, channelId }),
  discordEndTab: () => invoke<DiscordStatus>('discord_end_tab'),
  discordLeave: () => invoke<DiscordStatus>('discord_leave'),
  discordSync: (snapshot: DiscordSnapshot) =>
    invoke<void>('discord_sync', { snapshot }),
  discordSetVolume: (volume: number) =>
    invoke<void>('discord_set_volume', { volume }),
  discordOpenInvite: () => invoke<void>('discord_open_invite'),
  /** The room link for the Discord panel's "Listen in browser" button. */
  discordSetRoom: (url: string | null) => invoke<void>('discord_set_room', { url }),
  openRoomLink: (url: string) => invoke<void>('open_room_link', { url }),
  discordOpenPortal: () => invoke<void>('discord_open_portal'),
}

export function errorMessage(error: unknown): string {
  if (typeof error === 'string') return error
  if (error instanceof Error) return error.message
  return 'Something went wrong.'
}
