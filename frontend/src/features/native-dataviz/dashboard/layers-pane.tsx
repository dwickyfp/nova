import { useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowRight, ArrowUpRight, BringToFront, ChartLine, Eye, EyeOff, Filter, GripVertical, Group, Hash, Image, Layers, Lock, LockOpen,
  MessageSquare, SendToBack, Shapes, Square, Type, X, type LucideIcon,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import type { Change } from './operations'
import * as commands from './commands'
import { ICONS } from './icons'
import * as insert from './insert'
import type { Element, Page } from './layout'

/**
 * The Layers pane (LakeSpace D12e): a 264 px pane on the left of the canvas
 * listing the page's items front to back in four groups: shapes in front,
 * visuals, behind visuals and background. Each row can be hidden or locked;
 * dragging a row reorders it, and dropping it in another group moves a shape
 * to that layer. The order toolbar acts on the selection.
 */

type Run = (command: commands.Command) => void

function iconFor(element: Element): LucideIcon {
  switch (element.kind) {
    case 'shape': return element.shape?.startsWith('callout') ? MessageSquare : element.shape?.startsWith('arrow') ? ArrowRight : element.shape === 'rect' ? Square : Shapes
    case 'icon': return ICONS[element.icon] ?? Shapes
    case 'connector': return ArrowUpRight
    case 'visual': return ChartLine
    case 'text': return Type
    case 'image': return Image
    case 'filter': return Filter
    case 'group': return Group
    default: return Hash
  }
}

/**
 * The page's top-level order after moving `id` to `position` in the list as
 * shown (front first) and into `band`: shapes take that layer, and the stored
 * order is rebuilt band by band so it reads the same as the list.
 */
export function moveLayerCommand(page: Page, id: string, band: insert.Band, position: number): commands.Command {
  const element = (page.elements ?? []).find(item => item.element_id === id)
  if (!element) return { changes: null, message: 'Only items on the page, outside a group, can be moved here' }
  const layered = insert.layered(element)
  if (!layered && band !== 'visuals') return { changes: null, message: 'Charts, filters, text and pictures stay in Visuals; move a shape instead' }
  const groups = insert.bands(page)
  const from = insert.bandOf(element)
  groups[from] = groups[from].filter(item => item.element_id !== id)
  const list = groups[band]
  list.splice(Math.max(0, Math.min(list.length, position)), 0, element)
  const order = (['background', 'behind', 'visuals', 'front'] as insert.Band[]).flatMap(key => [...groups[key]].reverse().map(item => item.element_id))
  const changes: Change[] = []
  if (layered && from !== band) {
    changes.push({ op: 'elements.update', page_id: page.page_id, updates: [{ element_id: id, set: { layer: band === 'visuals' ? null : band } }] })
  }
  const current = (page.elements ?? []).map(item => item.element_id)
  if (order.some((item, at) => item !== current[at])) changes.push({ op: 'elements.reorder', page_id: page.page_id, element_ids: order })
  if (!changes.length) return { changes: null, message: 'Already there' }
  const label = insert.BANDS.find(item => item.band === band)?.label ?? band
  return { changes, select: [id], message: `${insert.itemName(element)} is now ${position + 1} in ${label}` }
}

/** Where one step up (-1) or down (1) the list takes an item, or null at the very end. */
export function nudgeLayer(groups: Record<insert.Band, Element[]>, band: insert.Band, position: number, step: -1 | 1, layered: boolean) {
  const next = position + step
  if (next >= 0 && next < groups[band].length) return { band, position: next }
  if (!layered) return null
  // Shapes skip Visuals: that group holds charts and the shapes saved before layers existed.
  const order: insert.Band[] = ['front', 'behind', 'background']
  const at = order.indexOf(band === 'visuals' ? (step > 0 ? 'front' : 'behind') : band) + step
  const target = order[at]
  if (!target) return null
  return { band: target, position: step > 0 ? 0 : groups[target].length }
}

export function LayersPane({ page, selection, onSelect, run, disabled, onClose, nameOf = insert.itemName }: {
  page: Page; selection: readonly string[]; onSelect: (ids: string[]) => void; run: Run; disabled: boolean; onClose: () => void
  /** A chart's own title, when the editor has loaded it. */
  nameOf?: (element: Element) => string
}) {
  const groups = insert.bands(page)
  const [dragging, setDragging] = useState<string | null>(null)
  const [target, setTarget] = useState<{ band: insert.Band; position: number } | null>(null)
  const count = (page.elements ?? []).length + (page.canvas?.background ? 1 : 0)
  // A row moved with Alt+arrow into another group is drawn anew there; the keyboard stays on it.
  const refocus = useRef<string | null>(null)
  useLayoutEffect(() => {
    const id = refocus.current
    if (!id) return
    const row = document.querySelector<HTMLElement>(`[data-layer-row="${CSS.escape(id)}"] > button`)
    if (row && document.activeElement !== row) row.focus()
    if (row) refocus.current = null
  }, [page])
  const drop = () => {
    if (dragging && target) run(moveLayerCommand(page, dragging, target.band, target.position))
    setDragging(null)
    setTarget(null)
  }
  const tool = (label: string, Icon: LucideIcon, command: () => commands.Command) => <Tooltip><TooltipTrigger asChild>
    <Button variant='ghost' size='icon-sm' aria-label={label} disabled={disabled || !selection.length} onClick={() => run(command())}><Icon /></Button>
  </TooltipTrigger><TooltipContent>{label}</TooltipContent></Tooltip>
  const line = (band: insert.Band, position: number) => target && dragging && target.band === band && target.position === position
    ? <div aria-hidden className='flex h-2 items-center px-1.5'><span className='size-1.5 rounded-full bg-lake' /><span className='h-0.5 flex-1 bg-lake' /></div> : null
  return <aside aria-label='Layers' className='flex min-h-0 w-[264px] shrink-0 flex-col border-r border-border bg-surface'>
    <header className='flex h-10 shrink-0 items-center gap-1.5 ps-3.5 pe-2'>
      <Layers aria-hidden className='size-3.5 text-ink-secondary' />
      <h2 className='flex-1 type-body-medium text-foreground'>Layers</h2>
      <Button variant='ghost' size='icon-sm' aria-label='Close layers' onClick={onClose}><X /></Button>
    </header>
    <p className='px-3.5 pb-1 type-caption text-muted-foreground'>Shapes sit above visuals unless sent behind.</p>
    <div className='min-h-0 flex-1 overflow-y-auto px-1.5 py-1' onDragOver={event => { if (dragging) event.preventDefault() }} onDrop={event => { event.preventDefault(); drop() }}>
      {insert.BANDS.map(({ band, label }) => <div key={band} role='group' aria-label={label}
        onDragOver={event => { if (!dragging) return; event.preventDefault(); if (!groups[band].length) setTarget({ band, position: 0 }) }}>
        <h3 className='flex h-6 items-center px-2 pt-1.5 type-caption text-muted-foreground'>{label}</h3>
        <ul className='flex flex-col gap-px'>
          {groups[band].map((element, position) => {
            const Icon = iconFor(element)
            const selected = selection.includes(element.element_id)
            const name = nameOf(element)
            return <li key={element.element_id}>
              {line(band, position)}
              <div draggable={!disabled} data-layer-row={element.element_id}
                onDragStart={event => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', element.element_id); setDragging(element.element_id) }}
                onDragEnd={() => { setDragging(null); setTarget(null) }}
                onDragOver={event => {
                  if (!dragging) return
                  event.preventDefault()
                  const rect = event.currentTarget.getBoundingClientRect()
                  setTarget({ band, position: position + (event.clientY > rect.top + rect.height / 2 ? 1 : 0) })
                }}
                className={cn('group flex h-7 items-center gap-1.5 rounded-md border border-transparent px-1.5',
                  selected && 'border-lake bg-selected', dragging === element.element_id && 'opacity-50')}>
                <GripVertical aria-hidden className='size-3 shrink-0 cursor-grab text-disabled' />
                <button type='button' aria-pressed={selected} aria-label={`${insert.kindName(element)} ${name}`}
                  onKeyDown={event => {
                    // Alt+Up and Alt+Down move the item one row; a shape at the end of its group moves to the next shape layer.
                    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') || disabled) return
                    event.preventDefault()
                    const step = nudgeLayer(groups, band, position, event.key === 'ArrowUp' ? -1 : 1, insert.layered(element))
                    if (!step) return
                    refocus.current = element.element_id
                    run(moveLayerCommand(page, element.element_id, step.band, step.position))
                  }}
                  onClick={event => {
                  const additive = event.shiftKey || event.metaKey || event.ctrlKey
                  onSelect(additive ? selected ? selection.filter(id => id !== element.element_id) : [...selection, element.element_id] : [element.element_id])
                }} className='flex min-w-0 flex-1 items-center gap-1.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm'>
                  <Icon aria-hidden className={cn('size-[13px] shrink-0', selected ? 'text-lake' : element.hidden ? 'text-disabled' : 'text-muted-foreground')} />
                  <span className={cn('min-w-0 flex-1 truncate', selected ? 'type-body-medium text-foreground' : 'type-body', !selected && (element.hidden ? 'text-disabled' : 'text-ink-secondary'))}>{name}</span>
                </button>
                <button type='button' aria-label={`${element.hidden ? 'Show' : 'Hide'} ${name}`} aria-pressed={element.hidden ?? false} disabled={disabled}
                  onClick={() => run(commands.toggleCommand(page, [element.element_id], 'hidden'))}
                  className='flex size-5 items-center justify-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring'>
                  {element.hidden ? <EyeOff aria-hidden className='size-3 text-ink-secondary' /> : <Eye aria-hidden className='size-3 text-disabled' />}
                </button>
                <button type='button' aria-label={`${element.locked ? 'Unlock' : 'Lock'} ${name}`} aria-pressed={element.locked ?? false} disabled={disabled}
                  onClick={() => run(commands.toggleCommand(page, [element.element_id], 'locked'))}
                  className='flex size-5 items-center justify-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring'>
                  {element.locked ? <Lock aria-hidden className='size-3 text-ink-secondary' /> : <LockOpen aria-hidden className='size-3 text-disabled' />}
                </button>
              </div>
            </li>
          })}
          {line(band, groups[band].length)}
          {band === 'background' && page.canvas?.background && <li className='flex h-7 items-center gap-1.5 px-1.5'>
            <GripVertical aria-hidden className='size-3 shrink-0 text-disabled' />
            <Image aria-hidden className='size-[13px] shrink-0 text-muted-foreground' />
            <span className='min-w-0 flex-1 truncate type-body text-ink-secondary'>Page background</span>
            <Lock aria-label='Always at the back' className='size-3 text-ink-secondary' />
          </li>}
          {!groups[band].length && !(band === 'background' && page.canvas?.background) &&
            <li className='px-2 py-1 type-caption text-disabled'>{band === 'visuals' ? 'No visuals yet' : 'Nothing here'}</li>}
        </ul>
      </div>)}
    </div>
    <div className='flex shrink-0 flex-col gap-1 border-t border-border bg-subtle px-3.5 py-2.5'>
      <span className='flex items-center gap-1.5 type-caption text-ink-secondary'><Eye aria-hidden className='size-3' />In view mode</span>
      <p className='type-caption text-muted-foreground'>Shapes still overlap the visuals. A covered part of a visual takes no clicks; tooltips and cross-filters work on the parts you can see.</p>
    </div>
    <div role='toolbar' aria-label='Order' className='flex h-10 shrink-0 items-center gap-0.5 border-t border-border px-2'>
      {tool('Bring to front', BringToFront, () => commands.restackCommand(page, selection, 'front'))}
      {tool('Send to back', SendToBack, () => commands.restackCommand(page, selection, 'back'))}
      {tool('Group', Group, () => commands.groupCommand(page, selection, crypto.randomUUID()))}
      {tool('Lock', Lock, () => commands.toggleCommand(page, selection, 'locked'))}
      <span className='ms-auto type-caption text-muted-foreground tabular-nums'>{count} {count === 1 ? 'layer' : 'layers'}</span>
    </div>
  </aside>
}
