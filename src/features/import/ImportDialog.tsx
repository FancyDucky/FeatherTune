import { useEffect, useRef, useState } from 'react'
import { listen } from '@tauri-apps/api/event'
import { api, errorMessage } from '../../api'
import type { ImportPreview, ImportProgress, ImportResult, Playlist } from '../../types'

interface ImportDialogProps {
  onClose: () => void
  onOpenPlaylist: (playlist: Playlist) => void
}

type Step =
  | { kind: 'source' }
  | { kind: 'preview'; preview: ImportPreview }
  | { kind: 'importing'; total: number }
  | { kind: 'done'; result: ImportResult; total: number }

export function ImportDialog({ onClose, onOpenPlaylist }: ImportDialogProps) {
  const [step, setStep] = useState<Step>({ kind: 'source' })
  const [source, setSource] = useState('')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [progress, setProgress] = useState<ImportProgress | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const importing = step.kind === 'importing'

  useEffect(() => {
    const pending = listen<ImportProgress>('import-progress', (event) => setProgress(event.payload))
    return () => {
      void pending.then((unlisten) => unlisten())
    }
  }, [])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !importing) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [importing, onClose])

  async function preview(text = source) {
    if (!text.trim()) return
    setBusy(true)
    setError(null)
    try {
      const result = await api.previewImport(text)
      setName(result.name)
      setStep({ kind: 'preview', preview: result })
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  async function runImport(preview: ImportPreview) {
    const total = preview.tracks.length + preview.songs.length
    setStep({ kind: 'importing', total })
    setProgress({ done: preview.songs.length, total, current: '' })
    setError(null)
    try {
      const result = await api.importPlaylist(
        name.trim() || preview.name,
        preview.tracks,
        preview.songs,
      )
      setStep({ kind: 'done', result, total })
    } catch (caught) {
      setError(errorMessage(caught))
      setStep({ kind: 'preview', preview })
    }
  }

  const total = step.kind === 'preview' ? step.preview.tracks.length + step.preview.songs.length : 0
  // Roughly how long matching takes: four searches at a time, ~3 s each.
  const minutes = step.kind === 'preview' ? Math.ceil((step.preview.tracks.length / 4) * 3 / 60) : 0

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !importing) onClose()
      }}
    >
      <section className="playlist-modal import-modal" role="dialog" aria-modal="true" aria-labelledby="import-title">
        <div className="modal-heading">
          <div>
            <p className="eyebrow">New playlist on this PC</p>
            <h2 id="import-title">Import a playlist</h2>
          </div>
          {!importing && (
            <button className="icon-button" onClick={onClose} aria-label="Close import">
              ×
            </button>
          )}
        </div>

        {error && <p className="import-error" role="alert">{error}</p>}

        {step.kind === 'source' && (
          <div className="import-source">
            <label htmlFor="import-text">
              <span>
                Paste a Spotify or YouTube playlist link, or a list of songs
                (one <em>Artist - Title</em> per line).
              </span>
            </label>
            <textarea
              id="import-text"
              value={source}
              onChange={(event) => setSource(event.target.value)}
              placeholder={'https://open.spotify.com/playlist/…\n\nor\n\nDaft Punk - One More Time\nFleetwood Mac - Dreams'}
              rows={7}
              autoFocus
            />
            <p className="import-hint">
              Spotify links read up to the first 100 songs of a public playlist
              or album. For bigger playlists, export them as a CSV (for example
              with Exportify) and open the file here.
            </p>
            <div className="import-actions">
              <input
                ref={fileInput}
                type="file"
                accept=".csv,.txt,text/csv,text/plain"
                hidden
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  event.target.value = ''
                  if (!file) return
                  void file.text().then((text) => {
                    setSource(text)
                    void preview(text)
                  })
                }}
              />
              <button className="secondary-button" onClick={() => fileInput.current?.click()}>
                Open CSV or text file…
              </button>
              <button
                className="primary-button"
                disabled={busy || !source.trim()}
                onClick={() => void preview()}
              >
                {busy ? 'Reading…' : 'Continue'}
              </button>
            </div>
          </div>
        )}

        {step.kind === 'preview' && (
          <div className="import-preview">
            <label>
              Playlist name
              <input value={name} onChange={(event) => setName(event.target.value)} maxLength={150} />
            </label>
            <p>
              Found <strong>{total}</strong> {total === 1 ? 'song' : 'songs'} from{' '}
              {step.preview.source}.
              {step.preview.tracks.length > 0 &&
                ` Each one is matched to a YouTube video, which takes about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`}
            </p>
            <ol className="import-list">
              {[
                ...step.preview.songs.map((song) => ({ title: song.title, artist: song.artist })),
                ...step.preview.tracks,
              ]
                .slice(0, 50)
                .map((track, index) => (
                  <li key={`${track.title}-${index}`}>
                    <strong>{track.title}</strong>
                    {track.artist && <small>{track.artist}</small>}
                  </li>
                ))}
              {total > 50 && <li className="import-more">…and {total - 50} more</li>}
            </ol>
            <div className="import-actions">
              <button className="secondary-button" onClick={() => setStep({ kind: 'source' })}>
                Back
              </button>
              <button
                className="primary-button"
                disabled={!name.trim()}
                onClick={() => void runImport(step.preview)}
              >
                Import {total} {total === 1 ? 'song' : 'songs'}
              </button>
            </div>
          </div>
        )}

        {step.kind === 'importing' && (
          <div className="import-progress" aria-live="polite">
            <p>
              Matching songs on YouTube… {progress?.done ?? 0} of {step.total}
            </p>
            <div className="download-progress-track">
              <span
                style={{
                  width: `${step.total ? ((progress?.done ?? 0) / step.total) * 100 : 0}%`,
                }}
              />
            </div>
            {progress?.current && <small>Looking for {progress.current}</small>}
            <div className="import-actions">
              <button className="secondary-button" onClick={() => void api.cancelImport()}>
                Stop and keep what&apos;s found
              </button>
            </div>
          </div>
        )}

        {step.kind === 'done' && (
          <div className="import-done">
            <p>
              <strong>
                Added {step.result.added} of {step.total}{' '}
                {step.total === 1 ? 'song' : 'songs'}
              </strong>{' '}
              to “{step.result.playlist.name}”
              {step.result.cancelled ? ' (stopped early).' : '.'}
            </p>
            {step.result.missing.length > 0 && (
              <>
                <p>No good match was found for these:</p>
                <ol className="import-list">
                  {step.result.missing.map((track, index) => (
                    <li key={`${track.title}-${index}`}>
                      <strong>{track.title}</strong>
                      {track.artist && <small>{track.artist}</small>}
                    </li>
                  ))}
                </ol>
              </>
            )}
            <div className="import-actions">
              <button className="secondary-button" onClick={onClose}>
                Close
              </button>
              <button
                className="primary-button"
                onClick={() => {
                  onOpenPlaylist(step.result.playlist)
                  onClose()
                }}
              >
                Open playlist
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  )
}
