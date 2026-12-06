import { useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Boxes, Check, CircleX, MessageSquare, Plus, RefreshCw, Search, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { StatusBadge, type StatusTone } from '@/components/ui/status-badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { api } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import {
  FilterPopover,
  LakeEmpty,
  LakePage,
  PAGE_TABS_LIST,
  SectionHeading,
  SkeletonRows,
  StatsStrip,
  TabCount,
  TableCard,
  Toolbar,
  ToolbarSearch,
} from '@/features/monitoring/components/lake-kit'
import { TablePager } from './lake-kit'
import {
  ageShort,
  ageWords,
  clockText,
  durationText,
  featureStoreApi,
  nextRunText,
  rowsText,
  type FeatureEntity,
  type FeatureViewRow,
  type ScheduleRow,
} from './feature-store-api'
import { FeatureViewSheet } from './feature-view-sheet'
import { NewFeatureViewDialog } from './new-feature-view-dialog'

type Tab = 'views' | 'features' | 'materialization'

const ROW_HEIGHT = 34
const HEAD_HEIGHT = 30
const STICKY = 'sticky top-0 z-[1] bg-surface shadow-[inset_0_-1px_0_var(--color-border)]'

const VIEW_STATUS: Record<FeatureViewRow['status'], [StatusTone, string]> = {
  fresh: ['success', 'Fresh'], stale: ['warning', 'Stale'], running: ['info', 'Running'],
}
const RUN_STATUS: Record<NonNullable<ScheduleRow['status']>, [StatusTone, string]> = {
  succeeded: ['success', 'Succeeded'], failed: ['danger', 'Failed'], running: ['info', 'Running'],
}

/**
 * Frames 19-19c: the Feature Store. Feature views (19) lists every view the
 * role can read with its entity, feature count, freshness, whether a live
 * Feature Group serves it, its owner role and state; Features (19a) lists
 * every feature column; Materialization (19b) shows the online store, the
 * last day's runs and each schedule, with the failed run's reason. Clicking a
 * view opens its drawer: versions, schedule, Feature Groups, lookup and training.
 */
export function FeatureStorePage({ epoch, askAstro }: { epoch: number; askAstro: (prompt: string) => void }) {
  const [tab, setTab] = useState<Tab>('views')
  const [entity, setEntity] = useState('')
  const [creating, setCreating] = useState(false)
  const [opened, setOpened] = useState('')
  const entities = useQuery({
    queryKey: ['intelligence', 'entities', epoch],
    queryFn: () => api.get<FeatureEntity[]>('/entities'),
  })
  const overview = useQuery({
    queryKey: ['intelligence', 'feature-overview', epoch],
    queryFn: featureStoreApi.overview,
  })
  const entityName = (id: string) => (entities.data ?? []).find((item) => item.id === id)?.name ?? id
  const views = overview.data?.views ?? []

  return (
    <Tabs value={tab} onValueChange={(value) => setTab(value as Tab)} className='flex min-h-0 flex-1 flex-col gap-0'>
      <LakePage
        title='Feature Store'
        description='Versioned features for training and serving, kept in sync.'
        actions={<Button aria-expanded={creating} onClick={() => setCreating(true)}><Plus />New feature view</Button>}
        tabs={<TabsList className={PAGE_TABS_LIST}>
          <TabsTrigger value='views'>Feature views{overview.data ? <TabCount>{views.length}</TabCount> : null}</TabsTrigger>
          <TabsTrigger value='features'>Features{overview.data ? <TabCount>{overview.data.features}</TabCount> : null}</TabsTrigger>
          <TabsTrigger value='materialization'>Materialization</TabsTrigger>
        </TabsList>}
      >
        <TabsContent value='views' className='mt-0 flex min-w-0 flex-col gap-4'>
          <ViewsTab views={views} loading={overview.isPending} error={overview.isError}
            retry={() => void overview.refetch()} entity={entity} onEntity={setEntity}
            entities={entities.data ?? []} entityName={entityName} onOpen={setOpened} />
        </TabsContent>
        <TabsContent value='features' className='mt-0 flex min-w-0 flex-col gap-4'>
          <FeaturesTab epoch={epoch} entity={entity} onEntity={setEntity} entities={entities.data ?? []} />
        </TabsContent>
        <TabsContent value='materialization' className='mt-0 flex min-w-0 flex-col gap-4'>
          <MaterializationTab epoch={epoch} askAstro={askAstro} onOpen={setOpened} />
        </TabsContent>
      </LakePage>
      <NewFeatureViewDialog open={creating} onOpenChange={setCreating} entities={entities.data ?? []} />
      <FeatureViewSheet name={opened} onClose={() => setOpened('')} epoch={epoch}
        entities={entities.data ?? []} views={views} />
    </Tabs>
  )
}

/** "Entity Any ×" (frame 19) or "Entity customer ×" (19a): pick one entity, × goes back to any. */
function EntityChip({ value, onChange, entities }: {
  value: string; onChange: (value: string) => void; entities: FeatureEntity[]
}) {
  const [open, setOpen] = useState(false)
  const chosen = entities.find((item) => item.id === value)
  return (
    <span className='inline-flex h-[22px] shrink-0 items-center gap-1 rounded-sm border border-border bg-surface ps-2 pe-1 type-caption'>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button type='button' aria-haspopup='dialog' className='inline-flex items-center gap-1 rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-ring'>
            <span className='text-muted-foreground'>Entity</span>
            <span className='text-foreground'>{chosen?.name ?? 'Any'}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent align='start' className='w-56 p-1'>
          <div role='listbox' aria-label='Entity'>
            {[{ id: '', name: 'Any' }, ...entities].map((item) => <button key={item.id || 'any'} type='button' role='option'
              aria-selected={value === item.id}
              className='flex h-7 w-full items-center gap-2 rounded-sm px-2 text-start type-body hover:bg-subtle focus-visible:bg-subtle focus-visible:outline-none'
              onClick={() => { onChange(item.id); setOpen(false) }}>
              <span className='min-w-0 flex-1 truncate'>{item.name}</span>
              {value === item.id ? <Check aria-hidden className='size-3.5' /> : null}
            </button>)}
          </div>
        </PopoverContent>
      </Popover>
      <button type='button' aria-label='Clear the entity filter' onClick={() => onChange('')}
        className='relative inline-flex size-3 items-center justify-center rounded-xs text-muted-foreground outline-none after:absolute after:-inset-1 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring'>
        <X aria-hidden='true' className='size-3' />
      </button>
    </span>
  )
}

type Column<T> = {
  label: string
  /** Fixed width; the column without one takes the rest. */
  width?: number
  num?: boolean
  cell: (row: T) => React.ReactNode
  className?: string
}

/**
 * A kit table whose body shows `rows` rows and scrolls inside its frame, the
 * header fixed; the footer counts the rows in view (the frame's "Showing 1–5
 * of 11") and previous/next move one screen.
 */
function ScrollTable<T>({ label, columns, data, rows, rowKey, selected, onRow, fill, page }: {
  label: string
  columns: Column<T>[]
  data: T[]
  rows: number
  rowKey: (row: T) => string
  selected?: string
  onRow?: (row: T) => void
  /** The table spans the card; otherwise it is as wide as its columns. */
  fill?: boolean
  /** Show "Page 1 of 6" (frame 19a). */
  page?: boolean
  /** Footer with the range and pager; frame 19b has none. */
}) {
  const body = useRef<HTMLDivElement>(null)
  const [first, setFirst] = useState(0)
  const [pageSize, setPageSize] = useState(50)
  const shown = data.slice(0, pageSize)
  const last = Math.min(first + rows, shown.length)
  const width = columns.reduce((sum, column) => sum + (column.width ?? 0), 0)
  const move = (screens: number) => {
    body.current?.scrollTo({ top: Math.max(0, first + screens * rows) * ROW_HEIGHT })
  }
  return (
    <TableCard>
      <div ref={body} className='overflow-auto' style={{ maxHeight: HEAD_HEIGHT + rows * ROW_HEIGHT }}
        onScroll={(event) => setFirst(Math.floor(event.currentTarget.scrollTop / ROW_HEIGHT))}>
        <table aria-label={label} className='table-fixed border-separate border-spacing-0'
          style={fill ? { width: '100%', minWidth: width + 160 } : { width }}>
          <colgroup>{columns.map((column) => <col key={column.label} style={column.width ? { width: column.width } : undefined} />)}</colgroup>
          <thead>
            <tr>{columns.map((column) => <th key={column.label} scope='col'
              className={cn(STICKY, 'h-[30px] px-2.5 align-middle type-caption font-normal whitespace-nowrap text-muted-foreground',
                column.num ? 'text-end' : 'text-start')}>{column.label}</th>)}</tr>
          </thead>
          <tbody>
            {shown.map((row) => {
              const key = rowKey(row)
              return <tr key={key} data-state={selected === key ? 'selected' : undefined}
                onClick={onRow ? () => onRow(row) : undefined}
                className={cn('group/row hover:bg-subtle data-[state=selected]:bg-selected', onRow && 'cursor-pointer')}>
                {columns.map((column) => <td key={column.label}
                  className={cn('h-[34px] truncate border-b border-divider px-2.5 align-middle type-body text-foreground group-last/row:border-b-0',
                    column.num && 'text-end tabular-nums', column.className)}>{column.cell(row)}</td>)}
              </tr>
            })}
          </tbody>
        </table>
      </div>
      {page !== undefined ? <TablePager
        summary={`Showing ${shown.length ? first + 1 : 0}–${last} of ${data.length.toLocaleString('en-US')}`}
        showPage={page} pageIndex={Math.floor(first / rows)} pageCount={Math.ceil(shown.length / rows)}
        pageSize={pageSize} onPageSize={setPageSize}
        onPrevious={() => move(-1)} onNext={() => move(1)} /> : null}
    </TableCard>
  )
}

function ViewsTab({ views, loading, error, retry, entity, onEntity, entities, entityName, onOpen }: {
  views: FeatureViewRow[]; loading: boolean; error: boolean; retry: () => void
  entity: string; onEntity: (value: string) => void; entities: FeatureEntity[]
  entityName: (id: string) => string; onOpen: (name: string) => void
}) {
  const [search, setSearch] = useState('')
  const [owners, setOwners] = useState<string[]>([])
  const shown = useMemo(() => views.filter((view) =>
    (!entity || view.entity_id === entity) && (!owners.length || owners.includes(view.owner))
    && view.name.toLowerCase().includes(search.trim().toLowerCase())), [views, entity, owners, search])
  return <>
    <Toolbar>
      <ToolbarSearch value={search} onChange={setSearch} placeholder='Search feature views' />
      <EntityChip value={entity} onChange={onEntity} entities={entities} />
      <FilterPopover label='Owner' value={owners} onChange={setOwners}
        options={[...new Set(views.map((view) => view.owner))].sort().map((value) => ({ value }))} />
    </Toolbar>
    {loading ? <TableCard><SkeletonRows rows={5} label='Loading feature views' /></TableCard>
      : error ? <LoadError label='Could not load feature views.' retry={retry} />
      : views.length === 0 ? <TableCard><LakeEmpty icon={Boxes} title='No feature views yet'
          description='Click New feature view to save table values for training and serving.' /></TableCard>
      : shown.length === 0 ? <TableCard><LakeEmpty icon={Search} title='No feature views match'
          description='Change the search or the filters.' /></TableCard>
      : <ScrollTable label='Feature views' data={shown} rows={5} rowKey={(view) => view.name} page={false}
          onRow={(view) => onOpen(view.name)} columns={[
            { label: 'Feature view', width: 220, className: 'type-body-medium', cell: (view) => <button type='button'
              className='max-w-full truncate rounded-xs text-start outline-none focus-visible:ring-2 focus-visible:ring-ring'
              onClick={(event) => { event.stopPropagation(); onOpen(view.name) }}>{view.name}</button> },
            { label: 'Entity', width: 120, cell: (view) => entityName(view.entity_id) },
            { label: 'Features', width: 100, num: true, cell: (view) => view.features },
            { label: 'Freshness', width: 120, cell: (view) => view.age_seconds === null ? '—' : ageShort(view.age_seconds) },
            { label: 'Online', width: 100, cell: (view) => view.online ? 'Yes' : 'No' },
            { label: 'Owner', width: 120, cell: (view) => view.owner },
            { label: 'Status', width: 120, cell: (view) => {
              const [tone, text] = VIEW_STATUS[view.status]
              return <StatusBadge tone={tone}>{text}</StatusBadge>
            } },
          ]} />}
  </>
}

function FeaturesTab({ epoch, entity, onEntity, entities }: {
  epoch: number; entity: string; onEntity: (value: string) => void; entities: FeatureEntity[]
}) {
  const features = useQuery({ queryKey: ['intelligence', 'feature-columns', epoch], queryFn: featureStoreApi.features })
  const [search, setSearch] = useState('')
  const [types, setTypes] = useState<string[]>([])
  const [views, setViews] = useState<string[]>([])
  const all = features.data ?? []
  const shown = useMemo(() => all.filter((row) =>
    (!entity || row.entity_id === entity) && (!types.length || types.includes(row.type ?? ''))
    && (!views.length || views.includes(row.view))
    && [row.name, row.description ?? ''].some((text) => text.toLowerCase().includes(search.trim().toLowerCase()))),
  [all, entity, types, views, search])
  return <>
    <Toolbar>
      <ToolbarSearch value={search} onChange={setSearch} placeholder='Search features' />
      <EntityChip value={entity} onChange={onEntity} entities={entities} />
      <FilterPopover label='Type' value={types} onChange={setTypes}
        options={[...new Set(all.map((row) => row.type).filter((type): type is string => Boolean(type)))].sort().map((value) => ({ value }))} />
      <FilterPopover label='Feature view' value={views} onChange={setViews} mono
        options={[...new Set(all.map((row) => row.view))].sort().map((value) => ({ value }))} />
    </Toolbar>
    {features.isPending ? <TableCard><SkeletonRows rows={8} label='Loading features' /></TableCard>
      : features.isError ? <LoadError label='Could not load features.' retry={() => void features.refetch()} />
      : all.length === 0 ? <TableCard><LakeEmpty icon={Boxes} title='No features yet'
          description='Features appear here once a feature view is built.' /></TableCard>
      : shown.length === 0 ? <TableCard><LakeEmpty icon={Search} title='No features match'
          description='Change the search or the filters.' /></TableCard>
      : <ScrollTable label='Features' data={shown} rows={8} rowKey={(row) => `${row.view}.${row.name}`} fill page
          columns={[
            { label: 'Feature', width: 220, className: 'type-mono text-ink-secondary', cell: (row) => row.name },
            { label: 'Feature view', width: 190, className: 'type-mono text-ink-secondary', cell: (row) => row.view },
            { label: 'Type', width: 90, cell: (row) => row.type ?? '—' },
            { label: 'Description', cell: (row) => row.description ?? <span className='text-muted-foreground'>—</span> },
            { label: 'Nulls', width: 80, num: true, cell: (row) => row.nulls === null ? '—' : percent(row.nulls) },
            { label: 'Models', width: 80, num: true, cell: (row) => row.models },
          ]} />}
  </>
}

/** "0%", "2.1%", "8.7%" (frame 19a Nulls). */
function percent(share: number) {
  const value = Math.round(share * 1000) / 10
  return `${value}%`
}

function MaterializationTab({ epoch, askAstro, onOpen }: {
  epoch: number; askAstro: (prompt: string) => void; onOpen: (name: string) => void
}) {
  const queryClient = useQueryClient()
  const data = useQuery({ queryKey: ['intelligence', 'feature-runs', epoch], queryFn: featureStoreApi.materialization })
  const [picked, setPicked] = useState('')
  const schedules = data.data?.schedules ?? []
  const selected = schedules.find((row) => row.view === picked)
    ?? schedules.find((row) => row.status === 'failed')
  const runAgain = useMutation({
    mutationFn: (name: string) => featureStoreApi.runAgain(name),
    onSuccess: (_, name) => {
      toast.success(`${name} ran again and now serves the new values`)
      void queryClient.invalidateQueries({ queryKey: ['intelligence'] })
    },
    onError: (error: Error) => {
      toast.error(error.message)
      void queryClient.invalidateQueries({ queryKey: ['intelligence'] })
    },
  })
  if (data.isPending) return <TableCard><SkeletonRows rows={5} label='Loading materialization' /></TableCard>
  if (data.isError) return <LoadError label='Could not load materialization.' retry={() => void data.refetch()} />
  const page = data.data
  const behind = page.online_views - page.online_in_sync
  return <>
    <StatsStrip items={[
      { label: 'Online store', value: `${page.online_views} ${page.online_views === 1 ? 'view' : 'views'}`,
        note: behind ? `${behind} behind` : 'in sync', tone: behind ? 'warning' : undefined },
      { label: 'Last 24 h', value: `${page.runs_24h} ${page.runs_24h === 1 ? 'run' : 'runs'}` },
      { label: 'Failed', value: String(page.failed_24h), tone: page.failed_24h ? 'danger' : undefined },
      { label: 'Rows written', value: rowsText(page.rows_24h) },
    ]} />
    <SectionHeading title='Schedules'
      description='Each run writes fresh values to the offline table and, when online, to the serving store.' />
    {schedules.length === 0 ? <TableCard><LakeEmpty icon={RefreshCw} title='No runs yet'
        description='Each feature view you build shows its schedule and latest run here.' /></TableCard>
      : <ScrollTable label='Schedules' data={schedules} rows={Math.max(schedules.length, 1)} rowKey={(row) => row.view} fill
          selected={selected?.view} onRow={(row) => setPicked(row.view)} columns={[
            { label: 'Feature view', width: 220, className: 'type-body-medium', cell: (row) => <button type='button'
              className='max-w-full truncate rounded-xs text-start outline-none focus-visible:ring-2 focus-visible:ring-ring'
              onClick={(event) => { event.stopPropagation(); onOpen(row.view) }}>{row.view}</button> },
            { label: 'Schedule', width: 130, cell: (row) => row.schedule },
            { label: 'Last run', width: 100, cell: (row) => row.status === 'running' ? 'Running'
              : row.last_run ? clockText(row.last_run) : '—' },
            { label: 'Duration', width: 100, num: true, cell: (row) => row.duration_seconds === null ? '—' : durationText(row.duration_seconds) },
            { label: 'Rows', width: 100, num: true, cell: (row) => row.rows === null ? '—' : rowsText(row.rows) },
            { label: 'Next run', cell: (row) => row.next_run ? nextRunText(row.next_run) : 'On request' },
            { label: 'Status', width: 110, cell: (row) => {
              if (!row.status) return <span className='text-muted-foreground'>Not run</span>
              const [tone, text] = RUN_STATUS[row.status]
              return <StatusBadge tone={tone}>{text}</StatusBadge>
            } },
          ]} />}
    {selected?.status === 'failed' ? <FailedRun row={selected} busy={runAgain.isPending}
      onAsk={() => askAstro(`Why did the feature view ${selected.view} fail, and how do I fix it?`)}
      onRun={() => runAgain.mutate(selected.view)} /> : null}
  </>
}

/** Frame 19b: the selected failed run, its value-free reason and what serves now. */
function FailedRun({ row, busy, onAsk, onRun }: {
  row: ScheduleRow; busy: boolean; onAsk: () => void; onRun: () => void
}) {
  const finished = row.last_run && row.duration_seconds !== null
    ? new Date(new Date(row.last_run).getTime() + row.duration_seconds * 1000).toISOString() : row.last_run
  const serving = row.serving_age_seconds !== null
    ? `Serving keeps the previous values, now ${ageWords(row.serving_age_seconds)} old.`
    : 'Nothing serves this view yet.'
  return (
    <section aria-label={`${row.view} failed`} className='flex flex-col gap-2 rounded-xl border border-border bg-subtle px-4 py-3'>
      <div className='flex flex-wrap items-center gap-2'>
        <CircleX aria-hidden='true' className='size-3.5 shrink-0 text-status-danger' />
        <h3 className='min-w-0 flex-1 truncate type-body-medium text-foreground'>
          {row.view} failed{finished ? ` at ${clockText(finished)}` : ''}
        </h3>
        <Button variant='ghost' size='sm' onClick={onAsk}><MessageSquare />Ask Astro</Button>
        {row.can_run ? <Button variant='outline' size='sm' disabled={busy} onClick={onRun}><RefreshCw />Run again</Button> : null}
      </div>
      <p className='type-body text-ink-secondary'>{[row.error, serving].filter(Boolean).join(' ')}</p>
    </section>
  )
}

function LoadError({ label, retry }: { label: string; retry: () => void }) {
  return <div role='alert' className='flex items-center justify-between gap-3 rounded-xl border border-status-danger/30 bg-status-danger-bg px-4 py-2.5 type-body'>
    {label}<Button variant='outline' size='sm' onClick={retry}>Retry</Button>
  </div>
}
