import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Activity, CircleX } from 'lucide-react'
import { useAuthStore } from '@/stores/auth-store'
import { api } from '@/lib/api-client'
import { formatSeconds, truncate } from '@/lib/format'
import { formatQueryDuration } from '../components/query-format'
import { Button } from '@/components/ui/button'
import { MonitoringHeader } from '../components/monitoring-header'
import { StatusBadge } from '@/components/ui/status-badge'
import { statusLabel } from '@/components/ui/status-tone'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
} from '@/components/ui/table'
import {
  FilterPopover,
  IconTile,
  InitialsAvatar,
  LakeEmpty,
  SkeletonRows,
  StatsStrip,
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
import {
  Dialog,
  DialogContent,
  DialogFooter,
} from '@/components/ui/dialog'
import { DialogTitleRow, SqlBox } from '../components/lake-overlays'
import { QueryDetailSheet } from '../components/query-detail-sheet'

type ActiveQuery = {
  id: number
  user: string
  host: string
  db: string | null
  command: string
  time: number
  state: string
  info: string | null
  query_id: string | null
}

/** Six columns, the last holds Stop. */
const COLUMN_COUNT = 6

/** Command is a classification, not a health state, so it stays informational. */
function commandTone(command: string) {
  const normalized = command.toUpperCase()
  if (normalized === 'QUERY') return 'info' as const
  if (normalized === 'SLEEP') return 'neutral' as const
  return 'primary' as const
}

/** Running state in words: Slow past 30 s, else the command. */
function stateOf(query: ActiveQuery) {
  if (query.command.toUpperCase() !== 'QUERY')
    return { tone: commandTone(query.command), label: statusLabel(query.command) }
  return (query.time ?? 0) > 30
    ? { tone: 'warning' as const, label: 'Slow' }
    : { tone: 'info' as const, label: 'Running' }
}

/**
 * `embedded` drops the page header when the view sits inside the Queries
 * tabs, which carry their own title.
 */
export function MonitoringActiveQueries({ embedded = false }: { embedded?: boolean } = {}) {
  const queryClient = useQueryClient()
  const [userFilter, setUserFilter] = useState<string[]>([])
  const [databaseFilter, setDatabaseFilter] = useState<string[]>([])
  const [searchQuery, setSearchQuery] = useState('')
  const [killTarget, setKillTarget] = useState<ActiveQuery | null>(null)
  const [expandedRow, setExpandedRow] = useState<number | null>(null)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(10)

  const { data, isLoading, isFetching } = useQuery<ActiveQuery[]>({
    queryKey: ['monitoring', 'active-queries'],
    queryFn: () => api.get<ActiveQuery[]>('/monitoring/queries/active'),
    refetchInterval: 5000,
  })

  const killMutation = useMutation({
    mutationFn: (query: ActiveQuery) =>
      api.post('/monitoring/queries/kill', { connection_id: query.id }),
    onSuccess: () => {
      toast.success('Query stopped')
      void queryClient.invalidateQueries({
        queryKey: ['monitoring', 'active-queries'],
      })
      setKillTarget(null)
      setExpandedRow(null)
    },
    onError: (error: Error) => {
      toast.error(`Could not stop the query: ${error.message}`)
      setKillTarget(null)
    },
  })

  const queries = data ?? []
  const selected = queries.find((query) => query.id === expandedRow)
  const activeRole = useAuthStore((state) => state.auth.user?.activeRole)

  const userOptions = useMemo(() => {
    return [
      ...new Set(queries.map((query) => query.user).filter(Boolean)),
    ] as string[]
  }, [queries])

  const databaseOptions = useMemo(() => {
    return [
      ...new Set(queries.map((query) => query.db).filter(Boolean)),
    ] as string[]
  }, [queries])

  const filteredQueries = useMemo(() => {
    const normalizedSearchQuery = searchQuery.trim().toLowerCase()

    return queries.filter((query) => {
      if (userFilter.length && !userFilter.includes(query.user)) return false
      if (databaseFilter.length && !databaseFilter.includes(query.db ?? ''))
        return false
      if (!normalizedSearchQuery) return true

      return [
        query.info ?? '',
        query.state,
        query.command,
        query.host,
        query.query_id ?? '',
      ].some((value) => value.toLowerCase().includes(normalizedSearchQuery))
    })
  }, [databaseFilter, queries, searchQuery, userFilter])

  const total = filteredQueries.length
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const safePage = Math.min(page, totalPages)
  const pagedQueries = filteredQueries.slice(
    (safePage - 1) * pageSize,
    safePage * pageSize
  )

  const handlePageChange = (newPage: number) => {
    setPage(Math.max(1, Math.min(newPage, totalPages)))
    setExpandedRow(null)
  }

  const handleFilterChange = (
    setter: (value: string[]) => void,
    value: string[]
  ) => {
    setter(value)
    setPage(1)
    setExpandedRow(null)
  }

  const runningCount = queries.filter(
    (query) => query.command.toUpperCase() === 'QUERY'
  ).length
  const slowCount = queries.filter(
    (query) => query.command.toUpperCase() === 'QUERY' && (query.time ?? 0) > 30
  ).length

  return (
    <div className='flex flex-col gap-4'>
      <MonitoringHeader
        embedded={embedded}
        title='Active Queries'
        description='Queries running right now, with their execution details.'
      />

      <StatsStrip
        items={[
          { label: 'Running', value: isLoading ? '—' : runningCount },
          {
            label: 'Slower than 30 s',
            value: isLoading ? '—' : slowCount,
            note: slowCount ? 'needs a look' : undefined,
            tone: slowCount ? 'warning' : undefined,
          },
          { label: 'Connections', value: isLoading ? '—' : queries.length },
        ]}
      />

      <Toolbar>
        <ToolbarSearch
          value={searchQuery}
          onChange={(value) => {
            setSearchQuery(value)
            setPage(1)
            setExpandedRow(null)
          }}
          placeholder='Search SQL'
        />
        <FilterPopover
          label='User'
          options={userOptions.map((value) => ({
            value,
            count: queries.filter((query) => query.user === value).length,
          }))}
          value={userFilter}
          onChange={(value) => handleFilterChange(setUserFilter, value)}
        />
        <FilterPopover
          label='Database'
          mono
          options={databaseOptions.map((value) => ({
            value,
            count: queries.filter((query) => query.db === value).length,
          }))}
          value={databaseFilter}
          onChange={(value) => handleFilterChange(setDatabaseFilter, value)}
        />
        <ToolbarSpacer />
        <span className='type-caption text-muted-foreground'>
          {isFetching && !isLoading ? 'Refreshing…' : 'Refreshes every 5 s'}
        </span>
      </Toolbar>

      <MonitoringTableViewport>
        <Table className='min-w-[760px]'>
          <MonitoringTableHeader expandable={false}>
            <TableHead className='w-[180px] ps-2.5'>User</TableHead>
            <TableHead className='w-[120px]'>Database</TableHead>
            <TableHead>Query</TableHead>
            <TableHead className='w-[110px]'>State</TableHead>
            <TableHead className='w-[90px] text-right'>Time</TableHead>
            <TableHead className='w-[80px]'>
              <span className='sr-only'>Actions</span>
            </TableHead>
          </MonitoringTableHeader>
          <TableBody>
            {isLoading ? (
              <TableMessageRow colSpan={COLUMN_COUNT}>
                <SkeletonRows rows={5} />
              </TableMessageRow>
            ) : pagedQueries.length === 0 ? (
              <TableMessageRow colSpan={COLUMN_COUNT}>
                <LakeEmpty
                  icon={Activity}
                  title={
                    queries.length > 0
                      ? 'No active queries match these filters'
                      : 'Nothing is running right now'
                  }
                  description={
                    queries.length > 0
                      ? 'Clear the user or database filter to see the full list.'
                      : 'This view shows queries in flight. It refreshes every 5 seconds.'
                  }
                />
              </TableMessageRow>
            ) : (
              pagedQueries.map((query) => (
                <TableRow
                  key={query.id}
                  data-state={expandedRow === query.id ? 'selected' : undefined}
                  className='cursor-pointer'
                  onClick={() => setExpandedRow(query.id)}
                >
                  <TableCell className='ps-2.5'>
                    <button
                      type='button'
                      aria-label={`Details for connection ${query.id}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        setExpandedRow(query.id)
                      }}
                      className='flex min-w-0 items-center gap-2 rounded-xs text-start outline-none focus-visible:ring-2 focus-visible:ring-ring'
                    >
                      <InitialsAvatar name={query.user} />
                      <span className='truncate'>{query.user}</span>
                    </button>
                  </TableCell>
                  <TableCell>
                    <span className='type-mono text-ink-secondary'>
                      {query.db ?? '—'}
                    </span>
                  </TableCell>
                  <TableCell className='max-w-0 truncate'>
                    <span className='type-mono text-ink-secondary'>
                      {truncate(query.info ?? '—')}
                    </span>
                  </TableCell>
                  <TableCell>
                    <StatusBadge tone={stateOf(query).tone}>
                      {stateOf(query).label}
                    </StatusBadge>
                  </TableCell>
                  <TableCell className='text-right tabular-nums'>
                    {formatSeconds(query.time ?? 0)}
                  </TableCell>
                  <TableCell className='pe-2.5 text-right'>
                    <button
                      type='button'
                      onClick={(event) => {
                        event.stopPropagation()
                        setKillTarget(query)
                      }}
                      className='type-body text-status-danger outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring'
                    >
                      Stop
                    </button>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
        {total > pageSize ? (
          <TableFooterBar
            page={safePage}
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

      {selected && !killTarget ? (
        <QueryDetailSheet
          open
          onOpenChange={(open) => (open ? null : setExpandedRow(null))}
          queryId={selected.query_id ?? String(selected.id)}
          eyebrow={`${stateOf(selected).label} · ${formatSeconds(selected.time ?? 0)}`}
          tone={stateOf(selected).tone === 'warning' ? 'amber' : 'lake'}
          sql={selected.info}
          properties={[
            {
              label: 'User',
              value: (
                <>
                  <InitialsAvatar name={selected.user} />
                  {selected.user}
                </>
              ),
            },
            { label: 'Database', value: selected.db, mono: true },
            { label: 'State', value: selected.state },
            { label: 'Command', value: statusLabel(selected.command) },
            { label: 'Host', value: selected.host, mono: true },
            { label: 'Connection', value: String(selected.id), mono: true },
          ]}
          actions={
            <Button variant='destructive' onClick={() => setKillTarget(selected)}>
              <CircleX />
              Stop query
            </Button>
          }
        />
      ) : null}

      <Dialog open={!!killTarget} onOpenChange={() => setKillTarget(null)}>
        <DialogContent placement='top' className='top-[180px] sm:max-w-[460px]'>
          <DialogTitleRow
            tile={<IconTile icon={CircleX} tone='rose' />}
            title={killTarget ? `Stop ${killTarget.user}'s query?` : 'Stop query?'}
            description={
              killTarget
                ? `Running${killTarget.db ? ` on ${killTarget.db}` : ''} for ${runningFor(killTarget.time ?? 0)}.`
                : undefined
            }
          />
          {killTarget?.info ? <SqlBox sql={killTarget.info} maxLines={3} /> : null}
          <p className='type-body text-ink-secondary'>
            The query ends now and {killTarget?.user ?? 'the person who ran it'}{' '}
            sees that an admin stopped it.{' '}
            {readsOnly(killTarget?.info)
              ? 'It only reads data, so nothing needs to be undone.'
              : 'Its results are lost.'}
          </p>
          <p className='type-caption text-muted-foreground'>
            Recorded in Audit as you{activeRole ? `, ${activeRole}` : ''}.
          </p>
          <DialogFooter>
            <Button variant='ghost' onClick={() => setKillTarget(null)}>
              Cancel
            </Button>
            <Button
              variant='destructive'
              onClick={() =>
                killTarget ? killMutation.mutate(killTarget) : null
              }
              disabled={killMutation.isPending}
            >
              {killMutation.isPending ? 'Stopping…' : 'Stop query'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

/** "42 s", then "2m 03s" (frame 51e). */
function runningFor(seconds: number) {
  return seconds < 60 ? `${Math.round(seconds)} s` : formatQueryDuration(seconds * 1000)
}

/** A statement that only reads, so stopping it leaves nothing to undo. */
function readsOnly(sql: string | null | undefined) {
  return /^\s*(select|show|explain|describe|desc)\b/i.test(sql ?? '')
}
