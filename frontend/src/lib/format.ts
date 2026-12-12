import { formatDateTime as formatZonedDateTime } from '@/lib/datetime'

/**
 * Display formatting shared by the monitoring and cluster screens, so a
 * duration, a count or a timestamp reads the same on every page. Timestamps
 * go through `@/lib/datetime` and stay pinned to the deployment timezone.
 */

const EMPTY = '—'

/** `63` → `1m 03s`, `3900` → `1h 05m`: two digits once a larger unit shows, as the frames print it. */
function formatElapsedSeconds(totalSeconds: number): string {
  const total = Math.round(totalSeconds)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const pad = (value: number) => String(value).padStart(2, '0')
  return hours ? `${hours}h ${pad(minutes)}m` : `${minutes}m ${pad(total % 60)}s`
}

/**
 * The one duration format of the product, from milliseconds, as the frames
 * print it: `212 ms`, `1.4 s`, `48 s`, `1m 03s`, `1h 05m`. A space sits
 * before a single unit; seconds keep one decimal below a minute. A missing or
 * negative span shows a dash.
 */
export function formatDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return EMPTY
  if (Math.round(ms) < 1000) return `${Math.round(ms)} ms`
  const seconds = Number((ms / 1000).toFixed(1))
  if (seconds < 60) return `${seconds} s`
  return formatElapsedSeconds(ms / 1000)
}

/** The same format for a span counted in seconds: `45 s`, `2m 05s`, `1h 02m`. */
export function formatSeconds(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return EMPTY
  return formatDuration(seconds * 1000)
}

/** `Mar 4, 09:15 AM`, or with `seconds` `Mar 4, 09:15:07 AM`. */
export function formatDateTime(
  value: string | number | Date | null | undefined,
  { seconds = false }: { seconds?: boolean } = {}
): string {
  return formatZonedDateTime(
    value,
    {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      ...(seconds ? { second: '2-digit' } : {}),
    },
    EMPTY
  )
}

/** Cuts long text at `max` characters and marks the cut. */
export function truncate(value: string, max = 80): string {
  if (value.length <= max) return value
  return `${value.slice(0, max).trimEnd()}...`
}

/** `12,345`, or with `compact` `12.3K` / `4.5M`. */
export function formatNumber(
  value: number | null | undefined,
  { compact = false }: { compact?: boolean } = {}
): string {
  if (value == null || !Number.isFinite(value)) return EMPTY
  if (compact && Math.abs(value) >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1)}M`
  }
  if (compact && Math.abs(value) >= 1_000) {
    return `${(value / 1_000).toFixed(1)}K`
  }
  return value.toLocaleString()
}
