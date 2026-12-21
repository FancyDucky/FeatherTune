/** Formats seconds as m:ss, or h:mm:ss for long mixes. */
export function formatTime(value: number | null) {
  if (!value || !Number.isFinite(value)) return '—'
  const hours = Math.floor(value / 3600)
  const minutes = Math.floor((value % 3600) / 60)
  const seconds = Math.floor(value % 60)
  const tail = `${String(seconds).padStart(2, '0')}`
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${tail}`
    : `${minutes}:${tail}`
}
