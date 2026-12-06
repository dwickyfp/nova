import { useState } from 'react'
import {
  Bookmark as BookmarkIcon, BookmarkPlus, ChartLine, ChevronDown, ChevronRight, Ellipsis, Eye, EyeOff, Filter, Group, Hash, Image,
  Shapes, ToggleLeft, Type, X, type LucideIcon,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import type { Bookmark, ButtonElement, DashboardDefinition } from '../contracts'
import type { Element, Page } from './layout'
import { useChartDocument } from './hooks'

/**
 * D17 Selection and bookmarks: a 248 px pane on the left of the canvas.
 * Bookmarks list what a reader can jump back to (a page, its filter values and
 * which groups are shown); the selection list shows and hides items. While
 * editing, showing or hiding an item changes the draft; in view mode it only
 * changes what this reader sees until a bookmark or a reload resets it.
 */

function iconFor(element: Element): LucideIcon {
  switch (element.kind) {
    case 'visual': return ChartLine
    case 'text': return Type
    case 'image': return Image
    case 'filter': return Filter
    case 'group': return Group
    case 'button': return ToggleLeft
    case 'shape': case 'icon': case 'connector': return Shapes
    default: return Hash
  }
}

function nameOf(element: Element): string {
  if (element.name) return element.name
  if ('title' in element && typeof element.title === 'string' && element.title) return element.title
  if (element.kind === 'button') return element.tooltip || 'Toggle button'
  const kind = element.kind ?? 'item'
  return kind === 'visual' ? 'Chart' : kind[0].toUpperCase() + kind.slice(1)
}

/** "Overview · 2 filters · 3 hidden": what a bookmark brings back, in words. */
export function bookmarkCaption(bookmark: Bookmark, definition: DashboardDefinition): string {
  const page = definition.pages.find(item => item.page_id === bookmark.page_id)
  const filters = bookmark.data ?? true ? (bookmark.filters ?? []).length : null
  const hidden = bookmark.display ?? true ? (bookmark.hidden ?? []).length : null
  return [
    page ? page.title : 'Any page',
    filters === null ? null : filters ? `${filters} ${filters === 1 ? 'filter' : 'filters'}` : 'no filters',
    hidden === null ? null : hidden ? `${hidden} hidden` : 'all shown',
  ].filter(Boolean).join(' · ')
}

export function BookmarksPane({ definition, page, draft, hidden, active, canEdit, disabled, onApply, onCapture, onUpdate, onRename, onRemove,
  onCaptures, onToggle, onShowAll, onAddButton, onClose, selection, onSelect }: {
  definition: DashboardDefinition
  page: Page
  draft: boolean
  /** The ids hidden in what the reader sees now. */
  hidden: ReadonlySet<string>
  active: string | null
  canEdit: boolean
  disabled: boolean
  onApply: (bookmark: Bookmark) => void
  onCapture: () => void
  onUpdate: (bookmark: Bookmark) => void
  onRename: (bookmark: Bookmark, name: string) => void
  onRemove: (bookmark: Bookmark) => void
  onCaptures: (bookmark: Bookmark, change: { data?: boolean; display?: boolean; page?: boolean }) => void
  onToggle: (element: Element, hide: boolean) => void
  onShowAll: (show: boolean) => void
  onAddButton?: () => void
  onClose: () => void
  /** While editing, a row selects its item on the page (D17), and the selected row is marked. */
  selection?: readonly string[]
  onSelect?: (elementId: string) => void
}) {
  const bookmarks = definition.bookmarks ?? []
  const current = bookmarks.find(item => item.bookmark_id === active) ?? null
  const [renaming, setRenaming] = useState<string | null>(null)
  // Groups start open, as D17 draws them; a person can fold one away.
  const [folded, setFolded] = useState<Set<string>>(() => new Set())
  const row = (element: Element, depth: number): React.ReactNode => {
    const Icon = iconFor(element)
    const off = hidden.has(element.element_id)
    const group = element.kind === 'group'
    const expanded = !folded.has(element.element_id)
    const name = nameOf(element)
    const chosen = selection?.includes(element.element_id) ?? false
    return <li key={element.element_id}>
      <div className={cn('relative flex h-[26px] items-center gap-1.5 rounded-sm pe-1', chosen ? 'bg-selected' : 'hover:bg-subtle', off && 'text-disabled')}
        style={{ paddingInlineStart: 6 + depth * 26 }}>
        {group ? <button type='button' aria-label={expanded ? `Collapse ${name}` : `Expand ${name}`} aria-expanded={expanded}
          onClick={() => setFolded(previous => { const next = new Set(previous); if (expanded) next.add(element.element_id); else next.delete(element.element_id); return next })}
          className='relative z-10 inline-flex size-4 items-center justify-center rounded-sm text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring'>
          {expanded ? <ChevronDown aria-hidden className='size-3' /> : <ChevronRight aria-hidden className='size-3' />}
        </button> : <span aria-hidden className='size-4' />}
        <Icon aria-hidden className={cn('size-[13px] shrink-0', off ? 'text-disabled' : chosen ? 'text-lake' : 'text-muted-foreground')} />
        {onSelect ? <button type='button' aria-pressed={chosen} onClick={() => onSelect(element.element_id)}
          className={cn('min-w-0 flex-1 truncate text-start outline-none after:absolute after:inset-0 after:rounded-sm focus-visible:after:ring-2 focus-visible:after:ring-ring',
            group || chosen ? 'type-body-medium' : 'type-body', off ? 'text-disabled' : 'text-foreground')}>
          {element.kind === 'visual' && !element.name && !element.title ? <VisualName element={element as VisualRef} draft={draft} /> : name}
        </button> : <span className={cn('min-w-0 flex-1 truncate', group ? 'type-body-medium' : 'type-body', off ? 'text-disabled' : 'text-foreground')}>
          {element.kind === 'visual' && !element.name && !element.title ? <VisualName element={element as VisualRef} draft={draft} /> : name}
        </span>}
        <Button variant='ghost' size='icon-sm' className='relative z-10' aria-pressed={!off} disabled={disabled}
          aria-label={off ? `Show ${name}` : `Hide ${name}`} onClick={() => onToggle(element, !off)}>
          {off ? <EyeOff /> : <Eye />}
        </Button>
      </div>
      {group && expanded && <ul>{element.children.map(child => row(child as Element, depth + 1))}</ul>}
    </li>
  }
  // D17: the pane opens on its Bookmarks head; the header's bookmark button (or Esc) closes it. On a phone it
  // floats over the page, so it keeps its own close button there.
  return <aside aria-label='Selection and bookmarks' onKeyDown={event => { if (event.key === 'Escape' && renaming === null) { event.stopPropagation(); onClose() } }}
    className='flex w-[248px] shrink-0 flex-col border-r border-border bg-surface max-md:absolute max-md:inset-y-0 max-md:left-0 max-md:z-20 max-md:shadow-xl'>
    <div className='min-h-0 flex-1 overflow-y-auto'>
      <section aria-labelledby='bookmarks-head'>
        <div className='flex h-10 items-center gap-1.5 ps-3.5 pe-2'>
          <h3 id='bookmarks-head' className='min-w-0 flex-1 type-body-medium text-foreground'>Bookmarks</h3>
          {canEdit && <Tooltip><TooltipTrigger asChild>
            <Button variant='ghost' size='icon-sm' aria-label='Add a bookmark of this view' disabled={disabled || bookmarks.length >= 50} onClick={onCapture}><BookmarkPlus /></Button>
          </TooltipTrigger><TooltipContent>Add a bookmark of this view</TooltipContent></Tooltip>}
          <Button variant='ghost' size='icon-sm' className='md:hidden' aria-label='Close selection and bookmarks' onClick={onClose}><X /></Button>
        </div>
        {bookmarks.length ? <ul className='flex flex-col gap-px px-1.5 pb-2'>
          {bookmarks.map(bookmark => {
            const on = bookmark.bookmark_id === active
            return <li key={bookmark.bookmark_id} className={cn('group/bookmark relative flex h-10 items-center gap-2 rounded-md ps-2 pe-1', on ? 'bg-selected' : 'hover:bg-subtle')}>
              <BookmarkIcon aria-hidden className={cn('size-[13px] shrink-0', on ? 'text-lake' : 'text-muted-foreground')} />
              {renaming === bookmark.bookmark_id ? <Input autoFocus defaultValue={bookmark.name} maxLength={256} aria-label='Bookmark name'
                className='h-7 min-w-0 flex-1 type-body'
                onBlur={event => { setRenaming(null); const name = event.target.value.trim(); if (name && name !== bookmark.name) onRename(bookmark, name) }}
                onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); if (event.key === 'Escape') setRenaming(null) }} />
                : <button type='button' aria-current={on ? 'true' : undefined} onClick={() => onApply(bookmark)}
                  className='flex min-w-0 flex-1 flex-col items-start text-start outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring'>
                  <span className={cn('w-full truncate', on ? 'type-body-medium text-foreground' : 'type-body text-foreground')}>{bookmark.name}</span>
                  <span className='w-full truncate type-caption text-muted-foreground'>{bookmarkCaption(bookmark, definition)}</span>
                </button>}
              {canEdit && renaming !== bookmark.bookmark_id && <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant='ghost' size='icon-sm' aria-label={`More for ${bookmark.name}`} disabled={disabled}
                    className={cn('relative z-10', !on && 'opacity-0 group-hover/bookmark:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100')}><Ellipsis /></Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align='end'>
                  <DropdownMenuItem onSelect={() => onUpdate(bookmark)}>Update to this view</DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => setRenaming(bookmark.bookmark_id)}>Rename</DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant='destructive' onSelect={() => onRemove(bookmark)}>Delete</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>}
            </li>
          })}
        </ul> : <p className='px-3 pb-2 type-caption text-muted-foreground'>
          {canEdit ? 'Set up the view, then add a bookmark to come back to it.' : 'This dashboard has no bookmarks yet.'}
        </p>}
        {canEdit && current && <fieldset className='flex min-h-[30px] flex-wrap items-center gap-x-2.5 gap-y-1 px-3.5'>
          <legend className='sr-only'>What {current.name} brings back</legend>
          {([['data', 'Data', current.data ?? true], ['display', 'Display', current.display ?? true], ['page', 'Page', Boolean(current.page_id)]] as const)
            .map(([key, label, checked]) => <label key={key} className='flex items-center gap-[5px] type-caption text-ink-secondary'>
              <Checkbox checked={checked} disabled={disabled} onCheckedChange={value => onCaptures(current, { [key]: value === true })} />{label}
            </label>)}
        </fieldset>}
        {canEdit && onAddButton && bookmarks.length > 0 && <div className='px-3.5 py-2'>
          <Button variant='outline' size='sm' className='w-full' disabled={disabled} onClick={onAddButton}><ToggleLeft />Add a toggle button</Button>
        </div>}
      </section>
      <section aria-labelledby='selection-head' className='border-t border-border'>
        <div className='flex h-10 items-center gap-1.5 ps-3.5 pe-2'>
          <h3 id='selection-head' className='min-w-0 flex-1 type-body-medium text-foreground'>Selection</h3>
          <Tooltip><TooltipTrigger asChild><Button variant='ghost' size='icon-sm' aria-label='Show all' disabled={disabled} onClick={() => onShowAll(true)}><Eye /></Button></TooltipTrigger><TooltipContent>Show all</TooltipContent></Tooltip>
          <Tooltip><TooltipTrigger asChild><Button variant='ghost' size='icon-sm' aria-label='Hide all' disabled={disabled} onClick={() => onShowAll(false)}><EyeOff /></Button></TooltipTrigger><TooltipContent>Hide all</TooltipContent></Tooltip>
        </div>
        <ul className='flex flex-col gap-px px-1.5 pb-2'>{[...(page.elements ?? [])].reverse().filter(item => item.kind !== 'annotation').map(item => row(item, 0))}</ul>
      </section>
    </div>
    <p className='flex h-10 shrink-0 items-center truncate whitespace-nowrap border-t border-border px-3.5 type-caption text-muted-foreground'>A bookmark saves which groups are shown.</p>
  </aside>
}

/** An untitled chart is listed by its chart's own title, from the query the canvas already made. */
type VisualRef = { chart_ref: { chart_id: string; revision: number } }
function VisualName({ element, draft }: { element: VisualRef; draft: boolean }) {
  const chart = useChartDocument(element.chart_ref.chart_id, element.chart_ref.revision, draft)
  return <>{chart.data?.title || 'Chart'}</>
}

/** Bookmarks with one removed, and the toggle buttons that pointed at it trimmed (a button with no state left goes). */
export function withoutBookmark(definition: DashboardDefinition, bookmarkId: string) {
  const buttons: { page: Page; remove: string[]; update: { element_id: string; states: ButtonElement['states'] }[] }[] = []
  for (const page of definition.pages) {
    const remove: string[] = []
    const update: { element_id: string; states: ButtonElement['states'] }[] = []
    const visit = (elements: readonly Element[]) => {
      for (const element of elements) {
        if (element.kind === 'group') visit(element.children as Element[])
        if (element.kind !== 'button' || !element.states.some(state => state.bookmark_id === bookmarkId)) continue
        const states = element.states.filter(state => state.bookmark_id !== bookmarkId)
        if (states.length) update.push({ element_id: element.element_id, states })
        else remove.push(element.element_id)
      }
    }
    visit(page.elements ?? [])
    if (remove.length || update.length) buttons.push({ page, remove, update })
  }
  return { bookmarks: (definition.bookmarks ?? []).filter(item => item.bookmark_id !== bookmarkId), buttons }
}
