import { useState } from 'react'
import {
  ArrowDown, ChartBar, ChartColumn, ChartLine, ChartPie, Check, Funnel, Gauge, Image as ImageIcon, Map as MapIcon,
  MessageSquare, Plus, Shapes, Table, Type,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { ChartDefinition, DashboardDefinition, FilterTree, Operation, Page } from '../contracts'
import type { ValueSelection } from '../charts/native-chart'
import { DashboardCanvas } from './canvas'
import { mobileOrder, phoneArrow } from './frame'
import type { Element, Widget } from './layout'

type Item = { element: Element; title: string; Icon: typeof Gauge; group: 'Visuals' | 'Shapes'; on: boolean; note: string }

const VISUAL_ICONS: Record<string, typeof Gauge> = {
  kpi: Gauge, table: Table, pivot: Table, map: MapIcon, bubble_map: MapIcon, line: ChartLine, area: ChartLine,
  pie: ChartPie, donut: ChartPie, bar_list: ChartBar, bar: ChartColumn, column: ChartColumn, combo: ChartColumn,
}

/** Every item a phone could show, outermost first; groups are opened. */
function placed(elements: readonly Element[]): Element[] {
  return elements.flatMap(item => item.kind === 'group' ? placed(item.children as Element[]) : [item])
}

function plainText(element: Element): string {
  const runs = 'text' in element && element.text && typeof element.text === 'object' && 'runs' in element.text ? element.text.runs : []
  return (runs ?? []).map(run => ('text' in run ? run.text : '')).join('').trim()
}

/**
 * M16: Edit › Phone. The page's items, with what a phone shows ticked; + puts an
 * item on the phone and the tick takes it off (the web layout keeps it either
 * way). Items on the phone can be dragged, or moved with Alt+arrow keys, into
 * the phone's order. The phone beside it shows the result as one column.
 */
export function PhoneLayoutEditor({ definition, page, chartOf, contextFor, saving, apply }: {
  definition: DashboardDefinition; page: Page
  chartOf: (element: { chart_ref: { chart_id: string; revision: number } }) => ChartDefinition | undefined
  contextFor: (widget: Widget, chart: ChartDefinition) => FilterTree | undefined
  saving: boolean
  apply: (changes: Operation['changes'], message: string) => void
}) {
  const shown = mobileOrder(page)
  const onIds = shown.map(item => item.element_id)
  const hidden = new Set(page.mobile?.hidden ?? [])
  const [dragging, setDragging] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState('')

  const items: Item[] = placed(page.elements ?? []).flatMap((element): Item[] => {
    const on = onIds.includes(element.element_id)
    switch (element.kind) {
      case 'visual': {
        const chart = chartOf(element)
        const name = element.title || chart?.title || 'Untitled visual'
        return [{ element, Icon: VISUAL_ICONS[chart?.visual ?? ''] ?? ChartColumn, group: 'Visuals', on, note: on ? 'On phone' : 'Not on phone',
          title: chart?.visual === 'kpi' ? `KPI · ${name}` : name }]
      }
      case 'text': return [{ element, Icon: Type, group: 'Visuals', on, note: on ? 'On phone' : 'Not on phone', title: plainText(element) || 'Text' }]
      case 'image': return [{ element, Icon: ImageIcon, group: 'Visuals', on, note: on ? 'On phone' : 'Not on phone', title: element.alt || 'Image' }]
      case 'filter': return [{ element, Icon: Funnel, group: 'Visuals', on, note: on ? 'On phone' : 'Not on phone', title: element.title || 'Filter' }]
      case 'shape': {
        const arrow = phoneArrow(element)
        const words = plainText(element)
        const kind = arrow ? 'Arrow' : 'Callout'
        return [{ element, Icon: arrow ? ArrowDown : element.text?.runs?.length ? MessageSquare : Shapes, group: 'Shapes', on,
          title: words ? `${kind} · ${words}` : kind,
          note: on ? (arrow === 'down' ? 'Turned to point down' : 'On phone') : hidden.has(element.element_id) ? 'Hidden on phone' : 'Not on phone' }]
      }
      default: return []
    }
  })

  const save = (order: string[], nextHidden: string[], message: string) =>
    apply([{ op: 'page.mobile.set', page_id: page.page_id, mobile: { order, hidden: nextHidden } }], message)
  const add = (item: Item) => save([...onIds, item.element.element_id], [...hidden].filter(id => id !== item.element.element_id), `Show ${item.title} on phones`)
  const remove = (item: Item) => save(onIds.filter(id => id !== item.element.element_id), [...hidden, item.element.element_id], `Hide ${item.title} on phones`)
  const move = (id: string, to: number) => {
    const from = onIds.indexOf(id)
    if (from < 0 || to < 0 || to >= onIds.length || to === from) return
    const order = [...onIds]
    order.splice(to, 0, ...order.splice(from, 1))
    const title = items.find(item => item.element.element_id === id)?.title ?? 'Item'
    save(order, [...hidden], `Move ${title} on phones`)
    setAnnouncement(`${title}, ${to + 1} of ${order.length} on the phone`)
  }

  const row = (item: Item, last: boolean) => {
    const id = item.element.element_id
    const position = onIds.indexOf(id)
    return <li key={id} draggable={item.on && !saving}
      onDragStart={event => { setDragging(id); event.dataTransfer.effectAllowed = 'move' }}
      onDragEnd={() => setDragging(null)}
      onDragOver={event => { if (dragging && item.on) event.preventDefault() }}
      onDrop={event => { event.preventDefault(); if (dragging) move(dragging, position); setDragging(null) }}
      className={cn('flex h-14 items-center gap-3 px-1', !last && 'border-b border-divider', item.on && 'cursor-grab', dragging === id && 'opacity-50')}>
      <span aria-hidden className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg',
        item.on ? 'bg-lake-subtle text-lake' : 'bg-muted text-muted-foreground')}><item.Icon className='size-4' /></span>
      <span className='flex min-w-0 flex-1 flex-col gap-px'>
        <span className='truncate text-[14px] leading-5 font-medium text-foreground'>{item.title}</span>
        <span className='truncate text-xs leading-4 text-muted-foreground'>{item.note}</span>
      </span>
      {item.on
        ? <Button variant='ghost' size='icon' className='size-11 rounded-[10px] text-status-success' disabled={saving}
          aria-label={`Take ${item.title} off the phone${position >= 0 ? `, ${position + 1} of ${onIds.length}; Alt and an arrow key moves it` : ''}`}
          onClick={() => remove(item)}
          onKeyDown={event => {
            if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
            event.preventDefault()
            move(id, position + (event.key === 'ArrowUp' ? -1 : 1))
          }}><Check className='size-5' /></Button>
        : <Button variant='ghost' size='icon' className='size-11 rounded-[10px] text-lake' disabled={saving}
          aria-label={`Add ${item.title} to the phone`} onClick={() => add(item)}><Plus className='size-5' /></Button>}
    </li>
  }

  const groups = (['Visuals', 'Shapes'] as const).map(group => ({ group, list: items.filter(item => item.group === group) })).filter(entry => entry.list.length)
  return <div className='flex min-h-0 flex-1'>
    <section aria-labelledby='phone-layout-title' className='flex w-[280px] shrink-0 flex-col gap-0.5 overflow-y-auto border-e border-border bg-surface px-3 py-4'>
      <h2 id='phone-layout-title' className='type-title-section text-foreground'>Add to phone layout</h2>
      <p className='type-caption text-muted-foreground'>Tap + to add, or drag to change the order. Visuals you leave out stay on the web layout only.</p>
      {groups.map(({ group, list }) => <div key={group}>
        <h3 className='pt-2 pb-0.5 type-caption-medium text-muted-foreground'>{group}</h3>
        <ul aria-label={group} className='flex flex-col gap-0.5'>{list.map((item, index) => row(item, index === list.length - 1))}</ul>
      </div>)}
      <p role='status' aria-live='polite' className='sr-only'>{announcement}</p>
    </section>
    <section aria-label='Phone preview' className='flex min-w-0 flex-1 flex-col items-center gap-2.5 bg-muted py-4'>
      <p className='type-caption-medium text-muted-foreground'>Phone · one column</p>
      <div className='flex min-h-0 w-[300px] flex-1 flex-col overflow-hidden rounded-[28px] border border-input'>
        <DashboardCanvas definition={definition} page={page} draft editing={false} selection={[]} onSelect={() => {}}
          onArrange={() => {}} onDuplicate={() => {}} onRemove={() => {}} onEditChart={() => {}} contextFor={contextFor}
          onSelectValue={(_widget: Widget, _chart: ChartDefinition, _selection: ValueSelection) => {}} />
      </div>
    </section>
  </div>
}
