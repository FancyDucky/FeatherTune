import { useEffect, useMemo, useState } from 'react'
import { api, errorMessage } from '../../api'
import { SongList } from '../../components/SongList'
import type { SongListProps } from '../../components/SongList'
import type { Song } from '../../types'

type ListHandlers = Omit<SongListProps, 'songs' | 'empty' | 'activeId' | 'onPlay' | 'onMove'>

interface HomeViewProps {
  activeId?: string
  handlers: ListHandlers
  onPlay: (song: Song, list: Song[]) => void
  onOpenArtist: (artist: string) => void
  onBrowse: (tab: 'suggested' | 'search') => void
  onError: (message: string) => void
}

interface Mix {
  key: string
  title: string
  description: string
  art: string[]
  build: () => Promise<Song[]>
}

interface ArtistSummary {
  name: string
  plays: number
  thumbnail: string | null
  songs: Song[]
}

function shuffled<T>(items: T[]) {
  const copy = [...items]
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1))
    ;[copy[index], copy[swap]] = [copy[swap], copy[index]]
  }
  return copy
}

function artistKey(name: string) {
  return name.trim().toLowerCase().replace(/ - topic$/, '').replace(/vevo$/, '').trim()
}

function greeting() {
  const hour = new Date().getHours()
  if (hour < 5) return 'Up late'
  if (hour < 12) return 'Good morning'
  if (hour < 18) return 'Good afternoon'
  return 'Good evening'
}

function Collage({ images, round = false }: { images: string[]; round?: boolean }) {
  const shown = images.filter(Boolean)
  return (
    <span className={`collage ${round ? 'round' : ''} ${shown.length >= 4 ? 'grid' : ''}`}>
      {shown.length === 0 ? (
        <span aria-hidden="true">♪</span>
      ) : (
        (shown.length >= 4 ? shown.slice(0, 4) : shown.slice(0, 1)).map((src, index) => (
          <img src={src} alt="" loading="lazy" key={`${src}-${index}`} />
        ))
      )}
    </span>
  )
}

export function HomeView({
  activeId,
  handlers,
  onPlay,
  onOpenArtist,
  onBrowse,
  onError,
}: HomeViewProps) {
  const [history, setHistory] = useState<Song[] | null>(null)
  const [favorites, setFavorites] = useState<Song[]>([])
  const [buildingMix, setBuildingMix] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void Promise.all([api.listTracks('history'), api.listTracks('favorites')])
      .then(([played, liked]) => {
        if (cancelled) return
        setHistory(played.filter((song) => !song.hidden && !song.disliked))
        setFavorites(liked.filter((song) => !song.hidden && !song.disliked))
      })
      .catch((caught) => {
        if (!cancelled) onError(errorMessage(caught))
      })
    return () => {
      cancelled = true
    }
  }, [onError])

  const artists = useMemo<ArtistSummary[]>(() => {
    const groups = new Map<string, ArtistSummary>()
    for (const song of history ?? []) {
      const key = artistKey(song.artist)
      if (!key || key === 'unknown artist' || key === 'local music') continue
      const group = groups.get(key) ?? {
        name: song.artist.replace(/ - Topic$/, ''),
        plays: 0,
        thumbnail: null,
        songs: [],
      }
      group.plays += Math.max(1, song.playCount) + (song.favorite ? 3 : 0)
      group.songs.push(song)
      group.thumbnail ??= song.thumbnail
      groups.set(key, group)
    }
    return [...groups.values()].sort((left, right) => right.plays - left.plays).slice(0, 8)
  }, [history])

  const quickPicks = useMemo(() => (history ?? []).slice(0, 8), [history])
  const onRepeat = useMemo(
    () =>
      [...(history ?? [])]
        .filter((song) => song.playCount >= 2)
        .sort((left, right) => right.playCount - left.playCount)
        .slice(0, 10),
    [history],
  )

  const mixes = useMemo<Mix[]>(() => {
    const list: Mix[] = []
    if (favorites.length >= 3) {
      list.push({
        key: 'favorites',
        title: 'Favorites mix',
        description: `${favorites.length} songs you love, shuffled`,
        art: favorites.slice(0, 4).map((song) => song.thumbnail ?? ''),
        build: async () => shuffled(favorites),
      })
    }
    for (const artist of artists.slice(0, 4)) {
      list.push({
        key: `artist:${artist.name}`,
        title: `${artist.name} mix`,
        description: `${artist.name} and similar artists`,
        art: [artist.thumbnail ?? ''],
        build: async () => {
          const seed = [...artist.songs].sort((a, b) => b.playCount - a.playCount)[0]
          const similar = await api.radio(
            seed,
            artist.songs.map((song) => song.id),
          )
          const own = shuffled(artist.songs).slice(0, 8)
          return [seed, ...shuffled([...own.filter((song) => song.id !== seed.id), ...similar])]
        },
      })
    }
    list.push({
      key: 'discovery',
      title: 'Discovery mix',
      description: 'New picks based on your taste',
      art: (history ?? []).slice(0, 4).map((song) => song.thumbnail ?? ''),
      build: async () => {
        const picks = await api.recommendations(
          null,
          Math.floor(Math.random() * 6),
          (history ?? []).map((song) => song.id),
        )
        return picks.map((pick) => pick.song)
      },
    })
    return list
  }, [artists, favorites, history])

  async function startMix(mix: Mix) {
    setBuildingMix(mix.key)
    try {
      const songs = await mix.build()
      if (!songs.length) {
        onError(`Not enough songs for the ${mix.title} yet.`)
        return
      }
      onPlay(songs[0], songs)
    } catch (caught) {
      onError(errorMessage(caught))
    } finally {
      setBuildingMix(null)
    }
  }

  if (history === null) {
    return (
      <div className="loading-state">
        <span />
        Loading your music…
      </div>
    )
  }

  if (history.length === 0) {
    return (
      <div className="home">
        <h2 className="home-greeting">{greeting()}</h2>
        <div className="welcome-card">
          <strong>Your home fills up as you listen.</strong>
          <p>
            Recently played songs, your most played artists, and mixes made
            from them will show up here.
          </p>
          <div>
            <button className="secondary-button" onClick={() => onBrowse('suggested')}>
              Browse suggestions
            </button>
            <button className="secondary-button" onClick={() => onBrowse('search')}>
              Search for music
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="home">
      <h2 className="home-greeting">{greeting()}</h2>
      <div className="quick-picks">
        {quickPicks.map((song) => (
          <button
            className={`quick-pick ${song.id === activeId ? 'active' : ''}`}
            onClick={() => onPlay(song, quickPicks)}
            key={song.id}
            title={`${song.title} · ${song.artist}`}
          >
            {song.thumbnail ? <img src={song.thumbnail} alt="" loading="lazy" /> : <span>♪</span>}
            <strong>{song.title}</strong>
          </button>
        ))}
      </div>

      <h2 className="home-section-title">Your mixes</h2>
      <div className="card-row">
        {mixes.map((mix) => (
          <button
            className="mix-card"
            onClick={() => void startMix(mix)}
            disabled={buildingMix !== null}
            key={mix.key}
            aria-busy={buildingMix === mix.key}
          >
            <Collage images={mix.art} />
            {buildingMix === mix.key && (
              <span className="mix-loading">
                <span className="loading-spinner" />
              </span>
            )}
            <strong>{mix.title}</strong>
            <small>{mix.description}</small>
          </button>
        ))}
      </div>

      {artists.length > 0 && (
        <>
          <h2 className="home-section-title">Artists you play most</h2>
          <div className="card-row">
            {artists.map((artist) => (
              <button
                className="artist-card"
                onClick={() => onOpenArtist(artist.name)}
                key={artist.name}
              >
                <Collage images={[artist.thumbnail ?? '']} round />
                <strong>{artist.name}</strong>
                <small>
                  {artist.songs.length} {artist.songs.length === 1 ? 'song' : 'songs'} played
                </small>
              </button>
            ))}
          </div>
        </>
      )}

      {onRepeat.length > 0 && (
        <>
          <h2 className="home-section-title">On repeat</h2>
          <SongList
            {...handlers}
            songs={onRepeat}
            empty=""
            activeId={activeId}
            onPlay={(song) => onPlay(song, onRepeat)}
          />
        </>
      )}
    </div>
  )
}
