import { useEffect, useState } from 'react'
import { api, errorMessage } from '../../api'
import { SongList } from '../../components/SongList'
import type { SongListProps } from '../../components/SongList'
import type { ArtistOverview, Song } from '../../types'

type ListHandlers = Omit<SongListProps, 'songs' | 'empty' | 'activeId' | 'onPlay' | 'onMove'>

interface ArtistViewProps {
  artist: string
  activeId?: string
  handlers: ListHandlers
  onPlay: (song: Song, list: Song[]) => void
  onOpenArtist: (artist: string) => void
  onBack: () => void
  onError: (message: string) => void
}

function shuffled<T>(items: T[]) {
  const copy = [...items]
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1))
    ;[copy[index], copy[swap]] = [copy[swap], copy[index]]
  }
  return copy
}

export function ArtistView({
  artist,
  activeId,
  handlers,
  onPlay,
  onOpenArtist,
  onBack,
  onError,
}: ArtistViewProps) {
  const [overview, setOverview] = useState<ArtistOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [showAll, setShowAll] = useState(false)
  const [startingRadio, setStartingRadio] = useState(false)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setShowAll(false)
    setOverview(null)
    void api
      .artistOverview(artist)
      .then((result) => {
        if (!cancelled) setOverview(result)
      })
      .catch((caught) => {
        if (!cancelled) onError(errorMessage(caught))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [artist, onError])

  const popular = overview?.popular ?? []
  const library = overview?.library ?? []
  const everything = [
    ...library,
    ...popular.filter((song) => !library.some((item) => item.id === song.id)),
  ]
  const header = library[0]?.thumbnail ?? popular[0]?.thumbnail ?? null
  const plays = library.reduce((total, song) => total + song.playCount, 0)

  async function startRadio() {
    const seed = library[0] ?? popular[0]
    if (!seed) return
    setStartingRadio(true)
    try {
      const similar = await api.radio(seed, everything.map((song) => song.id))
      onPlay(seed, [seed, ...similar])
    } catch (caught) {
      onError(errorMessage(caught))
    } finally {
      setStartingRadio(false)
    }
  }

  return (
    <div className="artist-page">
      <button className="back-link" onClick={onBack}>
        ← Back
      </button>
      <header className="artist-hero">
        <span className="artist-avatar">
          {header ? <img src={header} alt="" /> : <span aria-hidden="true">♪</span>}
        </span>
        <div>
          <p className="eyebrow">Artist</p>
          <h1>{artist}</h1>
          <small>
            {library.length > 0
              ? `${library.length} ${library.length === 1 ? 'song' : 'songs'} in your library · ${plays} ${plays === 1 ? 'play' : 'plays'}`
              : 'Not in your library yet'}
          </small>
          <div className="artist-actions">
            <button
              className="primary-button"
              disabled={!everything.length}
              onClick={() => everything[0] && onPlay(everything[0], everything)}
            >
              ▶ Play
            </button>
            <button
              className="secondary-button"
              disabled={!everything.length}
              onClick={() => {
                const list = shuffled(everything)
                if (list[0]) onPlay(list[0], list)
              }}
            >
              ⇄ Shuffle
            </button>
            <button
              className="secondary-button"
              disabled={!everything.length || startingRadio}
              onClick={() => void startRadio()}
            >
              {startingRadio ? 'Starting radio…' : '◉ Artist radio'}
            </button>
          </div>
        </div>
      </header>

      {loading ? (
        <div className="loading-state">
          <span />
          Finding {artist}&apos;s music…
        </div>
      ) : (
        <>
          {library.length > 0 && (
            <>
              <h2 className="home-section-title">In your library</h2>
              <SongList
                {...handlers}
                songs={library}
                empty=""
                activeId={activeId}
                onPlay={(song) => onPlay(song, library)}
              />
            </>
          )}
          <h2 className="home-section-title">Popular on YouTube</h2>
          <SongList
            {...handlers}
            songs={showAll ? popular : popular.slice(0, 6)}
            empty="YouTube returned no songs for this artist."
            activeId={activeId}
            onPlay={(song) => onPlay(song, popular)}
          />
          {popular.length > 6 && (
            <button className="show-more" onClick={() => setShowAll((value) => !value)}>
              {showAll ? 'Show less' : `Show all ${popular.length}`}
            </button>
          )}
          {overview && overview.related.length > 0 && (
            <>
              <h2 className="home-section-title">Fans also like</h2>
              <div className="related-artists">
                {overview.related.map((name) => (
                  <button onClick={() => onOpenArtist(name)} key={name}>
                    {name}
                  </button>
                ))}
              </div>
            </>
          )}
        </>
      )}
    </div>
  )
}
