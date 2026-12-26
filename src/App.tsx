import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, FormEvent } from 'react'
import { open } from '@tauri-apps/plugin-dialog'
import { listen } from '@tauri-apps/api/event'
import './App.css'
import { api, errorMessage } from './api'
import { formatTime } from './components/format'
import { ScrollingText, SongList } from './components/SongList'
import { ChapterIcon, DiscordIcon, DownloadIcon, SpeakerIcon, ThumbDownIcon } from './components/Icons'
import { useDragReorder } from './components/useDragReorder'
import { useWindowShape } from './components/useWindowShape'
import { ArtistView } from './features/artist/ArtistView'
import { HomeView } from './features/home/HomeView'
import { ImportDialog } from './features/import/ImportDialog'
import { chapterAt, nextChapterStart, previousChapterStart } from './features/player/chapters'
import { useAudioPlayer } from './features/player/useAudioPlayer'
import { useChapters } from './features/player/useChapters'
import { SoundSettings } from './features/settings/SoundSettings'
import { DiscordSettings } from './features/discord/DiscordSettings'
import { useDiscord } from './features/discord/useDiscord'
import { ListenTogether } from './features/room/ListenTogether'
import { useRoomHost } from './features/room/useRoomHost'
import { useRoomListener } from './features/room/useRoomListener'
import { roomIdFromText } from './room/protocol'
import {
  SETTINGS_SECTIONS,
  THEMES,
  type SettingsSection,
} from './features/settings/themes'
import type {
  OAuthConfig,
  DownloadProgress,
  Playlist,
  Song,
  Suggestion,
  ToolStatus,
  YouTubeAuthStatus,
} from './types'
import nextIcon from '../svgs/next.svg'
import pauseIcon from '../svgs/pause.svg'
import playIcon from '../svgs/play.svg'
import stopIcon from '../svgs/stop.svg'

type Tab =
  | 'home'
  | 'artist'
  | 'suggested'
  | 'search'
  | 'favorites'
  | 'history'
  | 'downloaded'
  | 'playlists'
  | 'together'
  | 'settings'

const GENRES = [
  'Pop',
  'Rock',
  'Hip-hop',
  'R&B',
  'Electronic',
  'Indie',
  'Jazz',
  'Classical',
  'Country',
  'Metal',
]

function App() {
  const audio = useAudioPlayer()
  const [tab, setTab] = useState<Tab>('home')
  const [artistName, setArtistName] = useState('')
  const [returnTab, setReturnTab] = useState<Tab>('home')
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('sound')
  const [importOpen, setImportOpen] = useState(false)
  const [renamingPlaylist, setRenamingPlaylist] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<Song[]>([])
  const [library, setLibrary] = useState<Song[]>([])
  const [suggestions, setSuggestions] = useState<Suggestion[]>([])
  const [suggestionGenre, setSuggestionGenre] = useState('All')
  const [loadingMore, setLoadingMore] = useState(false)
  const [hasMoreSuggestions, setHasMoreSuggestions] = useState(true)
  const [hasMoreSearch, setHasMoreSearch] = useState(false)
  const [busy, setBusy] = useState(false)
  const [pageError, setPageError] = useState<string | null>(null)
  const [toolStatus, setToolStatus] = useState<ToolStatus | null>(null)
  const [downloadDirectory, setDownloadDirectory] = useState('')
  const [downloadedSongs, setDownloadedSongs] = useState<Song[]>([])
  const [downloadingIds, setDownloadingIds] = useState<Set<string>>(new Set())
  const [downloadProgress, setDownloadProgress] = useState<
    Record<string, DownloadProgress & { title: string }>
  >({})
  const [notice, setNotice] = useState<string | null>(null)
  // Listening to someone else's room: FeatherTune's controls ask its host.
  const listener = useRoomListener(audio, setNotice)
  const listenerControls = listener.active ? listener.controls : null
  const player = useMemo(
    () => (listenerControls ? { ...audio, ...listenerControls } : audio),
    [audio, listenerControls],
  )
  const chapters = useChapters(player, listener.active)
  const chapterIndex = chapterAt(chapters, player.currentTime)
  const discord = useDiscord(player, chapters, setNotice, () => {
    // In someone else's room, pausing would pause it for everyone.
    if (!listener.active && audio.status === 'playing') audio.toggle()
  })
  const room = useRoomHost(player, setNotice)
  // Opening your own room ends listening to someone else's.
  const leaveListening = listener.leave
  const listening = listener.active
  useEffect(() => {
    if (room.phase !== 'off' && listening) void leaveListening(true)
  }, [leaveListening, listening, room.phase])
  // While the bot plays in a call, FeatherTune can keep this PC quiet.
  const speakersMuted = Boolean(discord.status?.voice) && discord.muteLocal
  const [playlists, setPlaylists] = useState<Playlist[]>([])
  const [selectedPlaylist, setSelectedPlaylist] = useState<Playlist | null>(null)
  const [playlistTracks, setPlaylistTracks] = useState<Song[]>([])
  const [playlistSong, setPlaylistSong] = useState<Song | null>(null)
  const [newPlaylistName, setNewPlaylistName] = useState('')
  const [newPlaylistPrivacy, setNewPlaylistPrivacy] =
    useState<Playlist['privacy']>('local')
  const [oauthConfig, setOauthConfig] = useState<OAuthConfig>({
    clientId: '',
    clientSecret: '',
  })
  const [youtubeStatus, setYoutubeStatus] = useState<YouTubeAuthStatus | null>(null)
  const [uiScale, setUiScale] = useState(1)
  const shape = useWindowShape(uiScale)
  const [theme, setTheme] = useState('midnight')
  const [cookieBrowser, setCookieBrowser] = useState('none')
  const [cookieFile, setCookieFile] = useState('')
  const [queueOpen, setQueueOpen] = useState(false)
  const [scrubTime, setScrubTime] = useState<number | null>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const tabRef = useRef(tab)
  tabRef.current = tab
  const playerVolume = useRef(0.75)
  const playerTime = useRef(0)
  const suggestionPage = useRef(0)
  const suggestionLoading = useRef(false)
  const suggestionItems = useRef<Suggestion[]>([])
  const shownSuggestionIds = useRef(new Set<string>())
  const initialSuggestionsLoaded = useRef(false)
  const searchPage = useRef(0)
  const searchLoading = useRef(false)
  const searchQuery = useRef('')

  suggestionItems.current = suggestions
  playerVolume.current = player.volume
  playerTime.current = player.currentTime

  useEffect(() => {
    void Promise.all([
      api.getSetting('ui_scale'),
      api.getSetting('theme'),
      api.getSetting('cookie_browser'),
      api.getSetting('cookie_file'),
    ])
      .then(([savedScale, savedTheme, savedBrowser, savedCookieFile]) => {
        const parsedScale = Number(savedScale)
        if (Number.isFinite(parsedScale) && parsedScale >= 0.8 && parsedScale <= 1.5) {
          setUiScale(parsedScale)
        }
        if (savedTheme) setTheme(savedTheme)
        if (savedBrowser) setCookieBrowser(savedBrowser)
        if (savedCookieFile) setCookieFile(savedCookieFile)
      })
      .catch(() => undefined)
  }, [])

  useEffect(() => {
    const pending = listen<DownloadProgress>('download-progress', (event) => {
      setDownloadProgress((items) => ({
        ...items,
        [event.payload.songId]: {
          ...event.payload,
          title: items[event.payload.songId]?.title || 'Downloading song',
        },
      }))
    })
    return () => {
      void pending.then((unlisten) => unlisten())
    }
  }, [])

  // Confirmations fade on their own; errors stay until dismissed.
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), 5000)
    return () => window.clearTimeout(timer)
  }, [notice])

  const queueSong = useCallback(
    (song: Song, next: boolean) => {
      if (next) {
        player.playNext(song)
        setNotice(`"${song.title}" will play next.`)
      } else if (player.addToQueue(song)) {
        setNotice(`Added "${song.title}" to the queue.`)
      } else {
        setNotice(`"${song.title}" is already in the queue.`)
      }
    },
    [player],
  )

  const { toggle, next, previous, seek, setVolume, toggleMute } = player
  const goToChapter = useCallback(
    (direction: 'next' | 'previous') => {
      const find = direction === 'next' ? nextChapterStart : previousChapterStart
      const start = find(chapters, playerTime.current)
      if (start !== null) seek(start)
    },
    [chapters, seek],
  )
  useEffect(() => {
    const isTextEntry = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return false
      if (target.isContentEditable) return true
      if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement)
        return true
      return target instanceof HTMLInputElement && target.type !== 'range'
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPlaylistSong(null)
        return
      }
      if (
        (event.ctrlKey && event.key.toLowerCase() === 'f') ||
        (event.key === '/' && !isTextEntry(event.target))
      ) {
        event.preventDefault()
        searchInput.current?.focus()
        searchInput.current?.select()
        return
      }
      if (isTextEntry(event.target) || event.altKey || event.metaKey) return
      const onSlider =
        event.target instanceof HTMLInputElement && event.target.type === 'range'
      switch (event.key) {
        case ' ':
          // Also blocks the focused button from being "clicked" by the space bar.
          event.preventDefault()
          if (!event.repeat) toggle()
          break
        case 'ArrowRight':
          if (event.ctrlKey) {
            event.preventDefault()
            next()
          } else if (event.shiftKey && chapters.length) {
            event.preventDefault()
            goToChapter('next')
          } else if (!onSlider) {
            event.preventDefault()
            seek(playerTime.current + 5)
          }
          break
        case 'ArrowLeft':
          if (event.ctrlKey) {
            event.preventDefault()
            previous()
          } else if (event.shiftKey && chapters.length) {
            event.preventDefault()
            goToChapter('previous')
          } else if (!onSlider) {
            event.preventDefault()
            seek(Math.max(0, playerTime.current - 5))
          }
          break
        case 'ArrowUp':
          if (event.ctrlKey) {
            event.preventDefault()
            setVolume(playerVolume.current + 0.05)
          }
          break
        case 'ArrowDown':
          if (event.ctrlKey) {
            event.preventDefault()
            setVolume(playerVolume.current - 0.05)
          }
          break
        case 'm':
        case 'M':
          if (!event.ctrlKey) toggleMute()
          break
      }
    }
    // Space activates a focused button on key-up, so swallow that too.
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === ' ' && !isTextEntry(event.target)) event.preventDefault()
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
    }
  }, [chapters, goToChapter, next, previous, seek, setVolume, toggle, toggleMute])

  const suggestionReasons = useMemo(
    () => new Map(suggestions.map((item) => [item.song.id, item.reason])),
    [suggestions],
  )

  const patchSong = useCallback(
    (updated: Song) => {
      const patch = (songs: Song[]) =>
        songs.map((song) => (song.id === updated.id ? updated : song))
      setResults(patch)
      setLibrary(patch)
      setDownloadedSongs((songs) =>
        songs.map((song) =>
          song.id === updated.id ? { ...updated, localPath: song.localPath } : song,
        ),
      )
      setSuggestions((items) =>
        items.map((item) =>
          item.song.id === updated.id ? { ...item, song: updated } : item,
        ),
      )
      player.updateSong(updated)
    },
    [player],
  )

  const saveSongFeedback = useCallback(
    async (
      song: Song,
      changes: Partial<
        Pick<Song, 'rating' | 'favorite' | 'genres' | 'hidden' | 'disliked'>
      >,
    ) => {
      try {
        const updated = await api.saveFeedback({
          song,
          rating: changes.rating === undefined ? song.rating : changes.rating,
          favorite: changes.favorite === undefined ? song.favorite : changes.favorite,
          genres: changes.genres === undefined ? song.genres : changes.genres,
          hidden: changes.hidden === undefined ? song.hidden : changes.hidden,
          disliked: changes.disliked === undefined ? song.disliked : changes.disliked,
        })
        patchSong(updated)
        return updated
      } catch (caught) {
        setPageError(errorMessage(caught))
        return null
      }
    },
    [patchSong],
  )

  const refreshPlaylists = useCallback(async () => {
    const items = await api.listPlaylists()
    setPlaylists(items)
    return items
  }, [])

  const downloadSong = useCallback(async (song: Song) => {
    setDownloadingIds((ids) => new Set(ids).add(song.id))
    setDownloadProgress((items) => ({
      ...items,
      [song.id]: {
        songId: song.id,
        title: song.title,
        percent: 0,
        status: 'Starting',
      },
    }))
    setPageError(null)
    try {
      const result = await api.downloadSong(song)
      setDownloadedSongs(await api.listDownloadedSongs())
      setNotice(`Downloaded ${result.title} to ${result.path}`)
    } catch (caught) {
      const message = errorMessage(caught)
      if (message !== 'Download cancelled.') setPageError(message)
    } finally {
      setDownloadingIds((ids) => {
        const next = new Set(ids)
        next.delete(song.id)
        return next
      })
      window.setTimeout(() => {
        setDownloadProgress((items) => {
          const next = { ...items }
          delete next[song.id]
          return next
        })
      }, 1800)
    }
  }, [])

  const openPlaylistMenu = useCallback(
    async (song: Song) => {
      setPlaylistSong(song)
      setPageError(null)
      try {
        const [, status] = await Promise.all([
          refreshPlaylists(),
          api.youtubeAuthStatus(),
        ])
        setYoutubeStatus(status)
      } catch (caught) {
        setPageError(errorMessage(caught))
      }
    },
    [refreshPlaylists],
  )

  async function addToPlaylist(playlist: Playlist, song = playlistSong) {
    if (!song) return
    setBusy(true)
    try {
      await api.addSongToPlaylist(playlist.id, song)
      setNotice(
        playlist.privacy === 'local'
          ? `Added ${song.title} to ${playlist.name}.`
          : `Added ${song.title} to ${playlist.name} on YouTube.`,
      )
      setPlaylistSong(null)
      await refreshPlaylists()
      if (selectedPlaylist?.id === playlist.id) {
        setPlaylistTracks(await api.listPlaylistTracks(playlist.id))
      }
    } catch (caught) {
      setPageError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  async function createPlaylist() {
    if (!newPlaylistName.trim()) return
    setBusy(true)
    try {
      const playlist =
        newPlaylistPrivacy === 'local'
          ? await api.createLocalPlaylist(newPlaylistName)
          : await api.createPlaylist(newPlaylistName, newPlaylistPrivacy)
      setNewPlaylistName('')
      await refreshPlaylists()
      if (playlistSong) await addToPlaylist(playlist)
      else {
        setSelectedPlaylist(playlist)
        setPlaylistTracks([])
      }
    } catch (caught) {
      setPageError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  const loadSuggestions = useCallback(async (reset = false, genre = 'All') => {
    if (suggestionLoading.current) return
    suggestionLoading.current = true
    if (reset) {
      setBusy(true)
      setHasMoreSuggestions(true)
    } else {
      setLoadingMore(true)
    }
    setPageError(null)
    try {
      let next: Suggestion[] = []
      for (let attempt = 0; attempt < 4 && next.length === 0; attempt += 1) {
        next = await api.recommendations(
          genre === 'All' ? null : genre,
          suggestionPage.current,
          [...shownSuggestionIds.current],
        )
        next = next.filter((item) => !shownSuggestionIds.current.has(item.song.id))
        if (next.length === 0) suggestionPage.current += 1
      }
      for (const item of next) shownSuggestionIds.current.add(item.song.id)
      setSuggestions((items) => {
        const base = reset ? [] : items
        const ids = new Set(base.map((item) => item.song.id))
        return [...base, ...next.filter((item) => !ids.has(item.song.id))]
      })
      suggestionPage.current += 1
      setHasMoreSuggestions(next.length > 0)
    } catch (caught) {
      setPageError(errorMessage(caught))
    } finally {
      suggestionLoading.current = false
      if (reset) setBusy(false)
      else setLoadingMore(false)
    }
  }, [])

  useEffect(() => {
    if (tab === 'suggested' && !initialSuggestionsLoaded.current) {
      initialSuggestionsLoaded.current = true
      void loadSuggestions(true, 'All')
    } else if (tab === 'favorites' || tab === 'history') {
      setBusy(true)
      void api
        .listTracks(tab)
        .then(setLibrary)
        .catch((caught) => setPageError(errorMessage(caught)))
        .finally(() => setBusy(false))
    } else if (tab === 'playlists') {
      setBusy(true)
      void refreshPlaylists()
        .catch((caught) => setPageError(errorMessage(caught)))
        .finally(() => setBusy(false))
    } else if (tab === 'downloaded') {
      setBusy(true)
      void api
        .listDownloadedSongs()
        .then(setDownloadedSongs)
        .catch((caught) => setPageError(errorMessage(caught)))
        .finally(() => setBusy(false))
    } else if (tab === 'settings') {
      void Promise.all([
        api.toolStatus(),
        api.getDownloadDirectory(),
        api.getYouTubeOAuthConfig(),
        api.youtubeAuthStatus(),
      ])
        .then(([tool, directory, config, auth]) => {
          setToolStatus(tool)
          setDownloadDirectory(directory)
          setOauthConfig(config)
          setYoutubeStatus(auth)
        })
        .catch((caught) => setPageError(errorMessage(caught)))
    }
  }, [loadSuggestions, refreshPlaylists, tab])

  const loadSearch = useCallback(async (term: string, reset = false) => {
    const trimmed = term.trim()
    if (!trimmed || searchLoading.current) return
    searchLoading.current = true
    if (reset) {
      setBusy(true)
      searchPage.current = 0
      searchQuery.current = trimmed
      setHasMoreSearch(true)
    } else {
      setLoadingMore(true)
    }
    setPageError(null)
    try {
      const next = await api.search(trimmed, searchPage.current)
      setResults((items) => {
        const base = reset ? [] : items
        const ids = new Set(base.map((song) => song.id))
        return [...base, ...next.filter((song) => !ids.has(song.id))]
      })
      searchPage.current += 1
      setHasMoreSearch(next.length > 0)
    } catch (caught) {
      setPageError(errorMessage(caught))
    } finally {
      searchLoading.current = false
      if (reset) setBusy(false)
      else setLoadingMore(false)
    }
  }, [])

  const openArtist = useCallback((artist: string) => {
    const name = artist.trim().replace(/ - Topic$/, '')
    if (!name) return
    if (tabRef.current !== 'artist') setReturnTab(tabRef.current)
    setArtistName(name)
    setTab('artist')
  }, [])

  const openPlaylist = useCallback((playlist: Playlist) => {
    setSelectedPlaylist(playlist)
    setRenamingPlaylist(null)
    setTab('playlists')
    setBusy(true)
    void api
      .listPlaylistTracks(playlist.id)
      .then(setPlaylistTracks)
      .catch((caught) => setPageError(errorMessage(caught)))
      .finally(() => setBusy(false))
  }, [])

  const movePlaylistSong = useCallback(
    (from: number, to: number) => {
      const playlist = selectedPlaylist
      const song = playlistTracks[from]
      if (!playlist || !song) return
      const previous = playlistTracks
      const reordered = [...previous]
      reordered.splice(from, 1)
      reordered.splice(to, 0, song)
      setPlaylistTracks(reordered)
      void api.movePlaylistTrack(playlist.id, song.id, to).catch((caught) => {
        setPlaylistTracks(previous)
        setPageError(errorMessage(caught))
      })
    },
    [playlistTracks, selectedPlaylist],
  )

  const playList = useCallback(
    (song: Song, list: Song[]) => player.playFromList(song, list),
    [player],
  )

  const listHandlers = useMemo(
    () => ({
      onDownload: (song: Song) => void downloadSong(song),
      onPlaylist: (song: Song) => void openPlaylistMenu(song),
      onQueue: queueSong,
      onFavorite: (song: Song) =>
        void saveSongFeedback(song, {
          favorite: !song.favorite,
          disliked: false,
        }),
      onDislike: (song: Song) =>
        void saveSongFeedback(song, {
          disliked: !song.disliked,
          favorite: song.disliked ? song.favorite : false,
          rating: song.disliked && song.rating === 1 ? null : song.rating,
        }),
      onArtist: openArtist,
      downloadingIds,
    }),
    [
      downloadSong,
      downloadingIds,
      openArtist,
      openPlaylistMenu,
      queueSong,
      saveSongFeedback,
    ],
  )

  const queueReorder = useDragReorder(player.queue.length, player.moveInQueue)

  // A pasted room link or code turns Search into Join.
  const pastedRoom = roomIdFromText(query)

  async function joinRoom(id: string) {
    if (room.phase === 'live' && room.roomId === id) {
      setNotice("That's your own room. Share its link with others to listen together.")
      return
    }
    // FeatherTune can host a room or listen to one, not both.
    if (room.phase !== 'off') await room.stop()
    await listener.join(id)
    setQuery('')
  }

  // The Discord bot's `join <room>` and `leave room`.
  const roomCommands = useRef({ join: joinRoom, leave: listener.leave })
  roomCommands.current = { join: joinRoom, leave: listener.leave }
  useEffect(() => {
    const stop = listen<{ action: 'join' | 'leave'; roomId: string | null; requestedBy: string }>(
      'discord-room',
      ({ payload }) => {
        if (payload.action === 'join' && payload.roomId) {
          setNotice(`${payload.requestedBy} asked FeatherTune to join a room from Discord.`)
          void roomCommands.current.join(payload.roomId)
        } else if (payload.action === 'leave') {
          void roomCommands.current.leave()
        }
      },
    )
    return () => void stop.then((unlisten) => unlisten())
  }, [])

  async function submitSearch(event: FormEvent) {
    event.preventDefault()
    if (!query.trim()) return
    if (pastedRoom) {
      await joinRoom(pastedRoom)
      return
    }
    setTab('search')
    await loadSearch(query, true)
  }

  const visibleSongs =
    tab === 'suggested'
      ? suggestions.map((item) => item.song)
      : tab === 'search'
        ? results
        : tab === 'downloaded'
          ? downloadedSongs
          : tab === 'playlists'
            ? playlistTracks
            : library

  const queueSummary = useMemo(() => {
    const remaining = player.queue.slice(player.currentIndex + 1)
    const seconds = remaining.reduce((total, song) => total + (song.duration || 0), 0)
    const minutes = Math.round(seconds / 60)
    const time =
      minutes >= 60
        ? `${Math.floor(minutes / 60)} h ${minutes % 60} min`
        : `${minutes} min`
    return remaining.length
      ? `${remaining.length} up next · ${time}`
      : 'Last song in the queue'
  }, [player.queue, player.currentIndex])

  const pageTitle = {
    home: '',
    artist: '',
    suggested: 'Suggested for you',
    search: 'Search results',
    favorites: 'Favorite songs',
    history: 'Listening history',
    downloaded: 'Downloaded songs',
    playlists: 'Playlists',
    together: 'Listen together',
    settings: 'Settings',
  }[tab]

  const emptyMessage = {
    home: '',
    artist: '',
    suggested: 'Rate a few songs and refresh to shape your suggestions.',
    search: 'Search by song, artist, or paste a YouTube link.',
    favorites: 'Songs you favorite will appear here.',
    history: 'Finished and skipped songs will appear here.',
    downloaded: 'MP3 downloads will appear here for offline playback.',
    playlists: 'Create or import a playlist, then add songs with any ＋ button.',
    together: '',
    settings: '',
  }[tab]

  return (
    <div
      className="app-shell"
      data-theme={theme}
      data-width={shape.width}
      data-short={shape.short || undefined}
      style={{ '--ui-scale': uiScale } as CSSProperties}
    >
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            ♪
          </span>
          <div>
            <strong>FeatherTune</strong>
            <small>private music</small>
          </div>
        </div>
        <nav aria-label="Library">
          {(
            [
              ['home', '⌂', 'Home'],
              ['suggested', '✦', 'Suggested'],
              ['search', '⌕', 'Search'],
              ['favorites', '♥', 'Favorites'],
              ['history', '↺', 'History'],
              ['downloaded', '⇩', 'Downloads'],
              ['playlists', '☷', 'Playlists'],
              ['together', '♫', 'Listen together'],
              ['settings', '⚙', 'Settings'],
            ] as const
          ).map(([value, icon, label]) => (
            <button
              className={tab === value ? 'active' : ''}
              aria-current={tab === value ? 'page' : undefined}
              onClick={() => setTab(value)}
              title={shape.width === 'tiny' ? label : undefined}
              aria-label={label}
              key={value}
            >
              <span aria-hidden="true">{icon}</span>
              <div className="label">{label}</div>
            </button>
          ))}
        </nav>
        <div className="privacy-note">
          <span aria-hidden="true">●</span>
          Local-only profile
        </div>
      </aside>

      <main>
        <header className="topbar">
          <form onSubmit={submitSearch} className={pastedRoom ? 'room-detected' : undefined}>
            <span aria-hidden="true">⌕</span>
            <input
              ref={searchInput}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search songs, artists, or paste a YouTube or room link  (Ctrl+F)"
              aria-label="Search YouTube, or paste a room link to join"
            />
            <button
              type="submit"
              className={`search-button ${pastedRoom ? 'join' : ''}`}
              aria-label={pastedRoom ? 'Join room' : 'Search'}
            >
              <span className="search-label" aria-hidden="true">
                Search
              </span>
              <span className="join-label" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">
                  <path
                    d="M4 15v-3a8 8 0 0 1 16 0v3M4 15a2 2 0 0 1 2-2h1v7H6a2 2 0 0 1-2-2zm16 0a2 2 0 0 0-2-2h-1v7h1a2 2 0 0 0 2-2z"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
                Join
              </span>
            </button>
          </form>
          {listener.active && (
            <div className={`listening-chip ${listener.phase}`} role="status">
              <span className="listening-dot" aria-hidden="true" />
              <span className="listening-text">
                {listener.phase === 'connected'
                  ? `Listening to ${listener.hostName ?? 'a room'}`
                  : listener.phase === 'connecting'
                    ? 'Joining room…'
                    : 'Host offline'}
              </span>
              <button onClick={() => void listener.leave()}>Leave</button>
            </div>
          )}
          {room.phase === 'live' && (
            <button
              className="room-chip"
              onClick={() => setTab('together')}
              title="Your listen-together room is open"
            >
              🎧 Room · {room.listeners.length}
            </button>
          )}
          <button
            className={`queue-toggle ${queueOpen ? 'active' : ''}`}
            onClick={() => setQueueOpen((value) => !value)}
          >
            Queue · {player.queue.length}
          </button>
        </header>

        {(pageError || player.error) && (
          <div className="error-banner" role="alert">
            <span>{pageError || player.error}</span>
            <button
              onClick={() => {
                setPageError(null)
                player.setError(null)
              }}
              aria-label="Dismiss error"
            >
              ×
            </button>
          </div>
        )}
        {notice && (
          <div className="notice-banner" role="status">
            <span>{notice}</span>
            <button onClick={() => setNotice(null)} aria-label="Dismiss message">
              ×
            </button>
          </div>
        )}

        <div className={`workspace ${queueOpen ? 'queue-open' : ''}`}>
          <section
            className="content"
            onScroll={(event) => {
              const nearBottom =
                event.currentTarget.scrollHeight -
                  event.currentTarget.scrollTop -
                  event.currentTarget.clientHeight <
                280
              if (!nearBottom) return
              if (
                tab === 'suggested' &&
                hasMoreSuggestions &&
                !suggestionLoading.current
              ) {
                void loadSuggestions(false, suggestionGenre)
              } else if (tab === 'search' && hasMoreSearch && !searchLoading.current) {
                void loadSearch(searchQuery.current || query, false)
              }
            }}
          >
            {tab !== 'home' && tab !== 'artist' && (
              <div className="section-heading">
                <div>
                  <p className="eyebrow">
                    {tab === 'suggested' ? 'Made from your feedback' : 'Your music'}
                  </p>
                  <h1>{pageTitle}</h1>
                </div>
                {tab === 'suggested' && (
                  <button
                    className="secondary-button"
                    onClick={() => void loadSuggestions(true, suggestionGenre)}
                    disabled={busy || loadingMore}
                  >
                    ↻ Refresh
                  </button>
                )}
                {tab === 'playlists' && (
                  <button
                    className="secondary-button"
                    onClick={() => setImportOpen(true)}
                  >
                    ⇪ Import playlist
                  </button>
                )}
              </div>
            )}

            {tab === 'suggested' && (
              <div className="genre-tabs" role="tablist" aria-label="Suggestion genres">
                {['All', ...GENRES].map((genre) => (
                  <button
                    role="tab"
                    aria-selected={suggestionGenre === genre}
                    className={suggestionGenre === genre ? 'active' : ''}
                    disabled={busy || loadingMore}
                    onClick={() => {
                      setSuggestionGenre(genre)
                      void loadSuggestions(true, genre)
                    }}
                    key={genre}
                  >
                    {genre}
                  </button>
                ))}
              </div>
            )}

            {tab === 'home' ? (
              <HomeView
                activeId={player.current?.id}
                handlers={listHandlers}
                onPlay={playList}
                onOpenArtist={openArtist}
                onBrowse={(target) => {
                  setTab(target)
                  if (target === 'search') searchInput.current?.focus()
                }}
                onError={setPageError}
              />
            ) : tab === 'artist' ? (
              <ArtistView
                artist={artistName}
                activeId={player.current?.id}
                handlers={listHandlers}
                onPlay={playList}
                onOpenArtist={openArtist}
                onBack={() => setTab(returnTab)}
                onError={setPageError}
              />
            ) : tab === 'together' ? (
              <section className="settings-card together-page">
                <ListenTogether room={room} listener={listener} onJoin={joinRoom} />
              </section>
            ) : tab === 'settings' ? (
              <section className="settings-card">
                <nav
                  className="settings-tabs"
                  role="tablist"
                  aria-label="Settings sections"
                >
                  {SETTINGS_SECTIONS.map((section) => (
                    <button
                      role="tab"
                      aria-selected={settingsSection === section.id}
                      className={settingsSection === section.id ? 'active' : ''}
                      onClick={() => setSettingsSection(section.id)}
                      key={section.id}
                    >
                      {section.label}
                    </button>
                  ))}
                </nav>

                {settingsSection === 'sound' && (
                  <SoundSettings
                    available={player.audioEngineAvailable}
                    leveling={player.leveling}
                    crossfade={player.crossfade}
                    autoplay={player.autoplay}
                    equalizer={player.equalizer}
                    onLeveling={player.setLeveling}
                    onCrossfade={player.setCrossfade}
                    onAutoplay={player.setAutoplay}
                    onEqualizer={player.setEqualizer}
                  />
                )}

                {settingsSection === 'discord' && <DiscordSettings discord={discord} />}

                {settingsSection === 'appearance' && (
                  <>
                    <h2>Appearance</h2>
                    <div className="appearance-setting">
                      <label>
                        Interface scale
                        <strong>{Math.round(uiScale * 100)}%</strong>
                      </label>
                      <input
                        type="range"
                        min="0.8"
                        max="1.5"
                        step="0.05"
                        value={uiScale}
                        onChange={(event) => {
                          const value = Number(event.target.value)
                          setUiScale(value)
                          void api.setSetting('ui_scale', String(value))
                        }}
                      />
                    </div>
                    <div className="theme-picker" aria-label="Color theme">
                      {THEMES.map(({ id, label, bg, accent }) => (
                        <button
                          className={theme === id ? 'active' : ''}
                          onClick={() => {
                            setTheme(id)
                            void api.setSetting('theme', id)
                          }}
                          key={id}
                        >
                          <span
                            style={{
                              background: `linear-gradient(135deg, ${accent} 50%, ${bg} 50%)`,
                            }}
                          />
                          {label}
                        </button>
                      ))}
                    </div>
                  </>
                )}

                {settingsSection === 'youtube' && (
                  <>
                    <h2>MP3 downloads</h2>
                    <p>
                      Downloads use the bundled FFmpeg converter. Only save audio you have
                      permission to download.
                    </p>
                    <div className="setting-row">
                      <div>
                        <strong>Download folder</strong>
                        <small>{downloadDirectory || 'Windows Downloads'}</small>
                      </div>
                      <button
                        className="secondary-button"
                        onClick={() => {
                          void open({
                            directory: true,
                            multiple: false,
                            defaultPath: downloadDirectory || undefined,
                            title: 'Choose MP3 download folder',
                          })
                            .then(async (selection) => {
                              if (typeof selection !== 'string') return
                              await api.setDownloadDirectory(selection)
                              setDownloadDirectory(selection)
                              setNotice('Download folder updated.')
                            })
                            .catch((caught) => setPageError(errorMessage(caught)))
                        }}
                      >
                        Choose folder
                      </button>
                    </div>

                    <h2>YouTube playlists</h2>
                    <p>
                      Enable YouTube Data API v3 in Google Cloud, create a Desktop OAuth
                      client, then enter its credentials below. Google may require test
                      users or app verification before friends can sign in.
                    </p>
                    <div className="oauth-fields">
                      <label>
                        Client ID
                        <input
                          value={oauthConfig.clientId}
                          onChange={(event) =>
                            setOauthConfig((value) => ({
                              ...value,
                              clientId: event.target.value,
                            }))
                          }
                          placeholder="...apps.googleusercontent.com"
                        />
                      </label>
                      <label>
                        Client secret
                        <input
                          type="password"
                          value={oauthConfig.clientSecret}
                          onChange={(event) =>
                            setOauthConfig((value) => ({
                              ...value,
                              clientSecret: event.target.value,
                            }))
                          }
                        />
                      </label>
                    </div>
                    <div className="oauth-actions">
                      <button
                        className="secondary-button"
                        disabled={busy}
                        onClick={() => {
                          setBusy(true)
                          void api
                            .saveYouTubeOAuthConfig(oauthConfig)
                            .then(() => api.youtubeAuthStatus())
                            .then(setYoutubeStatus)
                            .then(() => setNotice('OAuth credentials saved locally.'))
                            .catch((caught) => setPageError(errorMessage(caught)))
                            .finally(() => setBusy(false))
                        }}
                      >
                        Save credentials
                      </button>
                      {youtubeStatus?.connected ? (
                        <button
                          className="secondary-button"
                          onClick={() =>
                            void api.disconnectYouTube().then(setYoutubeStatus)
                          }
                        >
                          Disconnect
                        </button>
                      ) : (
                        <button
                          className="secondary-button"
                          disabled={!youtubeStatus?.configured || busy}
                          onClick={() => {
                            setBusy(true)
                            void api
                              .connectYouTube()
                              .then(setYoutubeStatus)
                              .catch((caught) => setPageError(errorMessage(caught)))
                              .finally(() => setBusy(false))
                          }}
                        >
                          Sign in with Google
                        </button>
                      )}
                      <span className={youtubeStatus?.connected ? 'connected' : ''}>
                        {youtubeStatus?.accountName || youtubeStatus?.message}
                      </span>
                    </div>

                    <h2>Authenticated playback fallback</h2>
                    <p>
                      If anonymous playback says a browser-playable video is unavailable,
                      FeatherTune can retry using your local YouTube session. Cookies stay
                      on this PC and are read directly by yt-dlp.
                    </p>
                    <div className="setting-row">
                      <div>
                        <strong>Browser session</strong>
                        <small>
                          Close the selected browser if Windows prevents cookie access.
                        </small>
                      </div>
                      <select
                        className="settings-select"
                        value={cookieBrowser}
                        onChange={(event) => {
                          const value = event.target.value
                          setCookieBrowser(value)
                          void api.setSetting('cookie_browser', value)
                        }}
                      >
                        <option value="none">Off — anonymous only</option>
                        <option value="edge">Microsoft Edge</option>
                        <option value="chrome">Google Chrome</option>
                        <option value="firefox">Mozilla Firefox</option>
                        <option value="brave">Brave</option>
                        <option value="vivaldi">Vivaldi</option>
                      </select>
                    </div>
                    <div className="setting-row">
                      <div>
                        <strong>Netscape cookies.txt override</strong>
                        <small>
                          {cookieFile ||
                            'Recommended when Chromium reports a DPAPI decryption error.'}
                        </small>
                      </div>
                      <div className="setting-actions">
                        {cookieFile && (
                          <button
                            className="secondary-button"
                            onClick={() => {
                              setCookieFile('')
                              void api.setSetting('cookie_file', '')
                            }}
                          >
                            Clear
                          </button>
                        )}
                        <button
                          className="secondary-button"
                          onClick={() => {
                            void open({
                              multiple: false,
                              directory: false,
                              title: 'Select exported YouTube cookies.txt',
                              filters: [{ name: 'Cookies file', extensions: ['txt'] }],
                            })
                              .then((selection) => {
                                if (typeof selection !== 'string') return
                                setCookieFile(selection)
                                void api.setSetting('cookie_file', selection)
                                setNotice(
                                  'cookies.txt selected for authenticated retries.',
                                )
                              })
                              .catch((caught) => setPageError(errorMessage(caught)))
                          }}
                        >
                          Choose file
                        </button>
                      </div>
                    </div>

                    <h2>Playback tool</h2>
                    <p>
                      FeatherTune uses a bundled copy of yt-dlp to resolve audio streams.
                      YouTube changes can occasionally require an update.
                    </p>
                    <div className="tool-status">
                      <span
                        className={toolStatus?.available ? 'status-good' : 'status-bad'}
                      />
                      <div>
                        <strong>{toolStatus?.available ? 'Ready' : 'Unavailable'}</strong>
                        <small>
                          {toolStatus?.version
                            ? `Version ${toolStatus.version}`
                            : toolStatus?.message || 'Checking…'}
                        </small>
                      </div>
                      <button
                        className="secondary-button"
                        onClick={() => {
                          setBusy(true)
                          void api
                            .updateTool()
                            .then(setToolStatus)
                            .catch((caught) => setPageError(errorMessage(caught)))
                            .finally(() => setBusy(false))
                        }}
                        disabled={busy}
                      >
                        Check for update
                      </button>
                    </div>
                  </>
                )}

                {settingsSection === 'shortcuts' && (
                  <>
                    <h2>Keyboard shortcuts</h2>
                    <dl className="shortcut-list">
                      {[
                        ['Space', 'Play / pause'],
                        ['Ctrl + → / ←', 'Next / previous song'],
                        ['→ / ←', 'Seek 5 seconds'],
                        ['Shift + → / ←', 'Next / previous chapter'],
                        ['Ctrl + ↑ / ↓', 'Volume up / down'],
                        ['M', 'Mute / unmute'],
                        ['Ctrl + F  or  /', 'Search'],
                        ['Esc', 'Close dialogs'],
                        ['Shift + click ≡', 'Play a song next'],
                        ['Alt + ↑ / ↓', 'Move a song in the queue or a playlist'],
                      ].map(([keys, action]) => (
                        <div key={keys}>
                          <dt>
                            <kbd>{keys}</kbd>
                          </dt>
                          <dd>{action}</dd>
                        </div>
                      ))}
                    </dl>
                    <p>
                      Hardware media keys and the Windows media overlay also control
                      playback.
                    </p>
                  </>
                )}

                {settingsSection === 'about' && (
                  <>
                    <h2>Privacy</h2>
                    <p>
                      Ratings, favorites, genres, history, and your queue stay in a SQLite
                      database on this PC. FeatherTune has no account or telemetry.
                    </p>
                    <h2>Important</h2>
                    <p>
                      Audio-only YouTube playback is an unofficial personal-use
                      integration. It may stop working and may not comply with
                      YouTube&apos;s platform terms. yt-dlp is provided under The
                      Unlicense; other media components retain their own licenses.
                    </p>
                  </>
                )}
              </section>
            ) : tab === 'playlists' ? (
              <div className="playlists-workspace">
                <aside className="playlist-browser">
                  <div className="create-playlist">
                    <input
                      value={newPlaylistName}
                      onChange={(event) => setNewPlaylistName(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' && newPlaylistName.trim())
                          void createPlaylist()
                      }}
                      placeholder="New playlist name"
                      aria-label="New playlist name"
                    />
                    <select
                      value={newPlaylistPrivacy}
                      onChange={(event) =>
                        setNewPlaylistPrivacy(event.target.value as Playlist['privacy'])
                      }
                      aria-label="Where to keep the playlist"
                    >
                      <option value="local">On this PC</option>
                      <option value="private">YouTube · private</option>
                      <option value="unlisted">YouTube · unlisted</option>
                      <option value="public">YouTube · public</option>
                    </select>
                    <button
                      className="secondary-button"
                      onClick={() => void createPlaylist()}
                      disabled={busy || !newPlaylistName.trim()}
                    >
                      Create
                    </button>
                  </div>
                  <div className="playlist-cards">
                    {playlists.map((playlist) => (
                      <button
                        className={selectedPlaylist?.id === playlist.id ? 'active' : ''}
                        onClick={() => openPlaylist(playlist)}
                        key={playlist.id}
                      >
                        <strong>{playlist.name}</strong>
                        <small>
                          {playlist.songCount} songs ·{' '}
                          {playlist.privacy === 'local'
                            ? 'on this PC'
                            : `YouTube · ${playlist.privacy}`}
                        </small>
                      </button>
                    ))}
                  </div>
                </aside>
                <section className="playlist-detail">
                  {selectedPlaylist ? (
                    <>
                      <div className="playlist-detail-heading">
                        <div>
                          {renamingPlaylist !== null ? (
                            <form
                              className="rename-form"
                              onSubmit={(event) => {
                                event.preventDefault()
                                const name = renamingPlaylist.trim()
                                if (!name) return
                                void api
                                  .renamePlaylist(selectedPlaylist.id, name)
                                  .then(async () => {
                                    setSelectedPlaylist({
                                      ...selectedPlaylist,
                                      name,
                                    })
                                    setRenamingPlaylist(null)
                                    await refreshPlaylists()
                                  })
                                  .catch((caught) => setPageError(errorMessage(caught)))
                              }}
                            >
                              <input
                                value={renamingPlaylist}
                                onChange={(event) =>
                                  setRenamingPlaylist(event.target.value)
                                }
                                onKeyDown={(event) => {
                                  if (event.key === 'Escape') {
                                    event.stopPropagation()
                                    setRenamingPlaylist(null)
                                  }
                                }}
                                maxLength={150}
                                aria-label="Playlist name"
                                autoFocus
                              />
                              <button className="secondary-button" type="submit">
                                Save
                              </button>
                            </form>
                          ) : (
                            <h2>{selectedPlaylist.name}</h2>
                          )}
                          <small>
                            {selectedPlaylist.privacy === 'local'
                              ? 'Playlist on this PC'
                              : `${selectedPlaylist.privacy} YouTube playlist`}
                            {playlistTracks.length > 1 && ' · drag ⠿ to reorder'}
                          </small>
                        </div>
                        <div className="playlist-heading-actions">
                          <button
                            className="primary-button"
                            disabled={!playlistTracks.length}
                            onClick={() =>
                              playlistTracks[0] &&
                              player.playFromList(playlistTracks[0], playlistTracks)
                            }
                          >
                            ▶ Play
                          </button>
                          <button
                            className="secondary-button"
                            disabled={!playlistTracks.length}
                            onClick={() => {
                              const list = [...playlistTracks]
                              for (let index = list.length - 1; index > 0; index -= 1) {
                                const swap = Math.floor(Math.random() * (index + 1))
                                ;[list[index], list[swap]] = [list[swap], list[index]]
                              }
                              if (list[0]) player.playFromList(list[0], list)
                            }}
                          >
                            ⇄ Shuffle
                          </button>
                          {selectedPlaylist.privacy === 'local' ? (
                            <button
                              className="secondary-button"
                              onClick={() => setRenamingPlaylist(selectedPlaylist.name)}
                            >
                              Rename
                            </button>
                          ) : (
                            <button
                              className="secondary-button"
                              onClick={() => {
                                void navigator.clipboard.writeText(
                                  `https://www.youtube.com/playlist?list=${selectedPlaylist.youtubePlaylistId}`,
                                )
                                setNotice('YouTube playlist link copied.')
                              }}
                            >
                              Copy share link
                            </button>
                          )}
                          <button
                            className="danger-button"
                            disabled={busy}
                            onClick={() => {
                              const local = selectedPlaylist.privacy === 'local'
                              if (
                                !window.confirm(
                                  local
                                    ? `Delete "${selectedPlaylist.name}"? The songs stay in your library.`
                                    : `Delete "${selectedPlaylist.name}" from YouTube? This cannot be undone.`,
                                )
                              )
                                return
                              setBusy(true)
                              void api
                                .deletePlaylist(selectedPlaylist.id)
                                .then(async () => {
                                  setSelectedPlaylist(null)
                                  setPlaylistTracks([])
                                  await refreshPlaylists()
                                  setNotice(
                                    local
                                      ? 'Playlist deleted.'
                                      : 'Playlist deleted from YouTube.',
                                  )
                                })
                                .catch((caught) => setPageError(errorMessage(caught)))
                                .finally(() => setBusy(false))
                            }}
                          >
                            Delete
                          </button>
                        </div>
                      </div>
                      <SongList
                        {...listHandlers}
                        songs={playlistTracks}
                        empty="Use a ＋ button beside any song to add it here."
                        activeId={player.current?.id}
                        onPlay={(song) => player.playFromList(song, playlistTracks)}
                        onMove={movePlaylistSong}
                        onRemove={(song) => {
                          const local = selectedPlaylist.privacy === 'local'
                          if (
                            !local &&
                            !window.confirm(
                              `Remove "${song.title}" from ${selectedPlaylist.name} on YouTube?`,
                            )
                          )
                            return
                          setBusy(true)
                          void api
                            .removeSongFromPlaylist(selectedPlaylist.id, song.id)
                            .then(async () => {
                              setPlaylistTracks((tracks) =>
                                tracks.filter((track) => track.id !== song.id),
                              )
                              await refreshPlaylists()
                              setNotice(
                                local
                                  ? `Removed "${song.title}" from ${selectedPlaylist.name}.`
                                  : 'Song removed from the YouTube playlist.',
                              )
                            })
                            .catch((caught) => setPageError(errorMessage(caught)))
                            .finally(() => setBusy(false))
                        }}
                      />
                    </>
                  ) : (
                    <div className="empty-state">
                      {playlists.length
                        ? 'Select a playlist.'
                        : 'Create a playlist, or import one from Spotify, YouTube, or a list of songs.'}
                    </div>
                  )}
                </section>
              </div>
            ) : busy ? (
              <div className="loading-state">
                <span />
                Finding music…
              </div>
            ) : (
              <SongList
                songs={visibleSongs}
                reasons={tab === 'suggested' ? suggestionReasons : undefined}
                empty={emptyMessage}
                activeId={player.current?.id}
                onPlay={(song) => player.playFromList(song, visibleSongs)}
                onDownload={(song) => void downloadSong(song)}
                onPlaylist={(song) => void openPlaylistMenu(song)}
                onQueue={queueSong}
                onFavorite={(song) =>
                  void saveSongFeedback(song, {
                    favorite: !song.favorite,
                    disliked: false,
                  })
                }
                onDislike={(song) => {
                  void saveSongFeedback(song, {
                    disliked: !song.disliked,
                    favorite: song.disliked ? song.favorite : false,
                    rating: song.disliked && song.rating === 1 ? null : song.rating,
                  }).then((updated) => {
                    if (updated?.disliked) {
                      shownSuggestionIds.current.add(song.id)
                      setSuggestions((items) =>
                        items.filter((item) => item.song.id !== song.id),
                      )
                    }
                  })
                }}
                onHide={
                  tab === 'suggested'
                    ? (song) => {
                        shownSuggestionIds.current.add(song.id)
                        setSuggestions((items) =>
                          items.filter((item) => item.song.id !== song.id),
                        )
                        void saveSongFeedback(song, { hidden: true })
                      }
                    : undefined
                }
                onArtist={openArtist}
                onRemove={
                  tab === 'downloaded'
                    ? (song) => {
                        if (!window.confirm(`Delete the local MP3 for "${song.title}"?`))
                          return
                        void api
                          .deleteDownloadedSong(song.id)
                          .then(() => {
                            setDownloadedSongs((songs) =>
                              songs.filter((item) => item.id !== song.id),
                            )
                            setNotice('Downloaded MP3 deleted.')
                          })
                          .catch((caught) => setPageError(errorMessage(caught)))
                      }
                    : undefined
                }
                removeLabel="Delete downloaded MP3"
                showDownload={tab !== 'downloaded'}
                downloadingIds={downloadingIds}
              />
            )}
            {tab === 'suggested' && !busy && (
              <div className="infinite-loader" aria-live="polite">
                {loadingMore ? (
                  <>
                    <span />
                    Loading more suggestions…
                  </>
                ) : hasMoreSuggestions ? (
                  'Scroll for more'
                ) : (
                  'No more unique suggestions in this category.'
                )}
              </div>
            )}
            {tab === 'search' && !busy && results.length > 0 && (
              <div className="infinite-loader" aria-live="polite">
                {loadingMore ? (
                  <>
                    <span />
                    Loading more results…
                  </>
                ) : hasMoreSearch ? (
                  'Scroll for more'
                ) : (
                  'No more search results.'
                )}
              </div>
            )}
          </section>

          <aside className="queue-panel">
            <div className="queue-heading">
              <div>
                <p className="eyebrow">Up next</p>
                <h2>Queue</h2>
                {player.queue.length > 0 && (
                  <small className="queue-summary">{queueSummary}</small>
                )}
              </div>
              {player.queue.length > 0 && (
                <button onClick={player.clearQueue}>Clear</button>
              )}
            </div>
            <div className="queue-items">
              {player.queue.length === 0 ? (
                <p className="queue-empty">
                  Use the ≡ button beside any song to queue it. Shift+click plays it next.
                </p>
              ) : (
                player.queue.map((song, index) => (
                  <div
                    className={`queue-item ${index === player.currentIndex ? 'active' : ''}`}
                    key={`${song.id}-${index}`}
                    ref={queueReorder.itemRef(index)}
                    style={queueReorder.itemStyle(index)}
                  >
                    <button
                      className="queue-drag"
                      aria-label={`Move ${song.title} (Alt+↑/↓)`}
                      title="Drag to reorder (or Alt+↑/↓)"
                      {...queueReorder.handleProps(index)}
                    >
                      ⠿
                    </button>
                    <button
                      className="queue-play"
                      onClick={() => player.playQueueIndex(index)}
                    >
                      <span>{index === player.currentIndex ? '▶' : index + 1}</span>
                      <div>
                        <strong>
                          <ScrollingText text={song.title} />
                        </strong>
                        <small>
                          {player.radioIds.has(song.id) && (
                            <em className="autoplay-tag">Autoplay</em>
                          )}
                          {song.artist}
                        </small>
                      </div>
                    </button>
                    {index !== player.currentIndex && (
                      <button
                        className="queue-remove"
                        onClick={() => player.removeFromQueue(index)}
                        aria-label={`Remove ${song.title} from queue`}
                        title="Remove from queue"
                      >
                        ×
                      </button>
                    )}
                  </div>
                ))
              )}
              {player.radioLoading && (
                <p className="queue-radio-status">
                  <span className="loading-spinner" /> Finding similar songs…
                </p>
              )}
            </div>
            <label className="queue-autoplay">
              <input
                type="checkbox"
                checked={player.autoplay}
                onChange={(event) => player.setAutoplay(event.target.checked)}
              />
              <span>
                Autoplay similar songs
                <small>
                  {player.repeatMode !== 'off'
                    ? 'Paused while repeat is on'
                    : 'When the queue runs out'}
                </small>
              </span>
            </label>
          </aside>
        </div>
      </main>

      {Object.values(downloadProgress).length > 0 && (
        <div className="download-tray" aria-live="polite">
          {Object.values(downloadProgress).map((item) => (
            <div className="download-job" key={item.songId}>
              <span className="loading-spinner" />
              <div>
                <strong>
                  <ScrollingText text={item.title} />
                </strong>
                <span>
                  {item.status} · {Math.round(item.percent)}%
                </span>
                <div className="download-progress-track">
                  <span style={{ width: `${item.percent}%` }} />
                </div>
              </div>
              <button
                className="download-cancel"
                onClick={() => {
                  void api
                    .cancelDownload(item.songId)
                    .catch((caught) => setPageError(errorMessage(caught)))
                }}
                aria-label={`Cancel downloading ${item.title}`}
              >
                Cancel
              </button>
            </div>
          ))}
        </div>
      )}
      <footer className="player-bar">
        <div className="song-card">
          {player.current && (
            <div className="stars" aria-label="Rate this song">
              {[1, 2, 3, 4, 5].map((rating) => (
                <button
                  className={rating <= (player.current?.rating || 0) ? 'selected' : ''}
                  onClick={() => void saveSongFeedback(player.current!, { rating })}
                  aria-label={`Rate ${rating} out of 5`}
                  key={rating}
                >
                  ★
                </button>
              ))}
            </div>
          )}
          <div className="now-playing">
            <div className="mini-cover">
              {player.current?.thumbnail ? (
                <img src={player.current.thumbnail} alt="" />
              ) : (
                <span aria-hidden="true">♪</span>
              )}
            </div>
            <div>
              <strong>
                <ScrollingText text={player.current?.title || 'Nothing playing'} />
              </strong>
              {player.current?.artist ? (
                <button
                  className="artist-link"
                  onClick={() => openArtist(player.current!.artist)}
                  title={`More from ${player.current.artist}`}
                >
                  {player.current.artist}
                </button>
              ) : (
                <span>Choose a song to begin</span>
              )}
            </div>
            {player.current && (
              <>
                <button
                  className={`icon-button ${player.current.favorite ? 'selected' : ''}`}
                  onClick={() =>
                    void saveSongFeedback(player.current!, {
                      favorite: !player.current!.favorite,
                      disliked: false,
                    })
                  }
                  aria-label="Toggle favorite"
                  title="Favorite"
                >
                  {player.current.favorite ? '♥' : '♡'}
                </button>
                <button
                  className={`icon-button danger ${player.current.disliked ? 'selected' : ''}`}
                  onClick={() =>
                    void saveSongFeedback(player.current!, {
                      disliked: !player.current!.disliked,
                      favorite: player.current!.disliked
                        ? player.current!.favorite
                        : false,
                      rating:
                        player.current!.disliked && player.current!.rating === 1
                          ? null
                          : player.current!.rating,
                    })
                  }
                  aria-label="Dislike this song"
                  title="Dislike"
                >
                  <ThumbDownIcon filled={player.current.disliked} />
                </button>
              </>
            )}
          </div>
          {player.current && (
            <div className="genre-menu">
              <span>Genres</span>
              <div className="genre-popover">
                {GENRES.map((genre) => {
                  const selected = player.current!.genres.includes(genre)
                  return (
                    <button
                      className={selected ? 'selected' : ''}
                      onClick={() =>
                        void saveSongFeedback(player.current!, {
                          genres: selected
                            ? player.current!.genres.filter((item) => item !== genre)
                            : [...player.current!.genres, genre],
                        })
                      }
                      key={genre}
                    >
                      {genre}
                    </button>
                  )
                })}
              </div>
            </div>
          )}
        </div>

        <div className="transport">
          <div className="transport-buttons">
            <button
              className={`mode-button ${player.shuffle ? 'selected' : ''}`}
              onClick={player.toggleShuffle}
              aria-label="Shuffle"
              aria-pressed={player.shuffle}
              title={player.shuffle ? 'Shuffle on' : 'Shuffle off'}
            >
              ⇄
            </button>
            <button
              onClick={player.previous}
              aria-label="Previous"
              title="Previous (Ctrl+←)"
            >
              <img className="transport-icon previous-icon" src={nextIcon} alt="" />
            </button>
            <button onClick={player.stop} aria-label="Stop" title="Stop">
              <img className="transport-icon" src={stopIcon} alt="" />
            </button>
            <button
              className="primary-play"
              onClick={player.toggle}
              disabled={!player.current}
              aria-label={player.status === 'playing' ? 'Pause' : 'Play'}
            >
              {player.status === 'loading' ? (
                <span className="play-spinner" />
              ) : player.status === 'playing' ? (
                <img className="transport-icon" src={pauseIcon} alt="" />
              ) : (
                <img className="transport-icon" src={playIcon} alt="" />
              )}
            </button>
            <button onClick={player.next} aria-label="Next" title="Next (Ctrl+→)">
              <img className="transport-icon" src={nextIcon} alt="" />
            </button>
            <button
              className={`mode-button ${player.repeatMode !== 'off' ? 'selected' : ''}`}
              onClick={player.cycleRepeat}
              aria-label={`Repeat: ${player.repeatMode}`}
              title={
                player.repeatMode === 'one'
                  ? 'Repeat this song'
                  : player.repeatMode === 'all'
                    ? 'Repeat queue'
                    : 'Repeat off'
              }
            >
              ↻{player.repeatMode === 'one' && <sup>1</sup>}
            </button>
            <button
              onClick={() => player.current && void downloadSong(player.current)}
              disabled={
                !player.current ||
                (player.current ? downloadingIds.has(player.current.id) : false)
              }
              aria-label="Download current song as MP3"
              title="Download MP3"
            >
              {player.current && downloadingIds.has(player.current.id) ? (
                <span className="button-spinner" />
              ) : (
                <DownloadIcon />
              )}
            </button>
            <button
              onClick={() => player.current && void openPlaylistMenu(player.current)}
              disabled={!player.current}
              aria-label="Add current song to playlist"
              title="Add to playlist"
            >
              ＋
            </button>
          </div>
          <div className="progress-row">
            <span>{formatTime(scrubTime ?? player.currentTime)}</span>
            <input
              type="range"
              min="0"
              max={player.duration || 0}
              step="1"
              value={Math.min(scrubTime ?? player.currentTime, player.duration || 0)}
              // While dragging, only move the thumb; seek once on release so
              // streams aren't hit with a request for every pixel.
              onPointerDown={() => setScrubTime(player.currentTime)}
              onChange={(event) => {
                const value = Number(event.target.value)
                if (scrubTime === null) player.seek(value)
                else setScrubTime(value)
              }}
              onPointerUp={(event) => {
                player.seek(Number(event.currentTarget.value))
                setScrubTime(null)
              }}
              onPointerCancel={() => setScrubTime(null)}
              aria-label="Song progress"
              aria-valuetext={`${formatTime(player.currentTime)} of ${formatTime(player.duration)}`}
            />
            <span>{formatTime(player.duration)}</span>
          </div>
          {chapters.length > 0 && (
            <div className="chapter-row">
              <button
                onClick={() => goToChapter('previous')}
                aria-label="Previous chapter"
                title="Previous chapter (Shift+←)"
              >
                <ChapterIcon back />
              </button>
              <span title={chapters[chapterIndex].title}>
                {chapterIndex + 1}/{chapters.length} · {chapters[chapterIndex].title}
              </span>
              <button
                onClick={() => goToChapter('next')}
                disabled={chapterIndex === chapters.length - 1}
                aria-label="Next chapter"
                title="Next chapter (Shift+→)"
              >
                <ChapterIcon />
              </button>
            </div>
          )}
        </div>

        <div className="feedback-controls">
          <div className="volume-stack">
            {discord.status?.voice && (
              <button
                className="discord-chip"
                onClick={() => {
                  setSettingsSection('discord')
                  setTab('settings')
                }}
                title={`The Discord bot is playing in ${discord.status.voice.channelName} (${discord.status.voice.serverName})`}
              >
                {discord.status.tabTitle ? '🌐' : '🔊'} <span>{discord.status.voice.channelName}</span>
              </button>
            )}
            {discord.status?.voice && (
              <div className="volume discord-volume">
                <button
                  className="mute-button"
                  onClick={discord.toggleBotMute}
                  aria-label={discord.volume === 0 ? 'Unmute the Discord bot' : 'Mute the Discord bot'}
                  title={`${discord.volume === 0 ? 'Unmute' : 'Mute'} the bot for everyone in the call`}
                >
                  <DiscordIcon muted={discord.volume === 0} />
                </button>
                <input
                  type="range"
                  min="0"
                  max="1"
                  step="0.01"
                  value={discord.volume}
                  onChange={(event) => discord.setVolume(Number(event.target.value))}
                  aria-label="Discord bot volume"
                  title={`Discord bot volume ${Math.round(discord.volume * 100)}%`}
                />
              </div>
            )}
            <div className="volume">
              <button
                className={`mute-button ${speakersMuted ? 'muted' : ''}`}
                onClick={() =>
                  speakersMuted ? discord.setMuteLocal(false) : player.toggleMute()
                }
                aria-label={speakersMuted || player.volume === 0 ? 'Unmute' : 'Mute'}
                title={
                  speakersMuted
                    ? 'Your speakers are muted while the bot plays in Discord. Click to hear it here too.'
                    : `${player.volume === 0 ? 'Unmute' : 'Mute'} (M)`
                }
              >
                <SpeakerIcon volume={player.volume} muted={speakersMuted} />
              </button>
              <input
                type="range"
                min="0"
                max="1"
                step="0.01"
                value={player.volume}
                onChange={(event) => {
                  // Moving the slider means "I want to hear it": unmute this PC.
                  if (speakersMuted) discord.setMuteLocal(false)
                  player.setVolume(Number(event.target.value))
                }}
                aria-label="Volume"
                title={`Volume ${Math.round(player.volume * 100)}% (Ctrl+↑/↓)`}
              />
            </div>
          </div>
        </div>
      </footer>
      {playlistSong && (
        <div
          className="modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setPlaylistSong(null)
          }}
        >
          <section
            className="playlist-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="playlist-modal-title"
          >
            <div className="modal-heading">
              <div>
                <p className="eyebrow">Add to playlist</p>
                <h2 id="playlist-modal-title">{playlistSong.title}</h2>
              </div>
              <button
                className="icon-button"
                onClick={() => setPlaylistSong(null)}
                aria-label="Close playlist menu"
              >
                ×
              </button>
            </div>
            <div className="modal-playlists">
              {playlists
                .filter(
                  (playlist) => playlist.privacy === 'local' || youtubeStatus?.connected,
                )
                .map((playlist) => (
                  <div className="modal-playlist-row" key={playlist.id}>
                    <button
                      className="modal-playlist-add"
                      onClick={() => void addToPlaylist(playlist)}
                      disabled={busy}
                    >
                      <span>{playlist.privacy === 'local' ? '☷' : '▶'}</span>
                      <div>
                        <strong>{playlist.name}</strong>
                        <small>
                          {playlist.songCount} songs ·{' '}
                          {playlist.privacy === 'local'
                            ? 'on this PC'
                            : `YouTube · ${playlist.privacy}`}
                        </small>
                      </div>
                      <span>＋</span>
                    </button>
                  </div>
                ))}
              {!playlists.length && (
                <p className="modal-empty">No playlists yet. Create one below.</p>
              )}
            </div>
            {!youtubeStatus?.connected &&
              playlists.some((item) => item.privacy !== 'local') && (
                <p className="modal-note">
                  Your YouTube playlists are hidden until you sign in under Settings.
                </p>
              )}
            <div className="modal-create">
              <strong>Create a new playlist</strong>
              <input
                value={newPlaylistName}
                onChange={(event) => setNewPlaylistName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && newPlaylistName.trim())
                    void createPlaylist()
                }}
                placeholder="Playlist name"
              />
              <select
                value={newPlaylistPrivacy}
                onChange={(event) =>
                  setNewPlaylistPrivacy(event.target.value as Playlist['privacy'])
                }
                aria-label="Where to keep the playlist"
              >
                <option value="local">On this PC</option>
                <option value="private" disabled={!youtubeStatus?.connected}>
                  YouTube · private
                </option>
                <option value="unlisted" disabled={!youtubeStatus?.connected}>
                  YouTube · unlisted
                </option>
                <option value="public" disabled={!youtubeStatus?.connected}>
                  YouTube · public
                </option>
              </select>
              <button
                className="secondary-button"
                onClick={() => void createPlaylist()}
                disabled={busy || !newPlaylistName.trim()}
              >
                Create and add
              </button>
            </div>
          </section>
        </div>
      )}
      {importOpen && (
        <ImportDialog
          onClose={() => setImportOpen(false)}
          onOpenPlaylist={(playlist) => {
            void refreshPlaylists()
            openPlaylist(playlist)
          }}
        />
      )}
    </div>
  )
}

export default App
