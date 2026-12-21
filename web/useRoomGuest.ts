import { useCallback, useEffect, useRef, useState } from 'react'
import { joinAsGuest, type GuestPhase, type JoinedRoom } from '../src/room/guest'
import type { RoomRequest, RoomSong, RoomState } from '../src/room/protocol'

export type { GuestPhase }

/**
 * Joins a FeatherTune room as a guest: follows what the host plays and sends
 * requests back to it.
 */
export function useRoomGuest(roomId: string, name: string) {
  const [phase, setPhase] = useState<GuestPhase>('connecting')
  const [state, setState] = useState<RoomState | null>(null)
  const [clockOffset, setClockOffset] = useState(0)
  const room = useRef<JoinedRoom | null>(null)
  const nameRef = useRef(name)
  nameRef.current = name

  useEffect(() => {
    const joined = joinAsGuest(roomId, {
      phase: (next) => {
        setPhase(next)
        // The host left: whatever it was playing has stopped.
        if (next === 'host-missing') {
          setState((current) => (current ? { ...current, playing: false } : current))
        }
      },
      state: setState,
      clockOffset: setClockOffset,
      name: () => nameRef.current,
    })
    room.current = joined
    return () => {
      room.current = null
      void joined.leave()
    }
  }, [roomId])

  const send = useCallback(
    (action: RoomRequest['action'], song?: RoomSong, position?: number) => {
      room.current?.send({ action, song, position })
    },
    [],
  )

  const searchSongs = useCallback(
    async (query: string) => (room.current ? room.current.search(query) : []),
    [],
  )

  return { phase, state, clockOffset, send, searchSongs }
}
