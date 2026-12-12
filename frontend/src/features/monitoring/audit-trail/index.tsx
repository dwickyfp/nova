import { useEffect, useMemo, useState } from 'react'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Link } from '@tanstack/react-router'
import {
  AlertCircle,
  Copy,
  Download,
  EyeOff,
  SearchX,
  Shield,
  ShieldCheck,
} from 'lucide-react'
import { api } from '@/lib/api-client'
import { formatDateTime, formatDuration, formatNumber, truncate } from '@/lib/format'
import { Button } from '@/components/ui/button'
import { RefreshBanner } from '@/components/ui/loading-overlay'
import { StatusBadge } from '@/components/ui/status-badge'
import { statusLabel, statusTone } from '@/components/ui/status-tone'
import { Sheet, SheetContent, SheetFooter } from '@/components/ui/sheet'
import { Table, TableBody, TableCell, TableHead, TableRow } from '@/components/ui/table'
import {
  Callout,
  FilterPopover,
  IconTile,
  InitialsAvatar,
  LakeEmpty,
  LakePage,
  Segmented,
  SkeletonRows,
  TableFooterBar,
  Toolbar,
  ToolbarSearch,
  ToolbarSpacer,
} from '../components/lake-kit'
import {
  MonitoringTableHeader,
  MonitoringTableViewport,
  TableMessageRow,
} from '../components/expandable-row'
import { DateRangeFilter, presetRange, type PeriodValue } from '../components/date-range-filter'
import { DrawerTitleRow, PropertyList, SqlBox } from '../components/lake-overlays'

export interface AuditItem {
  log_id: string | number
  event_type: string
  event_time: string
  user_name: string
  ip_address: string
  object_type: string
  object_name: string
  action: string
  sql_text: string
  status: string
  duration_ms: number
  rows_affected: number
  session_id: string
  database_name: string
  schema_name: string
  active_role?: string
  result?: string
  source_label?: string
  change_summary?: string
  /** A policy store event's object in words, where its stored name is an ID. */
  object_label?: string
  deny_reason?: string
  client_label?: string
  /** IDs of the access rules that decided the event. The name is the stored
   *  audit column's, kept so earlier events still read; the page calls it Policy. */
  ranger_policy_ids?: string | null
}

interface AuditResponse {
  items: AuditItem[]
  total: number
  people?: {user_name: string; principal_type: string; count: number}[]
}

const COLUMN_COUNT = 6

function resultBadge(item: AuditItem) {
  const label = item.result ?? statusLabel(item.status)
  const tone = label === 'Masked' ? 'warning' : label === 'Refused' ? 'danger' :
    label === 'Allowed' || label === 'Succeeded' ? 'success' : statusTone(item.status)
  return <StatusBadge tone={tone}>{label}</StatusBadge>
}

function buildQueryString(params: Record<string, string | number>) {
  const queryString = new URLSearchParams()

  for (const [key, value] of Object.entries(params)) {
    if (value !== '' && value !== 'all') {
      queryString.set(key, String(value))
    }
  }

  return queryString.toString()
}

/** Sentence case for a title that starts with a lowercase event name. */
function sentenceStart(text: string) {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** Time of day for today's events, otherwise the date and minute. */
function eventClock(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value || '—'
  const today = new Date()
  const sameDay = date.toDateString() === today.toDateString()
  return sameDay
    ? date.toLocaleTimeString('en-GB', { hour12: false })
    : `${date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })}`
}

export function MonitoringAuditTrail() {
  const [status, setStatus] = useState('')
  const [users, setUsers] = useState<string[]>([])
  const [searchQuery, setSearchQuery] = useState('')
  const [period, setPeriod] = useState<PeriodValue | null>(() => presetRange('day'))
  const [openEvent, setOpenEvent] = useState<AuditItem | null>(null)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(6)

  const offset = (page - 1) * pageSize

  const queryString = buildQueryString({
    limit: pageSize,
    offset,
    result: status,
    date_from: period ? period.from.toISOString() : '',
    date_to: period ? period.to.toISOString() : '',
  }) + users.map(user => '&users=' + encodeURIComponent(user)).join('')

  const auditQuery = useQuery<AuditResponse>({
    queryKey: [
      'monitoring',
      'audit',
      status,
      users,
      period?.from.toISOString() ?? '',
      period?.to.toISOString() ?? '',
      page,
      pageSize,
    ],
    queryFn: () => api.get<AuditResponse>(`/monitoring/audit?${queryString}`),
    placeholderData: keepPreviousData,
  })

  useEffect(() => {
    if (auditQuery.error) {
      toast.error(auditQuery.error.message || 'Failed to load audit trail')
    }
  }, [auditQuery.error])

  const queryItems = auditQuery.data?.items ?? []

  const filteredItems = useMemo(() => {
    const normalizedSearchQuery = searchQuery.trim().toLowerCase()

    if (!normalizedSearchQuery) return queryItems

    return queryItems.filter((item) =>
      [
        item.action,
        item.object_name,
        item.object_type,
        item.sql_text,
        item.user_name,
        item.database_name,
        item.schema_name,
        item.ip_address,
      ]
        .filter(Boolean)
        .some((value) => value.toLowerCase().includes(normalizedSearchQuery))
    )
  }, [queryItems, searchQuery])

  const total = auditQuery.data?.total ?? 0
  const hasFilters = Boolean(searchQuery || status || users.length || period)
  // Search runs over the page already loaded, so while it is active the
  // label counts matches on this page instead of the server total.
  const resultLabel = searchQuery.trim()
    ? `${filteredItems.length} of ${queryItems.length} on this page`
    : `${total.toLocaleString('en-US')} ${total === 1 ? 'event' : 'events'}`

  const userOptions = (auditQuery.data?.people ?? []).map(person => ({
    value: person.user_name,
    count: person.count,
    group: person.principal_type === 'USER' ? 'People' : 'Agents and services',
  })).sort((a,b) => Number(b.group === 'People') - Number(a.group === 'People') || a.value.localeCompare(b.value))

  const handleFilterChange = (
    setter: (value: string) => void,
    value: string
  ) => {
    setter(value)
    setPage(1)
  }

  const handlePageChange = (newPage: number) => {
    setPage(newPage)
  }

  const handleExport = () => {
    const header = ['time', 'user', 'role', 'action', 'result', 'rows']
    const lines = filteredItems.map((item) =>
      [
        item.event_time,
        item.user_name,
        item.active_role,
        item.sql_text || item.action,
        item.result || item.status,
        item.rows_affected,
      ]
        .map((value) => {
          const text = String(value ?? '')
          const safe = /^[=+@\-\t\r]/.test(text) ? "'" + text : text
          return `"${safe.replace(/"/g, '""')}"`
        })
        .join(',')
    )
    const blob = new Blob([[header.join(','), ...lines].join('\n')], { type: 'text/csv' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = 'audit-events.csv'
    link.click()
    URL.revokeObjectURL(url)
  }

  return (
    <LakePage
      title='Audit'
      description='Every governed action and refusal, with who ran it and as which role.'
      actions={
        <Button
          variant='outline'
          onClick={handleExport}
          disabled={filteredItems.length === 0}
        >
          <Download />
          Export
        </Button>
      }
    >
      <Toolbar>
        <ToolbarSearch
          value={searchQuery}
          onChange={setSearchQuery}
          placeholder='Search SQL, user or object'
        />
        <Segmented
          label='Result'
          items={[
            { value: '', label: 'All' },
            { value: 'Allowed', label: 'Allowed' },
            { value: 'Masked', label: 'Masked' },
            { value: 'Refused', label: 'Refused' },
          ]}
          value={status}
          onChange={(value) => handleFilterChange(setStatus, value)}
        />
        <DateRangeFilter
          value={period}
          onChange={(value) => {
            setPeriod(value)
            setPage(1)
          }}
        />
        <FilterPopover
          label='User'
          avatar
          width={270}
          options={userOptions}
          value={users}
          onChange={(values) => { setUsers(values); setPage(1) }}
          searchPlaceholder='Search people, agents and services'
        />
        <ToolbarSpacer />
        <span className='type-caption text-muted-foreground'>{resultLabel}</span>
      </Toolbar>

      <MonitoringTableViewport>
        {auditQuery.isFetching && !auditQuery.isLoading ? (
          <RefreshBanner label='Loading audit events…' />
        ) : null}

        <Table>
          <MonitoringTableHeader expandable={false}>
            <TableHead className='w-[130px] ps-2.5'>Time</TableHead>
            <TableHead className='w-[170px]'>User</TableHead>
            <TableHead className='hidden w-[130px] md:table-cell'>Role</TableHead>
            <TableHead>Action</TableHead>
            <TableHead className='w-[110px]'>Result</TableHead>
            <TableHead className='w-[80px] pe-2.5 text-right'>Rows</TableHead>
          </MonitoringTableHeader>
          <TableBody>
            {auditQuery.isLoading ? (
              <TableMessageRow colSpan={COLUMN_COUNT}>
                <SkeletonRows rows={5} label='Loading audit events' />
              </TableMessageRow>
            ) : auditQuery.isError ? (
              <TableMessageRow colSpan={COLUMN_COUNT}>
                <LakeEmpty
                  icon={AlertCircle}
                  title='Could not load the audit trail'
                  description='Retry in a moment.'
                  action={
                    <Button variant='outline' onClick={() => void auditQuery.refetch()}>
                      Retry
                    </Button>
                  }
                />
              </TableMessageRow>
            ) : filteredItems.length === 0 ? (
              <TableMessageRow colSpan={COLUMN_COUNT}>
                <LakeEmpty
                  icon={SearchX}
                  title={hasFilters ? 'No events match these filters' : 'No audit events yet'}
                  description={
                    hasFilters
                      ? 'Clear the filters to widen the search.'
                      : 'Events appear here as soon as someone queries, signs in or changes a workspace.'
                  }
                  action={
                    hasFilters ? (
                      <Button
                        variant='outline'
                        onClick={() => {
                          setSearchQuery('')
                          setStatus('')
                          setUsers([])
                          setPeriod(null)
                          setPage(1)
                        }}
                      >
                        Clear filters
                      </Button>
                    ) : undefined
                  }
                />
              </TableMessageRow>
            ) : (
              filteredItems.map((item) => {
                const object = item.object_name
                  ? `${item.object_type} ${truncate(item.object_name, 40)}`
                  : item.object_type
                const selected = openEvent?.log_id === item.log_id
                return (
                  <TableRow
                    key={item.log_id}
                    data-state={selected ? 'selected' : undefined}
                    className='cursor-pointer'
                    onClick={() => setOpenEvent(item)}
                  >
                    <TableCell>
                      <span
                        className='type-mono text-ink-secondary'
                        title={formatDateTime(item.event_time, { seconds: true })}
                      >
                        {eventClock(item.event_time)}
                      </span>
                    </TableCell>
                    <TableCell className='max-w-0'>
                      <span className='flex min-w-0 items-center gap-2'>
                        {item.user_name ? <InitialsAvatar name={item.user_name} /> : null}
                        <span className='truncate'>{item.user_name || '—'}</span>
                      </span>
                    </TableCell>
                    <TableCell className='hidden md:table-cell'>
                      {item.active_role || '—'}
                    </TableCell>
                    <TableCell className='max-w-0'>
                      <button
                        type='button'
                        aria-label={`Open ${item.event_type} event ${item.log_id}`}
                        className='block max-w-full truncate text-start type-mono text-ink-secondary outline-none focus-visible:ring-2 focus-visible:ring-ring'
                        title={item.sql_text || undefined}
                        onClick={(event) => {
                          event.stopPropagation()
                          setOpenEvent(item)
                        }}
                      >
                        {item.sql_text || item.action}
                        {!item.sql_text && object ? (
                          <span className='text-muted-foreground'> · {object}</span>
                        ) : null}
                      </button>
                    </TableCell>
                    <TableCell>
                      {resultBadge(item)}
                    </TableCell>
                    <TableCell className='pe-2.5 text-right tabular-nums'>
                      {item.rows_affected != null ? formatNumber(item.rows_affected) : '—'}
                    </TableCell>
                  </TableRow>
                )
              })
            )}
          </TableBody>
        </Table>
        <TableFooterBar
          page={page}
          pageSize={pageSize}
          total={total}
          pageSizes={[6, 10, 25, 50, 100]}
          onPageChange={handlePageChange}
          onPageSizeChange={(value) => {
            setPageSize(value)
            setPage(1)
          }}
        />
      </MonitoringTableViewport>
      <AuditEventSheet event={openEvent} onClose={() => setOpenEvent(null)} />
    </LakePage>
  )
}


/**
 * Event detail drawer (frame 45a): it does not dim the page, so the list
 * stays readable. The header names the action and its result.
 */
export function AuditEventSheet({
  event,
  onClose,
}: {
  event: AuditItem | null
  onClose: () => void
}) {
  const refused = event?.result === 'Refused' || event?.result === 'Failed'
  const copyId = () => {
    if (!event) return
    void navigator.clipboard
      ?.writeText(String(event.log_id))
      .then(() => toast.success('Event ID copied'))
      .catch(() => toast.error('Could not copy the event ID'))
  }
  return (
    <Sheet open={Boolean(event)} onOpenChange={(open) => !open && onClose()} modal={false}>
      <SheetContent
        className='sm:max-w-[460px]'
        onInteractOutside={(interaction) => interaction.preventDefault()}
      >
        {event ? (
          <>
            <DrawerTitleRow
              tile={
                <IconTile icon={Shield} tone={refused ? 'rose' : 'slate'} />
              }
              eyebrow={`Audit event · ${formatDateTime(event.event_time, { seconds: true })}`}
              title={sentenceStart(
                `${event.action || event.event_type} ${(event.result ?? statusLabel(event.status)).toLowerCase()}`
              )}
            />
            <div className='flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-[18px] py-4'>
              {event.result === 'Refused' && (
                <Callout tone='danger'>{event.deny_reason || 'Refusal reason: Not recorded'}</Callout>
              )}
              <PropertyList
                keyWidth={96}
                items={[
                  {
                    label: 'User',
                    value: event.user_name ? (
                      <>
                        <InitialsAvatar name={event.user_name} />
                        {event.user_name}
                      </>
                    ) : null,
                  },
                  { label: 'Role', value: event.active_role },
                  { label: 'Source', value: event.source_label || 'Not recorded' },
                  { label: 'Client', value: event.client_label || 'Not recorded' },
                  { label: 'Session', value: event.session_id, mono: true },
                  { label: 'Event ID', value: event.log_id, mono: true },
                  {
                    label: 'Result',
                    value: resultBadge(event),
                  },
                  {
                    label: 'Rows',
                    value: event.rows_affected != null ? formatNumber(event.rows_affected) : null,
                  },
                ]}
              />
              {event.sql_text ? (
                <div className='flex flex-col gap-1.5'>
                  <h3 className='type-caption text-ink-secondary'>Statement</h3>
                  <SqlBox sql={event.sql_text} />
                  <p className='flex items-center gap-1.5 type-caption text-muted-foreground'>
                    <EyeOff aria-hidden='true' className='size-3 shrink-0' />
                    Literals and values are hidden in audit records.
                  </p>
                </div>
              ) : null}
              <h3 className="type-caption text-ink-secondary">Decision</h3>
              <PropertyList keyWidth={96} items={[
                {label: 'Policy', value: event.ranger_policy_ids && event.ranger_policy_ids !== '[]' ? event.ranger_policy_ids : 'Not recorded'},
                {label: 'Took', value: event.duration_ms != null ? formatDuration(event.duration_ms) : null},
              ]} />
            </div>
            <SheetFooter className='justify-between'>
              <Button variant='ghost' size='sm' onClick={copyId}>
                <Copy />
                Copy event ID
              </Button>
              <Button variant='outline' size='sm' asChild>
                <Link to='/access-control'>
                  <ShieldCheck />
                  Check access
                </Link>
              </Button>
            </SheetFooter>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  )
}
