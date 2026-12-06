import { statusLabel } from '@/components/ui/status-tone'
import { formatDate, formatTime } from '@/lib/datetime'

/** History states in the frame's words: SUCCESS reads Finished, ERROR Failed. */
export function queryStatusLabel(status: string) {
  const key = status.trim().toUpperCase()
  if (key === 'SUCCESS' || key === 'FINISHED') return 'Finished'
  if (key === 'ERROR' || key === 'FAILED') return 'Failed'
  return statusLabel(status)
}

/** "09:14:02" today, "Nov 29 09:14:02" on another day (deployment timezone). */
export function formatStarted(value: string | null | undefined) {
  if (!value) return '—'
  const time = formatTime(value, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
  const day = formatDate(value, { month: 'short', day: 'numeric' })
  return day === formatDate(new Date(), { month: 'short', day: 'numeric' })
    ? time
    : `${day} ${time}`
}

/** A query's run time as frame 51a writes it: "184 ms", "30.0 s", "2m 03s". */
export function formatQueryDuration(ms: number | null | undefined) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  const seconds = Math.round(ms / 1000)
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`
}
