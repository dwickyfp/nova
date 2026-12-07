import { useEffect, useMemo, useState } from 'react'
import { useQuery, keepPreviousData } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  SearchX,
  TrendingUp,
} from 'lucide-react'
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { api } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import {
  formatDateTime,
  formatDuration,
  formatNumber,
  truncate,
} from '@/lib/format'
import { readToken } from '@/lib/read-token'
import { fetchFeMetrics, successRate } from '@/features/cluster/api'
import { useTheme } from '@/context/theme-provider'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { StatusBadge } from '@/components/ui/status-badge'
import { statusTone } from '@/components/ui/status-tone'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { MonitoringHeader } from '../components/monitoring-header'
import {
  MonitoringTableViewport,
  TableMessageRow,
} from '../components/expandable-row'
import {
  Callout,
  FilterPopover,
  InitialsAvatar,
  LakeCard,
  SectionHeading,
  Segmented,
  SkeletonRows,
  StatsStrip,
  TableFooterBar,
} from '../components/lake-kit'
import { QueryDetailSheet } from '../components/query-detail-sheet'
import { formatStarted, queryStatusLabel } from '../components/query-format'

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

type CostHistoryItem = {
  log_id: string
  event_time: string
  user_name: string
  database_name: string
  sql_text: string
  status: string
  duration_ms: number
  rows_affected: number
  query_id: string
  /** Engine CPU time in ms; null when the engine does not report it. */
  cpu_time_ms: number | null
}

type CostHistoryResponse = {
  items: CostHistoryItem[]
  total: number
}

type AggregationItem = {
  period: string
  query_count: number
  avg_duration_ms: number
  total_rows: number
  error_count: number
}

type SortField = 'event_time' | 'duration_ms' | 'rows_affected'
type SortDir = 'asc' | 'desc'

/** Eight data columns. */
const COLUMN_COUNT = 8
/** Durations above this read as slow in the history table. */
const SLOW_QUERY_MS = 5000

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

function compact(value: number | null | undefined) {
  return formatNumber(value, { compact: true })
}

function formatPeriodLabel(period: string, groupBy: 'hour' | 'day') {
  const date = new Date(period)
  if (Number.isNaN(date.getTime())) return period

  if (groupBy === 'hour') {
    return date.toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
    })
  }

  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  })
}

function getChartColors() {
  return {
    bar: readToken('--chart-1', '#1a66cc'),
    axis: readToken('--muted-foreground', '#71717a'),
    grid: readToken('--border', '#e4e4e7'),
    cursor: readToken('--muted', '#f4f4f5'),
  }
}

/* ------------------------------------------------------------------ */
/*  Chart tooltip                                                      */
/* ------------------------------------------------------------------ */

function ChartTooltipContent({
  active,
  payload,
  label,
  groupBy,
}: {
  active?: boolean
  payload?: Array<{ payload: AggregationItem }>
  label?: string
  groupBy: 'hour' | 'day'
}) {
  if (!active || !payload?.length) return null
  const item = payload[0].payload
  return (
    <div className='flex flex-col gap-1 rounded-lg border border-border bg-popover px-2.5 py-2 shadow-md'>
      <p className='type-caption text-muted-foreground'>
        {formatPeriodLabel(label ?? item.period, groupBy)}
      </p>
      {[
        ['Queries', formatNumber(item.query_count)],
        ['Average duration', formatDuration(item.avg_duration_ms)],
        ['Failed', formatNumber(item.error_count)],
      ].map(([name, value]) => (
        <p key={name} className='flex items-center justify-between gap-4 type-caption'>
          <span className='text-ink-secondary'>{name}</span>
          <span className='text-foreground tabular-nums'>{value}</span>
        </p>
      ))}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/*  Component                                                          */
/* ------------------------------------------------------------------ */

/**
 * `embedded` drops the page header when the view sits inside the Queries
 * tabs, which carry their own title.
 */
export function MonitoringQueryCost({ embedded = false }: { embedded?: boolean } = {}) {
  /* ---- state ---- */
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(10)
  const [userFilter, setUserFilter] = useState('')
  const [databaseFilter, setDatabaseFilter] = useState('')
  const [groupBy, setGroupBy] = useState<'hour' | 'day'>('hour')
  const [sortField, setSortField] = useState<SortField>('event_time')
  const [sortDir, setSortDir] = useState<SortDir>('desc')
  const [expandedRow, setExpandedRow] = useState<string | null>(null)
  const { resolvedTheme } = useTheme()

  // Tokens resolve to different values per theme, so the chart re-reads them
  // when the theme flips instead of caching one palette.
  const chartColors = useMemo(() => getChartColors(), [resolvedTheme])

  /* ---- queries ---- */

  // Same key and fetcher as the cluster page, so both read one cached copy.
  const metricsQuery = useQuery({
    queryKey: ['cluster', 'fe-metrics'],
    queryFn: fetchFeMetrics,
  })

  const aggregationQuery = useQuery<AggregationItem[]>({
    queryKey: ['monitoring', 'cost', 'aggregation', groupBy],
    queryFn: () =>
      api.get<AggregationItem[]>(
        `/monitoring/cost/aggregation?group_by=${groupBy}`
      ),
  })

  const historyQuery = useQuery<CostHistoryResponse>({
    queryKey: [
      'monitoring',
      'cost',
      'history',
      page,
      pageSize,
      userFilter,
      databaseFilter,
    ],
    queryFn: () => {
      const params = new URLSearchParams({
        limit: String(pageSize),
        offset: String((page - 1) * pageSize),
      })
      if (userFilter) params.set('user_name', userFilter)
      if (databaseFilter) params.set('database_name', databaseFilter)
      return api.get<CostHistoryResponse>(
        `/monitoring/cost/history?${params.toString()}`
      )
    },
    placeholderData: keepPreviousData,
  })

  const userOptions = useMemo(() => {
    if (!historyQuery.data?.items) return []
    return [
      ...new Set(
        historyQuery.data.items.map((i) => i.user_name).filter(Boolean)
      ),
    ] as string[]
  }, [historyQuery.data])

  const databaseOptions = useMemo(() => {
    if (!historyQuery.data?.items) return []
    return [
      ...new Set(
        historyQuery.data.items.map((i) => i.database_name).filter(Boolean)
      ),
    ] as string[]
  }, [historyQuery.data])

  /* ---- derived ---- */

  const metrics = metricsQuery.data?.metrics
  const aggregation = aggregationQuery.data ?? []
  const items = historyQuery.data?.items ?? []
  const total = historyQuery.data?.total ?? 0

  const rate = successRate(metrics)

  const sortedItems = useMemo(() => {
    const copy = [...items]
    copy.sort((a, b) => {
      const dir = sortDir === 'asc' ? 1 : -1
      if (sortField === 'event_time') {
        return (
          dir *
          (new Date(a.event_time).getTime() - new Date(b.event_time).getTime())
        )
      }
      return dir * (a[sortField] - b[sortField])
    })
    return copy
  }, [items, sortField, sortDir])

  /* ---- error handling ---- */

  useEffect(() => {
    if (metricsQuery.error) {
      toast.error('Failed to load gateway metrics', {
        description: metricsQuery.error.message,
      })
    }
  }, [metricsQuery.error])

  useEffect(() => {
    if (aggregationQuery.error) {
      toast.error('Failed to load aggregation data', {
        description: aggregationQuery.error.message,
      })
    }
  }, [aggregationQuery.error])

  useEffect(() => {
    if (historyQuery.error) {
      toast.error('Failed to load cost history', {
        description: historyQuery.error.message,
      })
    }
  }, [historyQuery.error])

  /* ---- handlers ---- */

  const handlePageChange = (p: number) => {
    setPage(p)
    setExpandedRow(null)
  }

  const toggleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'))
    } else {
      setSortField(field)
      setSortDir('desc')
    }
  }

  const ariaSort = (field: SortField) =>
    sortField === field
      ? sortDir === 'asc'
        ? ('ascending' as const)
        : ('descending' as const)
      : undefined

  // A render helper, not a nested component: a component defined here would
  // remount on every sort and drop keyboard focus from the header button.
  const sortButton = (field: SortField, label: string, end = false) => {
    const Icon =
      sortField !== field ? ArrowUpDown : sortDir === 'asc' ? ArrowUp : ArrowDown
    return (
      <button
        type='button'
        className={cn(
          'inline-flex items-center gap-1 rounded-xs type-caption text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring',
          end && 'flex-row-reverse'
        )}
        onClick={() => toggleSort(field)}
      >
        {label}
        <Icon
          aria-hidden='true'
          className={cn('size-3', sortField !== field && 'opacity-50')}
        />
      </button>
    )
  }

  const selected = items.find((item) => item.log_id === expandedRow)
  const slowest = [...aggregation]
    .sort((a, b) => b.avg_duration_ms - a.avg_duration_ms)
    .slice(0, 5)
  const slowestMax = slowest[0]?.avg_duration_ms || 1
  const hasFilters = Boolean(userFilter || databaseFilter)

  /* ---- render ---- */

  return (
    <div className='flex flex-col gap-4'>
      <MonitoringHeader
        embedded={embedded}
        title='Query cost'
        description='How many queries ran, how long they took and which ones cost the most.'
      />

      {metricsQuery.isError ? (
        <Callout
          tone='danger'
          title='Could not load query metrics'
          action={
            <Button variant='outline' size='sm' onClick={() => void metricsQuery.refetch()}>
              Retry
            </Button>
          }
        >
          The monitoring API did not respond. Check the connection and retry.
        </Callout>
      ) : (
        <StatsStrip
          items={[
            { label: 'Queries', value: compact(metrics?.query_total) },
            {
              label: 'Success rate',
              value: rate == null ? '—' : `${(rate * 100).toFixed(1)}%`,
              note:
                metrics?.query_total != null
                  ? `${compact(metrics?.query_success)} of ${compact(metrics?.query_total)}`
                  : undefined,
            },
            {
              label: 'Failed',
              value: compact(metrics?.query_err),
              tone: metrics?.query_err ? 'danger' : undefined,
            },
            {
              label: 'Slow queries',
              value: compact(metrics?.slow_query),
              note: metrics?.slow_query ? 'above the slow-query threshold' : undefined,
              tone: metrics?.slow_query ? 'warning' : undefined,
            },
            { label: 'Connections', value: compact(metrics?.connection_total) },
          ]}
        />
      )}

      <div className='flex flex-col gap-4 lg:flex-row lg:items-start'>
        <LakeCard
          className='min-w-0 flex-1'
          title={groupBy === 'hour' ? 'Queries by hour' : 'Queries by day'}
          description='Hover a bar for its average duration and failures'
          right={
            <Segmented
              label='Group by'
              value={groupBy}
              onChange={setGroupBy}
              items={[
                { value: 'hour', label: 'Hour' },
                { value: 'day', label: 'Day' },
              ]}
            />
          }
        >
          {aggregationQuery.isLoading ? (
            <SkeletonRows rows={4} height={40} label='Loading chart data' />
          ) : aggregationQuery.isError ? (
            <EmptyState
              variant='error'
              icon={AlertTriangle}
              title='Could not load chart data'
              description='The aggregation endpoint did not respond. Check the connection and retry.'
              action={
                <Button
                  variant='outline'
                  size='sm'
                  onClick={() => void aggregationQuery.refetch()}
                >
                  Retry
                </Button>
              }
            />
          ) : aggregation.length === 0 ? (
            <EmptyState
              icon={TrendingUp}
              title='No activity in this range'
              description='Nothing ran in these hour or day buckets. Switch the grouping or run a query.'
            />
          ) : (
            <ResponsiveContainer width='100%' height={160}>
              <BarChart data={aggregation} margin={{ top: 4, right: 0, left: -12, bottom: 0 }}>
                <CartesianGrid stroke={chartColors.grid} vertical={false} />
                <XAxis
                  dataKey='period'
                  stroke={chartColors.axis}
                  fontSize={11}
                  tickLine={false}
                  axisLine={false}
                  minTickGap={24}
                  tickFormatter={(value: string) => formatPeriodLabel(value, groupBy)}
                />
                <YAxis
                  stroke={chartColors.axis}
                  fontSize={11}
                  tickLine={false}
                  axisLine={false}
                  width={44}
                  tickFormatter={(value: number) => compact(value)}
                />
                <Tooltip
                  cursor={{ fill: chartColors.cursor }}
                  content={<ChartTooltipContent groupBy={groupBy} />}
                />
                <Bar
                  dataKey='query_count'
                  name='Queries'
                  fill={chartColors.bar}
                  radius={[2, 2, 0, 0]}
                  maxBarSize={28}
                />
              </BarChart>
            </ResponsiveContainer>
          )}
        </LakeCard>

        <LakeCard
          className='lg:w-[340px] lg:shrink-0'
          title='Slowest periods'
          description={groupBy === 'hour' ? 'Average duration per hour' : 'Average duration per day'}
        >
          {aggregationQuery.isLoading ? (
            <SkeletonRows rows={4} height={28} label='Loading slowest periods' />
          ) : slowest.length === 0 ? (
            <p className='type-caption text-muted-foreground'>No periods to compare yet.</p>
          ) : (
            <ul className='flex flex-col gap-3'>
              {slowest.map((item) => (
                <li key={item.period} className='flex flex-col gap-1'>
                  <div className='flex items-center gap-2'>
                    <span className='min-w-0 flex-1 truncate type-body text-foreground'>
                      {formatPeriodLabel(item.period, groupBy)}
                    </span>
                    <span className='type-body text-foreground tabular-nums'>
                      {formatDuration(item.avg_duration_ms)}
                    </span>
                  </div>
                  <span className='h-1.5 overflow-hidden rounded-[3px] bg-muted'>
                    <span
                      className='block h-full rounded-[3px] bg-chart-1'
                      style={{ width: `${Math.max(2, (item.avg_duration_ms / slowestMax) * 100)}%` }}
                    />
                  </span>
                </li>
              ))}
            </ul>
          )}
        </LakeCard>
      </div>

      <SectionHeading
        title='Query costs'
        description='Duration and rows for each query. Sort a column to find the most expensive ones on this page.'
        right={
          <>
            <FilterPopover
              label='User'
              single
              options={userOptions.map((value) => ({ value }))}
              value={userFilter ? [userFilter] : []}
              onChange={(value) => {
                setUserFilter(value[0] ?? '')
                setPage(1)
              }}
            />
            <FilterPopover
              label='Database'
              single
              mono
              options={databaseOptions.map((value) => ({ value }))}
              value={databaseFilter ? [databaseFilter] : []}
              onChange={(value) => {
                setDatabaseFilter(value[0] ?? '')
                setPage(1)
              }}
            />
          </>
        }
      />

      <MonitoringTableViewport>
        <Table className='min-w-[950px] table-fixed'>
          <TableHeader>
            <TableRow className='hover:bg-transparent'>
              <TableHead className='ps-2.5'>Query</TableHead>
              <TableHead className='w-[160px]'>User</TableHead>
              <TableHead className='w-[120px]'>Database</TableHead>
              <TableHead className='w-[100px] text-right' aria-sort={ariaSort('duration_ms')}>
                {sortButton('duration_ms', 'Duration', true)}
              </TableHead>
              <TableHead className='w-[90px] text-right'>CPU time</TableHead>
              <TableHead className='w-[90px] text-right' aria-sort={ariaSort('rows_affected')}>
                {sortButton('rows_affected', 'Rows', true)}
              </TableHead>
              <TableHead className='w-[120px]' aria-sort={ariaSort('event_time')}>
                {sortButton('event_time', 'Started')}
              </TableHead>
              <TableHead className='w-[100px] pe-2.5'>Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {historyQuery.isLoading ? (
              <TableMessageRow colSpan={COLUMN_COUNT}>
                <SkeletonRows rows={5} label='Loading query costs' />
              </TableMessageRow>
            ) : historyQuery.isError ? (
              <TableMessageRow colSpan={COLUMN_COUNT}>
                <EmptyState
                  variant='error'
                  icon={AlertTriangle}
                  title='Could not load cost history'
                  description='The monitoring API did not respond. Check the connection and retry.'
                  action={
                    <Button
                      variant='outline'
                      size='sm'
                      onClick={() => void historyQuery.refetch()}
                    >
                      Retry
                    </Button>
                  }
                />
              </TableMessageRow>
            ) : sortedItems.length === 0 ? (
              <TableMessageRow colSpan={COLUMN_COUNT}>
                <EmptyState
                  icon={SearchX}
                  title={hasFilters ? 'No queries match these filters' : 'No cost history yet'}
                  description={
                    hasFilters
                      ? 'Clear the user or database filter to widen the search.'
                      : 'Cost history builds from executed queries. Run SQL to populate it.'
                  }
                  action={
                    hasFilters ? (
                      <Button
                        variant='outline'
                        size='sm'
                        onClick={() => {
                          setUserFilter('')
                          setDatabaseFilter('')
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
              sortedItems.map((item) => (
                <TableRow
                  key={item.log_id}
                  data-state={expandedRow === item.log_id ? 'selected' : undefined}
                  className='cursor-pointer'
                  onClick={() => setExpandedRow(item.log_id)}
                >
                  <TableCell className='truncate ps-2.5'>
                    <button
                      type='button'
                      aria-label={`Details for query ${item.query_id || item.log_id}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        setExpandedRow(item.log_id)
                      }}
                      className='max-w-full truncate rounded-xs text-start type-mono text-ink-secondary outline-none focus-visible:ring-2 focus-visible:ring-ring'
                    >
                      {truncate(item.sql_text, 120)}
                    </button>
                  </TableCell>
                  <TableCell>
                    <span className='flex min-w-0 items-center gap-2'>
                      <InitialsAvatar name={item.user_name || '?'} />
                      <span className='truncate'>{item.user_name || '—'}</span>
                    </span>
                  </TableCell>
                  <TableCell className='truncate'>
                    <span className='type-mono text-ink-secondary'>
                      {item.database_name || '—'}
                    </span>
                  </TableCell>
                  <TableCell
                    className={cn(
                      'text-right tabular-nums',
                      item.duration_ms > SLOW_QUERY_MS && 'text-status-warning'
                    )}
                  >
                    {formatDuration(item.duration_ms)}
                  </TableCell>
                  <TableCell className='text-right tabular-nums text-ink-secondary'>
                    {formatDuration(item.cpu_time_ms)}
                  </TableCell>
                  <TableCell className='text-right tabular-nums'>
                    {formatNumber(item.rows_affected ?? 0, { compact: true })}
                  </TableCell>
                  <TableCell className='type-mono text-ink-secondary tabular-nums'>
                    {formatStarted(item.event_time)}
                  </TableCell>
                  <TableCell className='pe-2.5'>
                    <StatusBadge tone={statusTone(item.status)}>
                      {queryStatusLabel(item.status)}
                    </StatusBadge>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
        {total > 0 ? (
          <TableFooterBar
            page={page}
            pageSize={pageSize}
            total={total}
            onPageChange={handlePageChange}
            onPageSizeChange={(value) => {
              setPageSize(value)
              setPage(1)
              setExpandedRow(null)
            }}
          />
        ) : null}
      </MonitoringTableViewport>

      {selected ? (
        <QueryDetailSheet
          open
          onOpenChange={(open) => (open ? null : setExpandedRow(null))}
          queryId={selected.query_id || selected.log_id}
          eyebrow={`${queryStatusLabel(selected.status)} · ${formatDuration(selected.duration_ms)}`}
          tone={statusTone(selected.status) === 'danger' ? 'rose' : selected.duration_ms > SLOW_QUERY_MS ? 'amber' : 'slate'}
          sql={selected.sql_text}
          properties={[
            {
              label: 'User',
              value: selected.user_name ? (
                <>
                  <InitialsAvatar name={selected.user_name} />
                  {selected.user_name}
                </>
              ) : null,
            },
            { label: 'Database', value: selected.database_name, mono: true },
            { label: 'Started', value: formatDateTime(selected.event_time, { seconds: true }) },
            { label: 'Duration', value: formatDuration(selected.duration_ms) },
            { label: 'CPU time', value: formatDuration(selected.cpu_time_ms) },
            { label: 'Rows', value: formatNumber(selected.rows_affected ?? 0) },
            { label: 'Log ID', value: selected.log_id, mono: true },
          ]}
        />
      ) : null}
    </div>
  )
}
