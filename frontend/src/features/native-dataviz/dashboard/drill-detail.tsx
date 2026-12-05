import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowUp, ChevronRight, Download, Maximize2, Minimize2, ShieldCheck, Sparkles, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet'
import { useMediaQuery } from '@/hooks/use-mobile'
import { ApiError } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import type { ChartDefinition, DatasetField, Dimension, FilterTree } from '../contracts'
import { nativeDocuments } from '../documents'
import { cellLabel, cellNumber, chartQueryShape, columnLabel, formatNumber, humanize } from '../charts/chart-query'
import { drillContext, drillDimension, drilledChart, drillOptions, type DrillOption, type DrillStep } from '../charts/drill'
import { NativeChart, type ValueSelection } from '../charts/native-chart'
import { capacityDelay, capacityRetry, queuedQuery } from '../charts/query-queue'
import { Segmented } from '../lake-kit'
import { authorizeExport, fileName, resultTable, saveFile, toCsv, toXlsx } from './export'

type Grain = NonNullable<Dimension['date_grain']>

/** One level of the drill path: the field it groups by and, once picked, the value. */
export type DrillLevel = {
  field_id: string
  date_grain?: Grain | null
  value?: ValueSelection['value']
  label?: string
  period?: ValueSelection['period']
}

const PAGE = 50
const GROUPABLE = new Set<DatasetField['logical_type']>(['string', 'boolean', 'date', 'timestamp', 'integer'])

/** The canvas's drill steps and the clicked value as a path, City › Store › Day. */
export function drillPath(chart: ChartDefinition, steps: DrillStep[], clicked: ValueSelection): DrillLevel[] {
  const first = drillDimension(chart)
  const levels: DrillLevel[] = []
  let field = first?.field_id ?? clicked.field_id
  let grain = first?.date_grain ?? null
  for (const step of steps) {
    levels.push({ field_id: field, date_grain: grain, value: step.value, label: step.label, period: step.period })
    field = step.by.field_id
    grain = step.by.date_grain ?? null
  }
  levels.push({ field_id: field, date_grain: grain, value: clicked.value, label: clicked.label, period: clicked.period })
  return levels
}

const asStep = (level: DrillLevel, next: DrillLevel | undefined): DrillStep => ({
  field_id: level.field_id, value: level.value ?? null, label: level.label ?? '', period: level.period,
  by: { field_id: next?.field_id ?? level.field_id, date_grain: next?.date_grain ?? null },
})

/**
 * D16 Drill to detail: a modal with the drill path, the current level as a chart
 * (the picked value marked) and the rows behind it. Every query runs as the
 * viewer through the dataset query service, so the role's row filters and
 * masks apply; nothing here widens access. Exports are checked and audited
 * like any other download.
 */
export function DrillDetail({ chart, fields, initial, base, draft, sourceTitle, filterSummary, dashboardId, canExport, onAsk, onClose }: {
  chart: ChartDefinition
  fields: DatasetField[]
  initial: DrillLevel[]
  base?: FilterTree
  draft: boolean
  sourceTitle: string
  /** The dashboard filters in words, "Last 30 days · All channels". */
  filterSummary: string
  dashboardId: string
  canExport: boolean
  /** M14: hand the drilled view to Astro, where the dashboard offers it. */
  onAsk?: () => void
  onClose: () => void
}) {
  const phone = useMediaQuery('(max-width: 639px)')
  const epoch = useAuthStore(state => state.securityEpoch)
  const [path, setPath] = useState<DrillLevel[]>(initial)
  const [view, setView] = useState<'both' | 'rows'>('both')
  const [limit, setLimit] = useState(PAGE)
  const [wide, setWide] = useState(false)
  const [exporting, setExporting] = useState(false)
  const current = path[path.length - 1]
  const fieldName = (id: string) => humanize(fields.find(field => field.field_id === id)?.name ?? id)

  // The chart shows the current level's siblings, narrowed by the levels above it.
  const above = path.slice(0, -1)
  const aboveSteps = above.map((level, index) => asStep(level, path[index + 1]))
  const levelChart = drilledChart(chart, aboveSteps.length ? aboveSteps : [asStep({ field_id: current.field_id }, current)])
  const levelContext = drillContext(chart, aboveSteps, base)
  // Rows: everything picked so far, including the current value.
  const picked = path.filter(level => level.value !== undefined).map((level, index) => asStep(level, path[index + 1]))
  const rowContext = drillContext(chart, picked, base)

  const measures = useMemo(() => {
    try { return chartQueryShape(chart).measures ?? [] } catch { return [] }
  }, [chart])
  const dimensions = useMemo(() => fields.filter(field => field.semantic_role === 'dimension' && GROUPABLE.has(field.logical_type))
    .slice(0, 8).map(field => ({ field_id: field.field_id })), [fields])
  const rows = useQuery({
    queryKey: ['native-dataviz', 'drill-detail', epoch, chart.dataset_id, chart.dataset_revision, draft, JSON.stringify(rowContext ?? null), limit],
    queryFn: ({ signal }) => queuedQuery(() => nativeDocuments(epoch).queryDataset(chart.dataset_id, {
      revision: chart.dataset_revision, draft, dimensions, measures, limit,
      ...(rowContext ? { filters: rowContext } : {}),
    }), signal),
    enabled: dimensions.length > 0,
    retry: capacityRetry, retryDelay: capacityDelay, placeholderData: previous => previous,
  })

  const nextOptions: DrillOption[] = drillOptions(drilledChart(chart, picked.length ? picked : []), fields, path.map(level => level.field_id))
  const [nextKey, setNextKey] = useState<string | null>(null)
  const optionKey = (option: DrillOption) => `${option.field_id}:${option.date_grain ?? ''}`
  const next = nextOptions.find(option => optionKey(option) === nextKey) ?? nextOptions[0]

  const select = (selection: ValueSelection) => {
    setLimit(PAGE)
    // Clicking the picked value again goes one level down, by the Next level.
    if (current.value !== undefined && selection.label === current.label && next) {
      setPath([...path, { field_id: next.field_id, date_grain: next.date_grain ?? null }])
      setNextKey(null)
      return
    }
    setPath([...path.slice(0, -1), { ...current, value: selection.value, label: selection.label, period: selection.period }])
  }
  const up = () => { setLimit(PAGE); setPath(path.length > 1 ? path.slice(0, -1) : path) }

  const measureName = measures[0]?.field_id ? fieldName(measures[0].field_id) : 'Rows'
  const title = `${measureName} by ${fieldName(current.field_id).toLowerCase()}${current.label ? ` · ${current.label}` : ''}`
  const table = rows.data ? resultTable(rows.data) : null
  const shown = table?.rows.length ?? 0

  async function download(format: 'csv' | 'xlsx') {
    if (!table) return
    setExporting(true)
    try {
      await authorizeExport(dashboardId, format, chart.chart_id)
      // A file is read again so it never holds rows the current policy hides.
      const fresh = await nativeDocuments(epoch).queryDataset(chart.dataset_id, {
        revision: chart.dataset_revision, draft, dimensions, measures, limit,
        ...(rowContext ? { filters: rowContext } : {}),
      })
      const result = resultTable(fresh)
      saveFile(format === 'csv' ? toCsv(result) : await toXlsx([{ title, table: result }]), fileName(title, format))
    } catch (error) {
      toast.error(error instanceof ApiError && error.status === 403 ? 'Your role cannot export these rows.' : 'The rows could not be exported. Try again.')
    } finally {
      setExporting(false)
    }
  }

  if (phone) {
    // M14: on a phone the drill is a 620 px sheet: tappable crumbs, the level's chart, the rows, two actions.
    const pickedLabels = path.flatMap(level => level.label ? [level.label] : [])
    const measureColumn = rows.data?.columns.findIndex(column => column.role === 'measure') ?? -1
    // Two columns the path has not fixed, then the first value, fit 390 px; Export CSV keeps every column.
    const fixed = new Set(path.filter(level => level.value !== undefined).map(level => level.field_id))
    const open = rows.data?.columns.flatMap((column, index) => column.role !== 'measure' && !fixed.has(column.field_id ?? '') ? [index] : []) ?? []
    const keep = [...open.slice(0, 2), ...(measureColumn >= 0 ? [measureColumn] : [])]
    return <Sheet open onOpenChange={open => { if (!open) onClose() }}>
      <SheetContent side='bottom' showCloseButton={false} aria-describedby={undefined}
        onOpenAutoFocus={event => { event.preventDefault(); (event.currentTarget as HTMLElement).focus() }}
        className='flex h-[min(620px,92dvh)] flex-col gap-0 rounded-t-[20px] border-t-0 bg-surface p-0 text-foreground outline-none'>
        <span className='flex h-5 shrink-0 items-center justify-center'><span aria-hidden className='h-[5px] w-9 rounded-[3px] bg-input' /></span>
        <div className='flex h-11 shrink-0 items-center ps-5 pe-2'>
          <SheetTitle className='min-w-0 flex-1 truncate type-title-page text-foreground'>{pickedLabels.length ? pickedLabels.join(' · ') : title}</SheetTitle>
          <SheetDescription className='sr-only'>Drilled from {sourceTitle}{filterSummary ? ` · ${filterSummary}` : ''}</SheetDescription>
          <Button variant='ghost' size='icon' className='size-11 rounded-[10px] text-ink-secondary' aria-label='Close' onClick={onClose}><X className='size-5' /></Button>
        </div>
        <div className='flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto px-3 pt-1'>
          <nav aria-label='Drill path'><ol className='flex flex-wrap items-center'>
            {path.map((level, index) => {
              const last = index === path.length - 1
              return <li key={index} className='flex items-center'>
                {index > 0 && <span aria-hidden className='type-body text-muted-foreground'>›</span>}
                <button type='button' aria-current={last ? 'location' : undefined} disabled={last}
                  onClick={() => { setLimit(PAGE); setPath(path.slice(0, index + 1)) }}
                  className={cn('flex h-11 items-center rounded-sm px-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    last ? 'type-body-medium text-foreground' : 'type-body text-lake')}>
                  {last && level.value === undefined ? fieldName(level.field_id) : level.label ?? fieldName(level.field_id)}
                </button>
              </li>
            })}
          </ol></nav>
          <section aria-label='Chart' className='h-[116px] shrink-0'>
            <NativeChart chart={levelChart} draft={draft} context={levelContext} className='size-full'
              selectedLabel={current.label ? [current.label] : null} onSelectValue={select} />
          </section>
          <div className='flex items-center pt-2 pb-0.5 type-caption-medium text-muted-foreground'>
            <span className='min-w-0 flex-1 truncate'>{measureName}{current.label ? ` on ${current.label}` : ''}</span>
            {table && <span className='tabular-nums'>{shown.toLocaleString('en-US')}{rows.data?.truncated ? '+' : ''} {shown === 1 ? 'row' : 'rows'}</span>}
          </div>
          <section aria-label='Rows'>
            {rows.isPending ? <p role='status' className='py-4 type-body text-muted-foreground'>Loading rows…</p>
              : rows.isError ? <p role='alert' className='py-4 type-body text-muted-foreground'>These rows are unavailable with your current role.</p>
                : !table || !table.rows.length ? <p className='py-4 type-body text-muted-foreground'>No rows match this selection.</p>
                  : <table className='w-full table-fixed border-collapse'>
                    <thead><tr className='h-10 border-b border-divider bg-subtle'>
                      {keep.map(index => <th key={index} scope='col' className={cn('truncate px-2.5 text-start type-caption-medium text-muted-foreground', rows.data.columns[index].role === 'measure' && 'text-end')}>{columnLabel(rows.data.columns[index])}</th>)}
                    </tr></thead>
                    <tbody>{rows.data.rows.map((row, rowIndex) => <tr key={rowIndex} className='h-10 border-b border-divider'>
                      {keep.map(index => {
                        const cell = row[index], column = rows.data.columns[index]
                        return <td key={index} className={cn('truncate px-2.5 type-body text-foreground', index > 0 && 'tabular-nums', column.role === 'measure' && 'text-end', cell === null && 'text-muted-foreground')}>
                          {cell === null ? '—' : column.role === 'measure' && cellNumber(cell) !== null ? formatNumber(cellNumber(cell), 'compact') : cellLabel(cell, column)}
                        </td>
                      })}
                    </tr>)}</tbody>
                  </table>}
          </section>
        </div>
        {(canExport || onAsk) && <div className='flex shrink-0 gap-2 px-3 pt-1 pb-[34px]'>
          {canExport && <Button variant='outline' className='h-11 flex-1 rounded-[10px] border-input bg-surface text-[14px] leading-5 font-medium'
            disabled={!table || exporting} onClick={() => void download('csv')}><Download className='size-[18px]' />Export CSV</Button>}
          {onAsk && <Button variant='outline' className='h-11 flex-1 rounded-[10px] border-input bg-surface text-[14px] leading-5 font-medium'
            onClick={() => { onAsk(); onClose() }}><Sparkles className='size-[18px]' />Ask Astro</Button>}
        </div>}
      </SheetContent>
    </Sheet>
  }

  return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent showCloseButton={false} aria-describedby='drill-detail-description'
      onOpenAutoFocus={event => { event.preventDefault(); (event.currentTarget as HTMLElement).querySelector<HTMLElement>('[aria-label=Close]')?.focus() }}
      className={cn('top-10 flex max-h-[calc(100dvh-5rem)] translate-y-0 flex-col gap-0 overflow-hidden rounded-[14px] p-0 sm:top-10 sm:max-h-[calc(100dvh-5rem)] sm:max-w-[1040px]',
        wide && 'top-4 max-h-[calc(100dvh-2rem)] sm:top-4 sm:max-h-[calc(100dvh-2rem)] sm:max-w-[calc(100vw-2rem)]')}>
      <div className='flex h-14 shrink-0 items-center gap-2.5 pr-3 pl-5'>
        <div className='flex min-w-0 flex-1 flex-col gap-px'>
          <DialogTitle className='truncate type-title-section'>{title}</DialogTitle>
          <DialogDescription id='drill-detail-description' className='truncate type-caption text-muted-foreground'>
            Drilled from {sourceTitle}{filterSummary ? ` · ${filterSummary}` : ''}
          </DialogDescription>
        </div>
        <Button variant='ghost' size='icon-sm' aria-label={wide ? 'Smaller' : 'Larger'} onClick={() => setWide(!wide)}>
          {wide ? <Minimize2 /> : <Maximize2 />}
        </Button>
        <DialogClose asChild><Button variant='ghost' size='icon-sm' aria-label='Close'><X /></Button></DialogClose>
      </div>
      <nav aria-label='Drill path' className='flex h-11 shrink-0 items-center gap-1.5 border-y border-border bg-subtle px-5'>
        <Button variant='ghost' size='icon-sm' aria-label='Up one level' disabled={path.length < 2} onClick={up}><ArrowUp /></Button>
        <ol className='flex min-w-0 items-center gap-1.5 overflow-x-auto no-scrollbar'>
          {path.map((level, index) => {
            const last = index === path.length - 1
            return <li key={index} className='flex shrink-0 items-center gap-1.5'>
              {index > 0 && <ChevronRight aria-hidden className='size-3 text-muted-foreground' />}
              <button type='button' aria-current={last ? 'location' : undefined} disabled={last}
                onClick={() => { setLimit(PAGE); setPath(path.slice(0, index + 1)) }}
                className={cn('inline-flex h-[26px] items-center gap-[5px] rounded-sm px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  last ? 'border border-border bg-surface' : 'hover:bg-muted')}>
                <span className='type-caption text-muted-foreground'>{fieldName(level.field_id)}</span>
                <span className={last ? 'type-body-medium text-foreground' : 'type-body text-lake'}>{level.label ?? 'All'}</span>
              </button>
            </li>
          })}
        </ol>
        <span className='ms-auto' />
        {nextOptions.length > 0 && <>
          <span className='shrink-0 type-caption text-ink-secondary max-sm:hidden'>Next level</span>
          <Select value={next ? optionKey(next) : ''} onValueChange={setNextKey}>
            <SelectTrigger aria-label='Next level' size='sm' className='h-[26px] min-w-24 max-w-44 shrink-0'><SelectValue /></SelectTrigger>
            <SelectContent>{nextOptions.map(option => <SelectItem key={optionKey(option)} value={optionKey(option)}>{option.label}</SelectItem>)}</SelectContent>
          </Select>
        </>}
        <Segmented label='Show' value={view} onChange={setView} items={[{ value: 'both', label: 'Chart and rows' }, { value: 'rows', label: 'Rows only' }]} />
      </nav>
      <div className='min-h-0 flex-1 overflow-y-auto'>
        {view === 'both' && <section aria-label='Chart' className='flex h-[210px] flex-col px-5 pt-3.5 pb-2'>
          <p className='type-caption text-muted-foreground'>
            {current.value !== undefined && next ? `Click ${current.label} again to see it by ${next.label.toLowerCase()}.` : `Pick a ${fieldName(current.field_id).toLowerCase()} to see its rows.`}
          </p>
          <NativeChart chart={levelChart} draft={draft} context={levelContext} className='min-h-0 flex-1'
            selectedLabel={current.label ? [current.label] : null} onSelectValue={select} />
        </section>}
        <section aria-label='Rows' className={cn('px-5', view === 'both' && 'border-t border-border')}>
          {rows.isPending ? <p role='status' className='py-6 type-body text-muted-foreground'>Loading rows…</p>
            : rows.isError ? <p role='alert' className='py-6 type-body text-muted-foreground'>These rows are unavailable with your current role.</p>
              : !table || !table.rows.length ? <p className='py-6 type-body text-muted-foreground'>No rows match this selection.</p>
                : <table className='w-full table-fixed border-collapse'>
                  <thead><tr className='h-8 border-b border-divider'>
                    {rows.data.columns.map(column => <th key={column.key} scope='col'
                      className={cn('truncate px-2 text-start type-caption font-normal text-muted-foreground', column.role === 'measure' && 'text-end')}>{columnLabel(column)}</th>)}
                  </tr></thead>
                  <tbody>{rows.data.rows.map((row, index) => <tr key={index} className='h-[30px] border-b border-divider'>
                    {row.map((cell, cellIndex) => {
                      const column = rows.data.columns[cellIndex]
                      return <td key={cellIndex} className={cn('truncate px-2 type-body text-foreground', column.role === 'measure' && 'text-end tabular-nums', cell === null && 'text-muted-foreground')}>
                        {cell === null ? '—' : column.role === 'measure' && cellNumber(cell) !== null ? formatNumber(cellNumber(cell), 'full') : cellLabel(cell, column)}
                      </td>
                    })}
                  </tr>)}</tbody>
                </table>}
        </section>
      </div>
      <div className='flex h-[52px] shrink-0 items-center gap-2 border-t border-border pr-4 pl-5'>
        <ShieldCheck aria-hidden className='size-[13px] shrink-0 text-status-success' />
        <p className='min-w-0 flex-1 truncate type-caption text-muted-foreground'>
          {table ? `${shown} ${shown === 1 ? 'row' : 'rows'}${current.label ? ` for ${current.label}` : ''}${rows.data?.truncated ? ', more available' : ''} · ` : ''}your role’s row filter applies
        </p>
        {rows.data?.truncated && <Button variant='ghost' size='sm' onClick={() => setLimit(limit + PAGE)}>Show {PAGE} more</Button>}
        {canExport && <>
          <Button variant='secondary' size='sm' disabled={!table || exporting} onClick={() => void download('csv')}><Download />Export CSV</Button>
          <Button variant='secondary' size='sm' disabled={!table || exporting} onClick={() => void download('xlsx')}><Download />Export Excel</Button>
        </>}
      </div>
    </DialogContent>
  </Dialog>
}
