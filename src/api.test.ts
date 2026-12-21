import { describe, expect, it } from 'vitest'
import { errorMessage } from './api'

describe('errorMessage', () => {
  it('preserves backend string errors', () => {
    expect(errorMessage('Playback failed')).toBe('Playback failed')
  })

  it('uses messages from Error objects', () => {
    expect(errorMessage(new Error('Network unavailable'))).toBe(
      'Network unavailable',
    )
  })

  it('provides a safe fallback', () => {
    expect(errorMessage({ code: 500 })).toBe('Something went wrong.')
  })
})
