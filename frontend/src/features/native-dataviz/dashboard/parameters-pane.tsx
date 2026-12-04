import { useId, useState } from 'react'
import { GripVertical, MessageSquare, Plus, Trash2, Variable } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn } from '@/lib/utils'
import type { DashboardDefinition, FieldParameter, Operation, Page, WhatIfParameter } from '../contracts'
import { freeSpot } from './insert'
import { PaneGroup, PaneTitle } from './pane-chrome'

// LakeSpace D18 "Tooltip page and what-if parameter": the Parameters and tooltips pane.
type Change = Operation['changes'][number]
type Parameter = NonNullable<DashboardDefinition['parameters']>[number]
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const DECIMAL = /^-?\d+(\.\d+)?$/
/** Tooltip pages are small: 270 × 160 by default, at most 640 × 480. */
const TOOLTIP_SIZE = { width: 270, height: 160 }
/** D18 what-if card on the canvas. */
const CARD = { w: 356, h: 129 }

function tooltipPage(title: string): Page {
  return {
    page_id: crypto.randomUUID(), title, kind: 'tooltip', elements: [], tab_order: [],
    canvas: { size: 'custom', ...TOOLTIP_SIZE, fit: 'page', grid: { columns: 4, gutter: 8, margin: 8 } } as Page['canvas'],
  }
}

function elementsOf(page: Page): NonNullable<Page['elements']> {
  return (page.elements ?? []).flatMap(element => element.kind === 'group' ? [element, ...elementsOf({ ...page, elements: element.children as NonNullable<Page['elements']> })] : [element])
}

/** SPEC number field: a Caption label over a 26 px box, with its unit on the right. */
function NumberField({ label, value, unit, onCommit, disabled }: { label: string; value: string; unit?: string; onCommit: (value: string) => void; disabled: boolean }) {
  const id = useId()
  const [text, setText] = useState(value)
  const [shownValue, setShownValue] = useState(value)
  if (shownValue !== value) { setShownValue(value); setText(value) }
  return <div className='flex min-w-0 flex-1 flex-col gap-1'>
    <Label htmlFor={id} className='type-caption text-muted-foreground'>{label}</Label>
    <div className='flex h-[26px] items-center rounded-(--radius-nav) border border-input bg-surface pe-2 focus-within:border-lake'>
      <input id={id} inputMode='decimal' value={text} disabled={disabled} aria-invalid={!DECIMAL.test(text)}
        className='h-full min-w-0 flex-1 bg-transparent ps-2 type-body text-foreground tabular-nums outline-none'
        onChange={event => setText(event.target.value)}
        onBlur={() => { if (DECIMAL.test(text) && text !== value) onCommit(text); else setText(value) }}
        onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }} />
      {unit && <span aria-hidden className='type-caption text-muted-foreground/70'>{unit}</span>}
    </div>
  </div>
}

function WhatIf({ parameter, formulas, onChange, onRemove, onPlace, disabled }: {
  parameter: WhatIfParameter; formulas: { name: string; formula: string }[]
  onChange: (next: WhatIfParameter) => void; onRemove: () => void; onPlace: () => void; disabled: boolean
}) {
  const unit = parameter.unit === 'percent' ? '%' : undefined
  const controlId = useId()
  const set = (key: 'minimum' | 'maximum' | 'step' | 'default', value: string) => onChange({ ...parameter, [key]: { type: 'decimal', value } })
  return <PaneGroup title={`What-if · ${parameter.parameter_id}`}
    right={<Button variant='ghost' size='icon-sm' aria-label={`Remove ${parameter.parameter_id}`} disabled={disabled} onClick={onRemove}><Trash2 /></Button>}>
    <div className='flex gap-2'>
      <NumberField label='Min' value={parameter.minimum.value} unit={unit} disabled={disabled} onCommit={value => set('minimum', value)} />
      <NumberField label='Max' value={parameter.maximum.value} unit={unit} disabled={disabled} onCommit={value => set('maximum', value)} />
      <NumberField label='Step' value={parameter.step.value} unit={unit} disabled={disabled} onCommit={value => set('step', value)} />
    </div>
    <div className='flex gap-2'>
      <NumberField label='Default' value={parameter.default.value} unit={unit} disabled={disabled} onCommit={value => set('default', value)} />
      <div className='flex min-w-0 flex-[2] flex-col gap-1'>
        <Label htmlFor={controlId} className='type-caption text-muted-foreground'>Control</Label>
        <Select value={parameter.control ?? 'slider'} disabled={disabled} onValueChange={control => onChange({ ...parameter, control: control as WhatIfParameter['control'] })}>
          <SelectTrigger id={controlId} size='sm' className='h-[26px] w-full rounded-(--radius-nav)'><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value='slider'>Slider</SelectItem><SelectItem value='input'>Number box</SelectItem></SelectContent>
        </Select>
      </div>
    </div>
    {formulas.length > 0 ? formulas.map(item => <div key={item.name} className='flex flex-col gap-0.5 rounded-lg border border-border bg-subtle px-2.5 py-2'>
      <span className='type-mono text-ink-secondary'>{item.name} =</span>
      <span className='break-words type-mono text-foreground'>{item.formula}</span>
    </div>) : <p className='type-caption text-muted-foreground'>No calculated field reads [{parameter.parameter_id}] yet.</p>}
    <Button variant='ghost' size='sm' className='self-start' disabled={disabled} onClick={onPlace}><Plus />Add a what-if card</Button>
  </PaneGroup>
}

function FieldChoice({ parameter }: { parameter: FieldParameter }) {
  return <PaneGroup title={`Field parameter · ${parameter.parameter_id}`}>
    <p className='type-caption text-muted-foreground'>Lets viewers switch what {parameter.targets?.length === 1 ? 'one chart is' : 'its charts are'} split by.</p>
    {parameter.options.map(option => <div key={option.field_id} className='flex items-center gap-2'>
      <GripVertical aria-hidden className='size-3 text-muted-foreground/70' />
      <span className='min-w-0 flex-1 truncate type-mono text-foreground'>{option.field_id}</span>
      <span className='type-caption text-muted-foreground'>{option.label}</span>
    </div>)}
  </PaneGroup>
}

type Props = {
  definition: DashboardDefinition
  page: Page
  saving: boolean
  apply: (changes: Change[]) => void
  onOpenPage: (pageId: string) => void
  onClose: () => void
}

export function ParametersPane({ definition, page, saving, apply, onOpenPage, onClose }: Props) {
  const parameters = definition.parameters ?? []
  const calculations = definition.calculations ?? []
  const tooltips = definition.pages.filter(item => item.kind === 'tooltip')
  const [newName, setNewName] = useState('')
  const replace = (next: Parameter[]) => apply([{ op: 'parameters.replace', parameters: next }])
  const used = elementsOf(page).filter(element => (element.kind === 'visual' && element.tooltip_page_id) || element.kind === 'parameter').length
  const taken = new Set([...parameters.map(item => item.parameter_id), ...calculations.map(item => item.name)])
  const nameOk = NAME.test(newName) && !taken.has(newName)
  const usersOf = (tooltip: Page) => definition.pages.flatMap(item => elementsOf(item))
    .filter(element => element.kind === 'visual' && element.tooltip_page_id === tooltip.page_id)
    .map(element => element.title || element.name || 'Chart')

  return <aside aria-label='Parameters and tooltips' className='flex min-h-0 w-full flex-col bg-surface'>
    <PaneTitle icon={<Variable />} title='Parameters and tooltips'
      subtitle={used ? `Used by ${used} ${used === 1 ? 'visual' : 'visuals'} on this page` : 'Not used on this page yet'} onClose={onClose} closeLabel='Close parameters and tooltips' />
    <div className='min-h-0 flex-1 overflow-y-auto'>
      {parameters.map((parameter, index) => parameter.kind === 'fields'
        ? <FieldChoice key={parameter.parameter_id} parameter={parameter} />
        : <WhatIf key={parameter.parameter_id} parameter={parameter as WhatIfParameter} disabled={saving}
          formulas={calculations.filter(item => item.formula.includes(`[${parameter.parameter_id}]`))}
          onChange={next => replace(parameters.map((item, i) => i === index ? next : item))}
          onRemove={() => replace(parameters.filter((_, i) => i !== index))}
          onPlace={() => {
            const box = freeSpot(page, CARD.w, CARD.h)
            const result = calculations.find(item => item.formula.includes(`[${parameter.parameter_id}]`))?.name ?? null
            const title = `What if: ${parameter.title}`.slice(0, 256)
            apply([{ op: 'elements.add', page_id: page.page_id, elements: [{ kind: 'parameter', element_id: crypto.randomUUID(), name: title, title,
              parameter_id: parameter.parameter_id, result, locked: false, hidden: false, decorative: false,
              geometry: { x: box.x, y: box.y, w: box.w, h: box.h, rotation: 0 } }] }])
          }} />)}
      <PaneGroup title='New what-if parameter' defaultOpen={!parameters.length}>
        <p className='type-caption text-muted-foreground'>A number viewers move to ask “what if”. Formulas read it as [name].</p>
        <div className='flex gap-2'>
          <Input aria-label='Parameter name' placeholder='refund_cut' value={newName} className='h-[26px] type-mono'
            aria-invalid={Boolean(newName) && !nameOk} onChange={event => setNewName(event.target.value)} />
          <Button size='sm' variant='secondary' disabled={!nameOk || saving || parameters.length >= 16} onClick={() => {
            replace([...parameters, { kind: 'what_if', parameter_id: newName, title: newName.replace(/_/g, ' '), unit: 'percent',
              minimum: { type: 'decimal', value: '0' }, maximum: { type: 'decimal', value: '50' }, step: { type: 'decimal', value: '5' },
              default: { type: 'decimal', value: '0' }, control: 'slider' }])
            setNewName('')
          }}><Plus />Add</Button>
        </div>
        {newName && taken.has(newName) && <p role='alert' className='type-caption text-status-danger'>A parameter or calculated field already has this name.</p>}
      </PaneGroup>
      <PaneGroup title='Tooltip pages'>
        {!tooltips.length && <p className='type-caption text-muted-foreground'>A tooltip page shows when someone points at a chart that uses it.</p>}
        {tooltips.map(item => {
          const users = usersOf(item)
          const current = item.page_id === page.page_id
          return <button key={item.page_id} type='button' onClick={() => onOpenPage(item.page_id)} aria-current={current ? 'page' : undefined}
            className={cn('flex h-10 min-w-0 items-center gap-2 rounded-md border px-2 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring',
              current ? 'border-lake' : 'border-border hover:bg-subtle')}>
            <MessageSquare aria-hidden className={cn('size-[13px] shrink-0', current ? 'text-lake' : 'text-muted-foreground')} />
            <span className='flex min-w-0 flex-1 flex-col'>
              <span className='truncate type-body-medium text-foreground'>{item.title}</span>
              <span className='truncate type-caption text-muted-foreground'>
                {item.canvas?.width ?? TOOLTIP_SIZE.width} × {item.canvas?.height ?? TOOLTIP_SIZE.height}{users.length ? ` · ${users.join(', ')}` : ' · Not used yet'}
              </span>
            </span>
          </button>
        })}
        <Button variant='ghost' size='sm' className='self-start' disabled={saving || definition.pages.length >= 15}
          onClick={() => {
            const created = tooltipPage(`Tooltip ${tooltips.length + 1}`)
            apply([{ op: 'page.add', page: created }])
            onOpenPage(created.page_id)
          }}><Plus />New tooltip page</Button>
      </PaneGroup>
    </div>
  </aside>
}
