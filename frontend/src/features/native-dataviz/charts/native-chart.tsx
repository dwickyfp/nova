import { Fragment, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Palette, TrendingDown, TrendingUp } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { ChartDefinition, DatasetQueryResult, FilterTree, ParameterInput, QueryColumn, QuerySort } from '../contracts'
import { buildChartOption } from './chart-options'
import { cellLabel, cellNumber, chartQueryShape, columnLabel, hasSplit, periodEnd, type Cell } from './chart-query'
import { chartRequest, combinesOther, MAX_PAGE_OFFSET, queryError, remainderOf, useChartData, useTableTotals, type TablePage } from './chart-data'
import { EChartHost, type MarkSelection, type VizTokens } from './echart-host'
import { cellStyle, firstRule, matchedRule, MAX_PIVOT_COLUMNS, pivotModel, ranges, ruleMeaning } from './pivot'
import { NativeMap } from './native-map'
import { LegendSlot, legendItems, type LegendItem } from './legend-slot'
import { formatChange, formatMeasure, formatSigned, measureFormat, numberFormatter } from './number-format'
import { ICONS } from '../dashboard/icons'

export type ValueSelection = {
  field_id: string
  value: NonNullable<Cell> | null
  label: string
  /** A date-grain mark selects its whole period: [from, to). */
  period?: { from: string; to: string }
  /** Where the mark was clicked inside the chart, for a menu beside it. */
  anchor?: { x: number; y: number }
  /** Add to this chart's selection (Shift, Ctrl or Cmd) instead of replacing it. */
  additive?: boolean
  /** Chosen from the legend: it filters directly, with no drill menu. */
  fromLegend?: boolean
}

type Props = {
  chart: ChartDefinition
  draft: boolean
  /** Dashboard filters and cross-filters that apply to this chart. */
  context?: FilterTree
  parameters?: ParameterInput[]
  onSelectValue?: (selection: ValueSelection) => void
  /** The value under the pointer (D18 tooltip page): `anchor` is in window coordinates, `additive` means pin. */
  onHoverValue?: (selection: ValueSelection | null) => void
  /** The category this chart's selection cross-filters by; other marks are dimmed. */
  selectedLabel?: string | readonly string[] | null
  className?: string
  /** An unsaved chart in a Studio answer: rows come from its draft query as the viewer. */
  draftRef?: string
  /** On a dashboard card: a KPI names its value beside its icon, in place of a card title. */
  kpiLabel?: string
}

/** A measure's number format; `short` is its compact form (175M) for a card or axis. */
function measureFormatter(chart: ChartDefinition, index: number, short = false) {
  return numberFormatter(measureFormat(chart, index), short)
}

/** The same measure over the KPI's trend dimension, oldest first, for its sparkline. */
function trendChart(chart: ChartDefinition): ChartDefinition | null {
  const encoding = chart.encoding
  if (encoding.kind !== 'single_measure' || !encoding.trend) return null
  return {
    ...chart, visual: 'line', sort: [{ field_id: encoding.trend.field_id, direction: 'asc' }], row_limit: 120,
    encoding: { kind: 'cartesian', dimensions: [encoding.trend], measures: [encoding.measure] },
  } as ChartDefinition
}

type KpiProps = {
  chart: ChartDefinition; result: DatasetQueryResult
  /** The card's label beside its icon; without it the card's own title names the value. */
  label?: string
  draft: boolean; context?: FilterTree; parameters?: ParameterInput[]; draftRef?: string
}

/**
 * A KPI card: an icon tile and label, the value in its compact form, the
 * change against the comparison or target, and a sparkline of the same measure
 * over the trend dimension. A rise is green unless the measure is one where
 * lower is better, such as a refund rate.
 */
function Kpi({ chart, result, label, draft, context, parameters, draftRef }: KpiProps) {
  const encoding = chart.encoding.kind === 'single_measure' ? chart.encoding : null
  const value = cellNumber(result.rows[0]?.[0] ?? null)
  const comparison = result.columns.length > 1 ? cellNumber(result.rows[0]?.[1] ?? null) : null
  const target = encoding?.target ? Number(encoding.target) : null
  const format = measureFormat(chart, 0)
  const base = comparison ?? target
  const change = value !== null && base !== null ? formatChange(value, base, format) : null
  const good = change && (encoding?.polarity === 'lower_is_better' ? change.delta <= 0 : change.delta >= 0)
  const against = comparison !== null
    ? encoding?.comparison_label || `vs ${columnLabel(result.columns[1]).toLowerCase()}`
    : 'vs target'
  const spark = trendChart(chart)
  const trend = useChartData({ chart: spark ?? chart, draft, context, parameters, draftRef, enabled: Boolean(spark) })
  const points = spark && trend.data ? trend.data.rows.map(row => cellNumber(row[1] ?? null)) : []
  const icon = chart.style?.icon ? ICONS[chart.style.icon] : null
  const Icon = icon
  const Trend = change && change.delta < 0 ? TrendingDown : TrendingUp
  const tone = good ? 'text-success-strong' : 'text-status-danger'
  // Conditional formatting on a KPI: the first matching rule colours its value, and its card border too.
  const rule = encoding ? firstRule(chart.style?.conditional_formats, encoding.measure.field_id, value) : undefined
  const ruleTone = rule ? RULE_TONE[rule.tone ?? 'accent'] : undefined
  // The change line sits in the card's lower padding, as the card design places it.
  return <div data-kpi-rule={rule ? `${rule.tone ?? 'accent'}:${rule.effect ?? 'fill'}` : undefined}
    className={cn('flex min-h-0 min-w-0 flex-1 flex-col', (label || Icon) && '-mb-2')}>
    {rule && <span aria-hidden data-testid='kpi-rule-chip'
      className={cn('pointer-events-none absolute top-2 end-[68px] hidden h-5 items-center gap-1 rounded-[10px] px-1.5 type-caption-medium group-data-selected/widget:inline-flex', RULE_CHIP[rule.tone ?? 'accent'])}>
      <Palette className='size-[11px]' />Rule {(chart.style?.conditional_formats ?? []).indexOf(rule) + 1}
    </span>}
    {(label || Icon) && <div className='flex h-7 shrink-0 items-center gap-2'>
      {Icon && <span aria-hidden data-testid='kpi-icon' className={cn('flex size-7 shrink-0 items-center justify-center rounded-full',
        encoding?.polarity === 'lower_is_better' ? 'bg-status-danger-bg text-status-danger' : 'bg-tile-lake-bg text-lake')}>
        <Icon className='size-3.5' />
      </span>}
      {label && <p className='min-w-0 truncate type-caption text-muted-foreground'>{label}</p>}
    </div>}
    <div className={cn('flex min-h-0 min-w-0 flex-1 items-end gap-3', (label || Icon) ? 'pt-1.5' : 'items-center')}>
      <div className='flex min-w-0 flex-1 flex-col'>
        {value === null
          ? <p className='viz-numerals truncate type-figure-large' data-testid='kpi-value'><span aria-hidden>–</span></p>
          : <KpiValue full={measureFormatter(chart, 0).format(value)} short={formatMeasure(value, format, true)}
            className={rule && rule.effect !== 'fill' ? ruleTone : undefined}
            meaning={rule ? ruleMeaning(rule, number => measureFormatter(chart, 0).format(number)) : undefined} />}
        {value === null && <p className='type-caption text-muted-foreground' role='status'>No data for the current filters</p>}
        {change && <p className={cn('flex min-w-0 items-center gap-[3px] type-caption', tone)} data-testid='kpi-change'>
          <Trend className='size-[11px] shrink-0' aria-hidden />
          <span className='viz-numerals'>{change.text}</span>
          <span className='truncate'>{against}</span>
        </p>}
      </div>
      {points.length > 1 && <Sparkline points={points} bad={!good && Boolean(change)} />}
    </div>
  </div>
}

/** The trend as one quiet line, 88 by 28, scaled to its own range. */
function Sparkline({ points, bad }: { points: (number | null)[]; bad: boolean }) {
  const known = points.filter((point): point is number => point !== null)
  const min = Math.min(...known)
  const max = Math.max(...known)
  const step = 88 / Math.max(1, points.length - 1)
  let path = ''
  points.forEach((point, index) => {
    if (point === null) return
    const y = 28 - ((point - min) / (max - min || 1)) * 27 - 0.5
    path += `${path && points[index - 1] !== null ? 'L' : 'M'}${(index * step).toFixed(1)} ${y.toFixed(1)}`
  })
  return <svg aria-hidden data-testid='kpi-sparkline' width={88} height={28} viewBox='0 0 88 28' className='me-0.5 mb-3 shrink-0 overflow-visible'>
    <path d={path} fill='none' strokeWidth={1.5} strokeLinejoin='round' strokeLinecap='round'
      className={bad ? 'stroke-status-danger' : 'stroke-viz-mark'} />
  </svg>
}

/**
 * A KPI value in its compact form (Rp 48.2B), as cards show it, with the full
 * value for screen readers and the tooltip. A value under ten thousand reads
 * in full. Cutting a number short would misread it, so the compact form is
 * used even when a long full value would have been clipped.
 */
function KpiValue({ full, short, className, meaning }: { full: string; short: string; className?: string; meaning?: string }) {
  return <p className={cn('viz-numerals truncate type-figure-large', className)} data-testid='kpi-value' title={short !== full ? full : undefined}>
    {short !== full ? <><span aria-hidden>{short}</span><span className='sr-only'>{full}</span></> : full}
    {meaning && <span className='sr-only'>, {meaning.charAt(0).toLowerCase() + meaning.slice(1)}</span>}
  </p>
}

/** The "Rule N" chip on a selected card in the editor (D14). */
const RULE_CHIP: Record<string, string> = {
  accent: 'bg-lake-subtle text-lake', positive: 'bg-status-success-bg text-success-strong',
  negative: 'bg-status-danger-bg text-status-danger', warning: 'bg-status-warning-bg text-warning-strong',
}

const RULE_TONE: Record<string, string> = {
  accent: 'text-lake', positive: 'text-success-strong', negative: 'text-status-danger', warning: 'text-warning-strong',
}

/**
 * A ranked bar list: one row per category with its label, a bar on a track
 * scaled to the largest value, and the value. The first row is drawn strong,
 * the rest lighter. Clicking a row filters the dashboard like any mark.
 */
function BarList({ chart, result, selected, onSelect }: {
  chart: ChartDefinition; result: DatasetQueryResult
  selected: ReadonlySet<string> | null
  onSelect?: (row: number, additive: boolean) => void
}) {
  const formatter = measureFormatter(chart, 0)
  const values = result.rows.map(row => cellNumber(row[1] ?? null))
  const max = Math.max(0, ...values.map(value => Math.abs(value ?? 0)))
  return <ul className='-mb-1 flex min-h-0 flex-1 flex-col gap-[7px] overflow-y-auto pt-2.5' aria-label={chart.title}>
    {result.rows.map((row, index) => {
      const name = cellLabel(row[0], result.columns[0])
      const value = values[index]
      const muted = selected !== null && !selected.has(name)
      const share = max && value !== null ? Math.abs(value) / max : 0
      const body = <>
        <span className={cn('min-w-0 flex-1 truncate text-left', muted ? 'text-disabled' : 'text-ink-secondary')}>{name}</span>
        <span aria-hidden className='h-2 w-40 shrink-0 overflow-hidden rounded-full bg-muted'>
          <span className={cn('block h-full rounded-full bg-viz-mark', index > 0 && 'opacity-60', muted && 'opacity-25')}
            style={{ width: `${share * 100}%` }} />
        </span>
        <span className={cn('viz-numerals w-8 shrink-0 text-left', muted ? 'text-disabled' : 'text-ink-secondary')}>
          {value === null ? '–' : formatter.format(value)}
        </span>
      </>
      return <li key={`${name}:${index}`} className='type-caption'>
        {onSelect
          ? <button type='button' aria-pressed={selected?.has(name) ?? false}
            onClick={event => onSelect(index, event.shiftKey || event.ctrlKey || event.metaKey)}
            className='flex w-full items-center gap-2.5 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'>{body}</button>
          : <div className='flex items-center gap-2.5'>{body}</div>}
      </li>
    })}
  </ul>
}

/** A value a highlight rule matched: a marker and words, so the meaning does not rely on colour. */
function Flagged({ meaning, quiet = false, children }: { meaning: string | undefined; quiet?: boolean; children: ReactNode }) {
  if (!meaning) return children
  // A rule that colours the value already reads by its sign; the words stay for screen readers.
  if (quiet) return <span title={meaning} data-highlighted=''>{children}<span className='sr-only'>, {meaning.charAt(0).toLowerCase() + meaning.slice(1)}</span></span>
  return <span className='inline-flex items-center gap-1.5' title={meaning} data-highlighted=''>
    <span aria-hidden className='size-1.5 shrink-0 rounded-full bg-current' />
    {children}<span className='sr-only'>, {meaning.charAt(0).toLowerCase() + meaning.slice(1)}</span>
  </span>
}

function PivotTable({ chart, result }: { chart: ChartDefinition; result: DatasetQueryResult }) {
  const model = pivotModel(chart, result)
  const formatters = model.measures.map((_, index) => measureFormatter(chart, index))
  const formats = chart.style?.conditional_formats
  const span = formats?.length ? ranges(model.rows.filter(row => !row.subtotal).flatMap(row =>
    row.values.flatMap(cells => cells.map((value, m) => ({ field_id: model.measures[m].field_id, value }))))) : undefined
  const many = model.measures.length > 1
  const cell = (value: number | null, m: number, shaded: boolean) => {
    const rule = shaded ? matchedRule(formats, model.measures[m].field_id, value) : undefined
    return <td key={m} style={shaded ? cellStyle(formats, model.measures[m].field_id, value,
      span?.get(model.measures[m].field_id ?? '')) : undefined}
      className='px-2 py-1.5 text-right whitespace-nowrap viz-numerals'>
      <Flagged meaning={rule && ruleMeaning(rule, formatters[m].format)}>{value === null ? '' : formatters[m].format(value)}</Flagged>
    </td>
  }
  const head = 'border-b px-2 py-1.5 font-medium text-muted-foreground whitespace-nowrap'
  return <div className='flex min-h-0 flex-1 flex-col'>
    <div className='min-h-0 flex-1 overflow-auto'>
      <table className='w-full border-collapse type-body'>
        <thead className='sticky top-0 bg-card'>
          <tr>
            {model.rowHeaders.map(header => <th key={header} scope='col' rowSpan={many ? 2 : 1} className={cn(head, 'text-left align-bottom')}>{header}</th>)}
            {model.columnKeys.map(key => <th key={key.join('|')} scope='colgroup' colSpan={model.measures.length}
              className={cn(head, many ? 'text-center' : 'text-right')}>{key.join(' · ')}</th>)}
            {model.rowTotals && <th scope='colgroup' colSpan={model.measures.length} className={cn(head, many ? 'text-center' : 'text-right')}>Total</th>}
          </tr>
          {many && <tr>
            {[...model.columnKeys, ...(model.rowTotals ? [['Total']] : [])].flatMap(key => model.measures.map(measure =>
              <th key={`${key.join('|')}:${measure.label}`} scope='col' className={cn(head, 'text-right')}>{measure.label}</th>))}
          </tr>}
        </thead>
        <tbody>
          {model.rows.map((row, r) => <tr key={r} className={cn('border-b last:border-b-0 hover:bg-muted/40', row.subtotal && 'bg-muted/30 font-medium')}>
            {row.key.map((label, k) => k === 0 || !row.subtotal
              ? <th key={k} scope='row' className='px-2 py-1.5 text-left font-normal whitespace-nowrap'>{row.subtotal ? `${label} total` : label}</th>
              : <td key={k} />)}
            {row.values.flatMap((cells, c) => cells.map((value, m) => <Fragment key={`${c}:${m}`}>{cell(value, m, !row.subtotal)}</Fragment>))}
            {model.rowTotals && model.rowTotals[r].map((value, m) => <Fragment key={`t:${m}`}>{cell(value, m, false)}</Fragment>)}
          </tr>)}
          {model.columnTotals && <tr className='font-medium'>
            {model.rowHeaders.map((_, k) => <th key={k} scope='row' className='border-t px-2 py-1.5 text-left font-medium'>{k === 0 ? 'Total' : ''}</th>)}
            {model.columnTotals.flatMap((cells, c) => cells.map((value, m) => <td key={`${c}:${m}`}
              className='border-t px-2 py-1.5 text-right whitespace-nowrap viz-numerals'>{value === null ? '' : formatters[m].format(value)}</td>))}
            {model.rowTotals && model.measures.map((_, m) => {
              const total = model.columnTotals!.reduce<number | null>((sum, cells) => cells[m] === null ? sum : (sum ?? 0) + cells[m]!, null)
              return <td key={`g:${m}`} className='border-t px-2 py-1.5 text-right whitespace-nowrap viz-numerals'>{total === null ? '' : formatters[m].format(total)}</td>
            })}
          </tr>}
        </tbody>
      </table>
    </div>
    {model.truncatedColumns && <p className='shrink-0 pt-1 type-caption text-muted-foreground'>
      Showing the first {MAX_PIVOT_COLUMNS} column groups. Add a filter to narrow them.
    </p>}
  </div>
}

type TablePaging = {
  /** Where the shown page starts in the server's order. */
  offset: number
  hasNext: boolean
  busy: boolean
  onPrevious: () => void
  onNext: () => void
}

type TableProps = {
  chart: ChartDefinition
  result: DatasetQueryResult
  /** Server pages; without it the whole result is paged in the browser. */
  paging: TablePaging | null
  sort: QuerySort | null
  onSort: (column: string) => void
  /** Measure totals over every matching row, when the rows arrive a page at a time. */
  totalsResult?: DatasetQueryResult
  /** Values this table's selection picked; other rows are muted. */
  selected?: ReadonlySet<string> | null
  /** Clicking a row's first value filters the dashboard by it. */
  onSelectRow?: (row: number, additive: boolean) => void
}

/** Change columns (difference from previous) read green up and red down, with their sign. */
const CHANGE_CALCULATIONS = new Set(['difference', 'percent_difference'])

function ResultTable({ chart, result, paging, sort, onSort, totalsResult, selected = null, onSelectRow }: TableProps) {
  const pageSize = chart.encoding.kind === 'table' ? chart.encoding.page_size ?? 100 : 100
  const [localPage, setLocalPage] = useState(0)
  const localPages = Math.max(1, Math.ceil(result.rows.length / pageSize))
  const page = Math.min(localPage, localPages - 1)
  const visible = paging ? result.rows : result.rows.slice(page * pageSize, (page + 1) * pageSize)
  const first = paging ? paging.offset : page * pageSize
  const measureIndex = (column: QueryColumn) => result.columns.filter(c => c.role === 'measure').indexOf(column)
  const formatters = result.columns.map(column => column.role === 'measure' ? measureFormatter(chart, measureIndex(column)) : null)
  const showTotal = chart.encoding.kind === 'table' && chart.encoding.grand_total
  const additive = (column: QueryColumn) => column.role === 'measure' && ['sum', 'count'].includes(column.aggregation ?? '')
  const totals = result.columns.map(column => {
    if (!additive(column)) return null
    if (totalsResult) {
      const index = totalsResult.columns.findIndex(item => item.key === column.key)
      return index < 0 ? null : cellNumber(totalsResult.rows[0]?.[index] ?? null)
    }
    return result.rows.reduce((sum, row) => sum + (cellNumber(row[result.columns.indexOf(column)]) ?? 0), 0)
  })
  const changes = result.columns.map(column => column.role === 'measure' && (chart.table_calculations ?? []).some(calculation =>
    CHANGE_CALCULATIONS.has(calculation.kind) && calculation.measure.field_id === column.field_id
    && calculation.measure.aggregation === column.aggregation)
    // A column whose rules colour its value up and down reads as a change too.
    || (column.role === 'measure' && (chart.style?.conditional_formats ?? []).some(rule => rule.field_id === column.field_id
      && rule.effect && rule.effect !== 'fill' && (rule.tone === 'positive' || rule.tone === 'negative'))))
  const text = (cell: Cell, index: number) => {
    const number = cellNumber(cell)
    if (number === null || !formatters[index]) return cellLabel(cell, result.columns[index])
    // Amounts read compact, as the dashboard table draws them (Rp 1.42B); the full value is in the cell's title.
    const shown = measureFormat(chart, measureIndex(result.columns[index]))?.kind === 'currency'
      ? formatMeasure(number, measureFormat(chart, measureIndex(result.columns[index])), true) : formatters[index]!.format(number)
    return changes[index] ? formatSigned(shown, number) : shown
  }
  const fullText = (cell: Cell, index: number) => {
    const number = cellNumber(cell)
    return number !== null && formatters[index] ? formatters[index]!.format(number) : undefined
  }
  const changeTone = (cell: Cell, index: number) => {
    const number = changes[index] ? cellNumber(cell) : null
    return number === null || number === 0 ? undefined : number > 0 ? 'text-success-strong' : 'text-status-danger'
  }
  const formats = chart.style?.conditional_formats
  const span = formats?.length ? ranges(result.rows.flatMap(row => row.map((cell, c) =>
    ({ field_id: result.columns[c].role === 'measure' ? result.columns[c].field_id ?? null : null, value: cellNumber(cell) })))) : undefined
  const shade = (cell: Cell, c: number) => {
    const column = result.columns[c]
    if (column.role !== 'measure' || !column.field_id) return undefined
    return cellStyle(formats, column.field_id, cellNumber(cell), span?.get(column.field_id))
  }
  const meaning = (cell: Cell, c: number) => {
    const column = result.columns[c]
    const formatter = formatters[c]
    if (column.role !== 'measure' || !column.field_id || !formatter) return undefined
    const rule = matchedRule(formats, column.field_id, cellNumber(cell))
    return rule && ruleMeaning(rule, formatter.format)
  }
  const hasPrevious = paging ? paging.offset > 0 : page > 0
  const hasNext = paging ? paging.hasNext : page < localPages - 1
  const range = `Rows ${(first + 1).toLocaleString()}–${(first + visible.length).toLocaleString()}`
  // The rows run into the card's lower padding, as the dashboard design places them.
  return <div className='-mb-2 flex min-h-0 flex-1 flex-col'>
    <div className='min-h-0 flex-1 overflow-auto pt-1.5'>
      <table className='w-full border-collapse type-body'>
        <thead className='sticky top-0 bg-card'>
          <tr>{result.columns.map(column => {
            const direction = sort?.column === column.key ? sort.direction : null
            const Arrow = direction === 'desc' ? ArrowDown : ArrowUp
            return <th key={column.key} scope='col'
              aria-sort={direction === 'asc' ? 'ascending' : direction === 'desc' ? 'descending' : undefined}
              className={cn('border-b px-2 pt-0 pb-[3px] text-left type-caption font-normal text-muted-foreground whitespace-nowrap first:ps-0 last:pe-0',
                column.role === 'measure' && 'text-right')}>
              <button type='button' onClick={() => onSort(column.key)}
                className='inline-flex items-center gap-1 rounded-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'>
                {columnLabel(column)}
                {direction && <Arrow className='size-3.5' aria-hidden />}
              </button>
            </th>
          })}</tr>
        </thead>
        <tbody>
          {visible.map((row, r) => {
            const pick = onSelectRow && result.columns[0]?.role === 'dimension'
              ? (index: number, additive: boolean) => onSelectRow((paging ? 0 : page * pageSize) + index, additive) : undefined
            const muted = selected !== null && !selected.has(cellLabel(row[0], result.columns[0]))
            return <tr key={r} data-muted={muted ? '' : undefined}
              onClick={pick ? event => pick(r, event.shiftKey || event.ctrlKey || event.metaKey) : undefined}
              onKeyDown={pick ? event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); pick(r, event.shiftKey) } } : undefined}
              tabIndex={pick ? 0 : undefined}
              className={cn('hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-ring [&:first-child>td]:pt-[7px]', pick && 'cursor-pointer', muted && 'text-disabled')}>
              {row.map((cell, c) => <td key={c} style={muted ? undefined : shade(cell, c)} className={cn('px-2 py-[1.5px] whitespace-nowrap first:ps-0 last:pe-0',
                result.columns[c].role === 'measure' && 'text-right viz-numerals', !muted && !shade(cell, c)?.color && changeTone(cell, c))}
                title={fullText(cell, c) !== text(cell, c) ? fullText(cell, c) : undefined}><Flagged meaning={meaning(cell, c)} quiet={Boolean(shade(cell, c)?.color)}>{text(cell, c)}</Flagged></td>)}
            </tr>
          })}
          {showTotal && <tr className='font-medium'>
            {result.columns.map((column, c) => <td key={column.key} className={cn('border-t px-2 py-1.5',
              column.role === 'measure' && 'text-right viz-numerals')}>
              {c === 0 ? 'Total' : totals[c] !== null ? formatters[c]?.format(totals[c]!) : ''}
            </td>)}
          </tr>}
        </tbody>
      </table>
    </div>
    {(hasPrevious || hasNext) && <div className='flex shrink-0 items-center justify-end gap-1 pt-1 type-caption text-muted-foreground'>
      <span className='viz-numerals'>{paging ? range : `${range} of ${result.rows.length.toLocaleString()}`}</span>
      <Button variant='ghost' size='icon' className='size-8' aria-label='Previous page' disabled={!hasPrevious || paging?.busy}
        onClick={() => paging ? paging.onPrevious() : setLocalPage(page - 1)}><ChevronLeft /></Button>
      <Button variant='ghost' size='icon' className='size-8' aria-label='Next page' disabled={!hasNext || paging?.busy}
        onClick={() => paging ? paging.onNext() : setLocalPage(page + 1)}><ChevronRight /></Button>
    </div>}
  </div>
}

/** A table over a large result reads one server page at a time, in the query's total order. */
function useTableView(chart: ChartDefinition, base: string) {
  const pageSize = chart.encoding.kind === 'table' ? chart.encoding.page_size ?? 100 : 100
  const rowLimit = Math.min(chart.row_limit ?? 1000, MAX_PAGE_OFFSET)
  // Table calculations need every row at once, so those tables keep browser paging.
  const paged = chart.visual === 'table' && !chart.table_calculations?.length
  const sortScope = `${chart.chart_id}:${JSON.stringify(chart.encoding)}:${JSON.stringify(chart.sort ?? [])}`
  const [position, setPosition] = useState({ base, index: 0 })
  const [sorting, setSorting] = useState<{ scope: string; sort: QuerySort } | null>(null)
  const viewerSort = sorting?.scope === sortScope ? sorting.sort : null
  // New filters, parameters or a new definition start again at the first page.
  const index = position.base === base ? position.index : 0
  const offset = paged ? index * pageSize : 0
  const page = useMemo<TablePage | null>(() => {
    if (chart.visual !== 'table') return null
    if (paged) return { offset, limit: Math.min(pageSize, rowLimit - offset), sort: viewerSort }
    return viewerSort ? { offset: 0, limit: rowLimit, sort: viewerSort } : null
  }, [chart.visual, paged, offset, pageSize, rowLimit, viewerSort])
  let chartSort: QuerySort | null = null
  try {
    chartSort = chartQueryShape(chart).sort?.[0] ?? null
  } catch {
    chartSort = null
  }
  return {
    paged, page, offset, rowLimit,
    sort: viewerSort ?? chartSort,
    goTo: (next: number) => setPosition({ base, index: Math.max(0, next) }),
    index,
    sortBy: (column: string) => {
      const current = viewerSort ?? chartSort
      const direction = current?.column === column && current.direction === 'asc' ? 'desc' : 'asc'
      setSorting({ scope: sortScope, sort: { column, direction } })
      setPosition({ base, index: 0 })
    },
  }
}

/** Renders one native chart from a governed query under the viewer's active role. */
export function NativeChart({ chart, draft, context, parameters, onSelectValue, onHoverValue, selectedLabel, className, draftRef, kpiLabel }: Props) {
  let shapeError: string | null = null
  try {
    chartQueryShape(chart)
  } catch (error) {
    shapeError = queryError(error)
  }
  const base = useMemo(() => JSON.stringify(chartRequest({ chart, draft, context, parameters })),
    [chart, draft, context, parameters])
  const table = useTableView(chart, base)
  const query = useChartData({ chart, draft, context, parameters, page: table.page, draftRef })
  const result = query.data
  const pageOffset = result?.offset ?? 0
  const pageEnd = pageOffset + (result?.rows.length ?? 0)
  const hasNextPage = Boolean(table.paged && result?.truncated && result.next_offset != null && pageEnd < table.rowLimit)
  const multiPage = table.paged && (pageOffset > 0 || Boolean(result?.truncated))
  const showTotal = chart.encoding.kind === 'table' && Boolean(chart.encoding.grand_total)
  const totals = useTableTotals({ chart, draft, context, parameters, enabled: showTotal && multiPage, draftRef })
  // A capped pie that combines the rest asks the engine for the whole, under the same filters.
  const combine = combinesOther(chart) && Boolean(result?.truncated)
  const whole = useTableTotals({ chart, draft, context, parameters, enabled: combine, draftRef })
  const remainder = combine && result ? remainderOf(result, whole.data) : null
  const slot = useContext(LegendSlot)
  const [legend, setLegend] = useState<LegendItem[]>([])
  const build = useCallback((tokens: VizTokens, width: number) => {
    const option = buildChartOption(chart, result!, tokens, selectedLabel ?? null, width || undefined, remainder) as Record<string, unknown>
    // A tooltip page replaces the chart's own tooltip (D18); the axis pointer still marks the category.
    if (onHoverValue) option.tooltip = { ...(option.tooltip as object | undefined), showContent: false }
    // On a card, a series legend moves to the title row; slices keep theirs under the pie.
    if (!slot || chart.encoding.kind === 'category') return option
    const items = legendItems(option)
    queueMicrotask(() => setLegend(current => JSON.stringify(current) === JSON.stringify(items) ? current : items))
    if (!items.length) return option
    // The legend's room under the plot is no longer needed.
    const grid = option.grid as { bottom?: number } | undefined
    return { ...option, legend: { show: false }, ...(grid ? { grid: { ...grid, bottom: Math.max(8, (grid.bottom ?? 8) - 28) } } : {}) }
  }, [chart, result, selectedLabel, remainder, slot, onHoverValue])
  // The value a mark stands for: what a click filters by and what a tooltip page shows (D18).
  const valueOf = useCallback((mark: MarkSelection): ValueSelection | null => {
    if (!result) return null
    const encoding = chart.encoding
    let columnIndex = 0
    if (mark.legend) {
      // Split series are named by the colour field; slices by the category field.
      if (encoding.kind === 'cartesian' && hasSplit(encoding)) columnIndex = encoding.dimensions.length
      else if (encoding.kind !== 'category') return null
    }
    const column = result.columns[columnIndex]
    if (!column?.field_id || column.role !== 'dimension') return null
    let row: DatasetQueryResult['rows'][number] | undefined
    if (mark.legend) row = result.rows.find(item => cellLabel(item[columnIndex], column) === mark.name)
    else if (encoding.kind === 'category' || encoding.kind === 'heatmap' || encoding.kind === 'table') row = result.rows[mark.dataIndex]
    else if (encoding.kind === 'cartesian') {
      row = result.rows.find(item => encoding.dimensions.map((_, i) => cellLabel(item[i], result.columns[i])).join(' · ') === mark.name)
    }
    if (!row) return null
    const cell = row[columnIndex]
    const anchor = mark.x !== undefined && mark.y !== undefined ? { x: mark.x, y: mark.y } : undefined
    const how = { ...(mark.additive ? { additive: true } : {}), ...(mark.legend ? { fromLegend: true } : {}) }
    if (column.date_grain && cell && (cell.type === 'date' || cell.type === 'timestamp')) {
      const from = cell.value.slice(0, 10)
      return { field_id: column.field_id, value: cell, label: cellLabel(cell, column),
        period: { from, to: periodEnd(from, column.date_grain) }, anchor, ...how }
    }
    return { field_id: column.field_id, value: cell, label: cellLabel(cell, column), anchor, ...how }
  }, [chart, result])
  const select = useCallback((mark: MarkSelection) => {
    const value = onSelectValue ? valueOf(mark) : null
    if (value) onSelectValue?.(value)
  }, [valueOf, onSelectValue])
  const hover = useCallback((mark: MarkSelection | null) => onHoverValue?.(mark ? valueOf(mark) : null), [valueOf, onHoverValue])
  // A map point cross-filters by its group; coordinates alone are not a useful filter.
  const selectGroup = useCallback((row: number) => {
    const column = result?.columns[2]
    const cell = result?.rows[row]?.[2]
    if (!onSelectValue || chart.encoding.kind !== 'map' || !chart.encoding.group || !column?.field_id || cell === undefined) return
    onSelectValue({ field_id: column.field_id, value: cell, label: cellLabel(cell, column) })
  }, [chart, result, onSelectValue])

  const label = `${chart.title}: ${chart.visual} chart`
  if (shapeError) return <State tone='muted' text={shapeError} />
  if (query.isPending) return <div aria-busy='true' className='flex flex-1 flex-col gap-2 p-1' role='status' aria-label={`Loading ${chart.title}`}>
    <div className='h-4 w-1/3 motion-safe:animate-pulse rounded bg-muted' /><div className='min-h-0 flex-1 motion-safe:animate-pulse rounded bg-muted/60' />
  </div>
  if (query.isError) return <State tone='error' text={queryError(query.error, draftRef ? 'draft' : 'dataset')} retry={() => void query.refetch()} />
  if (!result) return null
  const empty = !result.rows.length
  // Clicking filters other charts by a category; a chart of totals alone has none to give.
  const unfilterable = onSelectValue && !result.columns.some(column => column.role === 'dimension' && column.field_id)
    ? NO_CATEGORY : undefined
  // Downloads wait while this is set, so an image never shows an older result.
  const updating = query.isFetching || whole.isFetching
  return <div className={cn('relative flex min-h-0 min-w-0 flex-1 flex-col', className)} title={unfilterable}
    data-updating={updating ? '' : undefined}>
    {query.isFetching && <span role='status' className='sr-only'>Updating {chart.title}</span>}
    <div className={cn('flex min-h-0 min-w-0 flex-1 flex-col motion-safe:transition-opacity', query.isFetching && 'opacity-60')}>
      {empty && chart.visual !== 'kpi' ? <State tone='muted' text='No rows match the current filters.' />
        : chart.visual === 'kpi' ? <Kpi chart={chart} result={result} label={kpiLabel} draft={draft} context={context} parameters={parameters} draftRef={draftRef} />
          : chart.visual === 'pivot' ? <PivotTable chart={chart} result={result} />
          : chart.visual === 'table' ? <ResultTable chart={chart} result={result} sort={table.sort} onSort={table.sortBy}
            selected={selectedSet(selectedLabel)}
            onSelectRow={onSelectValue ? (row, additive) => select({ seriesIndex: 0, dataIndex: row, name: '', ...(additive ? { additive } : {}) }) : undefined}
            totalsResult={multiPage ? totals.data : undefined}
            paging={table.paged ? { offset: pageOffset, hasNext: hasNextPage, busy: query.isPlaceholderData,
              onPrevious: () => table.goTo(table.index - 1), onNext: () => table.goTo(table.index + 1) } : null} />
          : chart.visual === 'bar_list' ? <BarList chart={chart} result={result}
            selected={selectedSet(selectedLabel)}
            onSelect={onSelectValue ? (row, additive) => select({ seriesIndex: 0, dataIndex: row, name: '', ...(additive ? { additive } : {}) }) : undefined} />
          : chart.visual === 'map' ? <NativeMap chart={chart} result={result} label={label} selectedLabel={selectedLabel} onSelectGroup={onSelectValue ? selectGroup : undefined} />
            : <>
              <EChartHost build={build} label={label} onSelect={onSelectValue ? select : undefined} onHover={onHoverValue ? hover : undefined} />
              {slot && legend.length > 0 && createPortal(<HeaderLegend items={legend}
                onPick={onSelectValue ? name => select({ seriesIndex: -1, dataIndex: -1, name, legend: true }) : undefined} />, slot)}
              <DataAlternative title={chart.title} result={result} />
            </>}
    </div>
    {result.truncated && !hasNextPage && (chart.encoding.kind === 'category'
      ? <p className='shrink-0 pt-1 type-caption text-muted-foreground'>
        {remainder !== null ? `Showing the top ${result.rows.length} and the rest as Other.` : `Showing the top ${result.rows.length} only.`}
      </p>
      : <p className='shrink-0 pt-1 type-caption text-warning-strong'>
        Showing the first {(table.paged ? pageEnd : result.rows.length).toLocaleString()} rows. Add a filter to see everything.
      </p>)}
  </div>
}

/** A card's legend in its title row: 8 px square swatches and Caption labels, 12 apart. */
function HeaderLegend({ items, onPick }: { items: LegendItem[]; onPick?: (name: string) => void }) {
  return <ul className='flex min-w-0 items-center justify-end gap-3 overflow-hidden' aria-label='Legend'>
    {items.map(item => {
      const body = <><span aria-hidden className='size-2 shrink-0 rounded-[2px]' style={{ background: item.color }} />
        <span className='truncate'>{item.name}</span></>
      return <li key={item.name} className='flex min-w-0 items-center type-caption text-ink-secondary'>
        {onPick
          ? <button type='button' onClick={event => { event.stopPropagation(); onPick(item.name) }}
            className='flex min-w-0 items-center gap-[5px] rounded-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'>{body}</button>
          : <span className='flex min-w-0 items-center gap-[5px]'>{body}</span>}
      </li>
    })}
  </ul>
}

function selectedSet(selected: string | readonly string[] | null | undefined): ReadonlySet<string> | null {
  if (selected === null || selected === undefined || !selected.length) return null
  return new Set(typeof selected === 'string' ? [selected] : selected)
}

const ALTERNATIVE_ROWS = 50

const NO_CATEGORY = 'This chart shows totals only, so clicking it cannot filter other charts.'

/** The drawn chart's rows as a table for screen readers; colour never carries meaning alone. */
function DataAlternative({ title, result }: { title: string; result: DatasetQueryResult }) {
  const rows = result.rows.slice(0, ALTERNATIVE_ROWS)
  return <table className='sr-only'>
    <caption>{`Data for ${title}${result.rows.length > rows.length ? `, first ${rows.length} of ${result.rows.length} rows` : ''}`}</caption>
    <thead><tr>{result.columns.map(column => <th key={column.key} scope='col'>{columnLabel(column)}</th>)}</tr></thead>
    <tbody>{rows.map((row, r) => <tr key={r}>{row.map((cell, c) => <td key={c}>{cellLabel(cell, result.columns[c])}</td>)}</tr>)}</tbody>
  </table>
}

function State({ text, tone, retry }: { text: string; tone: 'muted' | 'error'; retry?: () => void }) {
  return <div role={tone === 'error' ? 'alert' : undefined}
    className='flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-3 text-center type-body text-muted-foreground'>
    <p>{text}</p>
    {retry && <Button variant='outline' size='sm' onClick={retry}>Retry</Button>}
  </div>
}
