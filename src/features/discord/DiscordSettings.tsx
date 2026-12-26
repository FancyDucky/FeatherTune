import { useState } from 'react'
import { api } from '../../api'
import type { DiscordController } from './useDiscord'

function Toggle({
  checked,
  onChange,
  label,
}: {
  checked: boolean
  onChange: (value: boolean) => void
  label: string
}) {
  return (
    <button
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`switch ${checked ? 'on' : ''}`}
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  )
}

const PHASE_LABEL = {
  off: 'Off',
  connecting: 'Connecting…',
  online: 'Online',
  error: 'Not connected',
} as const

export function DiscordSettings({ discord }: { discord: DiscordController }) {
  const { status, run, muteLocal, setMuteLocal, volume, setVolume } = discord
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmForget, setConfirmForget] = useState(false)

  if (!status) return null

  const act = async (action: () => Promise<unknown>) => {
    setBusy(true)
    await run(action as () => Promise<void>)
    setBusy(false)
  }

  const online = status.phase === 'online'
  const showSetup = !status.configured

  return (
    <>
      <h2>Discord</h2>
      <p className="settings-help">
        A Discord bot plays what FeatherTune plays in a voice channel, so friends
        hear it without a screen share. Anyone in the server can add songs by
        posting a YouTube link with “play” in the message. Discord doesn't let
        bots join DM calls, so use a server voice channel.
      </p>

      {showSetup ? (
        <div className="discord-setup">
          <ol>
            <li>
              Open the{' '}
              <button className="link-button" onClick={() => void act(api.discordOpenPortal)}>
                Discord Developer Portal
              </button>{' '}
              and press <strong>New Application</strong>. Name it anything,
              for example “FeatherTune”.
            </li>
            <li>
              Open the <strong>Bot</strong> page. Under Privileged Gateway Intents,
              turn on <strong>Message Content Intent</strong> and save.
            </li>
            <li>
              On the same page press <strong>Reset Token</strong>, copy the token
              and paste it below. Keep it secret: it controls the bot.
            </li>
            <li>After connecting, press <strong>Add to server</strong> and pick your server.</li>
          </ol>
          <form
            className="discord-token"
            onSubmit={(event) => {
              event.preventDefault()
              const value = token.trim()
              if (!value) return
              void act(async () => {
                const next = await api.discordConnect(value)
                setToken('')
                return next
              })
            }}
          >
            <input
              className="settings-input"
              type="password"
              value={token}
              onChange={(event) => setToken(event.target.value)}
              placeholder="Bot token"
              aria-label="Discord bot token"
              autoComplete="off"
              spellCheck={false}
            />
            <button className="primary-button" disabled={busy || !token.trim()}>
              Connect
            </button>
          </form>
        </div>
      ) : (
        <>
          <div className="setting-row wrap">
            <div>
              <strong className="discord-state">
                <span className={`status-dot ${status.phase}`} />
                {online && status.botName
                  ? `Online as ${status.botName}`
                  : PHASE_LABEL[status.phase]}
              </strong>
              <small>
                {status.message ??
                  (online
                    ? status.servers.length
                      ? `In ${status.servers.length === 1 ? status.servers[0].name : `${status.servers.length} servers`}.`
                      : 'The bot isn’t in a server yet. Press “Add to server” and choose yours.'
                    : status.enabled
                      ? 'Starting the bot…'
                      : 'The bot is switched off.')}
              </small>
            </div>
            <div className="discord-actions">
              {status.inviteUrl && (
                <button
                  className="secondary-button"
                  onClick={() => void act(api.discordOpenInvite)}
                  disabled={busy}
                >
                  Add to server
                </button>
              )}
              {status.phase === 'off' || status.phase === 'error' ? (
                <button
                  className="primary-button"
                  onClick={() => void act(() => api.discordConnect())}
                  disabled={busy}
                >
                  Connect
                </button>
              ) : (
                <button
                  className="secondary-button"
                  onClick={() => void act(api.discordDisconnect)}
                  disabled={busy}
                >
                  Disconnect
                </button>
              )}
              {confirmForget ? (
                <button
                  className="secondary-button danger"
                  onClick={() => {
                    setConfirmForget(false)
                    void act(api.discordForget)
                  }}
                  disabled={busy}
                >
                  Remove token?
                </button>
              ) : (
                <button
                  className="secondary-button"
                  onClick={() => setConfirmForget(true)}
                  disabled={busy}
                  title="Forget the bot token on this PC"
                >
                  Change token
                </button>
              )}
            </div>
          </div>

          {online && status.voice && (
            <div className="discord-voice playing">
              <div>
                <strong>🔊 Playing in {status.voice.channelName}</strong>
                <small>{status.voice.serverName}</small>
              </div>
              <button
                className="secondary-button"
                onClick={() => void act(api.discordLeave)}
                disabled={busy}
              >
                Leave
              </button>
            </div>
          )}

          {online && status.tabTitle && (
            <div className="discord-voice playing">
              <div>
                <strong>🌐 {status.tabTitle}</strong>
                <small>Playing from your browser, instead of FeatherTune's queue</small>
              </div>
              <button
                className="secondary-button"
                onClick={() => void act(api.discordEndTab)}
                disabled={busy}
              >
                Stop
              </button>
            </div>
          )}

          {online && !status.voice && status.servers.length > 0 && (
            <div className="discord-channels">
              <small>
                Pick a voice channel, or just post a YouTube link with “play” while
                you're in one and the bot will join you.
              </small>
              {status.servers.map((server) => (
                <div key={server.id} className="discord-server">
                  {status.servers.length > 1 && <strong>{server.name}</strong>}
                  {server.channels.length === 0 && (
                    <small>No voice channels the bot can see.</small>
                  )}
                  {server.channels.map((channel) => (
                    <div className="discord-voice" key={channel.id}>
                      <div>
                        <strong>🔈 {channel.name}</strong>
                        <small>
                          {channel.listeners.length
                            ? channel.listeners.join(', ')
                            : 'Nobody here'}
                        </small>
                      </div>
                      <button
                        className="secondary-button"
                        onClick={() => void act(() => api.discordJoin(server.id, channel.id))}
                        disabled={busy}
                      >
                        Join
                      </button>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}

          <div className="setting-row wrap">
            <div>
              <strong>Bot volume</strong>
              <small>How loud the bot plays. Everyone can still adjust it in Discord.</small>
            </div>
            <div className="crossfade-control">
              <input
                type="range"
                min="0"
                max="1"
                step="0.05"
                value={volume}
                onChange={(event) => setVolume(Number(event.target.value))}
                aria-label="Bot volume"
              />
              <span>{Math.round(volume * 100)}%</span>
            </div>
          </div>
          <div className="setting-row wrap">
            <div>
              <strong>Mute this PC while the bot plays</strong>
              <small>You'll hear the music through Discord like everyone else.</small>
            </div>
            <Toggle checked={muteLocal} onChange={setMuteLocal} label="Mute this PC while the bot plays" />
          </div>
          <details className="discord-commands">
            <summary>Chat commands</summary>
            <ul>
              <li><code>play &lt;YouTube link&gt;</code> adds a song (playlist links add up to 100)</li>
              <li><code>play &lt;song name&gt;</code> searches YouTube</li>
              <li><code>skip</code> · <code>back</code> · <code>pause</code> · <code>resume</code> · <code>stop</code></li>
              <li><code>next chapter</code> · <code>previous chapter</code> · <code>chapter 3</code> · <code>chapters</code> move around in long mixes</li>
              <li><code>np</code> shows what's playing, <code>queue</code> what's next</li>
              <li><code>leave</code> disconnects the bot · <code>!help</code> lists these in Discord</li>
            </ul>
          </details>
        </>
      )}
    </>
  )
}
