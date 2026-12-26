/** Small line icons drawn in the text colour, sized to sit in icon buttons. */

const base = {
  width: '1em',
  height: '1em',
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
  className: 'icon',
}

/** A speaker with sound waves for its loudness, or a cross when muted. */
export function SpeakerIcon({ volume, muted }: { volume: number; muted: boolean }) {
  const silent = muted || volume === 0
  return (
    <svg {...base}>
      <path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" fill="currentColor" />
      {silent ? (
        <path d="M16.5 9.5l5 5M21.5 9.5l-5 5" />
      ) : (
        <>
          <path d="M15.5 9.2a4 4 0 0 1 0 5.6" />
          {volume > 0.5 && <path d="M18.3 6.6a7.6 7.6 0 0 1 0 10.8" />}
        </>
      )}
    </svg>
  )
}

/** Discord's face, crossed out when the bot is muted. */
export function DiscordIcon({ muted }: { muted: boolean }) {
  return (
    <svg {...base}>
      <path
        d="M8.5 6.2 9.3 5C7.4 5.3 5.9 5.9 5 6.4 3 9.5 2.3 12.7 2.5 16c1.7 1.4 3.4 2.1 5 2.500l1.2-2.100c2.2.6 4.4.6 6.6 0l1.2 2.100c1.6-.4 3.3-1.1 5-2.5.2-3.3-.5-6.5-2.5-9.6-.9-.5-2.4-1.1-4.3-1.400l.8 1.200c-2.3-.4-4.7-.4-7 0z"
        fill="currentColor"
        strokeWidth={1}
      />
      <g fill="var(--bar)" stroke="none">
        <circle cx="9" cy="12.3" r="1.7" />
        <circle cx="15" cy="12.3" r="1.7" />
      </g>
      {muted && <path d="M4 21 20 3" stroke="var(--danger)" strokeWidth={2.5} />}
    </svg>
  )
}

/** A thumbs-down, filled in when the song is disliked. */
export function ThumbDownIcon({ filled = false }: { filled?: boolean }) {
  return (
    <svg {...base}>
      <path
        d="M17 3h3v11h-3zM17 14l-4 7a2.5 2.5 0 0 1-2.4-3.1L11.4 15H5.7a2 2 0 0 1-2-2.4l1.4-7.2A3 3 0 0 1 8 3h9z"
        fill={filled ? 'currentColor' : 'none'}
      />
    </svg>
  )
}

/** Two arrowheads, for moving a chapter forwards or back. */
export function ChapterIcon({ back = false }: { back?: boolean }) {
  return (
    <svg {...base}>
      <path
        d={back ? 'M12 6v12l-8-6zM20 6v12l-8-6z' : 'M4 6v12l8-6zM12 6v12l8-6z'}
        fill="currentColor"
      />
    </svg>
  )
}

/** An arrow pointing down onto a line. */
export function DownloadIcon() {
  return (
    <svg {...base}>
      <path d="M12 3.5v12M7 11l5 5 5-5M5 20.5h14" />
    </svg>
  )
}
