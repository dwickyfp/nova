import { api } from '@/lib/api-client'

/** When the maintenance worker refreshes a view; null refreshes only on request. */
export type FeatureSchedule = { every_minutes: number } | { daily_at: string } | null

/** Frame 19: one Feature View with what it serves and how fresh it is. */
export type FeatureViewRow = {
  name: string
  entity_id: string
  features: number
  /** Seconds since the served version was built; null before the first build. */
  age_seconds: number | null
  built_at: string | null
  online: boolean
  owner: string
  status: 'fresh' | 'stale' | 'running'
  models: number
  schedule: FeatureSchedule
}

export type FeatureOverview = { views: FeatureViewRow[]; features: number }

/** Frame 19a: one feature column, measured on the served table. */
export type FeatureRow = {
  name: string
  view: string
  entity_id: string
  type: string | null
  description: string | null
  /** Share of nulls, 0 to 1. */
  nulls: number | null
  models: number
}

/** Frame 19b: one view's schedule and its latest run. */
export type ScheduleRow = {
  view: string
  schedule: string
  last_run: string | null
  duration_seconds: number | null
  rows: number | null
  next_run: string | null
  status: 'succeeded' | 'failed' | 'running' | null
  error: string | null
  serving_age_seconds: number | null
  can_run: boolean
}

export type Materialization = {
  online_views: number
  online_in_sync: number
  runs_24h: number
  failed_24h: number
  rows_24h: number
  schedules: ScheduleRow[]
}

/** Frame 19c: the source's columns, read as the caller's role. */
export type SourcePreview = {
  relation: string
  as_role: string | null
  elapsed_ms: number
  columns: { name: string; type: string; description: string | null; sample: string | null }[]
}

export type FeatureEntity = {
  id: string
  name: string
  description?: string
  relation: string | null
  key_columns: string[]
}

export const featureStoreApi = {
  overview: () => api.get<FeatureOverview>('/features/overview'),
  features: () => api.get<FeatureRow[]>('/features/features'),
  materialization: () => api.get<Materialization>('/features/materialization'),
  preview: (relation: string) => api.post<SourcePreview>('/features/preview', { source_relation: relation }),
  setSchedule: (name: string, schedule: FeatureSchedule) =>
    api.put(`/features/views/${encodeURIComponent(name)}/schedule`, { schedule }),
  runAgain: (name: string) =>
    api.post<{ version: number }>(`/features/views/${encodeURIComponent(name)}/refresh?activate=true`),
}

/** "15 min", "1 h", "1 d", "3 d" (frame 19 Freshness). */
export function ageShort(seconds: number): string {
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))} min`
  if (seconds < 86400) return `${Math.round(seconds / 3600)} h`
  return `${Math.round(seconds / 86400)} d`
}

/** "3 days", "5 hours", "20 minutes" (frame 19b error card). */
export function ageWords(seconds: number): string {
  const [value, unit] = seconds < 3600 ? [Math.max(1, Math.round(seconds / 60)), 'minute']
    : seconds < 86400 ? [Math.round(seconds / 3600), 'hour'] : [Math.round(seconds / 86400), 'day']
  return `${value} ${unit}${value === 1 ? '' : 's'}`
}

/** "42 s", "1 m 08 s" (frame 19b Duration). */
export function durationText(seconds: number): string {
  const whole = Math.round(seconds)
  if (whole < 60) return `${whole} s`
  return `${Math.floor(whole / 60)} m ${String(whole % 60).padStart(2, '0')} s`
}

/** "1.2M", "18,204" (frame 19b Rows). */
export function rowsText(rows: number): string {
  if (rows >= 1_000_000) return `${(rows / 1_000_000).toFixed(1)}M`
  return rows.toLocaleString('en-US')
}

/** "09:45" in the viewer's clock. */
export function clockText(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
}

/** "10:00" today, "Tomorrow 02:00", or "Dec 3 02:00". */
export function nextRunText(iso: string, now = new Date()): string {
  const at = new Date(iso)
  const day = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime()
  const days = Math.round((day(at) - day(now)) / 86_400_000)
  if (days <= 0) return clockText(iso)
  if (days === 1) return `Tomorrow ${clockText(iso)}`
  return `${at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${clockText(iso)}`
}

/** The Refresh choices of frame 19c and the view drawer. */
export const REFRESH_CHOICES: { value: string; label: string; schedule: FeatureSchedule }[] = [
  { value: '15', label: 'Every 15 minutes', schedule: { every_minutes: 15 } },
  { value: '30', label: 'Every 30 minutes', schedule: { every_minutes: 30 } },
  { value: '60', label: 'Every hour', schedule: { every_minutes: 60 } },
  { value: '360', label: 'Every 6 hours', schedule: { every_minutes: 360 } },
  { value: '720', label: 'Every 12 hours', schedule: { every_minutes: 720 } },
  { value: 'daily-02', label: 'Every day at 02:00', schedule: { daily_at: '02:00' } },
  { value: 'daily-06', label: 'Every day at 06:00', schedule: { daily_at: '06:00' } },
  { value: 'manual', label: 'Only when I refresh it', schedule: null },
]

/** The choices for a view, with its own daily time when the list lacks it. */
export function refreshChoices(schedule: FeatureSchedule) {
  const value = refreshValue(schedule)
  if (!schedule || REFRESH_CHOICES.some((choice) => choice.value === value)) return REFRESH_CHOICES
  const time = 'daily_at' in schedule ? schedule.daily_at : ''
  return [...REFRESH_CHOICES.slice(0, -1), { value, label: `Every day at ${time}`, schedule }, REFRESH_CHOICES[REFRESH_CHOICES.length - 1]]
}

export function refreshValue(schedule: FeatureSchedule): string {
  if (!schedule) return 'manual'
  if ('every_minutes' in schedule) return String(schedule.every_minutes)
  return `daily-${schedule.daily_at.slice(0, 2)}${schedule.daily_at.endsWith(':00') ? '' : schedule.daily_at.slice(2)}`
}
