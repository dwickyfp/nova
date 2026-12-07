import { useEffect, useMemo, useState } from 'react'
import { z } from 'zod'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  AlertCircle,
  Copy,
  MessageSquare,
  Download,
  Hash,
  PanelRight,
  SearchX,
} from 'lucide-react'
import { api } from '@/lib/api-client'
import { useAstroSurface } from '@/features/assistant/astro-surface-hook'
import { choiceOf, defineAstroCapability } from '@/features/assistant/surface-registry'
import { safeAstroSql } from '@/features/workspaces/astro-feedback'
import { formatDateTime, formatNumber, truncate } from '@/lib/format'
import { Button } from '@/components/ui/button'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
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
  FilterPopover,
  InitialsAvatar,
  SkeletonRows,
  TableFooterBar,
  Toolbar,
  ToolbarSearch,
  ToolbarSpacer,
  AppliedFilterChip,
} from '../components/lake-kit'
import { RowMenu } from '../components/lake-overlays'
import { QueryDetailSheet } from '../components/query-detail-sheet'
import {
  formatQueryDuration,
  formatStarted,
  queryStatusLabel,
} from '../components/query-format'

type QueryHistoryItem = {
  log_id: string
  event_time: string
  user_name: string
  object_name?: string
  action?: string
  sql_text: string
  status: string
  error_message: string | null
  duration_ms: number
  rows_affected: number
  query_id: string
  file_id: string | null
  database_name: string
  schema_name: string
  session_id: string
}

type QueryHistoryResponse = {
  items: QueryHistoryItem[]
  total: number
}

/** Seven data columns plus the row menu. */
const COLUMN_COUNT = 8
const SEARCH_DEBOUNCE_MS = 300
const EXPORT_LIMIT = 500

/** One CSV cell; a leading formula character is neutralised for spreadsheets. */
const csvCell = (value: unknown) => {
  const text = String(value ?? '')
  const safe = /^[=+@\-\t\r]/.test(text) ? `'${text}` : text
  return `"${safe.replace(/"/g, '""')}"`
}

function historyCsv(items: QueryHistoryItem[]): string {
  const header = ['started', 'user', 'database', 'query', 'status', 'duration_ms', 'rows', 'query_id']
  const lines = items.map((item) =>
    [
      item.event_time,
      item.user_name,
      item.database_name,
      item.sql_text,
      queryStatusLabel(item.status),
      item.duration_ms,
      item.rows_affected,
      item.query_id,
    ]
      .map(csvCell)
      .join(',')
  )
  return [header.join(','), ...lines].join('\n')
}

function downloadCsv(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv' }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  URL.revokeObjectURL(url)
}
/** Status values Astro may set; FAILED is shown as the page's ERROR status. */
const QUERY_STATUS_FILTERS = ['', 'SUCCESS', 'ERROR', 'FAILED'] as const

/**
 * `embedded` drops the page header when the view sits inside the Queries
 * tabs, which carry their own title.
 */
export function MonitoringQueryHistory({
  embedded = false,
  table,
  onTableClear,
}: {
  embedded?: boolean
  /** database.table: only statements naming it (Explorer Insights "View all"). */
  table?: string
  onTableClear?: () => void
} = {}) {
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(10)
  // Finished and Failed can both be picked; the API filters on one status,
  // so both together means no status filter.
  const [statuses, setStatuses] = useState<string[]>([])
  const statusFilter = statuses.length === 1 ? statuses[0] : ''
  const [userFilter, setUserFilter] = useState<string>('')
  const [databaseFilter, setDatabaseFilter] = useState<string>('')
  const [searchQuery, setSearchQuery] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [expandedRow, setExpandedRow] = useState<string | null>(null)

  // Typing should not fire a request per keystroke; the query key follows
  // the search text once it settles.
  useEffect(() => {
    const timer = setTimeout(
      () => setDebouncedSearch(searchQuery),
      SEARCH_DEBOUNCE_MS
    )
    return () => clearTimeout(timer)
  }, [searchQuery])

  const historyParams = (limit: number, offset: number) => {
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) })
    if (statusFilter) params.set('status', statusFilter)
    if (userFilter) params.set('user_name', userFilter)
    if (databaseFilter) params.set('database_name', databaseFilter)
    if (debouncedSearch) params.set('search', debouncedSearch)
    if (table) params.set('table', table)
    return params.toString()
  }

  // Fetch history
  const historyQuery = useQuery<QueryHistoryResponse>({
    queryKey: [
      'query-history',
      page,
      pageSize,
      statusFilter,
      userFilter,
      databaseFilter,
      debouncedSearch,
      table,
    ],
    queryFn: () =>
      api.get<QueryHistoryResponse>(
        `/monitoring/queries/history?${historyParams(pageSize, (page - 1) * pageSize)}`
      ),
    placeholderData: keepPreviousData,
  })

  const items = historyQuery.data?.items ?? []
  const total = historyQuery.data?.total ?? 0
  const selectedQuery = items.find((item) => item.log_id === expandedRow)
  const { askAstro } = useAstroSurface({
    id: 'monitoring.query_history', route: '/monitoring/queries', title: 'Query history',
    context: () => ({
      entity: selectedQuery ? {
        type: 'query', id: selectedQuery.query_id || selectedQuery.log_id,
        metadata: { status: selectedQuery.status, durationMs: selectedQuery.duration_ms },
      } : undefined,
      selection: selectedQuery ? {
        type: 'query', ids: [selectedQuery.log_id], text: safeAstroSql(selectedQuery.sql_text),
      } : undefined,
      execution: selectedQuery ? {
        type: 'query', executionId: selectedQuery.query_id || selectedQuery.log_id,
        status: selectedQuery.status === 'ERROR' ? 'error' : 'success',
        errorMessage: selectedQuery.error_message
          ? safeAstroSql(selectedQuery.error_message) ?? 'Error details omitted.'
          : null,
        elapsedMs: selectedQuery.duration_ms,
        rowCount: selectedQuery.rows_affected,
      } : undefined,
      view: {
        filters: { status: statusFilter, user: userFilter, database: databaseFilter },
        filterOptions: { status: QUERY_STATUS_FILTERS },
        search: debouncedSearch,
      },
    }),
    capabilities: [
      defineAstroCapability({
        name: 'surface.refresh', risk: 'safe', argsSchema: z.object({}),
        execute: () => historyQuery.refetch({ throwOnError: true }),
      }),
      defineAstroCapability({
        name: 'surface.set_filter', risk: 'safe',
        argsSchema: z.object({ filter: z.enum(['status', 'user', 'database', 'search']), value: z.string().max(160) }),
        execute: ({ filter, value }) => {
          if (filter === 'status') {
            const status = choiceOf(value, QUERY_STATUS_FILTERS, 'query status')
            setStatuses(status ? [status === 'FAILED' ? 'ERROR' : status] : [])
          } else if (filter === 'user') setUserFilter(value)
          else if (filter === 'database') setDatabaseFilter(value)
          else setSearchQuery(value)
          setPage(1)
          setExpandedRow(null)
        },
      }),
      defineAstroCapability({
        name: 'surface.select', risk: 'safe', argsSchema: z.object({ id: z.string().min(1).max(160) }),
        execute: ({ id }) => {
          if (!items.some((item) => item.log_id === id)) throw new Error('Query is not in the current list')
          setExpandedRow(id)
        },
      }),
    ],
    suggestedActions: [
      { label: 'Show failed queries', prompt: 'Show only failed queries here.' },
      { label: 'Investigate a query', prompt: 'Help me investigate a query in this history.' },
    ],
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

  // Handle errors with useEffect to avoid spamming toasts on every render
  useEffect(() => {
    if (historyQuery.error) {
      toast.error('Failed to load query history', {
        description: historyQuery.error.message,
      })
    }
  }, [historyQuery.error])

  const handlePageChange = (newPage: number) => {
    setPage(newPage)
    setExpandedRow(null)
  }

  const handleFilterChange = (
    setter: (value: string) => void,
    value: string
  ) => {
    setter(value)
    setPage(1)
    setExpandedRow(null)
  }

  const hasFilters = Boolean(
    statuses.length || userFilter || databaseFilter || searchQuery
  )
  const clearFilters = () => {
    setStatuses([])
    setUserFilter('')
    setDatabaseFilter('')
    setSearchQuery('')
    setDebouncedSearch('')
    setPage(1)
  }
  const [exporting, setExporting] = useState(false)
  /** The filtered history, newest first, up to the 500 rows one request returns. */
  const exportHistory = async () => {
    setExporting(true)
    try {
      const data = await api.get<QueryHistoryResponse>(
        `/monitoring/queries/history?${historyParams(EXPORT_LIMIT, 0)}`
      )
      downloadCsv('query-history.csv', historyCsv(data.items))
      if (data.total > data.items.length) {
        toast.info(`Exported the newest ${data.items.length.toLocaleString()} of ${data.total.toLocaleString()} queries`)
      }
    } catch (caught) {
      toast.error('Could not export the history', {
        description: caught instanceof Error ? caught.message : undefined,
      })
    } finally {
      setExporting(false)
    }
  }
  const copy = (text: string, what: string) => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => toast.success(`${what} copied`))
      .catch(() => toast.error(`Could not copy the ${what.toLowerCase()}`))
  }

  return (
    <div className='flex flex-col gap-4'>
      <MonitoringHeader
        embedded={embedded}
        title='Query history'
        description='Every query that ran, who ran it and how long it took.'
      />

      <Toolbar>
        <ToolbarSearch
          value={searchQuery}
          onChange={(value) => {
            setSearchQuery(value)
            setPage(1)
          }}
          placeholder='Search SQL or query ID'
          className='sm:w-[240px]'
        />
        <FilterPopover
          label='Status'
          options={[
            { value: 'SUCCESS', label: 'Finished' },
            { value: 'ERROR', label: 'Failed' },
          ]}
          value={statuses}
          onChange={(value) => {
            setStatuses(value)
            setPage(1)
            setExpandedRow(null)
          }}
        />
        <FilterPopover
          label='User'
          single
          options={userOptions.map((value) => ({ value }))}
          value={userFilter ? [userFilter] : []}
          onChange={(value) => handleFilterChange(setUserFilter, value[0] ?? '')}
        />
        <FilterPopover
          label='Database'
          single
          mono
          options={databaseOptions.map((value) => ({ value }))}
          value={databaseFilter ? [databaseFilter] : []}
          onChange={(value) => handleFilterChange(setDatabaseFilter, value[0] ?? '')}
        />
        {table ? (
          <AppliedFilterChip name='Table' value={table} onClear={() => onTableClear?.()} />
        ) : null}
        <ToolbarSpacer />
        <span className='type-caption text-muted-foreground tabular-nums'>
          {historyQuery.isFetching && !historyQuery.isLoading
            ? 'Loading…'
            : `${total.toLocaleString()} ${total === 1 ? 'query' : 'queries'}`}
        </span>
        {embedded ? null : (
          <Button
            variant='outline'
            size='sm'
            onClick={() =>
              void askAstro(
                selectedQuery
                  ? 'Explain why this query failed or took so long.'
                  : 'Show only failed queries here.'
              )
            }
          >
            <MessageSquare />
            Ask Astro
          </Button>
        )}
        <Button
          variant='outline'
          size='sm'
          disabled={total === 0 || exporting}
          onClick={() => void exportHistory()}
        >
          <Download />
          Export
        </Button>
      </Toolbar>

      <MonitoringTableViewport>
        <Table className='min-w-[860px] table-fixed'>
          <TableHeader>
            <TableRow className='hover:bg-transparent'>
              <TableHead className='w-[96px] ps-2.5'>Started</TableHead>
              <TableHead className='w-[170px]'>User</TableHead>
              <TableHead className='w-[130px]'>Database</TableHead>
              <TableHead>Query</TableHead>
              <TableHead className='w-[100px]'>Status</TableHead>
              <TableHead className='w-[90px] text-right'>Duration</TableHead>
              <TableHead className='w-[90px] text-right'>Rows</TableHead>
              <TableHead className='w-11'>
                <span className='sr-only'>Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {historyQuery.isLoading ? (
              <TableMessageRow colSpan={COLUMN_COUNT}>
                <SkeletonRows rows={6} label='Loading query history' />
              </TableMessageRow>
            ) : historyQuery.isError ? (
              <TableMessageRow colSpan={COLUMN_COUNT}>
                <EmptyState
                  variant='error'
                  icon={AlertCircle}
                  title='Could not load query history'
                  description='The monitoring API did not respond. Check the connection and reload.'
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
            ) : items.length === 0 ? (
              <TableMessageRow colSpan={COLUMN_COUNT}>
                <EmptyState
                  icon={SearchX}
                  title={
                    hasFilters
                      ? 'No queries match these filters'
                      : 'No queries recorded yet'
                  }
                  description={
                    hasFilters
                      ? 'Clear the status, user, or database filter to widen the search.'
                      : 'Query history fills as soon as anyone runs SQL against this workspace.'
                  }
                  action={
                    hasFilters ? (
                      <Button variant='outline' size='sm' onClick={clearFilters}>
                        Clear filters
                      </Button>
                    ) : undefined
                  }
                />
              </TableMessageRow>
            ) : (
              items.map((item) => (
                <TableRow
                  key={item.log_id}
                  data-state={expandedRow === item.log_id ? 'selected' : undefined}
                  className='cursor-pointer'
                  onClick={() => setExpandedRow(item.log_id)}
                >
                  <TableCell className='ps-2.5'>
                    <button
                      type='button'
                      aria-label={`Details for query ${item.query_id || item.log_id}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        setExpandedRow(item.log_id)
                      }}
                      className='rounded-xs type-mono text-ink-secondary tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring'
                    >
                      {formatStarted(item.event_time)}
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
                  <TableCell className='truncate'>
                    <span className='type-mono text-ink-secondary'>
                      {truncate(item.sql_text, 120)}
                    </span>
                  </TableCell>
                  <TableCell>
                    <StatusBadge tone={statusTone(item.status)}>
                      {queryStatusLabel(item.status)}
                    </StatusBadge>
                  </TableCell>
                  <TableCell className='text-right tabular-nums'>
                    {formatQueryDuration(item.duration_ms)}
                  </TableCell>
                  <TableCell className='text-right tabular-nums'>
                    {formatNumber(item.rows_affected ?? 0, { compact: true })}
                  </TableCell>
                  <TableCell className='pe-2.5 text-right'>
                    <RowMenu label={`Actions for query ${item.query_id || item.log_id}`}>
                      <DropdownMenuItem onSelect={() => setExpandedRow(item.log_id)}>
                        <PanelRight />
                        View details
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => copy(item.sql_text, 'SQL')}>
                        <Copy />
                        Copy SQL
                      </DropdownMenuItem>
                      {item.query_id ? (
                        <DropdownMenuItem onSelect={() => copy(item.query_id, 'Query ID')}>
                          <Hash />
                          Copy query ID
                        </DropdownMenuItem>
                      ) : null}
                    </RowMenu>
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

      {selectedQuery ? (
        <QueryDetailSheet
          open
          onOpenChange={(open) => (open ? null : setExpandedRow(null))}
          queryId={selectedQuery.query_id || selectedQuery.log_id}
          eyebrow={`${queryStatusLabel(selectedQuery.status)} · ${formatQueryDuration(selectedQuery.duration_ms)}`}
          tone={statusTone(selectedQuery.status) === 'danger' ? 'rose' : 'slate'}
          sql={selectedQuery.sql_text}
          error={selectedQuery.error_message}
          properties={[
            {
              label: 'User',
              value: selectedQuery.user_name ? (
                <>
                  <InitialsAvatar name={selectedQuery.user_name} />
                  {selectedQuery.user_name}
                </>
              ) : null,
            },
            { label: 'Database', value: selectedQuery.database_name, mono: true },
            { label: 'Schema', value: selectedQuery.schema_name, mono: true },
            { label: 'Started', value: formatDateTime(selectedQuery.event_time, { seconds: true }) },
            { label: 'Rows', value: formatNumber(selectedQuery.rows_affected ?? 0) },
            { label: 'Session', value: selectedQuery.session_id, mono: true },
            ...(selectedQuery.file_id
              ? [{ label: 'File', value: selectedQuery.file_id, mono: true }]
              : []),
          ]}
        />
      ) : null}
    </div>
  )
}
