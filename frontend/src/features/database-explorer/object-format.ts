import { formatRelativeTime } from '@/features/dashboard/home-data'

/** Formatting for the explorer object pages (frames 04l–04o). */

/** The browser's IANA zone, sent so "today" and days mean the caller's own. */
export function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const UNITS: Record<string, [string, string]> = {
  second: ['s', 's'],
  minute: ['min', 'min'],
  hour: ['hour', 'hours'],
  day: ['day', 'days'],
}

/**
 * A task schedule in plain words: "Every day at 06:00", "Every 5 min",
 * "Every Monday at 08:00". A cron the words do not cover keeps its expression.
 */
export function describeSchedule(kind: string | null | undefined, expr: string | null | undefined): string {
  if (!kind || kind === 'manual') return 'Runs when started'
  const text = (expr ?? '').trim()
  if (kind === 'interval') {
    const match = /(\d+)\s*([a-z]+?)s?\)?$/i.exec(text)
    const unit = match ? UNITS[match[2].toLowerCase()] : undefined
    if (match && unit) {
      const amount = Number(match[1])
      return `Every ${amount} ${amount === 1 ? unit[0] : unit[1]}`
    }
    return `Every ${text}`
  }
  if (kind === 'cron') {
    const parts = text.split(/\s+/)
    if (parts.length === 5 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1]) && parts[2] === '*' && parts[3] === '*') {
      const time = `${parts[1].padStart(2, '0')}:${parts[0].padStart(2, '0')}`
      if (parts[4] === '*') return `Every day at ${time}`
      if (/^[0-6]$/.test(parts[4])) return `Every ${WEEKDAYS[Number(parts[4])]} at ${time}`
    }
    return `Cron ${text}`
  }
  return 'When a stream has data'
}

/** "Every 1 minute", "Every 30 seconds", "Every 2 hours". */
export function everyInterval(totalSeconds: number): string {
  const [amount, unit] =
    totalSeconds % 3600 === 0 ? [totalSeconds / 3600, 'hour'] : totalSeconds % 60 === 0 ? [totalSeconds / 60, 'minute'] : [totalSeconds, 'second']
  return `Every ${amount} ${unit}${amount === 1 ? '' : 's'}`
}

/** "4 min" and "ago" for a figure with a note (kit `figs` Last run). */
export function agoParts(value: string | null | undefined): [string, string | undefined] {
  if (!value) return ['—', undefined]
  const text = formatRelativeTime(value)
  return text.endsWith(' ago') ? [text.slice(0, -4), 'ago'] : [text, undefined]
}

/** "Today 06:00", or "Dec 4 06:00" for another day. */
export function dayAndTime(value: string, now = new Date()): string {
  const date = new Date(value)
  const time = date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  return date.toDateString() === now.toDateString()
    ? `Today ${time}`
    : `${date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${time}`
}

/** "in 19 h", "in 25 min", "in 3 days". */
export function timeUntil(value: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((new Date(value).getTime() - now) / 60_000))
  if (minutes < 60) return `in ${minutes} min`
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `in ${hours} h` : `in ${Math.round(hours / 24)} days`
}
