import { useEffect, useMemo, useState } from 'react'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { AlertTriangle, Copy, RefreshCw, SearchX, UploadCloud } from 'lucide-react'
import { api } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import { formatDateTime, formatDuration, formatNumber } from '@/lib/format'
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
import { DrawerTitleRow, PropertyList } from '../components/lake-overlays'

type DataLoadItem = {
  label: string
  db_name: string
  table_name: string
  load_type: string
  state: string
  progress: number
  create_time: string
  load_start_time: string | null
  load_commit_time: string | null
  load_finish_time: string | null
  error_msg: string | null
  sink_rows: number
  scan_rows: number
}

type DataLoadsResponse = {
  items: DataLoadItem[]
  total: number
}

const COMPACT = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })

/** Seven data columns; a row opens the load drawer. */
const COLUMN_COUNT = 7

/** Elapsed time from creation to finish, or commit when it has not finished. */
function loadDuration(item: DataLoadItem): string {
  const endTime = item.load_finish_time ?? item.load_commit_time
  if (!endTime) return 'In progress'
  return formatDuration(
    new Date(endTime).getTime() - new Date(item.create_time).getTime()
  )
}

/** The progress bar mirrors the status tone so the two never disagree. */
const PROGRESS_TONE_CLASS = {
  success: 'bg-status-success',
  warning: 'bg-status-warning',
  danger: 'bg-status-danger',
  info: 'bg-status-info',
  neutral: 'bg-muted-foreground',
  primary: 'bg-primary',
} as const

export function MonitoringDataLoads() {
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(10)
  const [stateFilter, setStateFilter] = useState<string>('')
  const [dbFilter, setDbFilter] = useState('')
  const [typeFilter, setTypeFilter] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  const [openLoad, setOpenLoad] = useState<DataLoadItem | null>(null)

  const loadsQuery = useQuery<DataLoadsResponse>({
    queryKey: [
      'monitoring-loads',
      page,
      pageSize,
      stateFilter,
      dbFilter,
      typeFilter,
    ],
    queryFn: () => {
      const params = new URLSearchParams({
        limit: String(pageSize),
        offset: String((page - 1) * pageSize),
      })
      if (stateFilter) params.set('state', stateFilter)
      if (dbFilter) params.set('db_name', dbFilter)
      if (typeFilter) params.set('load_type', typeFilter)
      return api.get<DataLoadsResponse>(
        `/monitoring/loads?${params.toString()}`
      )
    },
    placeholderData: keepPreviousData,
  })

  useEffect(() => {
    if (loadsQuery.error) {
      toast.error('Failed to load data loads', {
        description: loadsQuery.error.message,
      })
    }
  }, [loadsQuery.error])

  const items = loadsQuery.data?.items ?? []
  const filteredItems = useMemo(() => {
    const normalizedSearch = searchQuery.trim().toLowerCase()
    if (!normalizedSearch) return items

    return items.filter((item) =>
      [
        item.label,
        item.db_name,
        item.table_name,
        item.load_type,
        item.state,
        item.error_msg ?? '',
      ].some((value) => value.toLowerCase().includes(normalizedSearch))
    )
  }, [items, searchQuery])

  const total = loadsQuery.data?.total ?? 0
  const hasFilters = Boolean(searchQuery || stateFilter || dbFilter || typeFilter)
  // Search runs over the page already loaded, so while it is active the
  // label counts matches on this page instead of the server total.
  const resultLabel = searchQuery.trim()
    ? `${filteredItems.length} of ${items.length} on this page`
    : `${total} ${total === 1 ? 'load' : 'loads'}`

  const databaseOptions = useMemo(() => {
    if (!loadsQuery.data?.items) return []
    return [
      ...new Set(
        loadsQuery.data.items.map((item) => item.db_name).filter(Boolean)
      ),
    ] as string[]
  }, [loadsQuery.data])

  const typeOptions = useMemo(() => {
    if (!loadsQuery.data?.items) return []
    return [
      ...new Set(
        loadsQuery.data.items.map((item) => item.load_type).filter(Boolean)
      ),
    ] as string[]
  }, [loadsQuery.data])

  const handlePageChange = (newPage: number) => {
    setPage(newPage)
    setOpenLoad(null)
  }

  const handleFilterChange = (
    setter: (value: string) => void,
    value: string
  ) => {
    setter(value)
    setPage(1)
    setOpenLoad(null)
  }

  const failedLoad = filteredItems.find((item) => item.error_msg)

  return (
    <LakePage
      title='Data Loads'
      description='Stream, broker and stage loads with progress and errors.'
      actions={
        <Button
          variant='outline'
          disabled={loadsQuery.isFetching}
          onClick={() => void loadsQuery.refetch()}
        >
          <RefreshCw className={cn(loadsQuery.isFetching && 'animate-spin')} />
          Refresh
        </Button>
      }
    >
      <Toolbar>
        <ToolbarSearch
          value={searchQuery}
          onChange={(value) => {
            setSearchQuery(value)
            setOpenLoad(null)
          }}
          placeholder='Search label or table'
        />
        <Segmented
          label='Load state'
          items={[
            { value: '', label: 'All' },
            { value: 'LOADING', label: 'Loading' },
            { value: 'FINISHED', label: 'Finished' },
            { value: 'CANCELLED', label: 'Cancelled' },
          ]}
          value={stateFilter}
          onChange={(value) => handleFilterChange(setStateFilter, value)}
        />
        <FilterPopover
          label='Database'
          mono
          options={databaseOptions.map((value) => ({ value }))}
          value={dbFilter ? [dbFilter] : []}
          onChange={(values) => handleFilterChange(setDbFilter, values[values.length - 1] ?? '')}
          searchPlaceholder='Find a database'
        />
        <FilterPopover
          label='Type'
          options={typeOptions.map((value) => ({ value }))}
          value={typeFilter ? [typeFilter] : []}
          onChange={(values) =>
            handleFilterChange(setTypeFilter, values[values.length - 1] ?? '')
          }
          searchPlaceholder='Find a load type'
        />
        <ToolbarSpacer />
        <span className='type-caption text-muted-foreground'>{resultLabel}</span>
      </Toolbar>

      <MonitoringTableViewport>
        {loadsQuery.isFetching && !loadsQuery.isLoading ? (
          <RefreshBanner label='Loading data loads…' />
        ) : null}

        <Table>
          <MonitoringTableHeader expandable={false}>
            <TableHead className='ps-2.5'>Label</TableHead>
            <TableHead className='hidden w-[180px] md:table-cell'>Target</TableHead>
            <TableHead className='hidden w-[90px] lg:table-cell'>Type</TableHead>
            <TableHead className='w-[110px]'>Status</TableHead>
            <TableHead className='hidden w-[150px] sm:table-cell'>Progress</TableHead>
            <TableHead className='hidden w-[90px] text-right lg:table-cell'>Rows</TableHead>
            <TableHead className='w-[90px] pe-2.5 text-right'>Duration</TableHead>
          </MonitoringTableHeader>
          <TableBody>
            {loadsQuery.isLoading ? (
              <TableMessageRow colSpan={COLUMN_COUNT}>
                <SkeletonRows rows={5} label='Loading data loads' />
              </TableMessageRow>
            ) : loadsQuery.isError ? (
              <TableMessageRow colSpan={COLUMN_COUNT}>
                <LakeEmpty
                  icon={AlertTriangle}
                  title='Could not load data loads'
                  description='The monitoring API did not respond. Check the connection and retry.'
                  action={
                    <Button variant='outline' onClick={() => void loadsQuery.refetch()}>
                      Retry
                    </Button>
                  }
                />
              </TableMessageRow>
            ) : filteredItems.length === 0 ? (
              <TableMessageRow colSpan={COLUMN_COUNT}>
                <LakeEmpty
                  icon={SearchX}
                  title={hasFilters ? 'No loads match these filters' : 'No loads yet'}
                  description={
                    hasFilters
                      ? 'Clear the filters to widen the search.'
                      : 'Loads appear here as soon as data is loaded into a table.'
                  }
                  action={
                    hasFilters ? (
                      <Button
                        variant='outline'
                        onClick={() => {
                          setSearchQuery('')
                          setStateFilter('')
                          setDbFilter('')
                          setTypeFilter('')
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
                const rowKey = `${item.label}-${item.create_time}`
                const progressPct = Math.round(
                  (typeof item.progress === 'number' ? item.progress : 0) * 100
                )
                const duration = loadDuration(item)
                const tone =
                  item.state.toUpperCase() === 'LOADING' ? 'info' : statusTone(item.state)

                return (
                  <TableRow
                    key={rowKey}
                    data-state={openLoad === item ? 'selected' : undefined}
                    className='cursor-pointer'
                    onClick={() => setOpenLoad(item)}
                  >
                    <TableCell className='max-w-0 ps-2.5'>
                      <button
                        type='button'
                        aria-label={`Open load ${item.label}`}
                        title={item.label}
                        onClick={(event) => {
                          event.stopPropagation()
                          setOpenLoad(item)
                        }}
                        className='block max-w-full truncate rounded-xs text-start type-mono outline-none focus-visible:ring-2 focus-visible:ring-ring'
                      >
                        {item.label}
                      </button>
                    </TableCell>
                    <TableCell className='hidden max-w-0 md:table-cell'>
                      <span className='block truncate type-mono text-ink-secondary'>
                        {item.db_name}.{item.table_name}
                      </span>
                    </TableCell>
                    <TableCell className='hidden capitalize lg:table-cell'>
                      {item.load_type.toLowerCase()}
                    </TableCell>
                    <TableCell>
                      <StatusBadge tone={tone}>{statusLabel(item.state)}</StatusBadge>
                    </TableCell>
                    <TableCell className='hidden sm:table-cell'>
                      <div className='flex items-center gap-2'>
                        <div
                          role='progressbar'
                          aria-label={`Progress of ${item.label}`}
                          aria-valuenow={progressPct}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          className='h-1 w-16 overflow-hidden rounded-full bg-muted'
                        >
                          <div
                            className={cn('h-full rounded-full', PROGRESS_TONE_CLASS[tone])}
                            style={{ width: `${progressPct}%` }}
                          />
                        </div>
                        <span className='type-caption tabular-nums text-muted-foreground'>
                          {progressPct}%
                        </span>
                      </div>
                    </TableCell>
                    <TableCell
                      className='hidden text-right tabular-nums lg:table-cell'
                      title={formatNumber(item.sink_rows ?? 0)}
                    >
                      {COMPACT.format(item.sink_rows ?? 0)}
                    </TableCell>
                    <TableCell className='pe-2.5 text-right tabular-nums'>{duration}</TableCell>
                  </TableRow>
                )
              })
            )}
          </TableBody>
        </Table>
        {total > pageSize ? (
          <TableFooterBar
            page={page}
            pageSize={pageSize}
            total={total}
            onPageChange={handlePageChange}
            onPageSizeChange={(value) => {
              setPageSize(value)
              setPage(1)
              setOpenLoad(null)
            }}
          />
        ) : null}
      </MonitoringTableViewport>

      {failedLoad ? (
        <Callout tone='danger' title={`${failedLoad.label} stopped with an error`}>
          {failedLoad.error_msg}
        </Callout>
      ) : null}
      <LoadSheet load={openLoad} onClose={() => setOpenLoad(null)} />
    </LakePage>
  )
}

/** Load detail drawer (frame 52a): what the load reported, and its error. */
function LoadSheet({ load, onClose }: { load: DataLoadItem | null; onClose: () => void }) {
  const copyLabel = () => {
    if (!load) return
    void navigator.clipboard
      ?.writeText(load.label)
      .then(() => toast.success('Load label copied'))
      .catch(() => toast.error('Could not copy the load label'))
  }
  const tone = load ? (load.state.toUpperCase() === 'LOADING' ? 'info' : statusTone(load.state)) : 'neutral'
  const progressPct = load ? Math.round((load.progress ?? 0) * 100) : 0
  return (
    <Sheet open={Boolean(load)} onOpenChange={(open) => !open && onClose()} modal={false}>
      <SheetContent
        className='sm:max-w-[480px]'
        onInteractOutside={(interaction) => interaction.preventDefault()}
      >
        {load ? (
          <>
            <DrawerTitleRow
              tile={
                <IconTile icon={UploadCloud} tone={load.error_msg ? 'rose' : 'lake'} />
              }
              eyebrow={`${load.load_type.charAt(0)}${load.load_type.slice(1).toLowerCase()} load · ${statusLabel(load.state).toLowerCase()}`}
              title={<span className='type-mono'>{load.label}</span>}
            />
            <div className='flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-[18px] py-4'>
              {load.error_msg ? (
                <Callout
                  tone='danger'
                  title={`Stopped after loading ${formatNumber(load.sink_rows ?? 0)} of ${formatNumber(load.scan_rows ?? 0)} rows read`}
                >
                  {load.error_msg}
                </Callout>
              ) : null}
              <PropertyList
                keyWidth={110}
                items={[
                  { label: 'Target', value: `${load.db_name}.${load.table_name}`, mono: true },
                  {
                    label: 'Status',
                    value: <StatusBadge tone={tone}>{statusLabel(load.state)}</StatusBadge>,
                  },
                  { label: 'Created', value: formatDateTime(load.create_time, { seconds: true }) },
                  {
                    label: 'Started',
                    value: load.load_start_time
                      ? formatDateTime(load.load_start_time, { seconds: true })
                      : null,
                  },
                  {
                    label: 'Committed',
                    value: load.load_commit_time
                      ? formatDateTime(load.load_commit_time, { seconds: true })
                      : null,
                  },
                  {
                    label: 'Finished',
                    value: load.load_finish_time
                      ? formatDateTime(load.load_finish_time, { seconds: true })
                      : null,
                  },
                  { label: 'Duration', value: loadDuration(load) },
                  { label: 'Progress', value: `${progressPct}%` },
                  { label: 'Rows scanned', value: formatNumber(load.scan_rows ?? 0) },
                  { label: 'Rows loaded', value: formatNumber(load.sink_rows ?? 0) },
                ]}
              />
            </div>
            <SheetFooter className='justify-start'>
              <Button variant='ghost' size='sm' onClick={copyLabel}>
                <Copy />
                Copy load label
              </Button>
            </SheetFooter>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  )
}
