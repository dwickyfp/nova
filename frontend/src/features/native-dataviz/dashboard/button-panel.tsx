import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { ButtonElement, DashboardDefinition } from '../contracts'
import type * as commands from './commands'
import * as insert from './insert'
import type { Page } from './layout'

type Token = NonNullable<ButtonElement['selected_fill']>
const TOKENS: { value: Token; label: string }[] = [
  { value: 'card', label: 'Card' }, { value: 'background', label: 'Background' }, { value: 'foreground', label: 'Text' },
  { value: 'primary', label: 'Primary' }, { value: 'brand', label: 'Brand' }, { value: 'muted', label: 'Muted' },
  { value: 'accent', label: 'Accent' }, { value: 'chart-1', label: 'Chart 1' }, { value: 'chart-2', label: 'Chart 2' },
]
const RADII = [0, 4, 6, 8, 12, 9999]

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return <section className='space-y-2 border-b border-border px-4 py-3'>
    <h4 className='type-caption-medium text-ink-secondary'>{title}</h4>
    {children}
  </section>
}

function TokenSelect({ label, value, onChange, disabled }: { label: string; value: Token; onChange: (value: Token) => void; disabled: boolean }) {
  return <label className='flex min-w-0 flex-1 flex-col gap-1 type-caption text-muted-foreground'>{label}
    <Select value={value} onValueChange={next => onChange(next as Token)} disabled={disabled}>
      <SelectTrigger aria-label={label} size='sm' className='h-[26px] w-full'>
        <span aria-hidden className='size-3 shrink-0 rounded-[3px] border border-border' style={{ background: `var(--${value})` }} />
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
    <div className='flex h-[52px] shrink-0 items-center gap-2 border-b border-border ps-4 pe-2'>
      <div className='min-w-0 flex-1'>
        <h3 className='truncate type-body-medium text-foreground'>Button · {element.states.map(state => state.label).join(' / ')}</h3>
        <p className='truncate type-caption text-muted-foreground'>{element.states.length} states · switches bookmarks</p>
      </div>
      <Button variant='ghost' size='icon-sm' aria-label='Close button pane' onClick={onClose}><X /></Button>
    </div>
    <div className='min-h-0 flex-1 overflow-y-auto'>
      <Section title='Action'>
        <p className='type-caption text-muted-foreground'>Type <span className='type-body text-foreground'>Bookmark</span></p>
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
      </Section>
      <Section title='Selected state'>
        <div className='flex gap-2'>
          <TokenSelect label='Fill' value={element.selected_fill ?? 'card'} disabled={disabled} onChange={value => patch({ selected_fill: value }, 'Changed the selected fill')} />
          <TokenSelect label='Text' value={element.selected_text ?? 'foreground'} disabled={disabled} onChange={value => patch({ selected_text: value }, 'Changed the selected text colour')} />
        </div>
      </Section>
      <Section title='Button style'>
        <div className='flex gap-2'>
          <TokenSelect label='Track' value={track} disabled={disabled}
            onChange={value => run(insert.styleCommand(page, [element.element_id], { fill: { kind: 'solid', token: value, opacity: 100 } }, 'Changed the track'))} />
          <label className='flex min-w-0 flex-1 flex-col gap-1 type-caption text-muted-foreground'>Corner radius
            <Select value={String(element.style?.radius ?? 8)} disabled={disabled}
              onValueChange={value => run(insert.styleCommand(page, [element.element_id], { radius: Number(value) }, 'Changed the corners'))}>
              <SelectTrigger aria-label='Corner radius' size='sm' className='h-[26px] w-full'><SelectValue /></SelectTrigger>
              <SelectContent>{RADII.map(value => <SelectItem key={value} value={String(value)}>{value === 9999 ? 'Pill' : `${value} px`}</SelectItem>)}</SelectContent>
            </Select>
          </label>
        </div>
      </Section>
      <Section title='Alt text'>
        <Input key={element.name} defaultValue={element.name ?? ''} maxLength={256} aria-label='Alt text' disabled={disabled} className='h-[26px] type-body'
          onBlur={event => { if (event.target.value.trim() && event.target.value !== element.name) patch({ name: event.target.value.trim() }, 'Changed the alt text') }} />
      </Section>
    </div>
    <p className='shrink-0 px-4 py-3 type-caption text-muted-foreground'>In view mode a click runs the action. While editing, hold Ctrl and click.</p>
  </aside>
}
