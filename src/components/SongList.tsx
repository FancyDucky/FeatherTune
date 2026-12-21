import { useRef } from 'react'
import { DownloadIcon, ThumbDownIcon } from './Icons'
import type { Song } from '../types'
import { formatTime } from './format'
import { useDragReorder } from './useDragReorder'

export function ScrollingText({ text }: { text: string }) {
  const container = useRef<HTMLSpanElement>(null)
  const content = useRef<HTMLSpanElement>(null)
  const animation = useRef<Animation | null>(null)

  function start() {
    if (!container.current || !content.current) return
    const overflow = content.current.scrollWidth - container.current.clientWidth
    if (overflow <= 0) return
    animation.current?.cancel()
    animation.current = content.current.animate(
      [
        { transform: 'translateX(0)', offset: 0 },
        { transform: 'translateX(0)', offset: 0.15 },
        { transform: `translateX(-${overflow}px)`, offset: 0.85 },
        { transform: `translateX(-${overflow}px)`, offset: 1 },
      ],
      {
        duration: Math.max(2600, overflow * 35),
        iterations: Infinity,
        direction: 'alternate',
        easing: 'linear',
      },
    )
  }

  function stop() {
    animation.current?.cancel()
    animation.current = null
  }

  return (
    <span
      className="scrolling-text"
      ref={container}
      onMouseEnter={start}
      onMouseLeave={stop}
      title={text}
    >
      <span ref={content}>{text}</span>
    </span>
  )
}

export interface SongListProps {
  songs: Song[]
  reasons?: Map<string, string>
  empty: string
  activeId?: string
  onPlay: (song: Song) => void
  onDownload: (song: Song) => void
  onPlaylist: (song: Song) => void
  onQueue: (song: Song, playNext: boolean) => void
  onFavorite: (song: Song) => void
  onDislike?: (song: Song) => void
  onHide?: (song: Song) => void
  onArtist?: (artist: string) => void
  onRemove?: (song: Song) => void
  /** When set, rows get a drag handle and can be reordered. */
  onMove?: (from: number, to: number) => void
  removeLabel?: string
  showDownload?: boolean
  downloadingIds?: Set<string>
}

export function SongList({
  songs,
  reasons,
  empty,
  activeId,
  onPlay,
  onDownload,
  onPlaylist,
  onQueue,
  onFavorite,
  onDislike,
  onHide,
  onArtist,
  onRemove,
  onMove,
  removeLabel = 'Remove from playlist',
  showDownload = true,
  downloadingIds,
}: SongListProps) {
  const reorder = useDragReorder(songs.length, (from, to) => onMove?.(from, to))
  if (!songs.length) return <div className="empty-state">{empty}</div>
  return (
    <div className={`song-list ${reorder.dragging ? 'reordering' : ''}`}>
      {songs.map((song, index) => (
        <article
          className={`song-row ${song.id === activeId ? 'active' : ''} ${onMove ? 'reorderable' : ''}`}
          key={song.id}
          ref={reorder.itemRef(index)}
          style={reorder.itemStyle(index)}
        >
          {onMove && (
            <button
              className="drag-handle"
              aria-label={`Move ${song.title} (Alt+↑/↓)`}
              title="Drag to reorder (or Alt+↑/↓)"
              {...reorder.handleProps(index)}
            >
              ⠿
            </button>
          )}
          <button
            className="cover-button"
            onClick={() => onPlay(song)}
            aria-label={`Play ${song.title}`}
          >
            {song.thumbnail ? (
              <img src={song.thumbnail} alt="" loading="lazy" />
            ) : (
              <span aria-hidden="true">♪</span>
            )}
            <span className="play-overlay" aria-hidden="true">
              ▶
            </span>
          </button>
          <div className="song-copy">
            <button onClick={() => onPlay(song)}>
              <strong>
                <ScrollingText text={song.title} />
              </strong>
            </button>
            <button
              className="artist-link"
              onClick={() =>
                onArtist ? onArtist(song.artist) : onPlay(song)
              }
              title={`Open ${song.artist}`}
            >
              {song.artist}
            </button>
            {reasons?.get(song.id) && (
              <small>{reasons.get(song.id)}</small>
            )}
          </div>
          <span className="duration">{formatTime(song.duration)}</span>
          <span
            className="rating-label"
            title={song.rating ? `${song.rating} out of 5` : undefined}
          >
            {song.rating ? `${song.rating}★` : ''}
          </span>
          <button
            className={`icon-button ${song.favorite ? 'selected' : ''}`}
            onClick={() => onFavorite(song)}
            aria-label={
              song.favorite ? `Unfavorite ${song.title}` : `Favorite ${song.title}`
            }
            title="Favorite"
          >
            {song.favorite ? '♥' : '♡'}
          </button>
          {onDislike && (
            <button
              className={`icon-button danger ${song.disliked ? 'selected' : ''}`}
              onClick={() => onDislike(song)}
              aria-label={
                song.disliked ? `Undislike ${song.title}` : `Dislike ${song.title}`
              }
              title="Dislike"
            >
              <ThumbDownIcon filled={song.disliked} />
            </button>
          )}
          {onHide && (
            <button
              className="icon-button"
              onClick={() => onHide(song)}
              aria-label={`Do not show ${song.title} again`}
              title="Do not show again"
            >
              ⊘
            </button>
          )}
          {showDownload && (
            <button
              className="icon-button"
              onClick={() => onDownload(song)}
              disabled={downloadingIds?.has(song.id)}
              aria-label={`Download ${song.title} as MP3`}
              title="Download MP3"
            >
              {downloadingIds?.has(song.id) ? (
                <span className="button-spinner" />
              ) : (
                <DownloadIcon />
              )}
            </button>
          )}
          <button
            className="icon-button"
            onClick={(event) => onQueue(song, event.shiftKey)}
            aria-label={`Add ${song.title} to queue`}
            title="Add to queue (Shift+click to play next)"
          >
            ≡
          </button>
          <button
            className="icon-button"
            onClick={() => onPlaylist(song)}
            aria-label={`Add ${song.title} to playlist`}
            title="Add to playlist"
          >
            ＋
          </button>
          {onRemove && (
            <button
              className="icon-button danger"
              onClick={() => onRemove(song)}
              aria-label={`${removeLabel}: ${song.title}`}
              title={removeLabel}
            >
              ×
            </button>
          )}
        </article>
      ))}
    </div>
  )
}
