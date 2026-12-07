import { useId, useState } from 'react'
import { Funnel, Link2 } from 'lucide-react'
import { Checkbox } from '@/components/ui/checkbox'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { ChartDefinition, DashboardDefinition, FieldMapping, Interaction, Operation, Page } from '../contracts'
import { cellLabel } from '../charts/chart-query'
import { drillDimension } from '../charts/drill'
import { cn } from '@/lib/utils'
import { Segmented } from '../lake-kit'
import { optionContext, shownOn, type FilterDefinition, type FilterValue } from './filter-model'
import { PaneFilterControl, type ValueTotal } from './filters'
import { PaneGroup, PaneTitle } from './pane-chrome'

// LakeSpace D15 "Filters, sync and cross-filter": the filters docked as a 300 px pane.
type Change = Operation['changes'][number]
type Mode = 'filter' | 'highlight' | 'none'
export type VisualItem = { element_id: string; title: string; chart?: ChartDefinition }
const NONE = '__none__'

/** Visuals on a page with their charts, in reading order. */
export function pageVisuals(page: Page, chartOf: (element: { chart_ref: { chart_id: string; revision: number } }) => ChartDefinition | undefined): VisualItem[] {
  const out: VisualItem[] = []
  const walk = (elements: NonNullable<Page['elements']>) => {
    for (const element of elements) {
      if (element.kind === 'visual') {
        const chart = chartOf(element)
        out.push({ element_id: element.element_id, title: element.title || element.name || chart?.title || 'Chart', chart })
      } else if (element.kind === 'group') walk(element.children as NonNullable<Page['elements']>)
    }
  }
  walk(page.elements ?? [])
  return out
}

/** How a selection on `source` reaches `target`: the explicit interactions, or Filter when the source has none. */
function interactionMode(definition: DashboardDefinition, source: string, target: string): Mode {
  const own = (definition.actions ?? []).filter(item => item.source_widget_id === source && (item.kind === 'filter' || item.kind === 'highlight'))
  if (!own.length) return 'filter'
  const hit = own.find(item => (item.target_widget_ids ?? []).includes(target))
  return hit ? hit.kind as Mode : 'none'
}

/** The interactions after one target changes mode; each kind keeps one action with every mapped dataset. */
function withInteraction(definition: DashboardDefinition, source: VisualItem, visuals: VisualItem[], targets: string[], mode: Mode): Interaction[] | null {
  const dimension = source.chart && drillDimension(source.chart)
  if (!source.chart || !dimension) return null
  const sourceBinding = { dataset_id: source.chart.dataset_id, dataset_revision: source.chart.dataset_revision, field_id: dimension.field_id }
  const modes = new Map(visuals.filter(item => item.element_id !== source.element_id)
    .map(item => [item.element_id, targets.includes(item.element_id) ? mode : interactionMode(definition, source.element_id, item.element_id)]))
  const others = (definition.actions ?? []).filter(item => !(item.source_widget_id === source.element_id && (item.kind === 'filter' || item.kind === 'highlight')))
  const build = (kind: 'filter' | 'highlight'): Interaction | null => {
    const targets = visuals.filter(item => modes.get(item.element_id) === kind && item.chart
      && item.chart.dataset_id === sourceBinding.dataset_id && item.chart.dataset_revision === sourceBinding.dataset_revision)
    if (!targets.length) return null
    const existing = (definition.actions ?? []).find(item => item.source_widget_id === source.element_id && item.kind === kind)
    const mappings: FieldMapping[] = [{ source: sourceBinding, target: sourceBinding }]
    return { action_id: existing?.action_id ?? crypto.randomUUID(), kind, source_widget_id: source.element_id,
      target_widget_ids: targets.map(item => item.element_id), mappings, run_on: 'select' }
  }
  const filter = build('filter')
  const highlight = build('highlight')
  // A kind with no target is dropped: the contract refuses an interaction without targets.
  return [...others, ...(filter ? [filter] : []), ...(highlight ? [highlight] : [])]
}

/** The page's first measure on a filter's dataset: the pane totals each value by it (D15). */
export function totalFor(filter: FilterDefinition, visuals: VisualItem[]): ValueTotal | undefined {
  for (const { chart } of visuals) {
    if (!chart || !filter.field || chart.dataset_id !== filter.field.dataset_id || chart.dataset_revision !== filter.field.dataset_revision) continue
    const encoding = chart.encoding as { measure?: { field_id: string; aggregation: string; format?: ValueTotal['format'] }; measures?: { field_id: string; aggregation: string; format?: ValueTotal['format'] }[] }
    const measure = encoding.measure ?? encoding.measures?.[0]
    // A calculated field needs the dashboard's calculations; a stored field totals on its own.
    if (measure && !measure.field_id.startsWith('calc:')) {
      return { measure: { field_id: measure.field_id, aggregation: measure.aggregation as ValueTotal['measure']['aggregation'] }, format: measure.format }
    }
  }
  return undefined
}

/** The interaction rows: each chart on its own, and two or more KPI cards together as "KPI cards" (D15). */
function targetRows(visuals: VisualItem[]): { key: string; title: string; names: string; items: VisualItem[] }[] {
  const kpis = visuals.filter(item => item.chart?.visual === 'kpi')
  const grouped = kpis.length > 1
  const rows = visuals.filter(item => !grouped || item.chart?.visual !== 'kpi')
    .map(item => ({ key: item.element_id, title: item.title, names: item.title, items: [item] }))
  return grouped ? [...rows, { key: 'kpi-cards', title: 'KPI cards', names: kpis.map(item => item.title).join(', '), items: kpis }] : rows
}

/** Names in a sentence: Region, City and Date. */
function listed(names: string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

type Props = {
  definition: DashboardDefinition
  page: Page
  values: Record<string, FilterValue>
  onValue: (filterId: string, value: FilterValue | undefined) => void
  draft: boolean
  readOnly: boolean
  /** May change the dashboard: Sync and interactions show, and change in edit mode only. */
  canEdit: boolean
  editing: boolean
  saving: boolean
  /** The selected visual, or in view the one a selection was made on. */
  selected: string | null
  chartOf: (element: { chart_ref: { chart_id: string; revision: number } }) => ChartDefinition | undefined
  apply: (changes: Change[]) => void
  onClose: () => void
}

export function FilterPane({ definition, page, values, onValue, draft, readOnly, canEdit, editing, saving, selected, chartOf, apply, onClose }: Props) {
  const filters = definition.filters ?? []
  const shown = filters.filter(filter => shownOn(filter, page.page_id))
  const reports = definition.pages.filter(item => (item.kind ?? 'report') === 'report')
  const [syncId, setSyncId] = useState<string | null>(null)
  const syncFilter = filters.find(item => item.filter_id === syncId) ?? shown[0] ?? filters[0]
  const visuals = pageVisuals(page, chartOf)
  const source = visuals.find(item => item.element_id === selected) ?? null
  const syncLabel = useId()
  const titleOf = (id: string) => filters.find(item => item.filter_id === id)?.title ?? 'another filter'
  const locked = saving || !editing
  const within = (parent: string | undefined) => {
    const value = parent ? values[parent] : undefined
    return value?.kind === 'members' && value.values.length ? value.values.map(cell => cellLabel(cell)).join(', ') : undefined
  }

  const replaceFilter = (next: FilterDefinition) => apply([{ op: 'filters.replace', filters: filters.map(item => item.filter_id === next.filter_id ? next : item) }])
  const syncRows = (filter: FilterDefinition) => reports.map(item => {
    const entry = filter.pages?.find(row => row.page_id === item.page_id)
    const listed = Boolean(filter.pages?.length)
    const sync = listed ? Boolean(entry && (entry.sync ?? true)) : shownOn(filter, item.page_id)
    return { page: item, sync, show: listed ? Boolean(entry && sync && (entry.show ?? true)) : sync }
  })
  const synced = filters.filter(filter => syncRows(filter).filter(row => row.sync).length > 1).map(filter => filter.title)
  const setSync = (filter: FilterDefinition, pageId: string, change: { sync?: boolean; show?: boolean }) => {
    const rows = syncRows(filter).map(row => row.page.page_id === pageId ? { ...row, ...change } : row)
      .map(row => ({ ...row, show: row.sync && row.show }))
    const pages = rows.filter(row => row.sync).map(row => ({ page_id: row.page.page_id, sync: true, show: row.show }))
    // A page scope would stop it applying elsewhere; synced pages say where it applies instead.
    replaceFilter({ ...filter, scope: filter.scope.kind === 'page' ? { kind: 'global' } : filter.scope, pages })
  }

  return <aside aria-label='Filters' className='flex min-h-0 w-full flex-col bg-surface'>
    <PaneTitle icon={<Funnel />} title='Filters' subtitle='Each filter narrows the ones under it' onClose={onClose} closeLabel='Close filters' />
    <div className='min-h-0 flex-1 overflow-y-auto'>
      <PaneGroup title='On this page'>
        {!shown.length && <p className='type-caption text-muted-foreground'>{filters.length ? 'No filter shows on this page.' : 'No filters yet.'}</p>}
        {shown.map((filter, index) => {
          const parent = filter.depends_on?.[0]
          return <div key={filter.filter_id} className='flex min-w-0 flex-col gap-1'>
            <div className='flex items-center gap-1.5'>
              <span className='min-w-0 flex-1 truncate type-caption font-medium text-ink-secondary'>{filter.title}</span>
              {parent && <span className='flex shrink-0 items-center gap-1 type-caption text-muted-foreground'>
                <Link2 aria-hidden className='size-[11px]' />Depends on {titleOf(parent)}
              </span>}
            </div>
            {readOnly ? <span className='type-body text-foreground'>{values[filter.filter_id] ? 'Set by the dashboard' : 'All'}</span>
              : <PaneFilterControl filter={filter} value={values[filter.filter_id]} draft={draft} total={totalFor(filter, visuals)} within={within(parent)}
                narrowing={optionContext(definition, filter, values)} onChange={value => onValue(filter.filter_id, value)} />}
            {canEdit && editing && index > 0 && <Select value={parent ?? NONE} disabled={saving}
              onValueChange={value => replaceFilter({ ...filter, depends_on: value === NONE ? [] : [value] })}>
              <SelectTrigger size='sm' aria-label={`${filter.title} depends on`} className='h-[26px] w-full rounded-(--radius-nav) type-caption'><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE}>Depends on no filter</SelectItem>
                {/* Only filters above it, so a chain never loops. */}
                {shown.slice(0, index).map(item => <SelectItem key={item.filter_id} value={item.filter_id}>Depends on {item.title}</SelectItem>)}
              </SelectContent>
            </Select>}
          </div>
        })}
      </PaneGroup>

      {canEdit && syncFilter && reports.length > 1 && <PaneGroup title='Sync across pages'>
        {editing && filters.length > 1 && <Select value={syncFilter.filter_id} onValueChange={setSyncId}>
          <SelectTrigger size='sm' aria-label='Filter to sync' className='h-[26px] w-full rounded-(--radius-nav)'><SelectValue /></SelectTrigger>
          <SelectContent>{filters.map(item => <SelectItem key={item.filter_id} value={item.filter_id}>{item.title}</SelectItem>)}</SelectContent>
        </Select>}
        <table aria-labelledby={syncLabel} className='w-full table-fixed'>
          <caption id={syncLabel} className='sr-only'>Pages where {syncFilter.title} applies and shows</caption>
          <thead><tr className='type-caption text-muted-foreground'>
            <th scope='col' className='text-start font-normal'>Page</th>
            <th scope='col' className='w-12 font-normal'>Sync</th>
            <th scope='col' className='w-12 font-normal'>Show</th>
          </tr></thead>
          <tbody>{syncRows(syncFilter).map(row => <tr key={row.page.page_id} className='h-[26px]'>
            <th scope='row' className='truncate text-start type-body font-normal text-foreground'>{row.page.title}</th>
            <td className='text-center'><Checkbox aria-label={`Sync ${syncFilter.title} on ${row.page.title}`} checked={row.sync} disabled={locked} className={cn(!editing && 'disabled:cursor-default disabled:opacity-100')}
              onCheckedChange={checked => setSync(syncFilter, row.page.page_id, { sync: checked === true })} /></td>
            <td className='text-center'><Checkbox aria-label={`Show ${syncFilter.title} on ${row.page.title}`} checked={row.show} disabled={locked || !row.sync} className={cn(!editing && 'disabled:cursor-default disabled:opacity-100')}
              onCheckedChange={checked => setSync(syncFilter, row.page.page_id, { show: checked === true })} /></td>
          </tr>)}</tbody>
        </table>
        <p className='type-caption text-muted-foreground'>{synced.length ? `${listed(synced)} keep${synced.length === 1 ? 's its value' : ' their values'} when you change page.`
          : 'Synced filters keep their values when you change page.'}{editing ? ' Show puts the control on that page too.' : ''}</p>
      </PaneGroup>}

      {canEdit && <PaneGroup title={source ? `When you select on ${source.title}` : 'When you select on a visual'}>
        {!source ? <p className='type-caption text-muted-foreground'>Select a chart on the canvas to choose what a click on it does to the others.</p>
          : !source.chart || !drillDimension(source.chart) ? <p className='type-caption text-muted-foreground'>Selecting values works on charts grouped by one field.</p>
            : targetRows(visuals.filter(item => item.element_id !== source.element_id)).map(row => {
              const mapped = row.items.filter(item => item.chart && source.chart && item.chart.dataset_id === source.chart.dataset_id && item.chart.dataset_revision === source.chart.dataset_revision)
              // A row of KPI cards shows the setting they share, or the first card's.
              const mode = mapped.length ? interactionMode(definition, source.element_id, mapped[0].element_id) : 'none'
              return <div key={row.key} className='flex min-w-0 items-center gap-2'>
                <span className='min-w-0 flex-1 truncate type-body text-foreground' title={mapped.length ? row.names : 'Uses another dataset'}>{row.title}</span>
                <Segmented label={`${row.title} when you select`} value={mode} disabled={locked}
                  onChange={next => {
                    if (!mapped.length || locked) return
                    const actions = withInteraction(definition, source, visuals, mapped.map(item => item.element_id), next)
                    if (actions) apply([{ op: 'actions.replace', actions }])
                  }}
                  items={[{ value: 'filter', label: 'Filter' }, { value: 'highlight', label: 'Highlight' }, { value: 'none', label: 'None' }]} />
              </div>
            })}
      </PaneGroup>}
    </div>
  </aside>
}
