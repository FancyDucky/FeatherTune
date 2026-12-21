import { useState, type FormEvent } from 'react'
import { api } from '../../api'
import { WEB_APP_URL, roomIdFromText } from '../../room/protocol'
import type { RoomHost } from './useRoomHost'
import type { RoomListener } from './useRoomListener'

/**
 * The Listen together page: host a room others join from a link, or join
 * someone else's, here, in a browser, or through the Discord bot.
 */
export function ListenTogether({
  room,
  listener,
  onJoin,
}: {
  room: RoomHost
  listener: RoomListener
  onJoin: (roomId: string) => Promise<void>
}) {
  return (
    <>
      <p className="settings-help">
        Everyone in a room hears the same song at the same moment: in FeatherTune, in a
        browser with no install, and in Discord voice through the bot. Host your own room,
        or join someone else's.
      </p>
      <JoinCard room={room} listener={listener} onJoin={onJoin} />
      <HostCard room={room} />
      <div className="setting-row">
        <div>
          <strong>No FeatherTune?</strong>
          <small>
            Friends can host from a browser or the Chrome and Edge extension.
          </small>
        </div>
        <button className="secondary-button" onClick={() => void api.openRoomLink(WEB_APP_URL)}>
          Web app
        </button>
      </div>
    </>
  )
}

function JoinCard({
  room,
  listener,
  onJoin,
}: {
  room: RoomHost
  listener: RoomListener
  onJoin: (roomId: string) => Promise<void>
}) {
  const [text, setText] = useState('')
  const roomId = roomIdFromText(text)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!roomId) return
    await onJoin(roomId)
    setText('')
  }

  if (listener.active) {
    const connected = listener.phase === 'connected'
    return (
      <div className="room-card">
        <h3>Join a room</h3>
        <div className="room-status">
          <span
            className={`status-dot ${connected ? 'online' : listener.phase === 'host-missing' ? 'error' : 'connecting'}`}
          />
          <div>
            <strong>
              {connected
                ? `Listening to ${listener.hostName ?? 'a room'}`
                : listener.phase === 'connecting'
                  ? 'Joining the room…'
                  : "The room's host is offline"}
            </strong>
            <small>
              Your buttons and queue ask the host. Your own queue comes back when you leave.
            </small>
          </div>
          <button className="secondary-button" onClick={() => void listener.leave()}>
            Leave
          </button>
        </div>
      </div>
    )
  }

  return (
    <form className="room-card" onSubmit={(event) => void submit(event)}>
      <h3>Join a room</h3>
      <div className="room-link">
        <input
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="Paste a room link or code"
          aria-label="Room link or code"
        />
        <button className="primary-button" type="submit" disabled={!roomId}>
          Join
        </button>
      </div>
      <small className="room-hint">
        {text.trim() && !roomId
          ? "That doesn't look like a room link or code."
          : room.phase === 'live'
            ? 'Joining a room closes your own.'
            : 'You can also paste it into the search box, or type join and the link in Discord.'}
      </small>
    </form>
  )
}

function HostCard({ room }: { room: RoomHost }) {
  const [copied, setCopied] = useState<'link' | 'code' | null>(null)
  const live = room.phase === 'live'

  const copy = async (what: 'link' | 'code') => {
    const value = what === 'link' ? room.link : room.roomId
    if (!value) return
    await navigator.clipboard.writeText(value)
    setCopied(what)
    window.setTimeout(() => setCopied(null), 1500)
  }

  return (
    <>
      <div className="room-card">
        <h3>Host a room</h3>
        <div className="room-status">
          <span
            className={`status-dot ${live ? 'online' : room.phase === 'error' ? 'error' : room.phase === 'starting' ? 'connecting' : ''}`}
          />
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
                  ? 'Anyone with the link or code can join while FeatherTune is open.'
                  : 'Open a room to get a link and code to share. If the Discord bot is in a call, its panel gets a “Listen in browser” button.')}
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
              <button className="secondary-button" onClick={() => void copy('link')}>
                {copied === 'link' ? 'Copied' : 'Copy link'}
              </button>
              <button
                className="secondary-button"
                onClick={() => void api.openRoomLink(room.link!)}
              >
                Open
              </button>
            </div>
            <div className="room-code">
              <span>Room code</span>
              <code>{room.roomId}</code>
              <button className="secondary-button" onClick={() => void copy('code')}>
                {copied === 'code' ? 'Copied' : 'Copy code'}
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
          <small>The old link and code stop working. Use it if they got shared too widely.</small>
        </div>
        <button className="secondary-button" onClick={() => void room.newLink()}>
          Make a new link
        </button>
      </div>
    </>
  )
}
