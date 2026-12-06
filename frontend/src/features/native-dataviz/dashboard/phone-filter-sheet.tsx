import { useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight, Funnel, MousePointerClick, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet'
import { Switch } from '@/components/ui/switch'
import type { ChartDefinition, DashboardDefinition, Operation, Page } from '../contracts'
import { cellLabel } from '../charts/chart-query'
import { defaultValue, optionContext, shownOn, type FilterDefinition, type FilterValue } from './filter-model'
import { pageVisuals, totalFor } from './filter-pane'
import { PaneFilterControl, plural } from './filters'

type Values = Record<string, FilterValue>

/** What a filter is set to, in the row's words: "All Java", "All cities", "Last 30 days". */
function summary(filter: FilterDefinition, value: FilterValue | undefined): string {
  // An empty single choice reads "All"; an empty checklist names what it lists.
  const all = filter.kind === 'single_value' ? 'All' : `All ${plural(filter.title)}`
  if (!value) return all
  switch (value.kind) {
    case 'members':
      if (!value.values.length) return all
      if (value.values.length > 1) return `${value.values.length} selected`
      // One region, store or city: everything in it.
      return filter.kind === 'single_value' ? `All ${cellLabel(value.values[0])}` : cellLabel(value.values[0])
    case 'relative': {
      const span = value.count === 1 ? value.unit : `${value.count} ${value.unit}s`
      return value.mode === 'to_date' ? `${value.unit[0].toUpperCase()}${value.unit.slice(1)} to date`
        : `${value.mode === 'previous' ? 'Previous' : 'Last'} ${span}`
    }
    case 'range': return [value.from, value.to].map(cell => cell === null ? '…' : cellLabel(cell)).join(' to ')
    case 'text': return value.value || 'All'
    case 'boolean': return value.value === null ? 'No value' : value.value ? 'True' : 'False'
  }
}

const sameValue = (a: FilterValue | undefined, b: FilterValue | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/** "Overview, Stores, Refunds and Funnel". */
function listed(names: string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/**
 * M11: on a phone the filters are one row of 36 px chips that scrolls sideways:
 * Filters (N) with the number of filters on the page, then each filter's value. Every chip opens the M13 sheet; a chart
 * selection keeps its own chip with a clear button.
 */
export function PhoneFilterChips({ definition, pageId, values, crossFilters, onOpen, onClearCross }: {
  definition: DashboardDefinition; pageId: string; values: Values
  crossFilters: { label: string }[]; onOpen: () => void; onClearCross: (index: number) => void
}) {
  const filters = (definition.filters ?? []).filter(filter => shownOn(filter, pageId))
  if (!filters.length && !crossFilters.length) return null
  const chip = 'inline-flex h-9 shrink-0 items-center gap-1.5 rounded-[10px] border border-border bg-surface px-3 type-body text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring'
  return <div role='toolbar' aria-label='Dashboard filters' className='flex shrink-0 gap-1.5 overflow-x-auto px-4 py-2 [scrollbar-width:none]'>
    {filters.length > 0 && <button type='button' className={chip} onClick={onOpen}><Funnel aria-hidden className='size-3.5 text-muted-foreground' />Filters ({filters.length})</button>}
    {filters.map(filter => <button key={filter.filter_id} type='button' className={chip} onClick={onOpen}
      aria-label={`${filter.title}: ${summary(filter, values[filter.filter_id])}`}>{summary(filter, values[filter.filter_id])}</button>)}
    {crossFilters.map((cross, index) => <span key={`${cross.label}:${index}`} className={`${chip} border-transparent bg-selected pe-1 text-lake`}>
      <MousePointerClick aria-hidden className='size-3.5' /><span className='max-w-48 truncate'>Selected · {cross.label}</span>
      <button type='button' className='inline-flex size-7 items-center justify-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring'
        aria-label={`Clear selection ${cross.label}`} onClick={() => onClearCross(index)}><X aria-hidden className='size-3.5' /></button>
    </span>)}
  </div>
}

/**
 * M13: on a phone the Filters pane is a sheet from the bottom. Each filter is a
 * 56 px row with its value; a tap opens its control. Choices apply together
 * with Show results, so the charts run once.
 */
export function PhoneFilterSheet({ definition, page, values, onValue, draft, canEdit, editing, saving, chartOf, apply, onClose }: {
  definition: DashboardDefinition; page: Page; values: Values; onValue: (filterId: string, value: FilterValue | undefined) => void
  draft: boolean; canEdit: boolean; editing: boolean; saving: boolean
  chartOf: (element: { chart_ref: { chart_id: string; revision: number } }) => ChartDefinition | undefined
  apply: (changes: Operation['changes']) => void; onClose: () => void
}) {
  const filters = (definition.filters ?? []).filter(filter => shownOn(filter, page.page_id))
  const reports = definition.pages.filter(item => (item.kind ?? 'report') === 'report')
  const [staged, setStaged] = useState<Values>(values)
  const [open, setOpen] = useState<string | null>(null)
  useEffect(() => { setStaged(values) }, [values])
  const visuals = pageVisuals(page, chartOf)
  const current = filters.find(filter => filter.filter_id === open)
  const titleOf = (id: string) => definition.filters?.find(item => item.filter_id === id)?.title.toLowerCase() ?? 'another filter'
  // On when every filter keeps its value on every report page.
  const everywhere = (definition.filters ?? []).length > 0 && (definition.filters ?? []).every(filter =>
    !filter.pages?.length || reports.every(item => filter.pages?.some(row => row.page_id === item.page_id && (row.sync ?? true))))
  const setEverywhere = (on: boolean) => apply([{ op: 'filters.replace', filters: (definition.filters ?? []).map(filter => ({
    ...filter, scope: filter.scope.kind === 'page' ? { kind: 'global' as const } : filter.scope,
    pages: on ? [] : [{ page_id: page.page_id, sync: true, show: true }],
  })) }])
  const showResults = () => {
    for (const filter of definition.filters ?? []) {
      if (!sameValue(staged[filter.filter_id], values[filter.filter_id])) onValue(filter.filter_id, staged[filter.filter_id])
    }
    onClose()
  }
  const reset = () => setStaged(Object.fromEntries((definition.filters ?? []).flatMap(filter => {
    const value = defaultValue(filter)
    return value ? [[filter.filter_id, value]] : []
  })))

  return <Sheet open onOpenChange={next => { if (!next) onClose() }}>
    <SheetContent side='bottom' showCloseButton={false} aria-describedby={undefined}
      // The sheet itself takes focus, so no control shows a ring until the keyboard moves.
      onOpenAutoFocus={event => { event.preventDefault(); (event.currentTarget as HTMLElement).focus() }}
      className='flex h-[min(600px,92dvh)] flex-col gap-0 rounded-t-[20px] outline-none border-t-0 bg-surface p-0 text-foreground'>
      <span className='flex h-5 shrink-0 items-center justify-center'><span aria-hidden className='h-[5px] w-9 rounded-[3px] bg-input' /></span>
      <div className='flex h-11 shrink-0 items-center ps-5 pe-2'>
        {current && <Button variant='ghost' size='icon' className='-ms-3 size-11 rounded-[10px] text-ink-secondary' aria-label='All filters' onClick={() => setOpen(null)}><ChevronLeft className='size-5' /></Button>}
        <SheetTitle className='min-w-0 flex-1 truncate type-title-page text-foreground'>{current ? current.title : `Filters (${filters.length})`}</SheetTitle>
        <SheetDescription className='sr-only'>Choose values, then show the results.</SheetDescription>
        <Button variant='ghost' size='icon' className='size-11 rounded-[10px] text-ink-secondary' aria-label='Close filters' onClick={onClose}><X className='size-5' /></Button>
      </div>
      <div className='flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-3 pt-1'>
        {current ? <div className='flex flex-col gap-2 pb-4'>
          <PaneFilterControl filter={current} value={staged[current.filter_id]} draft={draft} total={totalFor(current, visuals)}
            narrowing={optionContext(definition, current, staged)}
            onChange={value => setStaged(state => { const next = { ...state }; if (value) next[current.filter_id] = value; else delete next[current.filter_id]; return next })} />
        </div> : <>
          <ul aria-label='Filters' className='flex flex-col gap-0.5'>
            {filters.map((filter, index) => {
              const parent = filter.depends_on?.[0]
              return <li key={filter.filter_id} className={index < filters.length - 1 ? 'h-14 border-b border-divider' : 'h-14'}>
                <button type='button' onClick={() => setOpen(filter.filter_id)}
                  className='flex h-full w-full items-center gap-3 rounded-sm px-1 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring'>
                  <span className='flex min-w-0 flex-1 flex-col gap-px'>
                    <span className='truncate text-[14px] leading-5 font-medium text-foreground'>{filter.title}</span>
                    {parent && <span className='truncate text-xs leading-4 text-muted-foreground'>Narrows to the {titleOf(parent)}</span>}
                  </span>
                  <span className='shrink-0 type-body text-ink-secondary'>{summary(filter, staged[filter.filter_id])}</span>
                  <ChevronRight aria-hidden className='size-4 shrink-0 text-muted-foreground' />
                </button>
              </li>
            })}
          </ul>
          {reports.length > 1 && <label className='flex min-h-[60px] items-center gap-3 px-1'>
            <span className='flex min-w-0 flex-1 flex-col gap-px'>
              <span className='type-body-medium text-foreground'>Same filters on every page</span>
              <span className='type-caption text-muted-foreground'>{listed(reports.map(item => item.title))}</span>
            </span>
            {/* Where filters apply is part of the dashboard: it changes only while editing it. */}
            <Switch checked={everywhere} disabled={!canEdit || !editing || saving} onCheckedChange={on => setEverywhere(on === true)}
              // Read-only here, but drawn at full strength as M13 draws it: it reports the dashboard's setting.
              className='disabled:cursor-default disabled:opacity-100' />
          </label>}
        </>}
      </div>
      <div className='flex shrink-0 gap-2 px-3 pt-1 pb-[34px]'>
        <Button variant='outline' className='h-11 flex-1 rounded-[10px] border-input bg-surface text-[14px] leading-5 font-medium' onClick={reset}>Reset</Button>
        <Button className='h-11 flex-1 rounded-[10px] text-[14px] leading-5 font-medium' onClick={showResults}>Show results</Button>
      </div>
    </SheetContent>
  </Sheet>
}
