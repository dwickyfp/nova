/**
 * Period filter (RULES 9a date ranges, frame 45c): presets on the left, a
 * month calendar on the right, start and end at the bottom with the time
 * zone and Apply. Applied, it reads as a chip with the period and a ×.
 */
import { useState } from 'react'
import { CalendarDays, Check, ChevronLeft, ChevronRight, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { FilterChip } from './lake-kit'

export type PeriodPreset =
  | 'hour'
  | 'day'
  | 'week'
  | 'month30'
  | 'thisMonth'
  | 'lastMonth'
  | 'custom'

export type PeriodValue = { preset: PeriodPreset; from: Date; to: Date }

const PRESETS: Array<{ id: Exclude<PeriodPreset, 'custom'>; label: string }> = [
  { id: 'hour', label: 'Last hour' },
  { id: 'day', label: 'Last 24 hours' },
  { id: 'week', label: 'Last 7 days' },
  { id: 'month30', label: 'Last 30 days' },
  { id: 'thisMonth', label: 'This month' },
  { id: 'lastMonth', label: 'Last month' },
]

const WEEKDAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su']

/** The range a preset covers, ending now. */
export function presetRange(
  preset: Exclude<PeriodPreset, 'custom'>,
  now = new Date()
): PeriodValue {
  const hour = 3_600_000
  const from = (ms: number) => new Date(now.getTime() - ms)
  switch (preset) {
    case 'hour':
      return { preset, from: from(hour), to: now }
    case 'day':
      return { preset, from: from(24 * hour), to: now }
    case 'week':
      return { preset, from: from(7 * 24 * hour), to: now }
    case 'month30':
      return { preset, from: from(30 * 24 * hour), to: now }
    case 'thisMonth':
      return { preset, from: new Date(now.getFullYear(), now.getMonth(), 1), to: now }
    case 'lastMonth':
      return {
        preset,
        from: new Date(now.getFullYear(), now.getMonth() - 1, 1),
        to: new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, -1),
      }
  }
}

function startOfDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate())
}

function endOfDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999)
}

/** "Nov 29, 09:12" in the viewer's time zone. */
function stamp(date: Date) {
  return `${date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })}`
}

function periodLabel(value: PeriodValue) {
  const preset = PRESETS.find((item) => item.id === value.preset)
  return preset ? preset.label : `${stamp(value.from)} – ${stamp(value.to)}`
}

function timeZoneName() {
  const part = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' })
    .formatToParts(new Date())
    .find((item) => item.type === 'timeZoneName')
  return part?.value ?? 'Local time'
}

function MonthGrid({
  month,
  from,
  to,
  onPick,
}: {
  month: Date
  from: Date
  to: Date
  onPick: (day: Date) => void
}) {
  const first = new Date(month.getFullYear(), month.getMonth(), 1)
  const lead = (first.getDay() + 6) % 7
  const days = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate()
  const cells: Array<Date | null> = [
    ...Array.from({ length: lead }, () => null),
    ...Array.from(
      { length: days },
      (_, index) => new Date(month.getFullYear(), month.getMonth(), index + 1)
    ),
  ]
  while (cells.length % 7) cells.push(null)
  const weeks = Array.from({ length: cells.length / 7 }, (_, index) =>
    cells.slice(index * 7, index * 7 + 7)
  )
  const start = startOfDay(from).getTime()
  const end = startOfDay(to).getTime()
  return (
    <table className='w-full table-fixed border-collapse' role='grid'>
      <thead>
        <tr className='h-5'>
          {WEEKDAYS.map((day) => (
            <th key={day} scope='col' className='type-caption font-normal text-muted-foreground'>
              {day}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {weeks.map((week, row) => (
          <tr key={row} className='h-[30px]'>
            {week.map((day, column) => {
              if (!day) return <td key={column} />
              const time = day.getTime()
              const edge = time === start || time === end
              const inside = time > start && time < end
              return (
                <td
                  key={column}
                  className={cn('relative p-0 text-center', inside && 'bg-lake-subtle')}
                >
                  {edge && start !== end ? (
                    <span
                      aria-hidden='true'
                      className={cn(
                        'absolute inset-y-0 bg-lake-subtle',
                        time === start ? 'start-1/2 end-0' : 'start-0 end-1/2'
                      )}
                    />
                  ) : null}
                  <button
                    type='button'
                    aria-pressed={edge}
                    aria-label={day.toDateString()}
                    onClick={() => onPick(day)}
                    className={cn(
                      'relative mx-auto inline-flex size-7 items-center justify-center rounded-full type-body tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      edge
                        ? 'bg-lake text-primary-foreground'
                        : 'text-foreground hover:bg-muted'
                    )}
                  >
                    {day.getDate()}
                  </button>
                </td>
              )
            })}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

export function DateRangeFilter({
  label = 'Period',
  value,
  onChange,
}: {
  label?: string
  value: PeriodValue | null
  onChange: (value: PeriodValue | null) => void
}) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<PeriodValue>(() => value ?? presetRange('day'))
  const [month, setMonth] = useState(() => startOfDay(draft.to))
  const [picking, setPicking] = useState(false)

  function openWith(next: boolean) {
    setOpen(next)
    if (next) {
      const start = value ?? presetRange('day')
      setDraft(start)
      setMonth(new Date(start.to.getFullYear(), start.to.getMonth(), 1))
      setPicking(false)
    }
  }

  function pickDay(day: Date) {
    if (!picking) {
      setDraft({ preset: 'custom', from: startOfDay(day), to: endOfDay(day) })
      setPicking(true)
      return
    }
    const from = day < draft.from ? startOfDay(day) : draft.from
    const to = day < draft.from ? endOfDay(draft.from) : endOfDay(day)
    setDraft({ preset: 'custom', from, to })
    setPicking(false)
  }

  const trigger = value ? (
    <button
      type='button'
      aria-haspopup='dialog'
      className='inline-flex h-full items-center gap-1 ps-2 outline-none'
    >
      <span className='text-muted-foreground'>{label}</span>
      <span className='text-foreground'>{periodLabel(value)}</span>
    </button>
  ) : (
    <FilterChip label={label} aria-haspopup='dialog' />
  )

  return (
    <Popover open={open} onOpenChange={openWith}>
      {value ? (
        <span
          className={cn(
            'inline-flex h-[22px] shrink-0 items-center gap-1 rounded-sm border border-border bg-surface pe-1 type-caption',
            open && 'ring-2 ring-ring ring-offset-2'
          )}
        >
          <PopoverTrigger asChild>{trigger}</PopoverTrigger>
          <button
            type='button'
            aria-label={`Clear ${label} filter`}
            onClick={() => onChange(null)}
            className='inline-flex size-4 items-center justify-center rounded-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring'
          >
            <X aria-hidden='true' className='size-3' />
          </button>
        </span>
      ) : (
        <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      )}
      <PopoverContent
        align='start'
        sideOffset={6}
        className='w-[520px] max-w-[calc(100vw-32px)] rounded-lg p-0'
      >
        <div className='flex flex-col sm:flex-row'>
          <div role='listbox' aria-label='Presets' className='flex shrink-0 flex-col gap-px p-1 sm:w-[168px]'>
            {PRESETS.map((preset) => {
              const selected = draft.preset === preset.id
              return (
                <button
                  key={preset.id}
                  type='button'
                  role='option'
                  aria-selected={selected}
                  onClick={() => {
                    const next = presetRange(preset.id)
                    setDraft(next)
                    setMonth(new Date(next.to.getFullYear(), next.to.getMonth(), 1))
                    setPicking(false)
                  }}
                  className={cn(
                    'flex h-7 items-center gap-2 rounded-sm px-2 text-start type-body text-foreground outline-none hover:bg-muted focus-visible:bg-muted',
                    selected && 'bg-muted'
                  )}
                >
                  <span className='flex-1'>{preset.label}</span>
                  {selected ? <Check aria-hidden='true' className='size-3.5 text-lake' /> : null}
                </button>
              )
            })}
            <div className='flex h-[9px] items-center px-1'>
              <div className='h-px w-full bg-border' />
            </div>
            <button
              type='button'
              role='option'
              aria-selected={draft.preset === 'custom'}
              onClick={() => {
                setDraft((current) => ({ ...current, preset: 'custom' }))
                setPicking(false)
              }}
              className={cn(
                'flex h-7 items-center gap-2 rounded-sm px-2 text-start type-body text-foreground outline-none hover:bg-muted focus-visible:bg-muted',
                draft.preset === 'custom' && 'bg-muted'
              )}
            >
              <span className='flex-1'>Custom range</span>
              {draft.preset === 'custom' ? (
                <Check aria-hidden='true' className='size-3.5 text-lake' />
              ) : null}
            </button>
          </div>
          <div className='flex min-w-0 flex-1 flex-col gap-1 border-border px-3 pt-2 pb-2.5 max-sm:border-t sm:border-s'>
            <div className='flex items-center gap-1'>
              <Button
                variant='ghost'
                size='icon-sm'
                aria-label='Previous month'
                onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}
              >
                <ChevronLeft />
              </Button>
              <span className='flex-1 text-center type-body-medium text-foreground'>
                {month.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}
              </span>
              <Button
                variant='ghost'
                size='icon-sm'
                aria-label='Next month'
                onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}
              >
                <ChevronRight />
              </Button>
            </div>
            <MonthGrid month={month} from={draft.from} to={draft.to} onPick={pickDay} />
          </div>
        </div>
        <div className='flex flex-wrap items-center gap-2 border-t border-border px-3 py-[11px]'>
          {(['from', 'to'] as const).map((end, index) => (
            <span key={end} className='contents'>
              {index > 0 ? (
                <ChevronRight aria-hidden='true' className='size-[13px] text-muted-foreground' />
              ) : null}
              <span className='flex h-[26px] w-[140px] items-center gap-1.5 rounded-md border border-input bg-surface px-2'>
                <CalendarDays aria-hidden='true' className='size-[13px] shrink-0 text-muted-foreground' />
                <span className='sr-only'>{end === 'from' ? 'Start' : 'End'}</span>
                <span className='truncate type-body text-foreground tabular-nums'>
                  {stamp(draft[end])}
                </span>
              </span>
            </span>
          ))}
          <span className='ms-auto type-caption text-muted-foreground'>{timeZoneName()}</span>
          <Button
            size='sm'
            disabled={draft.from > draft.to}
            onClick={() => {
              onChange(
                draft.preset === 'custom' ? draft : presetRange(draft.preset)
              )
              setOpen(false)
            }}
          >
            Apply
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
