import { useEffect, useState } from 'react'
import {
  AlignCenter, AlignLeft, AlignRight, ArrowUpRight, BringToFront, ChevronDown, ChevronRight, Crosshair, Layers, Link2, Pin, SendToBack, Shapes, X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { Segmented } from '../lake-kit'
import type { ConnectorElement, ElementPatch, ShapeElement, Stroke } from '../contracts'
import { index } from './authoring'
import * as commands from './commands'
import * as insert from './insert'
import type { Element, Page } from './layout'
import { ShapeTile } from './insert-menu'
import { SHAPE_GROUPS, SHAPES, shapeName, shapeOutline, type ShapeKind } from './shapes'

/** The shape's outline as a 16 px glyph, beside its name. */
function ShapeGlyph({ kind }: { kind: ShapeKind }) {
  const { d, open } = shapeOutline(kind, 16, 12)
  return <svg aria-hidden width={16} height={12} viewBox='0 0 16 12' className='shrink-0 overflow-visible text-ink-secondary'>
    <path d={d} fill={open ? 'none' : 'currentColor'} fillOpacity={0.15} stroke='currentColor' strokeWidth={1} strokeLinejoin='round' />
  </svg>
}

/**
 * The right-hand pane for one selected shape (LakeSpace D12b, 300 wide) or
 * connector (D13, 288 wide): type, fill, outline, words, size and rotation,
 * arrange and the card it is pinned to; for a line its path, line, ends,
 * label and the cards it is attached to. Every change is one saved operation.
 */

type Run = (command: commands.Command) => void

const SWATCHES: insert.Token[] = ['chart-1', 'foreground', 'chart-4', 'chart-2', 'chart-5', 'muted-foreground', 'card']
const LAYER_WORDS: Record<insert.Band, string> = { front: 'in front of visuals', visuals: 'among the visuals', behind: 'behind visuals', background: 'in the background' }
const SIDE_WORDS = { auto: 'Nearest anchor', n: 'Top anchor', e: 'Right anchor', s: 'Bottom anchor', w: 'Left anchor' } as const

function PaneGroup({ title, children }: { title: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(true)
  const id = `pane-${title.toLowerCase().replace(/\W+/g, '-')}`
  return <section className='border-b border-border'>
    <button type='button' aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}
      className='flex h-10 w-full items-center gap-1.5 px-3.5 type-body-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring'>
      {open ? <ChevronDown aria-hidden className='size-3.5 text-muted-foreground' /> : <ChevronRight aria-hidden className='size-3.5 text-muted-foreground' />}{title}
    </button>
    {open && <div id={id} className='flex flex-col gap-2 px-3.5 pb-3.5'>{children}</div>}
  </section>
}

function Labelled({ id, label, children, className }: { id: string; label: string; children: React.ReactNode; className?: string }) {
  return <div className={cn('flex min-w-0 flex-1 flex-col gap-1', className)}><Label htmlFor={id} className='type-caption text-muted-foreground'>{label}</Label>{children}</div>
}

/** A number field with a unit that saves on Enter or when you leave it. */
function NumberField({ id, label, value, unit, min, max, onCommit, disabled }: {
  id: string; label: string; value: number; unit?: string; min: number; max: number; onCommit: (value: number) => void; disabled?: boolean
}) {
  const [draft, setDraft] = useState(String(value))
  useEffect(() => setDraft(String(value)), [value])
  const commit = () => {
    const next = Number(draft)
    if (!Number.isFinite(next)) return setDraft(String(value))
    const clamped = Math.round(Math.min(max, Math.max(min, next)))
    setDraft(String(clamped))
    if (clamped !== value) onCommit(clamped)
  }
  return <Labelled id={id} label={label}>
    <div className='relative'>
      <Input id={id} inputMode='numeric' value={draft} disabled={disabled} className={cn('tabular-nums', unit && 'pe-7')}
        onChange={event => setDraft(event.target.value)} onBlur={commit}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); commit() } if (event.key === 'Escape') setDraft(String(value)) }} />
      {unit && <span aria-hidden className='pointer-events-none absolute end-2.5 top-1/2 -translate-y-1/2 type-caption text-muted-foreground'>{unit}</span>}
    </div>
  </Labelled>
}

function TokenPick({ id, label, value, onChange, disabled }: { id: string; label: string; value: insert.Token | undefined; onChange: (token: insert.Token) => void; disabled?: boolean }) {
  return <Labelled id={id} label={label}>
    <Select value={value} onValueChange={next => onChange(next as insert.Token)} disabled={disabled}>
      <SelectTrigger id={id} className='w-full'><SelectValue placeholder='Choose' /></SelectTrigger>
      <SelectContent>{insert.TOKENS.map(item => <SelectItem key={item.token} value={item.token}>
        <span className='flex items-center gap-2'><span aria-hidden className='size-3.5 rounded-sm border border-border' style={{ background: `var(--${item.token})` }} />{item.label}</span>
      </SelectItem>)}</SelectContent>
    </Select>
  </Labelled>
}

function PaneHead({ icon, title, subtitle, onClose }: { icon: React.ReactNode; title: string; subtitle: string; onClose: () => void }) {
  return <header className='flex h-12 shrink-0 items-center gap-2.5 border-b border-border ps-3.5 pe-2'>
    <span aria-hidden className='text-lake [&_svg]:size-3.5'>{icon}</span>
    <div className='flex min-w-0 flex-1 flex-col'>
      <h2 className='truncate type-body-medium text-foreground'>{title}</h2>
      <p className='truncate type-caption text-muted-foreground'>{subtitle}</p>
    </div>
    <Button variant='ghost' size='icon-sm' aria-label={`Close ${title.toLowerCase()} pane`} onClick={onClose}><X /></Button>
  </header>
}

function ArrangeRow({ page, id, locked, run, disabled }: { page: Page; id: string; locked: boolean; run: Run; disabled: boolean }) {
  const tool = (label: string, icon: React.ReactNode, command: () => commands.Command) => <Tooltip><TooltipTrigger asChild>
    <Button variant='ghost' size='icon-sm' aria-label={label} disabled={disabled} onClick={() => run(command())}>{icon}</Button>
  </TooltipTrigger><TooltipContent>{label}</TooltipContent></Tooltip>
  return <div className='flex items-center gap-0.5'>
    {tool('Bring to front', <BringToFront />, () => commands.restackCommand(page, [id], 'front'))}
    {tool('Send to back', <SendToBack />, () => commands.restackCommand(page, [id], 'back'))}
    {tool('Send behind visuals', <Layers />, () => insert.bandCommand(page, [id], 'behind'))}
    <span className='ms-auto flex items-center gap-2'>
      <Label htmlFor={`lock-${id}`} className='type-caption text-ink-secondary'>Lock</Label>
      <Switch id={`lock-${id}`} checked={locked} disabled={disabled} onCheckedChange={() => run(commands.toggleCommand(page, [id], 'locked'))} />
    </span>
  </div>
}

export function ShapePanel({ page, shape, run, disabled, onClose, nameOf = insert.itemName }: {
  page: Page; shape: ShapeElement; run: Run; disabled: boolean; onClose: () => void; nameOf?: (element: Element) => string
}) {
  const id = shape.element_id
  const patch = (set: ElementPatch, message: string) => run(insert.propertyCommand(page, id, set, message))
  const kind = (shape.shape ?? 'rect') as ShapeKind
  const style = shape.style ?? {}
  const fill = style.fill && 'token' in style.fill ? style.fill : null
  const stroke = style.stroke ?? null
  const text = shape.text_style ?? { size: 13, token: 'foreground' as const, align: 'center' as const }
  const words = (shape.text?.runs ?? []).map(run_ => 'text' in run_ ? run_.text : '').join('')
  const [lockRatio, setLockRatio] = useState(true)
  const [changing, setChanging] = useState(false)
  const changeKind = (next: ShapeKind) => { if (next !== kind) patch({ shape: next, adjust: [] }, `Changed to a ${shapeName(next).toLowerCase()}`) }
  const box = shape.geometry
  const pinned = shape.pinned_to ? index(page).get(shape.pinned_to)?.element : undefined
  const setStyle = (change: Partial<NonNullable<ShapeElement['style']>>, message: string) => patch({ style: { ...style, ...change } }, message)
  const setStroke = (change: Partial<Stroke> | null, message: string) =>
    setStyle({ stroke: change === null ? null : { token: stroke?.token ?? 'card', width: stroke?.width ?? 2, dash: stroke?.dash ?? 'solid', ...change } }, message)
  const resize = (w: number, h: number, message: string) => patch({ geometry: { ...box, w, h } }, message)
  return <aside aria-label='Shape' className='flex min-h-0 w-full flex-col bg-surface'>
    <PaneHead icon={<Shapes />} title='Shape' subtitle={`${shapeName(kind)} · ${LAYER_WORDS[insert.bandOf(shape)]}`} onClose={onClose} />
    <div className='min-h-0 flex-1 overflow-y-auto'>
      <PaneGroup title='Type'>
        <div className='flex items-center gap-2'>
        <Select value={kind} disabled={disabled} onValueChange={value => changeKind(value as ShapeKind)}>
          <SelectTrigger aria-label='Shape type' className='min-w-0 flex-1'><ShapeGlyph kind={kind} /><SelectValue /></SelectTrigger>
          <SelectContent className='max-h-80'>
            {SHAPE_GROUPS.map(group => (Object.keys(SHAPES) as ShapeKind[]).filter(item => SHAPES[item].group === group)
              .map(item => <SelectItem key={item} value={item}>{SHAPES[item].name}</SelectItem>))}
            {!SHAPES[kind]?.group && <SelectItem value={kind}>{shapeName(kind)}</SelectItem>}
          </SelectContent>
        </Select>
        <Popover open={changing} onOpenChange={setChanging}>
          <PopoverTrigger asChild><Button variant='ghost' size='sm' className='shrink-0 type-caption' disabled={disabled}>Change shape</Button></PopoverTrigger>
          <PopoverContent align='end' className='w-[300px] p-2'>
            {SHAPE_GROUPS.map(group => <div key={group} role='group' aria-label={group} className='flex flex-col gap-1 pb-1'>
              <span className='px-1 type-caption text-muted-foreground'>{group}</span>
              <div className='flex flex-wrap gap-0.5'>
                {(Object.keys(SHAPES) as ShapeKind[]).filter(item => SHAPES[item].group === group)
                  .map(item => <ShapeTile key={item} kind={item} onPick={() => { setChanging(false); changeKind(item) }} />)}
              </div>
            </div>)}
          </PopoverContent>
        </Popover>
        </div>
      </PaneGroup>
      <PaneGroup title='Fill'>
        <Segmented label='Fill' value={fill ? 'solid' : 'none'} items={[{ value: 'solid', label: 'Solid' }, { value: 'none', label: 'None' }]}
          onChange={value => setStyle({ fill: value === 'none' ? null : { kind: 'solid', token: fill?.token ?? 'chart-1', opacity: 100 } }, value === 'none' ? 'Fill removed' : 'Fill added')} />
        <div role='radiogroup' aria-label='Fill colour' className='flex items-center gap-1.5'>
          {SWATCHES.map(token => <button key={token} type='button' role='radio' aria-checked={fill?.token === token} disabled={disabled}
            aria-label={insert.TOKENS.find(item => item.token === token)?.label ?? token}
            onClick={() => setStyle({ fill: { kind: 'solid', token, opacity: fill?.opacity ?? 100 } }, 'Fill colour changed')}
            className={cn('flex size-6 items-center justify-center rounded-md border-2 border-transparent outline-none focus-visible:ring-2 focus-visible:ring-ring', fill?.token === token && 'border-lake')}>
            <span aria-hidden className='size-4 rounded-[4px] border border-border' style={{ background: `var(--${token})` }} />
          </button>)}
        </div>
        <div className='flex gap-2'>
          <TokenPick id='shape-fill' label='Colour' value={fill?.token} disabled={disabled}
            onChange={token => setStyle({ fill: { kind: 'solid', token, opacity: fill?.opacity ?? 100 } }, 'Fill colour changed')} />
          <NumberField id='shape-transparency' label='Transparency' unit='%' min={0} max={100} value={100 - (fill?.opacity ?? 100)} disabled={disabled || !fill}
            onCommit={value => fill && setStyle({ fill: { ...fill, opacity: 100 - value } }, `Transparency ${value}%`)} />
        </div>
      </PaneGroup>
      <PaneGroup title='Outline'>
        <Segmented label='Outline' value={!stroke || stroke.width === 0 ? 'none' : stroke.dash === 'solid' || !stroke.dash ? 'solid' : 'dashed'}
          items={[{ value: 'none', label: 'None' }, { value: 'solid', label: 'Solid' }, { value: 'dashed', label: 'Dashed' }]}
          onChange={value => setStroke(value === 'none' ? null : { dash: value === 'solid' ? 'solid' : 'dash', width: stroke?.width || 2 }, value === 'none' ? 'Outline removed' : `Outline ${value}`)} />
        <div className='flex gap-2'>
          <TokenPick id='shape-outline' label='Colour' value={stroke?.token} disabled={disabled || !stroke}
            onChange={token => setStroke({ token }, 'Outline colour changed')} />
          <NumberField id='shape-outline-width' label='Width' unit='px' min={0} max={4} value={stroke?.width ?? 0} disabled={disabled || !stroke}
            onCommit={value => setStroke({ width: value as Stroke['width'] }, `Outline ${value} px`)} />
        </div>
      </PaneGroup>
      <PaneGroup title='Text'>
        <TextInShape value={words} disabled={disabled}
          onCommit={value => patch({ text: { runs: value ? [{ kind: 'text', text: value }] : [] }, ...(shape.text_style ? {} : { text_style: text }) }, value ? 'Text changed' : 'Text removed')} />
        <div className='flex gap-2'>
          <NumberField id='shape-text-size' label='Size' min={8} max={96} value={text.size ?? 13} disabled={disabled}
            onCommit={size => patch({ text_style: { ...text, size } }, `Text size ${size}`)} />
          <TokenPick id='shape-text-colour' label='Colour' value={text.token ?? 'foreground'} disabled={disabled}
            onChange={token => patch({ text_style: { ...text, token } }, 'Text colour changed')} />
        </div>
        <div role='radiogroup' aria-label='Text alignment' className='flex w-fit items-center gap-0.5 rounded-[7px] bg-muted p-0.5'>
          {([['start', 'Align left', AlignLeft], ['center', 'Align centre', AlignCenter], ['end', 'Align right', AlignRight]] as const).map(([align, label, Icon]) =>
            <button key={align} type='button' role='radio' aria-checked={(text.align ?? 'center') === align} aria-label={label} disabled={disabled}
              onClick={() => patch({ text_style: { ...text, align } }, label)}
              className={cn('flex h-[22px] w-7 items-center justify-center rounded-[5px] border border-transparent text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring',
                (text.align ?? 'center') === align && 'border-border bg-surface text-foreground')}>
              <Icon aria-hidden className='size-3.5' />
            </button>)}
        </div>
      </PaneGroup>
      <PaneGroup title='Size and rotation'>
        <div className='flex gap-2'>
          <NumberField id='shape-w' label='W' unit='px' min={1} max={4096} value={box.w} disabled={disabled || shape.locked}
            onCommit={w => resize(w, lockRatio ? Math.max(1, Math.round(w * box.h / Math.max(1, box.w))) : box.h, `Width ${w} px`)} />
          <NumberField id='shape-h' label='H' unit='px' min={1} max={4096} value={box.h} disabled={disabled || shape.locked}
            onCommit={h => resize(lockRatio ? Math.max(1, Math.round(h * box.w / Math.max(1, box.h))) : box.w, h, `Height ${h} px`)} />
          <NumberField id='shape-rotation' label='Rotation' unit='°' min={0} max={359} value={box.rotation ?? 0} disabled={disabled || shape.locked}
            onCommit={rotation => patch({ geometry: { ...box, rotation } }, `Rotated to ${rotation}°`)} />
        </div>
        <div className='flex items-center gap-1.5'>
          <Checkbox id='shape-ratio' checked={lockRatio} onCheckedChange={value => setLockRatio(value === true)} />
          <Label htmlFor='shape-ratio' className='type-caption text-ink-secondary'>Lock aspect ratio</Label>
        </div>
      </PaneGroup>
      <PaneGroup title='Arrange'>
        <ArrangeRow page={page} id={id} locked={shape.locked ?? false} run={run} disabled={disabled} />
      </PaneGroup>
      <PaneGroup title='Pin to a card'>
        {pinned ? <>
          <div className='flex items-center gap-2'>
            <Pin aria-hidden className='size-[13px] shrink-0 text-lake' />
            <span className='min-w-0 flex-1 truncate type-body text-foreground'>{nameOf(pinned)}</span>
            <Button variant='ghost' size='icon-sm' aria-label='Unpin' disabled={disabled} onClick={() => run(insert.pinCommand(page, id, null))}><X /></Button>
          </div>
          <p className='type-caption text-muted-foreground'>The shape moves with {nameOf(pinned)}. Unpinned shapes stay where you put them.</p>
        </> : <>
          <Button variant='outline' size='sm' className='w-fit' disabled={disabled} onClick={() => run(insert.pinCommand(page, id, 'under'))}><Pin />Pin to the card under it</Button>
          <p className='type-caption text-muted-foreground'>A pinned shape moves with its card. Unpinned shapes stay where you put them.</p>
        </>}
      </PaneGroup>
    </div>
  </aside>
}

function TextInShape({ value, onCommit, disabled }: { value: string; onCommit: (value: string) => void; disabled: boolean }) {
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  const commit = () => { if (draft !== value) onCommit(draft.slice(0, 2000)) }
  return <Labelled id='shape-text' label='Text in shape'>
    <Input id='shape-text' value={draft} maxLength={2000} disabled={disabled} placeholder='Words shown inside the shape'
      onChange={event => setDraft(event.target.value)} onBlur={commit}
      onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); commit() } if (event.key === 'Escape') setDraft(value) }} />
  </Labelled>
}

const CURVES = [{ value: 'straight', label: 'Straight' }, { value: 'elbow', label: 'Elbow' }, { value: 'arc', label: 'Curved' }] as const
const ENDINGS = { none: 'None', arrow: 'Arrow', dot: 'Dot' } as const
const POSITIONS = { start: 'Start', middle: 'Middle', end: 'End' } as const

export function ConnectorPanel({ page, connector, run, disabled, onClose, onSelect, nameOf = insert.itemName }: {
  page: Page; connector: ConnectorElement; run: Run; disabled: boolean; onClose: () => void; onSelect: (ids: string[]) => void
  nameOf?: (element: Element) => string
}) {
  const id = connector.element_id
  const patch = (set: ElementPatch, message: string) => run(insert.propertyCommand(page, id, set, message))
  const stroke = connector.style?.stroke ?? { token: 'muted-foreground' as const, width: 2 as const, dash: 'solid' as const }
  const setStroke = (change: Partial<Stroke>, message: string) => patch({ style: { ...(connector.style ?? {}), stroke: { ...stroke, ...change } } }, message)
  const curve = connector.curve ?? 'straight'
  const found = index(page)
  const curveWord = CURVES.find(item => item.value === curve)?.label ?? 'Straight'
  const ends = (['start', 'end'] as const).map(end => {
    const point = connector[end]
    const item = 'element_id' in point ? found.get(point.element_id)?.element : undefined
    return { end, point, item }
  })
  return <aside aria-label='Connector' className='flex min-h-0 w-full flex-col bg-surface'>
    <PaneHead icon={<ArrowUpRight />} title='Connector' subtitle={`${curveWord} · ${LAYER_WORDS[insert.bandOf(connector)]}`} onClose={onClose} />
    <div className='min-h-0 flex-1 overflow-y-auto'>
      <PaneGroup title='Type'>
        <Segmented label='Path' value={curve} items={CURVES.map(item => ({ ...item }))} onChange={value => patch({ curve: value }, `${CURVES.find(item => item.value === value)?.label} line`)} />
      </PaneGroup>
      <PaneGroup title='Line'>
        <div className='flex gap-2'>
          <TokenPick id='line-colour' label='Colour' value={stroke.token} disabled={disabled} onChange={token => setStroke({ token }, 'Line colour changed')} />
          <NumberField id='line-width' label='Width' unit='px' min={1} max={4} value={stroke.width ?? 2} disabled={disabled}
            onCommit={value => setStroke({ width: value as Stroke['width'] }, `Line ${value} px`)} />
        </div>
        <Labelled id='line-dash' label='Dash'>
          <Segmented label='Dash' value={stroke.dash ?? 'solid'} items={[{ value: 'solid', label: 'Solid' }, { value: 'dash', label: 'Dashed' }, { value: 'dot', label: 'Dotted' }]}
            onChange={dash => setStroke({ dash }, `${dash === 'dash' ? 'Dashed' : dash === 'dot' ? 'Dotted' : 'Solid'} line`)} />
        </Labelled>
      </PaneGroup>
      <PaneGroup title='Ends'>
        <div className='flex gap-2'>
          {(['tail', 'head'] as const).map(key => <Labelled key={key} id={`line-${key}`} label={key === 'tail' ? 'Start' : 'End'}>
            <Select value={(key === 'tail' ? connector.tail : connector.head) ?? (key === 'tail' ? 'none' : 'arrow')} disabled={disabled}
              onValueChange={value => patch({ [key]: value as keyof typeof ENDINGS }, `${key === 'tail' ? 'Start' : 'End'}: ${ENDINGS[value as keyof typeof ENDINGS].toLowerCase()}`)}>
              <SelectTrigger id={`line-${key}`} className='w-full'><SelectValue /></SelectTrigger>
              <SelectContent>{Object.entries(ENDINGS).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
            </Select>
          </Labelled>)}
        </div>
      </PaneGroup>
      <PaneGroup title='Label'>
        <TextField id='line-label' label='Text' value={connector.label ?? ''} max={120} disabled={disabled}
          onCommit={label => patch({ label }, label ? `Label “${label}”` : 'Label removed')} />
        <div className='flex gap-2'>
          <Labelled id='line-label-at' label='Position'>
            <Select value={connector.label_at ?? 'middle'} disabled={disabled} onValueChange={value => patch({ label_at: value as keyof typeof POSITIONS }, `Label at the ${value}`)}>
              <SelectTrigger id='line-label-at' className='w-full'><SelectValue /></SelectTrigger>
              <SelectContent>{Object.entries(POSITIONS).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
            </Select>
          </Labelled>
          <TokenPick id='line-label-fill' label='Background' value={connector.label_fill ?? 'card'} disabled={disabled}
            onChange={token => patch({ label_fill: token }, 'Label background changed')} />
        </div>
      </PaneGroup>
      <PaneGroup title='Attached to'>
        {ends.map(({ end, point, item }) => <div key={end} className='flex items-center gap-2'>
          <Link2 aria-hidden className={cn('size-[13px] shrink-0', item ? 'text-lake' : 'text-muted-foreground')} />
          <span className='flex min-w-0 flex-1 flex-col'>
            <span className='truncate type-body text-foreground'>{item ? nameOf(item) : 'Not attached'}</span>
            <span className='truncate type-caption text-muted-foreground'>{end === 'start' ? 'Start' : 'End'} · {'element_id' in point ? SIDE_WORDS[point.side ?? 'auto'] : 'A point on the page'}</span>
          </span>
          {item && <Tooltip><TooltipTrigger asChild>
            <Button variant='ghost' size='icon-sm' aria-label={`Select ${nameOf(item)}`} onClick={() => onSelect([item.element_id])}><Crosshair /></Button>
          </TooltipTrigger><TooltipContent>Select the card</TooltipContent></Tooltip>}
        </div>)}
        <p className='type-caption text-muted-foreground'>The arrow follows both cards when they move or resize. Drag an end off a card to detach it.</p>
      </PaneGroup>
      <PaneGroup title='Arrange'>
        <ArrangeRow page={page} id={id} locked={connector.locked ?? false} run={run} disabled={disabled} />
      </PaneGroup>
    </div>
  </aside>
}

function TextField({ id, label, value, max, onCommit, disabled }: { id: string; label: string; value: string; max: number; onCommit: (value: string) => void; disabled: boolean }) {
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  const commit = () => { if (draft.trim() !== value) onCommit(draft.trim()) }
  return <Labelled id={id} label={label}>
    <Input id={id} value={draft} maxLength={max} disabled={disabled} onChange={event => setDraft(event.target.value)} onBlur={commit}
      onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); commit() } if (event.key === 'Escape') setDraft(value) }} />
  </Labelled>
}
