import { formatDuration } from '@/lib/format'
import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowDown, ChevronDown, ChevronLeft, ChevronRight, CircleX, Search, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { StatusBadge, type StatusTone } from '@/components/ui/status-badge'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { SegmentedFilter } from '@/features/intelligence/lake-kit'
import {
  FilterChip,
  FilterPopover,
  InitialsAvatar,
  type Tone,
} from '@/features/monitoring/components/lake-kit'
import { observabilityApi, type SessionRow } from '@/features/agents/api'
import { ThreadTraceView } from './thread-trace-view'

/**
 * Frame O1: conversations with the agent, grouped by person. Everyone sees
 * their own; a security administrator sees everyone's (read-only, audited).
 * Opening a row shows its trace.
 */
type Status = NonNullable<SessionRow['status']>
const STATUS: Record<Status, { tone: StatusTone; label: string }> = {
  guard_refused: { tone: 'warning', label: 'Guard refused' },
  step_failed: { tone: 'danger', label: 'Step failed' },
  running: { tone: 'info', label: 'Running' },
  completed: { tone: 'success', label: 'Completed' },
}
const DATES = [
  { value: '1', label: 'Last 24 hours' },
  { value: '7', label: 'Last 7 days' },
  { value: '30', label: 'Last 30 days' },
] as const
const GROUP_TONES: Tone[] = ['lake', 'green', 'amber', 'teal', 'rose', 'slate']
const PAGE_SIZES = [10, 25, 50]

const DAY = 86_400_000

/** "Just now", "Today, 09:14", "Yesterday, 17:02", "Mon, 16:05", then "Nov 28, 16:05". */
function lastUpdated(value: string, now = Date.now()): string {
  const at = new Date(value)
  if (now - at.getTime() < 60_000) return 'Just now'
  const time = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  const days = Math.ceil((start.getTime() - at.getTime()) / DAY)
  if (at.getTime() >= start.getTime()) return `Today, ${time}`
  if (days <= 1) return `Yesterday, ${time}`
  if (days < 7) return `${at.toLocaleDateString('en-US', { weekday: 'short' })}, ${time}`
  return `${at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${time}`
}

/** A short conversation id: the stored one when it is short, else its first 8 characters. */
function shortId(id: string) {
  return id.length <= 12 ? id : id.slice(0, 8)
}

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`

type Line = { kind: 'group'; person: string } | { kind: 'row'; row: SessionRow }

export function AgentObservabilityTab({ agentId, agentName }: { agentId: string; agentName?: string }) {
  const [openThread, setOpenThread] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [groupBy, setGroupBy] = useState<'none' | 'person'>('person')
  const [days, setDays] = useState<string | null>('7')
  const [people, setPeople] = useState<string[]>([])
  const [roles, setRoles] = useState<string[]>([])
  const [statuses, setStatuses] = useState<string[]>([])
  const [models, setModels] = useState<string[]>([])
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState(10)

  const sessionsQuery = useQuery({
    queryKey: ['agents', 'observability', 'sessions', agentId],
    queryFn: () => observabilityApi.sessions(agentId, 500),
  })
  const all = useMemo(() => sessionsQuery.data?.sessions ?? [], [sessionsQuery.data])

  const rows = useMemo(() => {
    const term = search.trim().toLowerCase()
    const since = days ? Date.now() - Number(days) * DAY : null
    return all
      .filter((s) => since === null || new Date(s.updated_at).getTime() >= since)
      .filter((s) => !people.length || people.includes(s.user_name))
      .filter((s) => !roles.length || roles.includes(s.active_role ?? ''))
      .filter((s) => !statuses.length || statuses.includes(s.status ?? 'completed'))
      .filter((s) => !models.length || models.includes(s.model_name ?? ''))
      .filter(
        (s) =>
          !term ||
          s.first_input.toLowerCase().includes(term) ||
          s.user_name.toLowerCase().includes(term) ||
          s.thread_id.toLowerCase().includes(term)
      )
      .sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime())
  }, [all, search, days, people, roles, statuses, models])

  // People with the most conversations first, then the most tokens.
  const groups = useMemo(() => {
    const map = new Map<string, { rows: SessionRow[]; tokens: number }>()
    for (const row of rows) {
      const entry = map.get(row.user_name) ?? { rows: [], tokens: 0 }
      entry.rows.push(row)
      entry.tokens += row.total_tokens
      map.set(row.user_name, entry)
    }
    return [...map.entries()].sort(
      ([, a], [, b]) => b.rows.length - a.rows.length || b.tokens - a.tokens
    )
  }, [rows])
  const toneOf = useMemo(
    () => new Map(groups.map(([person], index) => [person, GROUP_TONES[index % GROUP_TONES.length]])),
    [groups]
  )

  // A page counts the rows it draws: person rows and conversations.
  const lines = useMemo<Line[]>(() => {
    if (groupBy === 'none') return rows.map((row) => ({ kind: 'row', row }))
    return groups.flatMap(([person, group]) => [
      { kind: 'group', person } as Line,
      ...(collapsed.has(person) ? [] : group.rows.map((row) => ({ kind: 'row', row }) as Line)),
    ])
  }, [groupBy, rows, groups, collapsed])
  const pageCount = Math.max(1, Math.ceil(lines.length / pageSize))
  const current = Math.min(page, pageCount - 1)
  const shown = lines.slice(current * pageSize, (current + 1) * pageSize)
  const shownPeople = new Set(shown.flatMap((line) => (line.kind === 'group' ? [line.person] : [line.row.user_name])))
  const shownRows = shown.filter((line) => line.kind === 'row').length

  const options = (values: (string | null | undefined)[]) => {
    const counts = new Map<string, number>()
    for (const value of values) if (value) counts.set(value, (counts.get(value) ?? 0) + 1)
    return [...counts.entries()].map(([value, n]) => ({ value, count: n }))
  }
  const reset = () => setPage(0)

  if (openThread) {
    return <ThreadTraceView agentId={agentId} agentName={agentName} threadId={openThread} onClose={() => setOpenThread(null)} />
  }

  const total = rows.length
  const personCount = new Set(all.map((row) => row.user_name)).size
  const filtering = Boolean(search || days || people.length || roles.length || statuses.length || models.length)

  return (
    // Fits the tab: the heading and pager stay put and only the rows scroll.
    <div className='flex min-h-0 flex-1 flex-col gap-3'>
      <div className='flex shrink-0 flex-wrap items-center justify-between gap-3'>
        <div className='flex flex-col gap-0.5'>
          <h2 className='type-title-section text-foreground'>Conversations</h2>
          <p className='type-caption text-muted-foreground tabular-nums'>
            {sessionsQuery.isLoading
              ? 'Loading'
              : `${count(all.length, 'conversation')} from ${count(personCount, 'person', 'people')} · newest first`}
          </p>
        </div>
        <div className='relative w-64'>
          <Search
            aria-hidden='true'
            className='pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground'
          />
          <Input
            value={search}
            onChange={(e) => {
              setSearch(e.target.value)
              reset()
            }}
            placeholder='Search by input, user, or id'
            className='ps-8'
            aria-label='Search conversations'
          />
        </div>
      </div>
      <div className='flex shrink-0 flex-wrap items-center gap-2'>
        <DateFilter value={days} onChange={(value) => { setDays(value); reset() }} />
        <FilterPopover label='Person' avatar options={options(all.map((s) => s.user_name))} value={people}
          onChange={(value) => { setPeople(value); reset() }} />
        <FilterPopover label='Role' mono options={options(all.map((s) => s.active_role))} value={roles}
          onChange={(value) => { setRoles(value); reset() }} />
        <FilterPopover label='Status'
          options={options(all.map((s) => s.status ?? 'completed')).map((o) => ({ ...o, label: STATUS[o.value as Status]?.label ?? o.value }))}
          value={statuses} onChange={(value) => { setStatuses(value); reset() }} />
        <FilterPopover label='Model' mono options={options(all.map((s) => s.model_name))} value={models}
          onChange={(value) => { setModels(value); reset() }} />
        <div className='flex-1' />
        <span className='type-caption text-muted-foreground'>Group by</span>
        <SegmentedFilter
          label='Group conversations by'
          value={groupBy}
          onChange={(value) => {
            setGroupBy(value)
            reset()
          }}
          items={[
            { value: 'none', label: 'None' },
            { value: 'person', label: 'Person' },
          ]}
        />
      </div>

      {sessionsQuery.isLoading ? (
        <Skeleton className='h-64 w-full' />
      ) : sessionsQuery.isError ? (
        <div role='alert' className='flex items-start gap-2 rounded-lg bg-status-danger-bg px-3 py-2.5'>
          <CircleX aria-hidden='true' className='mt-px size-4 shrink-0 text-status-danger' />
          <div className='flex flex-1 flex-col gap-2'>
            <p className='type-body text-ink-secondary'>Could not load conversations. Retry in a moment.</p>
            <div>
              <Button variant='outline' size='sm' onClick={() => void sessionsQuery.refetch()}>
                Retry
              </Button>
            </div>
          </div>
        </div>
      ) : total === 0 ? (
        <div className='rounded-xl border border-border px-4 py-8 text-center type-body text-muted-foreground'>
          {filtering
            ? 'No conversation matches these filters.'
            : 'No conversations yet. Chat with this agent in LakeStudio.'}
        </div>
      ) : (
        <>
          <div className='flex min-h-0 shrink flex-col overflow-hidden rounded-xl border border-border bg-surface [&_[data-slot=table-container]]:min-h-0 [&_[data-slot=table-container]]:flex-1'>
            <Table className='table-fixed [&_td]:h-[42px]'>
              <TableHeader>
                <TableRow>
                  <TableHead className='sticky top-0 z-10 bg-surface'>Conversation</TableHead>
                  {groupBy === 'none' ? <TableHead className='sticky top-0 z-10 w-40 bg-surface'>Person</TableHead> : null}
                  <TableHead className='sticky top-0 z-10 w-[112px] bg-surface'>Role</TableHead>
                  <TableHead className='sticky top-0 z-10 w-16 bg-surface text-end'>Turns</TableHead>
                  <TableHead className='sticky top-0 z-10 w-[84px] bg-surface text-end'>Tool calls</TableHead>
                  <TableHead className='sticky top-0 z-10 w-[92px] bg-surface text-end'>Tokens</TableHead>
                  <TableHead className='sticky top-0 z-10 w-[84px] bg-surface text-end'>Duration</TableHead>
                  <TableHead className='sticky top-0 z-10 w-32 bg-surface'>Status</TableHead>
                  <TableHead className='sticky top-0 z-10 w-[132px] bg-surface' aria-sort='descending'>
                    <span className='flex items-center justify-between'>
                      Last updated
                      <ArrowDown aria-hidden='true' className='size-3.5 text-ink-secondary' />
                    </span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {shown.map((line) => {
                  if (line.kind === 'group') {
                    const group = groups.find(([person]) => person === line.person)?.[1]
                    const open = !collapsed.has(line.person)
                    return (
                      <TableRow key={`group-${line.person}`} className='bg-subtle hover:bg-subtle [&>td]:h-8'>
                        <TableCell colSpan={8} className='ps-2.5'>
                          <button
                            type='button'
                            aria-expanded={open}
                            onClick={() =>
                              setCollapsed((prev) => {
                                const next = new Set(prev)
                                if (next.has(line.person)) next.delete(line.person)
                                else next.add(line.person)
                                return next
                              })
                            }
                            className='flex items-center gap-2 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring'
                          >
                            <ChevronDown
                              aria-hidden='true'
                              className={cn('size-3 text-muted-foreground transition-transform', !open && '-rotate-90')}
                            />
                            <InitialsAvatar name={line.person} tone={toneOf.get(line.person)} />
                            <span className='type-body-medium text-foreground'>{line.person}</span>
                            <span className='type-caption text-muted-foreground tabular-nums'>
                              {count(group?.rows.length ?? 0, 'conversation')} · {(group?.tokens ?? 0).toLocaleString()} tokens
                            </span>
                          </button>
                        </TableCell>
                      </TableRow>
                    )
                  }
                  const row = line.row
                  const status = STATUS[row.status ?? 'completed']
                  const sub = [shortId(row.thread_id), row.attachments ? count(row.attachments, 'file attached', 'files attached') : null]
                    .filter(Boolean)
                    .join(' · ')
                  return (
                    <TableRow
                      key={row.thread_id}
                      tabIndex={0}
                      className='cursor-pointer outline-none focus-visible:bg-selected hover:bg-selected'
                      onClick={() => setOpenThread(row.thread_id)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          setOpenThread(row.thread_id)
                        }
                      }}
                    >
                      <TableCell className={cn(groupBy === 'person' && 'ps-[30px]')}>
                        <div className='min-w-0'>
                          <div className='truncate type-body text-foreground'>{row.first_input || row.title || 'No input recorded'}</div>
                          <div className='truncate type-caption text-muted-foreground'>{sub}</div>
                        </div>
                      </TableCell>
                      {groupBy === 'none' ? (
                        <TableCell>
                          <span className='flex min-w-0 items-center gap-2'>
                            <InitialsAvatar name={row.user_name} tone={toneOf.get(row.user_name)} />
                            <span className='truncate'>{row.user_name}</span>
                          </span>
                        </TableCell>
                      ) : null}
                      <TableCell className='truncate type-mono text-ink-secondary'>{row.active_role ?? '—'}</TableCell>
                      <TableCell className='text-end tabular-nums'>{row.turns ?? row.message_count}</TableCell>
                      <TableCell className='text-end tabular-nums'>{row.tool_calls ?? '—'}</TableCell>
                      <TableCell className='text-end tabular-nums'>{row.total_tokens.toLocaleString()}</TableCell>
                      <TableCell className='text-end tabular-nums'>
                        {formatDuration(row.duration_ms)}
                      </TableCell>
                      <TableCell>
                        <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
                      </TableCell>
                      <TableCell className='text-ink-secondary'>{lastUpdated(row.updated_at)}</TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
            <div className='flex h-9 shrink-0 items-center gap-2 border-t border-border ps-3 pe-2.5'>
              <span className='type-caption text-muted-foreground tabular-nums'>
                {groupBy === 'person'
                  ? `${shownPeople.size} of ${count(groups.length, 'person', 'people')} · ${shownRows} of ${count(total, 'conversation')}`
                  : `${shownRows} of ${count(total, 'conversation')}`}
              </span>
              <div className='flex-1' />
              <span className='hidden type-caption text-muted-foreground sm:inline'>Rows per page</span>
              <Select value={String(pageSize)} onValueChange={(value) => { setPageSize(Number(value)); reset() }}>
                <SelectTrigger size='sm' aria-label='Rows per page' className='w-[60px] type-caption'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PAGE_SIZES.map((size) => (
                    <SelectItem key={size} value={String(size)}>{size}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <span className='type-caption text-ink-secondary tabular-nums'>
                Page {current + 1} of {pageCount}
              </span>
              <Button variant='outline' size='icon-sm' aria-label='Previous page' disabled={current === 0}
                onClick={() => setPage(current - 1)}>
                <ChevronLeft />
              </Button>
              <Button variant='outline' size='icon-sm' aria-label='Next page' disabled={current >= pageCount - 1}
                onClick={() => setPage(current + 1)}>
                <ChevronRight />
              </Button>
            </div>
          </div>
          <p className='shrink-0 type-caption text-muted-foreground'>
            Open a conversation to see each step the agent took: planning, the context it loaded,
            tool calls and the model&apos;s output.
          </p>
        </>
      )}
    </div>
  )
}

/** The Date filter is always set to a window, or cleared to all time. */
function DateFilter({ value, onChange }: { value: string | null; onChange: (value: string | null) => void }) {
  const [open, setOpen] = useState(false)
  const label = DATES.find((date) => date.value === value)?.label
  const menu = (
    <PopoverContent align='start' sideOffset={4} className='w-44 p-1'>
      <div role='radiogroup' aria-label='Date' className='flex flex-col'>
        {[...DATES, { value: null, label: 'All time' }].map((date) => (
          <button
            key={date.label}
            type='button'
            role='radio'
            aria-checked={date.value === value}
            onClick={() => {
              onChange(date.value)
              setOpen(false)
            }}
            className={cn(
              'flex h-7 items-center rounded-sm px-2 text-start type-body outline-none hover:bg-subtle focus-visible:bg-subtle',
              date.value === value && 'bg-subtle'
            )}
          >
            {date.label}
          </button>
        ))}
      </div>
    </PopoverContent>
  )
  return (
    <Popover open={open} onOpenChange={setOpen}>
      {label ? (
        // The applied chip (SPEC Filter chip / applied): the label opens the
        // choices, the cross clears the window.
        <span className='inline-flex h-[22px] shrink-0 items-center gap-1 rounded-sm border border-border bg-surface ps-2 pe-1 type-caption'>
          <PopoverTrigger asChild>
            <button type='button' aria-haspopup='dialog' className='flex items-center gap-1 rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-ring'>
              <span className='text-muted-foreground'>Date</span>
              <span className='text-foreground'>{label}</span>
            </button>
          </PopoverTrigger>
          <button
            type='button'
            aria-label='Clear Date filter'
            onClick={() => onChange(null)}
            className='inline-flex size-4 items-center justify-center rounded-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring'
          >
            <X aria-hidden='true' className='size-3' />
          </button>
        </span>
      ) : (
        <PopoverTrigger asChild>
          <FilterChip label='Date' aria-haspopup='dialog' />
        </PopoverTrigger>
      )}
      {menu}
    </Popover>
  )
}
