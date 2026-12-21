import { useState } from 'react'
import { api } from '../../api'
import type { RoomHost } from './useRoomHost'

/** Settings → Listen together: share a link so friends listen in a browser. */
export function RoomSettings({ room }: { room: RoomHost }) {
  const [copied, setCopied] = useState(false)
  const live = room.phase === 'live'

  const copy = async () => {
    if (!room.link) return
    await navigator.clipboard.writeText(room.link)
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }

  return (
    <>
      <h2>Listen together</h2>
      <p className="settings-help">
        Share a link and friends can listen along in their browser, no install needed.
        They hear the same song at the same moment, and can search, add songs and edit
        the queue if you let them. If the Discord bot is in a call, the panel gets a
        “Listen in browser” button too.
      </p>

      <div className="room-card">
        <div className="room-status">
          <span className={`status-dot ${live ? 'online' : room.phase === 'error' ? 'error' : room.phase === 'starting' ? 'connecting' : ''}`} />
          <div>
            <strong>
              {live
                ? `Room open · ${room.listeners.length} listening`
                : room.phase === 'starting'
                  ? 'Opening the room…'
                  : 'Room closed'}
            </strong>
            <small>
              {room.problem ??
                (live
                  ? 'Anyone with the link can join while FeatherTune is open.'
                  : 'Open a room to get a link to share.')}
            </small>
          </div>
          {live ? (
            <button className="secondary-button" onClick={() => void room.stop()}>
              Close room
            </button>
          ) : (
            <button
              className="primary-button"
              disabled={room.phase === 'starting'}
              onClick={() => void room.start()}
            >
              Open room
            </button>
          )}
        </div>

        {live && room.link && (
          <>
            <div className="room-link">
              <input readOnly value={room.link} onFocus={(event) => event.target.select()} />
              <button className="secondary-button" onClick={() => void copy()}>
                {copied ? 'Copied' : 'Copy link'}
              </button>
              <button className="secondary-button" onClick={() => void api.openRoomLink(room.link!)}>
                Open
              </button>
            </div>
            {room.listeners.length > 0 && (
              <ul className="room-listeners">
                {room.listeners.map((listener) => (
                  <li key={listener.peerId}>🎧 {listener.name}</li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>

      <div className="setting-row">
        <div>
          <strong>Listeners can control the music</strong>
          <small>Play, pause, skip, search, add songs and edit the queue.</small>
        </div>
        <button
          role="switch"
          aria-checked={room.guestControl}
          aria-label="Listeners can control the music"
          className={`switch ${room.guestControl ? 'on' : ''}`}
          onClick={() => room.setGuestControl(!room.guestControl)}
        >
          <span />
        </button>
      </div>

      <div className="setting-row">
        <div>
          <strong>Room name</strong>
          <small>What listeners see at the top of the page.</small>
        </div>
        <input
          className="settings-input"
          value={room.hostName}
          maxLength={40}
          onChange={(event) => room.setHostName(event.target.value)}
        />
      </div>

      <div className="setting-row">
        <div>
          <strong>New link</strong>
          <small>The old link stops working. Use it if the link got shared too widely.</small>
        </div>
        <button className="secondary-button" onClick={() => void room.newLink()}>
          Make a new link
        </button>
      </div>
    </>
  )
}
