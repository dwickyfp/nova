import { useId, useMemo, useState } from 'react'
import {
  AreaChart, Calendar, ChartBar, ChartColumn, ChartLine, ChartSpline, ChevronDown, ChevronUp, Filter, GripVertical, Gauge, Grid3x3, Hash, Layers, LayoutTemplate,
  Map as MapIcon, Percent, PieChart, Plus, ScatterChart, Search, Sigma, SquareFunction, Table2, TableProperties, Tag, Waypoints, X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import type { CalculatedField, ChartDefinition, ConditionalFormat, DatasetField, DatasetReferenceSummary } from '../contracts'
import { Segmented } from '../lake-kit'
import { useDatasetDefinition } from './chart-data'
import {
  AGGREGATION_LABELS, canCalculate, canCombineOther, defaultAggregation, fromChart, initialState, isNumeric, isTemporal, kindOf, missing,
  switchVisual, toChart, VISUALS, type BuilderDimension, type BuilderMeasure, type BuilderState, type Visual,
} from './builder-model'
import { CALCULATION_LABELS, type CalculationKind } from './calculations'
import { isAggregateFormula } from './calculation-scope'
import { humanize, type DateGrain, type SupportedAggregation } from './chart-query'
import { NativeChart } from './native-chart'

// LakeSpace D4 "Build a visual": a Build pane (Build and Format) and, when there is room, a Data pane of the dataset's fields.
const VISUAL_ICONS: Record<string, typeof Hash> = {
  kpi: Hash, bar: ChartBar, line: ChartLine, area: AreaChart, combo: ChartSpline, pie: PieChart, funnel: Filter,
  table: Table2, pivot: TableProperties, scatter: ScatterChart, heatmap: Grid3x3, treemap: LayoutTemplate, sankey: Waypoints,
  histogram: ChartColumn, gauge: Gauge, map: MapIcon,
}
const GRAINS: DateGrain[] = ['day', 'week', 'month', 'quarter', 'year']
const NONE = '__none__'
const CALC = 'calc:'
const aggregateFormulas = new Map<string, boolean>()

/** A dashboard calculated field shown beside the dataset's own fields; queries name it `calc:<name>`. */
function calculatedFields(calculations: CalculatedField[], datasetId: string): DatasetField[] {
  return calculations.filter(item => item.dataset_id === datasetId).map(item => {
    aggregateFormulas.set(`${CALC}${item.name}`, isAggregateFormula(item.formula))
    return { field_id: `${CALC}${item.name}`, name: item.name, source_column: item.name, logical_type: 'decimal',
      physical_type: 'calculated', semantic_role: 'measure', nullable: true }
  })
}
/** "Net revenue by city": the measures by the first grouping field, for a chart not named yet. */
function suggestedTitle(state: BuilderState, fields: DatasetField[]): string {
  const name = (id: string) => fields.find(field => field.field_id === id)?.name ?? ''
  const measures = state.measures.map(item => name(item.field_id)).filter(Boolean)
  const by = state.dimensions[0] ? name(state.dimensions[0].field_id) : ''
  const what = measures.length > 2 ? `${measures.slice(0, 2).join(', ')} and more` : measures.join(' and ')
  return ([what, by && `by ${by.toLowerCase()}`].filter(Boolean).join(' ') || (VISUALS.find(item => item.value === state.visual)?.label ?? 'Chart')).slice(0, 256)
}
const isCalc = (field?: DatasetField) => Boolean(field?.field_id.startsWith(CALC))
const measureAggregation = (field?: DatasetField): BuilderMeasure['aggregation'] =>
  field && isCalc(field) && aggregateFormulas.get(field.field_id) ? 'agg' : defaultAggregation(field)
/** SPEC field well: 28 high, radius 7, strong border, a 13 px icon, Body name and a Caption detail. */
const WELL = 'flex h-7 min-w-0 items-center rounded-(--radius-nav) border border-input bg-surface focus-within:border-lake'
/** A select that sits inside a well and draws no box of its own. */
const BARE = 'h-full min-w-0 rounded-none border-0 bg-transparent shadow-none focus-visible:ring-0'

function FieldIcon({ field }: { field?: DatasetField }) {
  if (!field) return null
  if (isCalc(field)) return <SquareFunction className='size-[13px] shrink-0 text-lake' aria-hidden />
  const Icon = isNumeric(field) ? Sigma : isTemporal(field) ? Calendar : Tag
  return <Icon className={cn('size-[13px] shrink-0', isNumeric(field) ? 'text-lake' : 'text-muted-foreground')} aria-hidden />
}

/** A caption label over its controls, gap 5. */
function Well({ label, htmlFor, children }: { label: string; htmlFor?: string; children: React.ReactNode }) {
  return <div className='flex min-w-0 flex-col gap-[5px]'>
    <Label htmlFor={htmlFor} className='type-caption text-muted-foreground'>{label}</Label>
    {children}
  </div>
}

/** The dashed "Add fields" slot at the end of a well. */
function AddSlot({ children, onClick }: { children: React.ReactNode; onClick: () => void }) {
  return <button type='button' onClick={onClick}
    className='inline-flex h-7 w-full items-center justify-center gap-1 rounded-(--radius-nav) border border-dashed border-input type-caption text-muted-foreground outline-none hover:bg-subtle hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring'>
    <Plus aria-hidden className='size-3' />{children}
  </button>
}

function RemoveButton({ label, onClick }: { label: string; onClick: () => void }) {
  return <button type='button' aria-label={`Remove ${label}`} onClick={onClick}
    className='me-1 inline-flex size-5 shrink-0 items-center justify-center rounded-xs text-muted-foreground outline-none hover:bg-subtle hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring'>
    <X aria-hidden className='size-3' />
  </button>
}

function FieldOptions({ fields, allowNone }: { fields: DatasetField[]; allowNone?: string }) {
  return <SelectContent>
    {allowNone && <SelectItem value={NONE}>{allowNone}</SelectItem>}
    {fields.map(field => <SelectItem key={field.field_id} value={field.field_id}>
      <span className='flex min-w-0 items-center gap-2'><FieldIcon field={field} /><span className='truncate'>{field.name}</span></span>
    </SelectItem>)}
  </SelectContent>
}

/** One field in a well: the field, and a detail select on the right (grain or aggregation). */
function FieldSelect({ label, fields, value, onChange, allowNone, filter }: {
  label: string; fields: DatasetField[]; value: string; onChange: (value: string) => void
  allowNone?: string; filter?: (field: DatasetField) => boolean
}) {
  const id = useId()
  const options = filter ? fields.filter(filter) : fields
  return <Well label={label} htmlFor={id}>
    <Select value={value || (allowNone ? NONE : '')} onValueChange={next => onChange(next === NONE ? '' : next)}>
      <SelectTrigger id={id} className='w-full min-w-0'><SelectValue placeholder='Choose a field' /></SelectTrigger>
      <FieldOptions fields={options} allowNone={allowNone} />
    </Select>
  </Well>
}

function DimensionRow({ label, fields, value, onChange, onRemove }: {
  label: string; fields: DatasetField[]; value: BuilderDimension; onChange: (value: BuilderDimension) => void; onRemove?: () => void
}) {
  const id = useId()
  const field = fields.find(item => item.field_id === value.field_id)
  return <Well label={label} htmlFor={id}>
    <div className={WELL}>
      <Select value={value.field_id} onValueChange={field_id => onChange({ field_id, date_grain: isTemporal(fields.find(f => f.field_id === field_id)) ? 'month' : null })}>
        <SelectTrigger id={id} className={cn(BARE, 'flex-1 ps-2 pe-1.5 [&_svg]:size-[11px]', isTemporal(field) && '[&>svg:last-child]:hidden')}><SelectValue placeholder='Choose a field' /></SelectTrigger>
        <FieldOptions fields={fields} />
      </Select>
      {isTemporal(field) && <Select value={value.date_grain ?? NONE} onValueChange={grain => onChange({ ...value, date_grain: grain === NONE ? null : grain as DateGrain })}>
        <SelectTrigger aria-label={`${label} date grain`} className={cn(BARE, 'shrink-0 gap-1 ps-1 pe-1.5 type-caption text-muted-foreground [&_svg]:size-[11px]')}><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value={NONE}>Exact</SelectItem>
          {GRAINS.map(grain => <SelectItem key={grain} value={grain}>{grain[0].toUpperCase() + grain.slice(1)}</SelectItem>)}
        </SelectContent>
      </Select>}
      {onRemove && <RemoveButton label={label} onClick={onRemove} />}
    </div>
  </Well>
}

function MeasureRow({ label, fields, value, onChange, onRemove, combo, calculable }: {
  label: string; fields: DatasetField[]; value: BuilderMeasure; onChange: (value: BuilderMeasure) => void
  onRemove?: () => void; combo?: boolean; calculable?: boolean
}) {
  const id = useId()
  const field = fields.find(item => item.field_id === value.field_id)
  const aggregations = (Object.keys(AGGREGATION_LABELS) as SupportedAggregation[]).filter(item =>
    isNumeric(field) || !['sum', 'avg'].includes(item))
  return <div className='flex min-w-0 flex-col gap-[5px]'>
    <Well label={label} htmlFor={id}>
      <div className={WELL}>
        <Select value={value.field_id} onValueChange={field_id => onChange({ ...value, field_id, aggregation: measureAggregation(fields.find(f => f.field_id === field_id)) })}>
          <SelectTrigger id={id} className={cn(BARE, 'flex-1 ps-2 pe-1.5 [&>svg:last-child]:hidden')}><SelectValue placeholder='Choose a field' /></SelectTrigger>
          <FieldOptions fields={fields} />
        </Select>
        {value.aggregation === 'agg' ? <span className='shrink-0 ps-1 pe-2 type-caption text-muted-foreground'>Calculated</span>
          : <Select value={value.aggregation} onValueChange={aggregation => onChange({ ...value, aggregation: aggregation as SupportedAggregation })}>
            <SelectTrigger aria-label={`${label} aggregation`} className={cn(BARE, 'shrink-0 gap-1 ps-1 pe-1.5 type-caption text-muted-foreground [&_svg]:size-[11px]')}><SelectValue /></SelectTrigger>
            <SelectContent>{aggregations.map(item => <SelectItem key={item} value={item}>{AGGREGATION_LABELS[item]}</SelectItem>)}</SelectContent>
          </Select>}
        {onRemove && <RemoveButton label={label} onClick={onRemove} />}
      </div>
    </Well>
    {combo && <div className='flex gap-1.5'>
      <Select value={value.series} onValueChange={series => onChange({ ...value, series: series as BuilderMeasure['series'] })}>
        <SelectTrigger size='sm' aria-label={`${label} mark`} className='flex-1 rounded-(--radius-nav) type-caption'><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value='bar'>Bars</SelectItem><SelectItem value='line'>Line</SelectItem><SelectItem value='area'>Area</SelectItem></SelectContent>
      </Select>
      <Select value={value.axis} onValueChange={axis => onChange({ ...value, axis: axis as BuilderMeasure['axis'] })}>
        <SelectTrigger size='sm' aria-label={`${label} axis`} className='flex-1 rounded-(--radius-nav) type-caption'><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value='left'>Left axis</SelectItem><SelectItem value='right'>Right axis</SelectItem></SelectContent>
      </Select>
    </div>}
    {calculable && <div className='flex min-h-[26px] items-center gap-1.5'>
      <Percent aria-hidden className='size-[13px] shrink-0 text-muted-foreground' />
      <span className='min-w-0 flex-1 truncate type-caption text-ink-secondary'>Table calculation</span>
      {value.showAs === 'moving_average' && <Input type='number' min={2} max={1000} value={value.window ?? 3} aria-label={`${label} moving average rows`}
        className='h-[22px] w-14 px-1.5 type-caption'
        onChange={event => onChange({ ...value, window: Math.max(2, Math.min(1000, Number(event.target.value) || 3)) })} />}
      <Select value={value.showAs ?? NONE} onValueChange={kind => onChange({ ...value, showAs: kind === NONE ? null : kind as CalculationKind })}>
        <SelectTrigger size='sm' aria-label={`${label} shown as`} className='max-w-36 rounded-sm ps-2 pe-1.5 type-caption [&_svg]:size-[11px]'><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value={NONE}>None</SelectItem>
          {(Object.keys(CALCULATION_LABELS) as CalculationKind[]).map(kind => <SelectItem key={kind} value={kind}>{CALCULATION_LABELS[kind]}</SelectItem>)}
        </SelectContent>
      </Select>
    </div>}
  </div>
}

const TONE_LABELS: Record<NonNullable<ConditionalFormat['tone']>, string> = {
  accent: 'Blue', positive: 'Green', negative: 'Red', warning: 'Amber',
}
const OPERATOR_LABELS: Record<NonNullable<ConditionalFormat['operator']>, string> = {
  gt: 'Above', gte: 'At least', lt: 'Below', lte: 'At most', eq: 'Equal to', between: 'Between',
}
const EFFECT_LABELS: Record<NonNullable<ConditionalFormat['effect']>, string> = {
  fill: 'Shade the cell', value: 'Colour the value', border_and_value: 'Border and value',
}
const SYMBOLS: Record<NonNullable<ConditionalFormat['operator']>, string> = { gt: '>', gte: '≥', lt: '<', lte: '≤', eq: '=', between: 'between' }

function DecimalInput({ label, value, onChange }: { label: string; value?: string; onChange: (value: string) => void }) {
  return <Input aria-label={label} inputMode='decimal' className='h-[22px] w-16 px-1.5 type-mono' value={value ?? ''}
    onChange={event => {
      const text = event.target.value.replace(/[^0-9.-]/g, '')
      if (/^-?\d*\.?\d*$/.test(text)) onChange(text === '' || text === '-' ? '0' : text)
    }} />
}

/** Shading rules for table and pivot values (D14): a colour scale, or a highlight when a value passes a limit. */
function FormatRules({ state, fields, onChange, rulesOnly }: { state: BuilderState; fields: DatasetField[]; onChange: (formats: ConditionalFormat[]) => void; rulesOnly?: boolean }) {
  const measures = state.measures.filter((item, index, all) => all.findIndex(other => other.field_id === item.field_id) === index)
  const name = (fieldId: string) => fields.find(field => field.field_id === fieldId)?.name ?? fieldId
  const update = (index: number, change: Partial<ConditionalFormat>) =>
    onChange(state.formats.map((item, i) => i === index ? { ...item, ...change } as ConditionalFormat : item))
  if (!measures.length) return <p className='type-caption text-muted-foreground'>Add a value first; formatting shades values.</p>
  // D14: a KPI card takes rules only, run top to bottom, and the first match wins.
  if (rulesOnly) return <KpiRules state={state} measures={measures} name={name} update={update} onChange={onChange} />
  return <div className='flex flex-col gap-2'>
    {state.formats.length > 0 && <p className='type-caption text-muted-foreground'>Each rule shades one value. A later rule wins where two apply.</p>}
    {state.formats.map((format, index) => <div key={index} className='flex flex-col gap-1.5 rounded-md border border-border bg-surface p-2'>
      <div className='flex items-center gap-1.5'>
        <span aria-hidden className='size-2.5 shrink-0 rounded-[3px]' style={{ backgroundColor: `var(--${TONE_TOKENS[format.tone ?? 'accent']})` }} />
        <Select value={format.field_id} onValueChange={field_id => update(index, { field_id })}>
          <SelectTrigger size='sm' aria-label='Value to shade' className='min-w-0 flex-1 rounded-sm type-mono'><SelectValue /></SelectTrigger>
          <SelectContent>{measures.map(item => <SelectItem key={item.field_id} value={item.field_id}>{humanize(name(item.field_id))}</SelectItem>)}</SelectContent>
        </Select>
        <Button variant='ghost' size='icon-sm' className='shrink-0' aria-label='Remove formatting'
          onClick={() => onChange(state.formats.filter((_, i) => i !== index))}><X /></Button>
      </div>
      <div className='flex flex-wrap items-center gap-1.5'>
        <Select value={format.kind} onValueChange={kind => update(index, kind === 'scale'
          ? { kind: 'scale', operator: null, value: null }
          : { kind: 'rule', operator: 'gt', value: { type: 'decimal', value: '0' } })}>
          <SelectTrigger size='sm' aria-label='Formatting kind' className='w-[7.5rem] rounded-sm type-caption'><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value='scale'>Colour scale</SelectItem><SelectItem value='rule'>Highlight when</SelectItem></SelectContent>
        </Select>
        {format.kind === 'rule' && <>
          <Select value={format.operator ?? 'gt'} onValueChange={operator => update(index, betweenChange(format, operator as NonNullable<ConditionalFormat['operator']>))}>
            <SelectTrigger size='sm' aria-label='Comparison' className='w-[5.5rem] rounded-sm type-caption'><SelectValue /></SelectTrigger>
            <SelectContent>{Object.entries(OPERATOR_LABELS).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
          </Select>
          <DecimalInput label='Limit' value={format.value?.value} onChange={value => update(index, { value: { type: 'decimal', value } })} />
          {format.operator === 'between' && <DecimalInput label='Upper limit' value={format.maximum?.value}
            onChange={value => update(index, { maximum: { type: 'decimal', value } })} />}
        </>}
        <Select value={format.tone ?? 'accent'} onValueChange={tone => update(index, { tone: tone as ConditionalFormat['tone'] })}>
          <SelectTrigger size='sm' aria-label='Colour' className='w-[4.75rem] rounded-sm type-caption'><SelectValue /></SelectTrigger>
          <SelectContent>{Object.entries(TONE_LABELS).map(([value, label]) => <SelectItem key={value} value={value}>
            <span aria-hidden className='size-2.5 rounded-[3px]' style={{ backgroundColor: `var(--${TONE_TOKENS[value as keyof typeof TONE_TOKENS]})` }} />{label}
          </SelectItem>)}</SelectContent>
        </Select>
      </div>
    </div>)}
    {state.formats.length < 16 && <Button variant='ghost' size='sm' className='self-start'
      onClick={() => onChange([...state.formats, { field_id: measures[0].field_id, kind: 'scale', tone: 'accent' }])}>
      <Plus />Add formatting
    </Button>}
  </div>
}

/** Switching to Between needs an upper limit; leaving it drops the upper limit. */
function betweenChange(format: ConditionalFormat, operator: NonNullable<ConditionalFormat['operator']>): Partial<ConditionalFormat> {
  return operator === 'between' ? { operator, maximum: format.maximum ?? format.value ?? { type: 'decimal', value: '0' } } : { operator, maximum: null }
}

/** D14 conditional formatting for a KPI card: rules on one value, run top to bottom; the first match wins. */
function KpiRules({ state, measures, name, update, onChange }: {
  state: BuilderState; measures: BuilderMeasure[]; name: (fieldId: string) => string
  update: (index: number, change: Partial<ConditionalFormat>) => void; onChange: (formats: ConditionalFormat[]) => void
}) {
  const based = state.formats[0]?.field_id ?? measures[0].field_id
  const basedId = useId()
  const move = (index: number, by: number) => {
    const next = [...state.formats]
    const [item] = next.splice(index, 1)
    next.splice(index + by, 0, item)
    onChange(next)
  }
  return <div className='flex flex-col gap-2.5'>
    <div className='grid grid-cols-2 gap-2'>
      <div className='flex min-w-0 flex-col gap-1'>
        <Label htmlFor={basedId} className='type-caption text-muted-foreground'>Based on</Label>
        <Select value={based} onValueChange={field_id => onChange(state.formats.map(item => ({ ...item, field_id })))}>
          <SelectTrigger id={basedId} size='sm' className='w-full rounded-(--radius-nav) type-mono'><SelectValue /></SelectTrigger>
          <SelectContent>{measures.map(item => <SelectItem key={item.field_id} value={item.field_id}>{name(item.field_id)}</SelectItem>)}</SelectContent>
        </Select>
      </div>
      <div className='flex min-w-0 flex-col gap-1'>
        <span className='type-caption text-muted-foreground'>Format by</span>
        <span className='flex h-[26px] items-center rounded-(--radius-nav) border border-input px-2 type-body text-foreground'>Rules</span>
      </div>
    </div>
    <p className='type-caption text-muted-foreground'>Rules run top to bottom. The first match wins.</p>
    {state.formats.map((format, index) => <div key={index} role='group' aria-label={`Rule ${index + 1}`}
      className='flex flex-col gap-1.5 rounded-lg border border-border bg-surface p-2'>
      <div className='flex items-center gap-1.5'>
        <GripVertical aria-hidden className='size-3.5 shrink-0 text-muted-foreground' />
        <span className='min-w-0 flex-1 truncate type-mono text-foreground'>
          {name(format.field_id)} {SYMBOLS[format.operator ?? 'gt']} {format.value?.value ?? '0'}{format.operator === 'between' ? ` and ${format.maximum?.value ?? '0'}` : ''}
        </span>
        <Button variant='ghost' size='icon-sm' aria-label='Move rule up' disabled={index === 0} onClick={() => move(index, -1)}><ChevronUp /></Button>
        <Button variant='ghost' size='icon-sm' aria-label='Remove rule' onClick={() => onChange(state.formats.filter((_, i) => i !== index))}><X /></Button>
      </div>
      <div className='flex flex-wrap items-center gap-1.5'>
        <Select value={format.operator ?? 'gt'} onValueChange={operator => update(index, betweenChange(format, operator as NonNullable<ConditionalFormat['operator']>))}>
          <SelectTrigger size='sm' aria-label='Comparison' className='w-[5.5rem] rounded-sm type-caption'><SelectValue /></SelectTrigger>
          <SelectContent>{Object.entries(OPERATOR_LABELS).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
        </Select>
        <DecimalInput label='Limit' value={format.value?.value} onChange={value => update(index, { value: { type: 'decimal', value } })} />
        {format.operator === 'between' && <DecimalInput label='Upper limit' value={format.maximum?.value}
          onChange={value => update(index, { maximum: { type: 'decimal', value } })} />}
      </div>
      <div className='flex items-center gap-1.5'>
        <Select value={format.tone ?? 'negative'} onValueChange={tone => update(index, { tone: tone as ConditionalFormat['tone'] })}>
          <SelectTrigger size='sm' aria-label='Colour' className='w-[4.75rem] rounded-sm type-caption'><SelectValue /></SelectTrigger>
          <SelectContent>{Object.entries(TONE_LABELS).map(([value, label]) => <SelectItem key={value} value={value}>
            <span aria-hidden className='size-2.5 rounded-[3px]' style={{ backgroundColor: `var(--${TONE_TOKENS[value as keyof typeof TONE_TOKENS]})` }} />{label}
          </SelectItem>)}</SelectContent>
        </Select>
        <Select value={format.effect ?? 'fill'} onValueChange={effect => update(index, { effect: effect as ConditionalFormat['effect'] })}>
          <SelectTrigger size='sm' aria-label='Effect' className='min-w-0 flex-1 rounded-sm type-caption'><SelectValue /></SelectTrigger>
          <SelectContent>{Object.entries(EFFECT_LABELS).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
        </Select>
      </div>
    </div>)}
    {state.formats.length < 16 && <Button variant='ghost' size='sm' className='self-start'
      onClick={() => onChange([...state.formats, { field_id: based, kind: 'rule', operator: 'gt', value: { type: 'decimal', value: '0' }, tone: 'negative', effect: 'border_and_value' }])}>
      <Plus />Add rule
    </Button>}
  </div>
}

const TONE_TOKENS: Record<NonNullable<ConditionalFormat['tone']>, string> = {
  accent: 'chart-1', positive: 'success', negative: 'destructive', warning: 'warning',
}

/** A pane group (D14): a chevron and a Body/Medium title over its rows, divided by a subtle line. */
function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return <section className='flex flex-col gap-2.5 border-b border-divider px-3.5 pt-2.5 pb-3.5'>
    <h4 className='flex items-center gap-1.5 type-body-medium text-foreground'>
      <ChevronDown aria-hidden className='size-3 text-muted-foreground' />{title}
    </h4>
    {children}
  </section>
}

/** A label with a switch on the right (SPEC toggle row). */
function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (value: boolean) => void }) {
  const id = useId()
  return <div className='flex min-h-[22px] items-center gap-2'>
    <Label htmlFor={id} className='min-w-0 flex-1 type-body text-foreground'>{label}</Label>
    <Switch id={id} checked={checked} onCheckedChange={onChange} />
  </div>
}

type InspectorProps = {
  datasets: DatasetReferenceSummary[]
  chart: ChartDefinition | null
  initialVisual?: Visual
  saving: boolean
  error?: string
  onSave: (chart: ChartDefinition) => void
  onClose: () => void
  /**
   * Edit a chart that is not saved yet (a Studio answer's draft): its fields
   * come from the caller and its preview reads through the draft's governed
   * query. The dataset cannot be changed.
   */
  draft?: { fields: DatasetField[]; draftRef: string; saveLabel: string }
  /** Show the Data pane of the dataset's fields beside the Build pane (D4); the caller gives it 222 px. */
  fieldsPane?: boolean
  /**
   * The dashboard's calculated fields (D5). They are listed in the Data pane
   * and used as `calc:<name>`; `onNew` opens the formula editor for a dataset.
   */
  calculated?: { fields: CalculatedField[]; onNew: (dataset: { id: string; revision: number }) => void }
}

/** Configure and style one native chart; the preview runs the same governed query as the canvas. */
export function ChartInspector(props: InspectorProps) {
  const initialDataset = props.chart
    ? { id: props.chart.dataset_id, revision: props.chart.dataset_revision }
    : props.datasets.find(item => item.title !== null)
      ? { id: props.datasets.find(item => item.title !== null)!.dataset_id, revision: props.datasets.find(item => item.title !== null)!.revision }
      : null
  const [dataset, setDataset] = useState(initialDataset)
  const definition = useDatasetDefinition(props.draft ? undefined : dataset?.id, dataset?.revision)
  if (props.draft && dataset) return <Builder key={`${dataset.id}:${dataset.revision}`} {...props} title='Edit chart'
    fields={props.draft.fields} dataset={dataset} onDataset={setDataset} />
  const title = props.chart ? 'Edit chart' : 'New chart'
  const note = !dataset ? <p className='p-3.5 type-body text-muted-foreground'>Add a dataset in the Data tab before building a chart.</p>
    : definition.isPending ? <p role='status' className='p-3.5 type-body text-muted-foreground'>Loading dataset fields…</p>
      : definition.isError ? <p role='alert' className='p-3.5 type-body text-muted-foreground'>This dataset is unavailable with your current role.</p>
        : null
  const own = definition.data?.fields as DatasetField[] | undefined
  if (note || !dataset || !definition.data || !own) return <aside aria-label='Chart inspector' className='flex h-full min-h-0 w-full min-w-0 flex-col bg-surface'>
    <PaneHead title={dataset ? title : 'Chart'} onClose={props.onClose} />
    {note}
  </aside>
  return <Builder key={`${dataset.id}:${dataset.revision}`} {...props} title={title}
    fields={[...own, ...calculatedFields(props.calculated?.fields ?? [], dataset.id)]}
    dataset={dataset} onDataset={setDataset} />
}

type Tab = 'build' | 'format'

/** The pane's top row, 40 high: the Build and Format segments, the pane's name and Close. */
function PaneHead({ title, onClose, tab, onTab, draft }: { title: string; onClose: () => void; tab?: Tab; onTab?: (tab: Tab) => void; draft?: boolean }) {
  return <div className='flex h-10 shrink-0 items-center gap-1.5 ps-2.5 pe-1.5'>
    {tab && onTab && <Segmented role='tablist' label='Chart settings' value={tab} onChange={onTab}
      items={[{ value: 'build', label: 'Build' }, { value: 'format', label: 'Format' }]} />}
    {/* A draft is edited inside a panel that has its own title and close button. */}
    {draft ? <h3 className='sr-only'>{title}</h3> : <>
      <h3 className={cn('min-w-0 flex-1 truncate type-caption text-muted-foreground', tab ? 'text-end' : 'ps-1 type-body-medium text-foreground')}>{title}</h3>
      <Button variant='ghost' size='icon-sm' className='shrink-0 text-muted-foreground hover:text-foreground' aria-label='Close inspector' onClick={onClose}><X /></Button>
    </>}
  </div>
}

function Builder({ datasets, chart, initialVisual, saving, error, onSave, onClose, fields, dataset, onDataset, draft, title, fieldsPane, calculated }: InspectorProps & {
  title: string; fields: DatasetField[]; dataset: { id: string; revision: number }; onDataset: (value: { id: string; revision: number }) => void
}) {
  const [state, setState] = useState<BuilderState>(() => chart && chart.dataset_id === dataset.id
    ? fromChart(chart, fields)
    : switchVisual(initialState({ chart_id: chart?.chart_id ?? crypto.randomUUID(), dataset_id: dataset.id,
      dataset_revision: dataset.revision, fields }), initialVisual ?? 'bar', fields))
  const [tab, setTab] = useState<Tab>('build')
  const titleId = useId()
  const datasetId = useId()
  const set = (changes: Partial<BuilderState>) => setState(current => ({ ...current, ...changes }))
  const kind = kindOf(state.visual)
  // D4 names a chart in Format; an unnamed chart is called after its fields.
  const named = useMemo(() => ({ ...state, title: state.title.trim() || suggestedTitle(state, fields) }), [state, fields])
  const gap = missing(named)
  const preview = useMemo(() => gap ? null : toChart(named), [named, gap])
  const numeric = fields.filter(isNumeric)
  const dimensionLabels = kind === 'cartesian' ? ['X axis', 'Second X field'] : kind === 'category' ? ['Category']
    : kind === 'heatmap' ? ['Columns', 'Rows'] : kind === 'flow' ? ['From', 'To'] : kind === 'hierarchy' ? ['Level 1', 'Level 2', 'Level 3']
      : ['Group by']
  const maxDimensions = kind === 'cartesian' ? 2 : kind === 'table' ? 8 : kind === 'hierarchy' ? 3 : kind === 'heatmap' || kind === 'flow' ? 2 : 1
  const maxMeasures = kind === 'cartesian' ? 4 : kind === 'table' ? 8 : kind === 'single_measure' ? 2 : 1
  const fieldWells = kind !== 'map' && kind !== 'scatter' && kind !== 'distribution'
  const dimensionOf = (field: DatasetField): BuilderDimension => ({ field_id: field.field_id, date_grain: isTemporal(field) ? 'month' : null })
  const measureOf = (field: DatasetField): BuilderMeasure => ({ field_id: field.field_id, aggregation: measureAggregation(field), series: 'line', axis: 'left' })
  const addDimension = () => {
    const used = new Set(state.dimensions.map(item => item.field_id))
    const field = fields.find(item => !used.has(item.field_id) && !isNumeric(item)) ?? fields.find(item => !used.has(item.field_id))
    if (field) set({ dimensions: [...state.dimensions, dimensionOf(field)] })
  }
  const addMeasure = () => {
    const field = numeric.find(item => !state.measures.some(m => m.field_id === item.field_id)) ?? numeric[0] ?? fields[0]
    if (field) set({ measures: [...state.measures, measureOf(field)] })
  }
  // The Data pane adds a field where it fits: a number as a value, anything else as a group.
  const placeFor = (field: DatasetField): (() => void) | null => {
    if (!fieldWells) return null
    if (isNumeric(field)) {
      if (state.measures.some(item => item.field_id === field.field_id) || state.measures.length >= maxMeasures) return null
      return () => set({ measures: [...state.measures, measureOf(field)] })
    }
    if (kind === 'single_measure' || isNumeric(field)) return null
    if (state.dimensions.some(item => item.field_id === field.field_id)) return null
    if (state.dimensions.length < maxDimensions) return () => set({ dimensions: [...state.dimensions, dimensionOf(field)] })
    if (kind === 'cartesian' && !state.color) return () => set({ color: dimensionOf(field) })
    return null
  }
  const datasetSelect = !draft && <Select value={`${dataset.id}:${dataset.revision}`} onValueChange={value => {
    const [id, revision] = value.split(':')
    onDataset({ id, revision: Number(revision) })
  }}>
    <SelectTrigger id={datasetId} aria-label='Dataset' className={fieldsPane ? cn(BARE, 'h-7 w-full justify-start gap-1.5 px-3 type-mono *:data-[slot=select-value]:flex-1 [&_svg]:size-[11px]') : 'w-full'}>
      {fieldsPane && <Layers aria-hidden className='size-[13px] text-lake' />}<SelectValue />
    </SelectTrigger>
    <SelectContent>{datasets.filter(item => item.title !== null).map(item =>
      <SelectItem key={item.dataset_id} value={`${item.dataset_id}:${item.revision}`}>{item.title}</SelectItem>)}</SelectContent>
  </Select>

  return <aside aria-label='Chart inspector' className='flex h-full min-h-0 w-full min-w-0 bg-surface'>
    <div className='flex min-h-0 min-w-0 flex-1 flex-col'>
      <PaneHead title={title} onClose={onClose} tab={tab} onTab={setTab} draft={Boolean(draft)} />
      {/* An edited chart shows its changes on the canvas when saved; a new chart has no place there yet, so it previews here. */}
      {!chart && <div className='shrink-0 border-b border-divider px-3 pb-3'>
        <div className='flex h-36 min-h-0 flex-col rounded-lg border border-border bg-subtle p-2'>
          {preview ? <NativeChart chart={preview} draft draftRef={draft?.draftRef} /> : <p className='m-auto type-caption text-muted-foreground'>{gap}</p>}
        </div>
      </div>}
      {tab === 'build' ? <div role='tabpanel' aria-label='Build' className='min-h-0 flex-1 overflow-y-auto'>
        {!fieldsPane && datasetSelect && <div className='flex flex-col gap-3 border-b border-divider p-3'>
          <Well label='Dataset' htmlFor={datasetId}>{datasetSelect}</Well>
        </div>}
        <div className='flex flex-col gap-2 border-b border-divider px-3 pt-1 pb-3'>
          <span id={`${titleId}-visual`} className='type-caption text-muted-foreground'>Visual type</span>
          <div role='radiogroup' aria-labelledby={`${titleId}-visual`} className='grid grid-cols-4 gap-1'>
            {VISUALS.map(item => {
              const Icon = VISUAL_ICONS[item.value] ?? ChartColumn
              const active = state.visual === item.value
              return <button key={item.value} type='button' role='radio' aria-checked={active} aria-label={item.label}
                onClick={() => setState(current => switchVisual(current, item.value as Visual, fields))}
                className={cn('flex h-12 min-w-0 flex-col items-center justify-center gap-[3px] rounded-md border type-caption outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring',
                  active ? 'border-lake bg-selected text-foreground ring-[0.5px] ring-lake ring-inset' : 'border-border bg-subtle text-ink-secondary hover:bg-muted')}>
                <Icon aria-hidden className={cn('size-4', active ? 'text-lake' : 'text-ink-secondary')} />
                <span className='max-w-full truncate px-0.5'>{item.label}</span>
              </button>
            })}
          </div>
        </div>
        <div className='flex flex-col gap-3 p-3'>
          {kind === 'map' ? <>
            <FieldSelect label='Latitude' fields={fields} filter={isNumeric} value={state.y} onChange={y => set({ y })} />
            <FieldSelect label='Longitude' fields={fields} filter={isNumeric} value={state.x} onChange={x => set({ x })} />
            {state.measures[0] ? <MeasureRow label='Point size' fields={fields} value={state.measures[0]}
              onChange={value => set({ measures: [value] })} onRemove={() => set({ measures: [] })} />
              : <Well label='Point size'>
                <p className='type-caption text-muted-foreground'>Each point counts its rows.</p>
                <AddSlot onClick={addMeasure}>Size by a value</AddSlot>
              </Well>}
          </> : kind === 'scatter' || kind === 'distribution' ? <>
            <FieldSelect label={kind === 'distribution' ? 'Value' : 'X axis'} fields={fields} filter={isNumeric} value={state.x} onChange={x => set({ x })} />
            {kind === 'scatter' && <>
              <FieldSelect label='Y axis' fields={fields} filter={isNumeric} value={state.y} onChange={y => set({ y })} />
              <FieldSelect label='Size' fields={fields} filter={isNumeric} value={state.size} allowNone='None' onChange={size => set({ size })} />
            </>}
            {kind === 'distribution' && <Well label='Bins'>
              <Input type='number' aria-label='Bins' min={2} max={200} value={state.bins} className='w-24'
                onChange={event => set({ bins: Math.max(2, Math.min(200, Number(event.target.value) || 20)) })} />
            </Well>}
          </> : <>
            {kind !== 'single_measure' && <div className='flex flex-col gap-[5px]'>
              {state.dimensions.map((item, index) => <DimensionRow key={index}
                label={state.visual === 'pivot' ? `Rows ${index + 1}` : kind === 'table' ? `Column ${index + 1}` : dimensionLabels[index] ?? `Field ${index + 1}`}
                fields={fields} value={item}
                onChange={value => set({ dimensions: state.dimensions.map((old, i) => i === index ? value : old) })}
                onRemove={state.dimensions.length > (kind === 'table' ? 0 : 1) ? () => set({ dimensions: state.dimensions.filter((_, i) => i !== index) }) : undefined} />)}
              {state.dimensions.length < maxDimensions && <AddSlot onClick={addDimension}>Add field</AddSlot>}
            </div>}
            {state.visual === 'pivot' && <div className='flex flex-col gap-[5px]'>
              {state.pivotColumns.map((item, index) => <DimensionRow key={index} label={`Across ${index + 1}`} fields={fields} value={item}
                onChange={value => set({ pivotColumns: state.pivotColumns.map((old, i) => i === index ? value : old) })}
                onRemove={state.pivotColumns.length > 1 ? () => set({ pivotColumns: state.pivotColumns.filter((_, i) => i !== index) }) : undefined} />)}
              {state.pivotColumns.length < 3 && <AddSlot onClick={() => {
                const used = new Set([...state.dimensions, ...state.pivotColumns].map(item => item.field_id))
                const field = fields.find(item => !used.has(item.field_id) && !isNumeric(item))
                if (field) set({ pivotColumns: [...state.pivotColumns, dimensionOf(field)] })
              }}>Add field</AddSlot>}
            </div>}
            <div className='flex flex-col gap-[5px]'>
              {state.measures.map((item, index) => <MeasureRow key={index}
                label={kind === 'single_measure' ? (index === 0 ? 'Value' : 'Compare with') : state.visual === 'combo' ? (item.series === 'bar' ? 'Bars' : item.series === 'area' ? 'Area' : 'Line') + (state.measures.filter(other => other.series === item.series).length > 1 ? ` ${index + 1}` : '')
                  : kind === 'cartesian' ? `Y axis ${index + 1}` : `Value ${index + 1}`}
                fields={fields} value={item} combo={state.visual === 'combo'} calculable={canCalculate(state)}
                onChange={value => set({ measures: state.measures.map((old, i) => i === index ? value : old) })}
                onRemove={state.measures.length > (kind === 'table' ? 0 : 1) ? () => set({ measures: state.measures.filter((_, i) => i !== index) }) : undefined} />)}
              {state.measures.length < maxMeasures && <AddSlot onClick={addMeasure}>{kind === 'single_measure' ? 'Add comparison' : 'Add value'}</AddSlot>}
            </div>
          </>}
          {(kind === 'cartesian' || kind === 'scatter' || kind === 'map') && (state.color
            ? <DimensionRow label='Legend' fields={fields} value={state.color} onChange={color => set({ color })} onRemove={() => set({ color: null })} />
            : <Well label='Legend'><AddSlot onClick={() => {
              const field = fields.find(item => !isNumeric(item) && !state.dimensions.some(d => d.field_id === item.field_id))
              if (field) set({ color: { field_id: field.field_id, date_grain: null } })
            }}>Split by a field</AddSlot></Well>)}
          {kind === 'cartesian' && <Well label='Layout'>
            <div className='flex gap-1.5'>
              <Select value={state.orientation} onValueChange={value => set({ orientation: value as BuilderState['orientation'] })}>
                <SelectTrigger aria-label='Orientation' className='min-w-0 flex-1 rounded-(--radius-nav)'><SelectValue /></SelectTrigger>
                <SelectContent><SelectItem value='vertical'>Vertical</SelectItem><SelectItem value='horizontal'>Horizontal</SelectItem></SelectContent>
              </Select>
              <Select value={state.stack} onValueChange={value => set({ stack: value as BuilderState['stack'] })}>
                <SelectTrigger aria-label='Stacking' className='min-w-0 flex-1 rounded-(--radius-nav)'><SelectValue /></SelectTrigger>
                <SelectContent><SelectItem value='none'>Side by side</SelectItem><SelectItem value='stacked'>Stacked</SelectItem><SelectItem value='percent'>100% stacked</SelectItem></SelectContent>
              </Select>
            </div>
            {state.visual !== 'bar' && <Toggle label='Smooth lines' checked={state.smooth} onChange={smooth => set({ smooth })} />}
          </Well>}
          {kind === 'category' && <Well label='Slices'>
            {state.visual === 'pie' && <Toggle label='Donut' checked={state.donut} onChange={donut => set({ donut })} />}
            <div className='flex items-center gap-2'>
              <span className='flex-1 type-body text-foreground'>Show the top</span>
              <Input type='number' aria-label='Maximum categories' min={2} max={100} value={state.maxCategories} className='w-16'
                onChange={event => set({ maxCategories: Math.max(2, Math.min(100, Number(event.target.value) || 12)) })} />
            </div>
            {state.visual === 'pie' && canCombineOther(state.measures[0]?.aggregation)
              && <Toggle label='Combine the rest into Other' checked={state.otherSlice} onChange={otherSlice => set({ otherSlice })} />}
          </Well>}
          {kind === 'table' && <Well label='Totals'>
            <Toggle label={state.visual === 'pivot' ? 'Show totals' : 'Show a total row'} checked={state.grandTotal} onChange={grandTotal => set({ grandTotal })} />
            {state.visual === 'pivot' && state.dimensions.length > 1 && <Toggle label='Subtotal each row group' checked={state.subtotals} onChange={subtotals => set({ subtotals })} />}
          </Well>}
          <Well label='Sort and limit'>
            <div className='flex gap-1.5'>
              <Select value={state.sort} onValueChange={value => set({ sort: value as BuilderState['sort'] })}>
                <SelectTrigger aria-label='Sort' className='min-w-0 flex-1 rounded-(--radius-nav)'><SelectValue /></SelectTrigger>
                <SelectContent><SelectItem value='none'>Natural order</SelectItem><SelectItem value='desc'>Largest value first</SelectItem><SelectItem value='asc'>Smallest value first</SelectItem></SelectContent>
              </Select>
              <Select value={String(state.rowLimit)} onValueChange={value => set({ rowLimit: Number(value) })}>
                <SelectTrigger aria-label='Row limit' className='w-28 rounded-(--radius-nav)'><SelectValue /></SelectTrigger>
                <SelectContent>{[100, 500, 1000, 5000, 10000].map(n => <SelectItem key={n} value={String(n)}>{n.toLocaleString()} rows</SelectItem>)}</SelectContent>
              </Select>
            </div>
          </Well>
        </div>
      </div> : <div role='tabpanel' aria-label='Format' className='min-h-0 flex-1 overflow-y-auto'>
        <Group title='Title'>
          <Well label='Chart name' htmlFor={titleId}>
            <Input id={titleId} value={state.title} maxLength={256} placeholder={suggestedTitle(state, fields) || 'Revenue by region'}
              onChange={event => set({ title: event.target.value })} />
          </Well>
        </Group>
        <Group title='Display'>
          <Toggle label='Show title' checked={state.showTitle} onChange={showTitle => set({ showTitle })} />
          <Toggle label='Show legend' checked={state.showLegend} onChange={showLegend => set({ showLegend })} />
          <Toggle label='Show data labels' checked={state.showLabels} onChange={showLabels => set({ showLabels })} />
          <Toggle label='Show axis titles' checked={state.showAxisTitles} onChange={showAxisTitles => set({ showAxisTitles })} />
        </Group>
        <Group title='Colours'>
          <Select value={state.palette} onValueChange={value => set({ palette: value as BuilderState['palette'] })}>
            <SelectTrigger aria-label='Palette' className='w-full rounded-(--radius-nav)'><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value='neutral'>Neutral, highlight differences</SelectItem><SelectItem value='categorical'>Categorical</SelectItem><SelectItem value='single_tone'>Single tone</SelectItem></SelectContent>
          </Select>
        </Group>
        {(kind === 'table' || state.visual === 'kpi') && <Group title='Conditional formatting'>
          <FormatRules state={state} fields={fields} rulesOnly={state.visual === 'kpi'} onChange={formats => set({ formats })} />
        </Group>}
        <Group title='Number format'>
          <div className='flex gap-1.5'>
            <Select value={state.number.kind} onValueChange={value => set({ number: { ...state.number, kind: value as BuilderState['number']['kind'] } })}>
              <SelectTrigger aria-label='Number format' className='min-w-0 flex-1 rounded-(--radius-nav)'><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value='number'>Number</SelectItem><SelectItem value='currency'>Currency</SelectItem><SelectItem value='percent'>Percent</SelectItem></SelectContent>
            </Select>
            <Input type='number' aria-label='Decimal places' min={0} max={6} value={state.number.decimals} className='w-14'
              onChange={event => set({ number: { ...state.number, decimals: Math.max(0, Math.min(6, Number(event.target.value) || 0)) } })} />
            {state.number.kind === 'currency' && <Input aria-label='Currency code' value={state.number.currency} maxLength={3} className='w-14 type-mono'
              onChange={event => set({ number: { ...state.number, currency: event.target.value.toUpperCase().replace(/[^A-Z]/g, '') } })} />}
          </div>
        </Group>
      </div>}
      <footer className='flex min-h-12 shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border px-3 py-2.5'>
        {(error || gap) && <p role={error ? 'alert' : 'status'} className={cn('me-auto min-w-0 type-caption', error ? 'text-status-danger' : 'text-muted-foreground')}>{error ?? gap}</p>}
        <Button disabled={Boolean(gap) || saving || (state.number.kind === 'currency' && state.number.currency.length !== 3)}
          onClick={() => onSave(toChart(named))}>{saving ? 'Saving…' : draft ? draft.saveLabel : chart ? 'Save chart' : 'Add to dashboard'}</Button>
      </footer>
    </div>
    {fieldsPane && <DataPane fields={fields} source={datasetSelect || null} placeFor={placeFor}
      onNewField={calculated && !draft ? () => calculated.onNew(dataset) : undefined} />}
  </aside>
}

/** D4 Data pane: the dataset, a field search and its measures and dimensions. Choosing a field adds it where it fits. */
function DataPane({ fields, source, placeFor, onNewField }: {
  fields: DatasetField[]; source: React.ReactNode; placeFor: (field: DatasetField) => (() => void) | null; onNewField?: () => void
}) {
  const [query, setQuery] = useState('')
  const shown = fields.filter(field => field.name.toLowerCase().includes(query.trim().toLowerCase()))
  const groups = [
    // D4 lists calculated fields with the measures, marked by their function icon.
    { title: 'Measures', icon: Sigma, items: shown.filter(isNumeric) },
    { title: 'Dimensions', icon: Tag, items: shown.filter(field => !isNumeric(field)) },
  ]
  return <section aria-label='Data' className='flex min-h-0 w-[222px] shrink-0 flex-col border-l border-border'>
    <div className='flex h-10 shrink-0 items-center ps-3 pe-1.5'>
      <h3 className='flex-1 type-body-medium text-foreground'>Data</h3>
      {onNewField && <Button variant='ghost' size='icon-sm' aria-label='New calculated field' title='New calculated field' onClick={onNewField}><SquareFunction /></Button>}
    </div>
    {source && <div className='shrink-0'>{source}</div>}
    <div className='flex h-9 shrink-0 items-center px-2.5'>
      <div className='relative w-full'>
        <Search aria-hidden className='pointer-events-none absolute start-2 top-1/2 size-[13px] -translate-y-1/2 text-muted-foreground' />
        <Input aria-label='Search fields' placeholder='Search fields' value={query} onChange={event => setQuery(event.target.value)} className='ps-7' />
      </div>
    </div>
    <div className='min-h-0 flex-1 overflow-y-auto pb-2'>
      {groups.map(group => group.items.length > 0 && <div key={group.title} role='group' aria-label={group.title} className='flex flex-col gap-px'>
        <div className='flex h-6 items-center gap-1.5 ps-1.5 pe-2'>
          <ChevronDown aria-hidden className='size-3 text-muted-foreground' />
          <group.icon aria-hidden className='size-3.5 text-muted-foreground' />
          <span className='type-body text-ink-secondary'>{group.title}</span>
        </div>
        {group.items.map(field => {
          const place = placeFor(field)
          return <button key={field.field_id} type='button' disabled={!place} onClick={() => place?.()}
            title={place ? `Add ${field.name}` : 'Already used, or no place for it in this visual'}
            className='mx-1 flex h-6 items-center gap-1.5 rounded-sm ps-[26px] pe-2 text-start outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring disabled:hover:bg-transparent'>
            <FieldIcon field={field} />
            <span className={cn('min-w-0 flex-1 truncate type-body', place ? 'text-ink-secondary' : 'text-muted-foreground')}>{field.name}</span>
          </button>
        })}
      </div>)}
      {!shown.length && <p className='px-3 py-2 type-caption text-muted-foreground'>No field matches.</p>}
    </div>
  </section>
}
