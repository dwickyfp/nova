import { Bookmark as BookmarkIcon, MousePointerClick } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { ButtonElement, DashboardDefinition } from '../contracts'
import type * as commands from './commands'
import * as insert from './insert'
import type { Page } from './layout'
import { PaneGroup, PaneTitle } from './pane-chrome'

type Token = NonNullable<ButtonElement['selected_fill']>
/** A select that leads with a swatch or an icon keeps its value beside it, not centred. */
const LEADING = 'h-[26px] w-full justify-start *:data-[slot=select-value]:flex-1'
const COUNT: Record<number, string> = { 2: 'Two', 3: 'Three', 4: 'Four' }
const TOKENS: { value: Token; label: string }[] = [
  { value: 'card', label: 'Card' }, { value: 'background', label: 'Background' }, { value: 'foreground', label: 'Text' },
  { value: 'primary', label: 'Primary' }, { value: 'brand', label: 'Brand' }, { value: 'muted', label: 'Muted' },
  { value: 'accent', label: 'Accent' }, { value: 'chart-1', label: 'Chart 1' }, { value: 'chart-2', label: 'Chart 2' },
]
// The contract's corner radii (a stored button with any other value is rejected).
const RADII = [0, 4, 8, 12, 16, 9999] as const

function TokenSelect({ label, value, onChange, disabled }: { label: string; value: Token; onChange: (value: Token) => void; disabled: boolean }) {
  return <label className='flex min-w-0 flex-1 flex-col gap-1 type-caption text-muted-foreground'>{label}
    <Select value={value} onValueChange={next => onChange(next as Token)} disabled={disabled}>
      <SelectTrigger aria-label={label} size='sm' className={LEADING}>
        <span aria-hidden className='size-3.5 shrink-0 rounded-[4px] border border-input' style={{ background: `var(--${value})` }} />
        <SelectValue />
      </SelectTrigger>
      <SelectContent>{TOKENS.map(item => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectContent>
    </Select>
  </label>
}

/**
 * D17 toggle button pane (288 px, right of the canvas): which bookmark each
 * state shows, the tooltip, the selected state's colours, the track and its
 * corners, and the name screen readers hear.
 */
export function ButtonPanel({ page, element, definition, run, disabled, onClose }: {
  page: Page
  element: ButtonElement
  definition: DashboardDefinition
  run: (command: commands.Command) => void
  disabled: boolean
  onClose: () => void
}) {
  const bookmarks = definition.bookmarks ?? []
  const patch = (set: Parameters<typeof insert.propertyCommand>[2], message: string) =>
    run(insert.propertyCommand(page, element.element_id, set, message))
  const track = (element.style?.fill && 'token' in element.style.fill ? element.style.fill.token : 'foreground') as Token
  return <aside aria-label='Toggle button' className='flex min-h-0 w-full flex-col'>
    <PaneTitle icon={<MousePointerClick />} title={`Button · ${element.states.map(state => state.label).join(' / ')}`}
      subtitle={`${COUNT[element.states.length] ?? element.states.length} states · switches bookmarks`} onClose={onClose} closeLabel='Close button pane' />
    <div className='min-h-0 flex-1 overflow-y-auto'>
      <PaneGroup title='Action'>
        {/* A toggle button has one action today; the select names it as D17 draws it. */}
        <label className='flex flex-col gap-1 type-caption text-muted-foreground'>Type
          <Select value='bookmark' disabled={disabled}>
            <SelectTrigger aria-label='Action type' size='sm' className={LEADING}><BookmarkIcon className='text-muted-foreground' /><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value='bookmark'>Bookmark</SelectItem></SelectContent>
          </Select>
        </label>
        <div className='grid grid-cols-2 gap-2'>
          {element.states.map((state, index) => <label key={state.bookmark_id} className='flex min-w-0 flex-col gap-1 type-caption text-muted-foreground'>{state.label}
            <Select value={state.bookmark_id} disabled={disabled} onValueChange={id => {
              if (element.states.some((other, at) => at !== index && other.bookmark_id === id)) return
              patch({ states: element.states.map((item, at) => at === index ? { ...item, bookmark_id: id } : item) }, `${state.label} now shows another bookmark`)
            }}>
              <SelectTrigger aria-label={`Bookmark for ${state.label}`} size='sm' className='h-[26px] w-full'><SelectValue /></SelectTrigger>
              <SelectContent>{bookmarks.map(item => <SelectItem key={item.bookmark_id} value={item.bookmark_id}>{item.name}</SelectItem>)}</SelectContent>
            </Select>
          </label>)}
        </div>
        <label className='flex flex-col gap-1 type-caption text-muted-foreground'>Tooltip
          <Input key={element.tooltip} defaultValue={element.tooltip ?? ''} maxLength={256} disabled={disabled} className='h-[26px] type-body'
            onBlur={event => { if (event.target.value !== (element.tooltip ?? '')) patch({ tooltip: event.target.value }, 'Changed the tooltip') }} />
        </label>
      </PaneGroup>
      <PaneGroup title='Selected state'>
        <div className='flex gap-2'>
          <TokenSelect label='Fill' value={element.selected_fill ?? 'card'} disabled={disabled} onChange={value => patch({ selected_fill: value }, 'Changed the selected fill')} />
          <TokenSelect label='Text' value={element.selected_text ?? 'foreground'} disabled={disabled} onChange={value => patch({ selected_text: value }, 'Changed the selected text colour')} />
        </div>
      </PaneGroup>
      <PaneGroup title='Button style'>
        <div className='flex gap-2'>
          <TokenSelect label='Track' value={track} disabled={disabled}
            onChange={value => run(insert.styleCommand(page, [element.element_id], { fill: { kind: 'solid', token: value, opacity: 100 } }, 'Changed the track'))} />
          <label className='flex min-w-0 flex-1 flex-col gap-1 type-caption text-muted-foreground'>Corner radius
            <Select value={String(element.style?.radius ?? 8)} disabled={disabled}
              onValueChange={value => run(insert.styleCommand(page, [element.element_id], { radius: Number(value) as (typeof RADII)[number] }, 'Changed the corners'))}>
              <SelectTrigger aria-label='Corner radius' size='sm' className='h-[26px] w-full'><SelectValue /></SelectTrigger>
              <SelectContent>{RADII.map(value => <SelectItem key={value} value={String(value)}>{value === 9999 ? 'Pill' : `${value} px`}</SelectItem>)}</SelectContent>
            </Select>
          </label>
        </div>
      </PaneGroup>
      <PaneGroup title='Alt text' defaultOpen={false}>
        <Input key={element.name} defaultValue={element.name ?? ''} maxLength={256} aria-label='Alt text' disabled={disabled} className='h-[26px] type-body'
          onBlur={event => { if (event.target.value.trim() && event.target.value !== element.name) patch({ name: event.target.value.trim() }, 'Changed the alt text') }} />
      </PaneGroup>
    </div>
    <p className='shrink-0 border-t border-border bg-subtle px-3.5 py-2.5 type-caption text-muted-foreground'>In view mode a click runs the action. While editing, hold Ctrl and click.</p>
  </aside>
}
