import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Check, ChevronDown, Filter, Link2, MousePointerClick, Plus, Search, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import type {
  DashboardDefinition, DatasetField, DatasetReferenceSummary, FilterTree, NumberFormat, QueryMeasure,
} from '../contracts'
import { nativeDocuments } from '../documents'
import { cellLabel, cellNumber, type Cell } from '../charts/chart-query'
import { describeFilterValue } from './filter-describe'
import { useDatasetDefinition } from '../charts/chart-data'
import { capacityDelay, capacityRetry, queuedQuery } from '../charts/query-queue'
import { formatMeasure } from '../charts/number-format'
import { isNumeric, isTemporal } from '../charts/builder-model'

import { defaultValue, optionContext, predicate, shownOn, targetBinding, type CrossFilter, type FilterDefinition, type FilterValue } from './filter-model'

export type { CrossFilter, FilterDefinition, FilterValue }
type Scalar = NonNullable<Cell>
type Expression = FilterTree['expression']

/** A measure to total each value by in the pane's checklist (D15), with how it reads. */
export type ValueTotal = { measure: QueryMeasure; format?: NumberFormat }

function useFilterOptions(filter: FilterDefinition, search: string, enabled: boolean, draft: boolean, narrowing?: Expression, total?: ValueTotal) {
  const epoch = useAuthStore(state => state.securityEpoch)
  const field = filter.field
  const parts = [
    ...(narrowing ? [narrowing] : []),
    ...(field && search.trim() ? [predicate(field, 'like_literal', [{ type: 'string', value: search.trim() }])] : []),
  ]
  const expression = parts.length > 1 ? { type: 'and', children: parts } as Expression : parts[0]
  return useQuery({
    queryKey: ['native-dataviz', 'filter-options', epoch, field?.dataset_id, field?.dataset_revision, field?.field_id, search, draft, JSON.stringify(narrowing ?? null),
      JSON.stringify(total?.measure ?? null)],
    queryFn: ({ signal }) => queuedQuery(() => nativeDocuments(epoch).queryDataset(field!.dataset_id, {
      revision: field!.dataset_revision, draft, dimensions: [{ field_id: field!.field_id }], limit: 200,
      // The pane's checklist totals each value by the page's first measure, in the same governed query.
      ...(total ? { measures: [total.measure] } : {}),
      ...(expression ? { filters: { expression } } : {}),
    }), signal),
    enabled: enabled && Boolean(field),
    staleTime: 60_000, retry: capacityRetry, retryDelay: capacityDelay,
  })
}

function MembersControl({ filter, value, onChange, field, draft, narrowing, summary }: ControlProps & { summary?: (count: string) => string }) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const text = field?.logical_type === 'string'
  const options = useFilterOptions(filter, text ? search : '', open, draft, narrowing)
  const selected = value?.kind === 'members' ? value.values : []
  const key = (cell: Scalar | null) => cell === null ? 'null' : `${cell.type}:${String(cell.value)}`
  const single = filter.kind === 'single_value'
  const toggle = (cell: Scalar | null) => {
    const exists = selected.some(item => key(item) === key(cell))
    const next = single ? (exists ? [] : [cell]) : exists ? selected.filter(item => key(item) !== key(cell)) : [...selected, cell]
    onChange(next.length ? { kind: 'members', values: next } : undefined)
    if (single) setOpen(false)
  }
  // A chosen value the data no longer has stays chosen and visible, never silently dropped.
  // Only a complete, unsearched list can show that a value is missing.
  const listed = new Set(options.data?.rows.map(row => key(row[0])))
  const missing = options.data && !options.data.truncated && !search.trim()
    ? selected.filter(item => !listed.has(key(item))) : []
  const option = (cell: Scalar | null, note?: string) => {
    const active = selected.some(item => key(item) === key(cell))
    return <button key={key(cell)} type='button' role='option' aria-selected={active} onClick={() => toggle(cell)}
      className='flex min-h-7 w-full items-center gap-2 rounded-sm px-2 text-start type-body hover:bg-subtle focus-visible:bg-subtle focus-visible:outline-none'>
      <span className={cn('flex size-3.5 shrink-0 items-center justify-center rounded-xs border border-input bg-surface', active && 'border-lake bg-lake text-primary-foreground')}>
        {active && <Check className='size-3' />}
      </span>
      <span className='min-w-0 truncate'>{cellLabel(cell)}</span>
      {note && <span className='ms-auto shrink-0 type-caption text-muted-foreground'>{note}</span>}
    </button>
  }
  // In the pane (D15) the filter is a full-width select pill: its value, or how many values it can take.
  const count = useFilterOptions(filter, '', Boolean(summary) && !value, draft, narrowing)
  const pill = summary && <PopoverTrigger asChild>
    <button type='button' aria-label={`${filter.title} filter`}
      className='flex h-[26px] w-full min-w-0 items-center gap-1.5 rounded-[7px] border border-input bg-surface px-2 text-start type-body text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring'>
      <span className='min-w-0 flex-1 truncate'>{value ? describeFilterValue(value, field)
        : count.data ? summary(`${count.data.rows.length}${count.data.truncated ? '+' : ''}`) : 'All'}</span>
      <ChevronDown aria-hidden className='size-3 shrink-0 text-muted-foreground' />
    </button>
  </PopoverTrigger>
  return <Popover open={open} onOpenChange={setOpen}>
    {pill || <ChipShell title={filter.title} set={Boolean(value)} onClear={() => onChange(undefined)}>
      <PopoverTrigger asChild>
        <button type='button' className={CHIP_TRIGGER} aria-label={`${filter.title} filter`}>
          <span className='truncate'><span className='text-muted-foreground'>{filter.title}</span> {describeFilterValue(value, field)}</span>
          {!value && <ChevronDown aria-hidden className='size-3 shrink-0 text-muted-foreground' />}
        </button>
      </PopoverTrigger>
    </ChipShell>}
    <PopoverContent align='start' className='w-72 p-0'>
      {text && <div className='flex items-center gap-2 border-b border-border px-2.5'>
        <Search className='size-[13px] text-muted-foreground' aria-hidden />
        <Input aria-label={`Search ${filter.title}`} value={search} onChange={event => setSearch(event.target.value)}
          placeholder='Search values' className='h-9 border-0 bg-transparent px-0 shadow-none focus-visible:ring-0' />
      </div>}
      <div role='listbox' aria-label={`${filter.title} values`} aria-multiselectable={!single} className='max-h-72 overflow-y-auto p-1'>
        {options.isPending ? <p role='status' className='p-2.5 type-body text-muted-foreground'>Loading values…</p>
          : options.isError ? <p role='alert' className='p-2.5 type-body text-muted-foreground'>Values are unavailable with your current role.</p>
            : !options.data.rows.length && !missing.length ? <p className='p-2.5 type-body text-muted-foreground'>No values found.</p>
              : <>
                {missing.map(cell => option(cell, narrowing ? 'Not in the current selection' : 'Not in the data now'))}
                {options.data.rows.map(row => option(row[0]))}
              </>}
        {options.data?.truncated && <p className='px-2 py-1 type-caption text-muted-foreground'>Showing the first 200 values. Search to narrow the list.</p>}
      </div>
      {selected.length > 0 && <div className='border-t border-border p-1'>
        <Button variant='ghost' size='sm' className='w-full' onClick={() => { onChange(undefined); setOpen(false) }}>Clear selection</Button>
      </div>}
    </PopoverContent>
  </Popover>
}

function RangeControl({ filter, value, onChange, field }: ControlProps) {
  const range = value?.kind === 'range' ? value : { kind: 'range' as const, from: null, to: null }
  const date = isTemporal(field)
  const scalar = (text: string): Scalar | null => {
    if (!text) return null
    // Calendar days: the server places them at midnight in the field's own time zone.
    if (date) return { type: 'date', value: text }
    return /^-?\d+(\.\d+)?$/.test(text) ? (text.includes('.') ? { type: 'decimal', value: text } : { type: 'integer', value: text }) : null
  }
  const raw = (cell: Scalar | null) => cell ? String(cell.value).slice(0, date ? 10 : undefined) : ''
  const update = (side: 'from' | 'to', text: string) => {
    const next = { ...range, [side]: scalar(text) }
    onChange(next.from || next.to ? next : undefined)
  }
  const summary = range.from || range.to ? describeFilterValue(range) : date ? 'Any time' : 'Any value'
  return <Popover>
    <ChipShell title={filter.title} set={Boolean(range.from || range.to)} onClear={() => onChange(undefined)}>
      <PopoverTrigger asChild>
        <button type='button' className={CHIP_TRIGGER} aria-label={`${filter.title} filter`}>
          <span className='truncate'><span className='text-muted-foreground'>{filter.title}</span> {summary}</span>
          {!(range.from || range.to) && <ChevronDown aria-hidden className='size-3 shrink-0 text-muted-foreground' />}
        </button>
      </PopoverTrigger>
    </ChipShell>
    <PopoverContent align='start' className='flex w-72 flex-col gap-2.5 p-3'>
      <div className='grid grid-cols-2 gap-2'>
        <div className='space-y-1'>
          <Label className='type-caption text-muted-foreground'>From</Label>
          <Input type={date ? 'date' : 'number'} aria-label={`${filter.title} from`} value={raw(range.from)}
            onChange={event => update('from', event.target.value)} />
        </div>
        <div className='space-y-1'>
          <Label className='type-caption text-muted-foreground'>To</Label>
          <Input type={date ? 'date' : 'number'} aria-label={`${filter.title} to`} value={raw(range.to)}
            onChange={event => update('to', event.target.value)} />
        </div>
      </div>
      {date && <p className='type-caption text-muted-foreground'>Both days are included.</p>}
      {(range.from || range.to) && <Button variant='ghost' size='sm' className='w-full' onClick={() => onChange(undefined)}>Clear</Button>}
    </PopoverContent>
  </Popover>
}

const RELATIVE_PRESETS: { label: string; value: Extract<FilterValue, { kind: 'relative' }> }[] = [
  { label: 'Last 7 days', value: { kind: 'relative', unit: 'day', count: 7, mode: 'rolling' } },
  { label: 'Last 30 days', value: { kind: 'relative', unit: 'day', count: 30, mode: 'rolling' } },
  { label: 'Month to date', value: { kind: 'relative', unit: 'month', count: 1, mode: 'to_date' } },
  { label: 'Previous month', value: { kind: 'relative', unit: 'month', count: 1, mode: 'previous' } },
  { label: 'Quarter to date', value: { kind: 'relative', unit: 'quarter', count: 1, mode: 'to_date' } },
  { label: 'Previous quarter', value: { kind: 'relative', unit: 'quarter', count: 1, mode: 'previous' } },
  { label: 'Year to date', value: { kind: 'relative', unit: 'year', count: 1, mode: 'to_date' } },
  { label: 'Last 12 months', value: { kind: 'relative', unit: 'month', count: 12, mode: 'rolling' } },
]

function RelativeControl({ filter, value, onChange }: ControlProps) {
  const current = value?.kind === 'relative' ? RELATIVE_PRESETS.findIndex(item => JSON.stringify(item.value) === JSON.stringify(value)) : -1
  return <Select value={current >= 0 ? String(current) : 'all'} onValueChange={next => onChange(next === 'all' ? undefined : RELATIVE_PRESETS[Number(next)].value)}>
    <ChipShell title={filter.title} set={Boolean(value)} onClear={() => onChange(undefined)}>
      <SelectTrigger aria-label={`${filter.title} filter`} size='sm' className={cn(SELECT_TRIGGER, value && '[&>svg]:hidden')}>
        <span className='truncate'><span className='text-muted-foreground'>{filter.title}</span> <SelectValue /></span>
      </SelectTrigger>
    </ChipShell>
    <SelectContent>
      <SelectItem value='all'>All time</SelectItem>
      {RELATIVE_PRESETS.map((item, index) => <SelectItem key={item.label} value={String(index)}>{item.label}</SelectItem>)}
    </SelectContent>
  </Select>
}

function TextControl({ filter, value, onChange }: ControlProps) {
  return <div className='relative'>
    <Search className='pointer-events-none absolute start-2 top-1/2 size-3 -translate-y-1/2 text-muted-foreground' aria-hidden />
    <Input aria-label={`${filter.title} contains`} placeholder={filter.title} className='h-[22px] w-44 rounded-sm ps-6 type-caption'
      value={value?.kind === 'text' ? value.value : ''} onChange={event => onChange(event.target.value ? { kind: 'text', value: event.target.value } : undefined)} />
  </div>
}

function BooleanControl({ filter, value, onChange }: ControlProps) {
  const current = value?.kind === 'boolean' ? value.value === null ? 'none' : String(value.value) : 'all'
  return <Select value={current} onValueChange={next => onChange(next === 'all' ? undefined
    : { kind: 'boolean', value: next === 'none' ? null : next === 'true' })}>
    <ChipShell title={filter.title} set={Boolean(value)} onClear={() => onChange(undefined)}>
      <SelectTrigger aria-label={`${filter.title} filter`} size='sm' className={cn(SELECT_TRIGGER, value && '[&>svg]:hidden')}>
        <span className='truncate'><span className='text-muted-foreground'>{filter.title}</span> <SelectValue /></span>
      </SelectTrigger>
    </ChipShell>
    <SelectContent><SelectItem value='all'>All</SelectItem><SelectItem value='true'>True</SelectItem><SelectItem value='false'>False</SelectItem><SelectItem value='none'>No value</SelectItem></SelectContent>
  </Select>
}

const NO_PARENT = 'none'
// SPEC Filter chip / applied: 22 high, radius 6, Caption, key in muted, value in primary, and × to clear (D2).
const CHIP_TRIGGER = 'inline-flex h-full min-w-0 items-center gap-1 rounded-xs type-caption text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring'
const SELECT_TRIGGER = 'h-full! w-auto min-w-0 gap-1 rounded-xs border-0 bg-transparent p-0 type-caption shadow-none focus-visible:ring-2 dark:bg-transparent [&_svg]:size-3'

/** The chip around a filter control: the value opens the picker, × clears it. */
function ChipShell({ title, set, onClear, children }: { title: string; set: boolean; onClear: () => void; children: React.ReactNode }) {
  return <span className={cn('inline-flex h-[22px] max-w-72 shrink-0 items-center gap-1 rounded-sm border border-border bg-surface ps-2', set ? 'pe-1' : 'pe-1.5')}>
    {children}
    {set && <button type='button' aria-label={`Clear ${title}`} onClick={onClear}
      className='inline-flex size-4 shrink-0 items-center justify-center rounded-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring'>
      <X aria-hidden className='size-3' />
    </button>}
  </span>
}

type ControlProps = {
  filter: FilterDefinition; value: FilterValue | undefined; onChange: (value: FilterValue | undefined) => void
  field?: DatasetField; draft: boolean
  /** Parent filter values a cascading filter's options must match. */
  narrowing?: Expression
}

export function FilterControl(props: Omit<ControlProps, 'field'>) {
  const definition = useDatasetDefinition(props.filter.field?.dataset_id, props.filter.field?.dataset_revision)
  const field = (definition.data?.fields as DatasetField[] | undefined)?.find(item => item.field_id === props.filter.field?.field_id)
  const control = { ...props, field }
  switch (props.filter.kind) {
    case 'date_range': case 'number_range_slider': case 'date_picker': return <RangeControl {...control} />
    case 'relative_date': return <RelativeControl {...control} />
    case 'text_entry': return <TextControl {...control} />
    case 'boolean_switch': return <BooleanControl {...control} />
    default: return <MembersControl {...control} />
  }
}

/** The plural of a filter's name for its counts: city, cities; store, stores. */
export function plural(word: string): string {
  const lower = word.toLowerCase()
  if (/[^aeiou]y$/.test(lower)) return `${lower.slice(0, -1)}ies`
  if (/(s|x|ch|sh)$/.test(lower)) return `${lower}es`
  return `${lower}s`
}

const CHECKLIST_MAX = 12

/**
 * A filter in the docked pane (D15). A list of up to 12 values reads as a
 * checklist with each value's total, chosen values first; a longer list, or a
 * single choice, is a full-width pill that opens the picker. `within` names the
 * parent filter's values this one is narrowed to.
 */
export function PaneFilterControl({ total, within, ...props }: Omit<ControlProps, 'field'> & { total?: ValueTotal; within?: string }) {
  const definition = useDatasetDefinition(props.filter.field?.dataset_id, props.filter.field?.dataset_revision)
  const field = (definition.data?.fields as DatasetField[] | undefined)?.find(item => item.field_id === props.filter.field?.field_id)
  const members = props.filter.kind === 'single_value' || props.filter.kind === 'multi_value'
  const multi = props.filter.kind === 'multi_value'
  const options = useFilterOptions(props.filter, '', multi, props.draft, props.narrowing, total)
  const noun = plural(props.filter.title)
  const summary = (count: string) => `${count} ${noun}${within ? ` in ${within}` : ''}`
  if (!members) return <div className='flex flex-wrap'><FilterControl {...props} /></div>
  const rows = options.data?.rows ?? []
  if (!multi || !options.data || options.data.truncated || rows.length > CHECKLIST_MAX) {
    return <MembersControl {...props} field={field} summary={summary} />
  }
  const key = (cell: Cell) => cell === null ? 'null' : `${cell.type}:${String(cell.value)}`
  const selected = props.value?.kind === 'members' ? props.value.values : []
  const chosen = new Set(selected.map(key))
  const amount = (row: Cell[]) => total ? cellNumber(row[1] ?? null) : null
  const ordered = [...rows].sort((a, b) => Number(chosen.has(key(b[0]))) - Number(chosen.has(key(a[0]))) || (amount(b) ?? 0) - (amount(a) ?? 0))
  const toggle = (cell: Cell, on: boolean) => {
    const next = on ? [...selected, cell] : selected.filter(item => key(item) !== key(cell))
    props.onChange(next.length ? { kind: 'members', values: next as (Scalar | null)[] } : undefined)
  }
  return <>
    <ul aria-label={`${props.filter.title} values`} className='flex max-h-[130px] flex-col overflow-y-auto rounded-lg border border-border py-1'>
      {ordered.map(row => {
        const label = cellLabel(row[0])
        return <li key={key(row[0])}>
          <label className='flex h-6 cursor-pointer items-center gap-2 px-2.5 hover:bg-subtle'>
            <Checkbox checked={chosen.has(key(row[0]))} onCheckedChange={checked => toggle(row[0], checked === true)} />
            <span className='min-w-0 flex-1 truncate type-body text-foreground'>{label}</span>
            {total && <span className='shrink-0 type-caption text-muted-foreground tabular-nums'>{formatMeasure(amount(row), total.format, true)}</span>}
          </label>
        </li>
      })}
    </ul>
    <p className='type-caption text-muted-foreground'>{summary(String(rows.length))} · {selected.length} selected</p>
  </>
}

export function FilterBar({ definition, values, onChange, crossFilters, onClearCross, editing, onEdit, draft, readOnly = false, canAuthor = false, selectionNoun, pageId }: {
  definition: DashboardDefinition
  /** Show only the filters this page shows (D15 "Sync across pages"); all of them when absent. */
  pageId?: string
  values: Record<string, FilterValue>
  onChange: (filterId: string, value: FilterValue | undefined) => void
  crossFilters: CrossFilter[]
  onClearCross: (index: number | null) => void
  editing: boolean
  onEdit: () => void
  draft: boolean
  /** View-only access: the published defaults are shown, never changed. */
  readOnly?: boolean
  /** The person may edit the dashboard, so Add filter shows while viewing too (D2). */
  canAuthor?: boolean
  /** What a chart selection is drawn as ("bubble", "bar"), for the clear hint. */
  selectionNoun?: string
}) {
  const filters = (definition.filters ?? []).filter(filter => !pageId || shownOn(filter, pageId))
  // Esc clears chart selections, as the hint says; not while typing or inside a dialog.
  useEffect(() => {
    if (!crossFilters.length) return
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], [role="listbox"]')) return
      onClearCross(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [crossFilters.length, onClearCross])
  if (!filters.length && !crossFilters.length && !editing && !canAuthor) return null
  const active = Object.keys(values).length
  return <div role='toolbar' aria-label='Dashboard filters' className='flex min-h-[38px] shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-4 py-1.5'>
    <Filter className='size-[13px] shrink-0 text-muted-foreground' aria-hidden />
    {readOnly ? filters.map(filter => <span key={filter.filter_id} aria-label={`${filter.title} filter, set by the dashboard`}
      className='inline-flex h-[22px] max-w-72 items-center gap-1 truncate rounded-sm border border-border bg-surface px-2 type-caption'>
      <span className='text-muted-foreground'>{filter.title}</span> {describeFilterValue(values[filter.filter_id])}
    </span>)
      : filters.map(filter => <FilterControl key={filter.filter_id} filter={filter} value={values[filter.filter_id]} draft={draft}
        narrowing={optionContext(definition, filter, values)} onChange={value => onChange(filter.filter_id, value)} />)}
    {crossFilters.map((cross, index) => <span key={`${cross.source_widget_id}:${index}`}
      className='inline-flex h-[22px] max-w-72 items-center gap-[5px] rounded-sm bg-selected ps-2 pe-1 type-caption text-lake'>
      <MousePointerClick aria-hidden className='size-3 shrink-0' />
      <span className='truncate'>Selected · {cross.label}</span>
      <button type='button' className='inline-flex size-4 shrink-0 items-center justify-center rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-ring'
        aria-label={`Clear selection ${cross.label}`} onClick={() => onClearCross(index)}><X aria-hidden className='size-3' /></button>
    </span>)}
    {(editing || canAuthor) && <button type='button' onClick={onEdit}
      className='inline-flex h-[22px] shrink-0 items-center gap-1 rounded-sm border border-dashed border-input bg-surface ps-1.5 pe-2 type-caption text-ink-secondary outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring'>
      <Plus aria-hidden className='size-3' />{editing && filters.length ? 'Edit filters' : 'Add filter'}
    </button>}
    <span className='ms-auto flex min-w-0 items-center gap-2'>
      {readOnly && filters.length > 0 && <span className='truncate type-caption text-muted-foreground'>Your access shows the dashboard as published</span>}
      {!readOnly && crossFilters.length > 0 && <span className='truncate type-caption text-muted-foreground max-md:hidden'>Click the {selectionNoun ?? 'value'} again or press Esc to clear</span>}
      {!readOnly && <button type='button' disabled={!active && !crossFilters.length}
        className='shrink-0 rounded-xs type-caption text-lake outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:text-muted-foreground' onClick={() => {
          for (const filter of filters) onChange(filter.filter_id, defaultValue(filter))
          onClearCross(null)
        }}>Reset</button>}
    </span>
  </div>
}

const KINDS: { value: FilterDefinition['kind']; label: string; description: string; fits: (field?: DatasetField) => boolean }[] = [
  { value: 'multi_value', label: 'Multiple values', description: 'Pick one or more values from a list', fits: field => !isNumeric(field) || field?.logical_type === 'integer' },
  { value: 'single_value', label: 'Single value', description: 'Pick exactly one value', fits: () => true },
  { value: 'date_range', label: 'Date range', description: 'Between a start and end date', fits: isTemporal },
  { value: 'relative_date', label: 'Relative date', description: 'Last 7 days, month to date, …', fits: isTemporal },
  { value: 'number_range_slider', label: 'Number range', description: 'Between two numbers', fits: isNumeric },
  { value: 'text_entry', label: 'Text search', description: 'Rows whose text contains a word', fits: field => field?.logical_type === 'string' },
  { value: 'boolean_switch', label: 'True / false', description: 'Filter a yes/no field', fits: field => field?.logical_type === 'boolean' },
]

/** Author dashboard filters; applying them commits one filters operation with CAS. */
export function FilterBuilder({ open, onOpenChange, definition, datasets, saving, error, onApply }: {
  open: boolean; onOpenChange: (open: boolean) => void; definition: DashboardDefinition
  datasets: DatasetReferenceSummary[]; saving: boolean; error?: string
  onApply: (filters: FilterDefinition[]) => void
}) {
  const [items, setItems] = useState<FilterDefinition[]>(() => [...(definition.filters ?? [])])
  const [datasetKey, setDatasetKey] = useState(() => {
    const first = datasets.find(item => item.title !== null)
    return first ? `${first.dataset_id}:${first.revision}` : ''
  })
  const [dataset_id, revision] = datasetKey.split(':')
  const fields = (useDatasetDefinition(dataset_id || undefined, revision ? Number(revision) : undefined).data?.fields ?? []) as DatasetField[]
  const [fieldId, setFieldId] = useState('')
  const field = fields.find(item => item.field_id === fieldId)
  const [kind, setKind] = useState<FilterDefinition['kind']>('multi_value')
  const [title, setTitle] = useState('')
  const [parentId, setParentId] = useState(NO_PARENT)
  const usable = useMemo(() => KINDS.filter(item => item.fits(field)), [field])
  // A list filter can follow another filter that reaches the same dataset.
  const listKind = kind === 'multi_value' || kind === 'single_value'
  const parents = dataset_id ? items.filter(item => item.field
    && targetBinding(item, { dataset_id, dataset_revision: Number(revision) }) !== null) : []
  const titleOf = (identity: string) => items.find(item => item.filter_id === identity)?.title
  const add = () => {
    if (!field || !dataset_id) return
    const binding = { dataset_id, dataset_revision: Number(revision), field_id: field.field_id }
    const next: FilterDefinition = {
      filter_id: crypto.randomUUID(), title: title.trim() || field.name, kind, field: binding,
      scope: { kind: 'global' }, mappings: [], defaults: [], allow_all: true, include_null: false, searchable: true,
      depends_on: listKind && parentId !== NO_PARENT ? [parentId] : [],
      ...(kind === 'relative_date' ? { relative: { unit: 'month', count: 1, mode: 'to_date', timezone: 'UTC', week_start: 'iso', fiscal_start_month: 1 } } : {}),
    } as FilterDefinition
    setItems([...items, next])
    setFieldId(''); setTitle(''); setParentId(NO_PARENT)
  }
  // Removing a parent leaves its children as ordinary filters.
  const remove = (identity: string) => setItems(items.filter(item => item.filter_id !== identity).map(item =>
    item.depends_on?.includes(identity) ? { ...item, depends_on: item.depends_on.filter(other => other !== identity) } : item))
  const kindLabel = (value: FilterDefinition['kind']) => KINDS.find(k => k.value === value)?.label ?? value
  return <Sheet open={open} onOpenChange={onOpenChange}>
    <SheetContent className='flex min-h-0 flex-col gap-0'>
      <SheetHeader className='flex min-h-12 flex-row items-center gap-2 border-b border-border py-2 pr-10 pl-3.5'>
        <Filter aria-hidden className='size-3.5 shrink-0 text-lake' />
        <div className='flex min-w-0 flex-col'>
          <SheetTitle>Filters</SheetTitle>
          <SheetDescription>Filters narrow every chart built on the same dataset. They never widen what your role can read.</SheetDescription>
        </div>
      </SheetHeader>
      <div className='min-h-0 flex-1 overflow-y-auto'>
        <section aria-labelledby='filters-current' className='flex flex-col gap-2 border-b border-divider px-3.5 pt-2.5 pb-3.5'>
          <h4 id='filters-current' className='flex items-center gap-1.5 type-body-medium text-foreground'>
            <ChevronDown aria-hidden className='size-3 text-muted-foreground' />On this dashboard
          </h4>
          <ul aria-label='Current filters' className='flex flex-col gap-1'>
            {items.map(item => {
              const follows = (item.depends_on ?? []).map(titleOf).filter(Boolean)
              return <li key={item.filter_id} className='flex min-h-[34px] items-center gap-2 rounded-md border border-border ps-2.5 pe-1'>
                <span className='flex min-w-0 flex-1 flex-col'>
                  <span className='truncate type-caption-medium text-ink-secondary'>{item.title}</span>
                  <span className='flex min-w-0 items-center gap-1 truncate type-caption text-muted-foreground'>
                    {kindLabel(item.kind)}
                    {follows.length > 0 && <><Link2 aria-hidden className='size-[11px] shrink-0' />Depends on {follows.join(', ')}</>}
                  </span>
                </span>
                <Button variant='ghost' size='icon-sm' aria-label={`Remove ${item.title}`} onClick={() => remove(item.filter_id)}><X /></Button>
              </li>
            })}
            {!items.length && <li className='type-caption text-muted-foreground'>No filters yet.</li>}
          </ul>
        </section>
        <section aria-labelledby='filters-add' className='flex flex-col gap-2.5 px-3.5 pt-2.5 pb-3.5'>
          <h4 id='filters-add' className='flex items-center gap-1.5 type-body-medium text-foreground'>
            <ChevronDown aria-hidden className='size-3 text-muted-foreground' />Add a filter
          </h4>
          <div className='grid grid-cols-2 gap-2'>
            <div className='flex min-w-0 flex-col gap-1'>
              <Label className='type-caption text-muted-foreground'>Dataset</Label>
              <Select value={datasetKey} onValueChange={value => { setDatasetKey(value); setFieldId('') }}>
                <SelectTrigger aria-label='Filter dataset' className='w-full min-w-0'><SelectValue placeholder='Choose a dataset' /></SelectTrigger>
                <SelectContent>{datasets.filter(item => item.title !== null).map(item =>
                  <SelectItem key={item.dataset_id} value={`${item.dataset_id}:${item.revision}`}>{item.title}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className='flex min-w-0 flex-col gap-1'>
              <Label className='type-caption text-muted-foreground'>Field</Label>
              <Select value={fieldId} onValueChange={value => {
                setFieldId(value)
                const chosen = fields.find(item => item.field_id === value)
                setKind(isTemporal(chosen) ? 'date_range' : isNumeric(chosen) ? 'number_range_slider' : chosen?.logical_type === 'boolean' ? 'boolean_switch' : 'multi_value')
              }}>
                <SelectTrigger aria-label='Filter field' className='w-full min-w-0'><SelectValue placeholder='Choose a field' /></SelectTrigger>
                <SelectContent>{fields.map(item => <SelectItem key={item.field_id} value={item.field_id}>{item.name}</SelectItem>)}</SelectContent>
              </Select>
            </div>
          </div>
          {field && <>
            <div role='radiogroup' aria-label='Filter type' className='grid grid-cols-2 gap-1.5'>
              {usable.map(item => <button key={item.value} type='button' role='radio' aria-checked={kind === item.value}
                onClick={() => setKind(item.value)}
                className={cn('flex flex-col gap-0.5 rounded-md border px-2.5 py-2 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  kind === item.value ? 'border-lake bg-selected' : 'border-border hover:bg-subtle')}>
                <span className='type-body-medium text-foreground'>{item.label}</span>
                <span className='type-caption text-muted-foreground'>{item.description}</span>
              </button>)}
            </div>
            <div className='flex flex-col gap-1'>
              <Label htmlFor='filter-label' className='type-caption text-muted-foreground'>Label</Label>
              <Input id='filter-label' value={title} maxLength={256} placeholder={field.name} onChange={event => setTitle(event.target.value)} aria-label='Filter label' />
            </div>
            {listKind && parents.length > 0 && <div className='flex flex-col gap-1'>
              <Label className='type-caption text-muted-foreground'>Values follow</Label>
              <Select value={parentId} onValueChange={setParentId}>
                <SelectTrigger aria-label='Values follow' className='w-full'><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_PARENT}>No other filter</SelectItem>
                  {parents.map(item => <SelectItem key={item.filter_id} value={item.filter_id}>{item.title}</SelectItem>)}
                </SelectContent>
              </Select>
              <p className='type-caption text-muted-foreground'>The list shows only values that match what is chosen in that filter.</p>
            </div>}
            <Button variant='outline' className='self-start' onClick={add} disabled={items.length >= 64}><Plus />Add {kindLabel(kind).toLowerCase()} filter</Button>
          </>}
        </section>
      </div>
      {error && <p role='alert' className='border-t border-border px-3.5 py-2 type-caption text-status-danger'>{error}</p>}
      <SheetFooter>
        <Button variant='ghost' onClick={() => onOpenChange(false)}>Cancel</Button>
        <Button disabled={saving} onClick={() => onApply(items)}>{saving ? 'Saving…' : 'Apply filters'}</Button>
      </SheetFooter>
    </SheetContent>
  </Sheet>
}
