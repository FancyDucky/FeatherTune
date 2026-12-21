import { EQ_BANDS, EQ_LIMIT_DB, EQ_PRESETS, formatBand, presetName } from '../player/audioEngine'
import { MAX_CROSSFADE_SECONDS } from '../player/useAudioPlayer'

interface SoundSettingsProps {
  available: boolean
  leveling: boolean
  crossfade: number
  autoplay: boolean
  equalizer: number[]
  onLeveling: (enabled: boolean) => void
  onCrossfade: (seconds: number) => void
  onAutoplay: (enabled: boolean) => void
  onEqualizer: (gains: number[]) => void
}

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

export function SoundSettings({
  available,
  leveling,
  crossfade,
  autoplay,
  equalizer,
  onLeveling,
  onCrossfade,
  onAutoplay,
  onEqualizer,
}: SoundSettingsProps) {
  const preset = presetName(equalizer)
  return (
    <>
      <h2>Playback</h2>
      {!available && (
        <p className="settings-warning">
          This version of Windows WebView cannot process audio, so volume
          leveling, the equaliser and crossfade are unavailable.
        </p>
      )}
      <div className="setting-row wrap">
        <div>
          <strong>Volume leveling</strong>
          <small>
            Evens out loud and quiet songs. Each song is measured the first time
            it plays and remembered after that.
          </small>
        </div>
        <Toggle checked={leveling} onChange={onLeveling} label="Volume leveling" />
      </div>
      <div className="setting-row wrap">
        <div>
          <strong>Crossfade</strong>
          <small>
            {crossfade === 0
              ? 'Off — songs follow each other with no gap.'
              : `The next song fades in over the last ${crossfade} seconds.`}
          </small>
        </div>
        <div className="crossfade-control">
          <input
            type="range"
            min="0"
            max={MAX_CROSSFADE_SECONDS}
            step="1"
            value={crossfade}
            onChange={(event) => onCrossfade(Number(event.target.value))}
            aria-label="Crossfade length"
            aria-valuetext={crossfade === 0 ? 'Off' : `${crossfade} seconds`}
            disabled={!available}
          />
          <span>{crossfade === 0 ? 'Off' : `${crossfade} s`}</span>
        </div>
      </div>
      <div className="setting-row wrap">
        <div>
          <strong>Autoplay</strong>
          <small>
            When your queue runs out, keep playing similar songs. Repeat must
            be off.
          </small>
        </div>
        <Toggle checked={autoplay} onChange={onAutoplay} label="Autoplay similar songs" />
      </div>

      <div className="equalizer">
        <div className="equalizer-heading">
          <strong>Equaliser</strong>
          <select
            className="settings-select"
            value={preset}
            onChange={(event) => {
              const gains = EQ_PRESETS[event.target.value]
              if (gains) onEqualizer(gains)
            }}
            aria-label="Equaliser preset"
            disabled={!available}
          >
            {Object.keys(EQ_PRESETS).map((name) => (
              <option value={name} key={name}>
                {name}
              </option>
            ))}
            {preset === 'Custom' && <option value="Custom">Custom</option>}
          </select>
          <button
            className="secondary-button"
            onClick={() => onEqualizer(EQ_PRESETS.Flat)}
            disabled={!available || preset === 'Flat'}
          >
            Reset
          </button>
        </div>
        <div className="equalizer-bands">
          {EQ_BANDS.map((band, index) => (
            <label key={band}>
              <span className="band-gain">
                {equalizer[index] > 0 ? '+' : ''}
                {equalizer[index]}
              </span>
              <input
                type="range"
                min={-EQ_LIMIT_DB}
                max={EQ_LIMIT_DB}
                step="1"
                value={equalizer[index]}
                onChange={(event) => {
                  const gains = [...equalizer]
                  gains[index] = Number(event.target.value)
                  onEqualizer(gains)
                }}
                onDoubleClick={() => {
                  const gains = [...equalizer]
                  gains[index] = 0
                  onEqualizer(gains)
                }}
                aria-label={`${formatBand(band)} Hz`}
                aria-valuetext={`${equalizer[index]} dB`}
                disabled={!available}
              />
              <span className="band-label">{formatBand(band)}</span>
            </label>
          ))}
        </div>
        <small className="equalizer-hint">Double-click a slider to reset it. Values are in dB.</small>
      </div>
    </>
  )
}
