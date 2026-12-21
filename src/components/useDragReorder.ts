import { useCallback, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react'

interface DragState {
  from: number
  to: number
  offset: number
  height: number
}

interface Session {
  pointerId: number
  startY: number
  startScroll: number
  scroller: HTMLElement | null
  /** Vertical middle of every item when the drag began (page coordinates). */
  middles: number[]
  height: number
  /** Screen pixels per CSS pixel inside the list (the interface-scale zoom). */
  scale: number
}

function scrollParent(element: HTMLElement | null) {
  for (let node = element?.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY
    if ((overflow === 'auto' || overflow === 'scroll') && node.scrollHeight > node.clientHeight) {
      return node
    }
  }
  return null
}

/**
 * Drag-to-reorder for vertical lists using pointer events. (Tauri's window
 * file-drop handling swallows HTML drag-and-drop on Windows, so the native
 * API is not an option.) Alt+↑/↓ on a handle moves an item by keyboard.
 */
export function useDragReorder(count: number, onMove: (from: number, to: number) => void) {
  const [drag, setDrag] = useState<DragState | null>(null)
  const session = useRef<Session | null>(null)
  const items = useRef(new Map<number, HTMLElement>())

  const itemRef = useCallback(
    (index: number) => (element: HTMLElement | null) => {
      if (element) items.current.set(index, element)
      else items.current.delete(index)
    },
    [],
  )

  const targetFor = (pointerY: number, from: number) => {
    const current = session.current
    if (!current) return from
    const scrolled = (current.scroller?.scrollTop ?? 0) - current.startScroll
    const y = pointerY + scrolled * current.scale
    let to = 0
    current.middles.forEach((middle, index) => {
      if (index !== from && y > middle) to = index >= from ? index : index + 1
    })
    // Moving down past items after `from` lands on that item's slot.
    return Math.max(0, Math.min(count - 1, to))
  }

  const onPointerDown = (index: number) => (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0 || count < 2) return
    event.preventDefault()
    const element = items.current.get(index)
    if (!element) return
    const scroller = scrollParent(element)
    const middles: number[] = []
    for (let position = 0; position < count; position += 1) {
      const rect = items.current.get(position)?.getBoundingClientRect()
      middles.push(rect ? rect.top + rect.height / 2 : Number.POSITIVE_INFINITY)
    }
    const rect = element.getBoundingClientRect()
    // Pointer positions are in screen pixels, but transforms inside a zoomed
    // page are scaled again, so convert them back to the list's own pixels.
    const scale = element.offsetHeight > 0 ? rect.height / element.offsetHeight : 1
    const height = element.offsetHeight + 3
    event.currentTarget.setPointerCapture(event.pointerId)
    session.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startScroll: scroller?.scrollTop ?? 0,
      scroller,
      middles,
      height,
      scale,
    }
    setDrag({ from: index, to: index, offset: 0, height })
  }

  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    const current = session.current
    if (!current || event.pointerId !== current.pointerId || !drag) return
    const scroller = current.scroller
    if (scroller) {
      const bounds = scroller.getBoundingClientRect()
      if (event.clientY < bounds.top + 36) scroller.scrollTop -= 10
      else if (event.clientY > bounds.bottom - 36) scroller.scrollTop += 10
    }
    const scrolled = (scroller?.scrollTop ?? 0) - current.startScroll
    setDrag({
      ...drag,
      offset: (event.clientY - current.startY) / current.scale + scrolled,
      to: targetFor(event.clientY, drag.from),
    })
  }

  const finish = (commit: boolean) => (event: PointerEvent<HTMLElement>) => {
    const current = session.current
    if (!current || event.pointerId !== current.pointerId) return
    session.current = null
    if (commit && drag && drag.to !== drag.from) onMove(drag.from, drag.to)
    setDrag(null)
  }

  const onKeyDown = (index: number) => (event: KeyboardEvent<HTMLElement>) => {
    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
    event.preventDefault()
    event.stopPropagation()
    const to = index + (event.key === 'ArrowUp' ? -1 : 1)
    if (to < 0 || to >= count) return
    onMove(index, to)
    // Keep focus on the moved item's handle after the list re-renders.
    window.requestAnimationFrame(() =>
      items.current.get(to)?.querySelector<HTMLElement>('[data-drag-handle]')?.focus(),
    )
  }

  /** Props for the element that is dragged. */
  const handleProps = (index: number) => ({
    'data-drag-handle': true,
    onPointerDown: onPointerDown(index),
    onPointerMove,
    onPointerUp: finish(true),
    onPointerCancel: finish(false),
    onLostPointerCapture: finish(true),
    onKeyDown: onKeyDown(index),
  })

  /** Style for each list item: the dragged one follows the pointer, the rest make room. */
  const itemStyle = (index: number): CSSProperties | undefined => {
    if (!drag) return undefined
    if (index === drag.from) {
      return {
        transform: `translateY(${drag.offset}px)`,
        zIndex: 5,
        position: 'relative',
        boxShadow: '0 10px 28px rgba(0, 0, 0, 0.45)',
        background: 'var(--panel-raised)',
        transition: 'box-shadow 120ms ease',
      }
    }
    let shift = 0
    if (drag.from < drag.to && index > drag.from && index <= drag.to) shift = -drag.height
    if (drag.from > drag.to && index >= drag.to && index < drag.from) shift = drag.height
    return { transform: `translateY(${shift}px)`, transition: 'transform 140ms ease' }
  }

  return { dragging: drag !== null, itemRef, handleProps, itemStyle }
}
