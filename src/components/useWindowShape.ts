import { useEffect, useState } from 'react'

export interface WindowShape {
  width: 'wide' | 'narrow' | 'tiny'
  short: boolean
}

/** What fits in a window of this many pixels with text at `scale`. */
export function windowShape(width: number, height: number, scale: number): WindowShape {
  const room = width / scale
  return {
    width: room <= 700 ? 'tiny' : room <= 900 ? 'narrow' : 'wide',
    short: height / scale <= 640,
  }
}

/**
 * How much room the interface has. Media queries can't tell: they ignore the
 * text size setting, and large text in a big window is as cramped as a small
 * window.
 */
export function useWindowShape(scale: number) {
  const [shape, setShape] = useState(() => windowShape(innerWidth, innerHeight, scale))
  useEffect(() => {
    const measure = () =>
      setShape((old) => {
        const next = windowShape(innerWidth, innerHeight, scale)
        return old.width === next.width && old.short === next.short ? old : next
      })
    measure()
    addEventListener('resize', measure)
    return () => removeEventListener('resize', measure)
  }, [scale])
  return shape
}
