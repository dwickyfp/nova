import { useEffect, useId, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, ChevronUp, Eye, EyeOff, ImagePlus, Lock, LockOpen, Palette, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import { themeColor, useReportTheme } from '../charts/report-theme'
import { Segmented } from '../lake-kit'
import type { ChartDefinition, ConnectorElement, VisualElement, ElementStyle, FilterTree, ImageElement, ImageFill, ShapeElement, Stroke, TextElement } from '../contracts'
import { VISUALS } from '../charts/builder-model'
import { index } from './authoring'
import * as commands from './commands'
import { FormatRules } from './format-rules'
import { tabOrder } from './frame'
import { useChartDocument } from './hooks'
import { ICONS } from './icons'
import { backgroundImage, IMAGE_ACCEPT, imageProblem, type UploadedImage } from './images'
import { IconPicker } from './insert-menu'
import * as insert from './insert'
import type { Element, Page } from './layout'

type Run = (command: commands.Command) => void
type Upload = (file: File) => Promise<UploadedImage>
const NONE = 'none'

/** A chart card's own definition: its rules save as a new chart revision. */
export type ChartSource = {
  contextFor: (elementId: string, chart: ChartDefinition) => FilterTree | undefined
  onChange: (elementId: string, chart: ChartDefinition) => void
}

type Props = {
  page: Page
  selection: string[]
  onSelect: (selection: string[]) => void
  run: Run
  /** Sends a picture to this dashboard, for an image's Replace and a background photo. */
  upload: Upload
  disabled: boolean
  onClose: () => void
  /** Reads a selected chart card's definition for its conditional formatting (D14). */
  charts?: ChartSource
  /** The dashboard's tooltip pages a chart can show on hover (D18). */
  tooltipPages?: { page_id: string; title: string }[]
}

/** A token's colour as the page draws it, in hex (the D14 swatch readout). */
function tokenHex(token: string): string {
  if (typeof document === 'undefined') return token
  const probe = document.createElement('span')
  probe.style.color = `var(--${token})`
  document.body.append(probe)
  const color = getComputedStyle(probe).color
  probe.remove()
  const parts = color.match(/[\d.]+/g)?.map(Number)
  if (!color.startsWith('rgb') || !parts || parts.length < 3) return token
  return `#${parts.slice(0, 3).map(part => Math.round(part).toString(16).padStart(2, '0')).join('').toUpperCase()}`
}

/** A theme colour shown as the frame's swatch field: a 14 px chip and its hex. */
function TokenSelect({ id, label, value, shown, onChange, allowNone = true, disabled }: {
  id: string; label?: string; value: insert.Token | undefined; onChange: (token: insert.Token | null) => void; allowNone?: boolean; disabled?: boolean
  /** What the item draws when nothing is set (a card's own fill and border). */
  shown?: insert.Token
}) {
  const drawn = value ?? shown
  // D3: on a themed dashboard the page draws the brand colour in place of the token.
  const theme = useReportTheme()
  const brand = drawn ? themeColor(drawn, theme) : undefined
  return <Select value={value ?? NONE} onValueChange={next => onChange(next === NONE ? null : next as insert.Token)} disabled={disabled}>
    <SelectTrigger id={id} aria-label={label} className='h-[26px] w-full rounded-[7px] px-2 [&>svg:last-child]:hidden'>
      <SelectValue>
        <span className='flex min-w-0 items-center gap-1.5'>
          <span aria-hidden className={cn('size-3.5 shrink-0 rounded-[4px] border border-input', !drawn && 'bg-[linear-gradient(135deg,transparent_45%,var(--border-strong)_45%,var(--border-strong)_55%,transparent_55%)]')}
            style={drawn ? { background: brand ?? `var(--${drawn})` } : undefined} />
          <span className='truncate type-mono text-ink-secondary'>{drawn ? brand?.toUpperCase() ?? tokenHex(drawn) : 'None'}</span>
        </span>
      </SelectValue>
    </SelectTrigger>
    <SelectContent>
      {allowNone && <SelectItem value={NONE}>None</SelectItem>}
      {insert.TOKENS.map(item => <SelectItem key={item.token} value={item.token}>
        <span className='flex items-center gap-2'>
          <span aria-hidden className='size-3.5 shrink-0 rounded-sm border border-border' style={{ background: `var(--${item.token})` }} />{item.label}
        </span>
      </SelectItem>)}
    </SelectContent>
  </Select>
}

function Field({ id, label, children }: { id: string; label: string; children: React.ReactNode }) {
  return <div className='grid min-w-0 gap-1'><Label htmlFor={id} className='type-caption text-muted-foreground'>{label}</Label>{children}</div>
}

/** A text field that saves when you leave it or press Enter, and goes back on Escape. */
function CommitInput({ id, value, onCommit, maxLength, disabled, placeholder }: {
  id: string; value: string; onCommit: (value: string) => void; maxLength: number; disabled?: boolean; placeholder?: string
}) {
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  const commit = () => { if (draft.trim() !== value) onCommit(draft.trim()) }
  return <Input id={id} value={draft} maxLength={maxLength} disabled={disabled} placeholder={placeholder}
    onChange={event => setDraft(event.target.value)} onBlur={commit}
    onKeyDown={event => {
      if (event.key === 'Enter') { event.preventDefault(); commit() }
      if (event.key === 'Escape') { event.stopPropagation(); setDraft(value) }
    }} />
}

/**
 * The frame's number field: a caption over a 26 px box with the value and its
 * unit. A whole number in range saves on Enter or when you leave it; anything
 * else is refused with a message and the field goes back.
 */
function NumberField({ label, unit, value, min, max, also, disabled, onCommit, run }: {
  label: string; unit: string; value: number; min: number; max: number; also?: number; disabled?: boolean
  onCommit: (value: number) => void; run: Run
}) {
  const id = useId()
  const [draft, setDraft] = useState(String(value))
  useEffect(() => setDraft(String(value)), [value])
  const commit = () => {
    const text = draft.trim()
    if (text === String(value)) return
    const number = Number(text)
    if (!/^\d+$/.test(text) || ((number < min || number > max) && number !== also)) {
      run({ changes: null, message: `Enter a whole number from ${min} to ${max} for ${label.toLowerCase()}` })
      setDraft(String(value))
      return
    }
    onCommit(number)
  }
  return <div className='grid min-w-0 gap-1'>
    <Label htmlFor={id} className='type-caption text-muted-foreground'>{label}</Label>
    <span className='relative flex min-w-0'>
      {/* The input is the box, so its own focus ring shows (as the shared Input's). */}
      <input id={id} inputMode='numeric' value={draft} disabled={disabled} maxLength={4} aria-describedby={`${id}-unit`}
        onChange={event => setDraft(event.target.value)} onBlur={commit}
        onKeyDown={event => {
          if (event.key === 'Enter') { event.preventDefault(); commit() }
          if (event.key === 'Escape') { event.stopPropagation(); setDraft(String(value)) }
        }}
        className='h-[26px] w-full min-w-0 rounded-[7px] border border-input bg-surface ps-2 pe-8 type-body text-foreground tabular-nums outline-none transition-[box-shadow,border-color] focus-visible:border-lake focus-visible:ring-[3px] focus-visible:ring-lake/18 disabled:opacity-50' />
      <span id={`${id}-unit`} className='pointer-events-none absolute end-2 top-1/2 -translate-y-1/2 type-caption text-disabled'>{unit}</span>
    </span>
  </div>
}

/** A pane group (D14): a chevron and a Body/Medium title over its rows, divided by a subtle line. */
function Group({ title, children }: { title: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(true)
  const Chevron = open ? ChevronDown : ChevronRight
  return <section className={cn('flex flex-col gap-2 border-b border-divider px-3.5 pt-2.5', open ? 'pb-3' : 'pb-2.5')}>
    <h3><button type='button' aria-expanded={open} onClick={() => setOpen(!open)}
      className='flex w-full items-center gap-1.5 rounded-xs text-start type-body-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring'>
      <Chevron aria-hidden className='size-3 shrink-0 text-muted-foreground' />{title}
    </button></h3>
    {open && children}
  </section>
}

/** The format pane picks up a selected chart card's definition first. */
export function ItemPanel(props: Props) {
  const found = index(props.page)
  const items = props.selection.flatMap(id => found.get(id)?.element ?? [])
  const one = items.length === 1 ? items[0] : null
  if (one?.kind === 'visual' && props.charts) return <WithChart key={one.element_id} element={one as VisualElement} {...props} />
  return <Panel {...props} />
}

function WithChart({ element, ...props }: Props & { element: VisualElement }) {
  const chart = useChartDocument(element.chart_ref.chart_id, element.chart_ref.revision, true).data
  return <Panel {...props} chart={chart} />
}

type ItemTab = 'style' | 'text' | 'rules'
type PageTab = 'page' | 'layers' | 'tab-order'
const ITEM_TABS: { value: ItemTab; label: string }[] = [{ value: 'style', label: 'Style' }, { value: 'text', label: 'Text' }, { value: 'rules', label: 'Rules' }]
const PAGE_TABS: { value: PageTab; label: string }[] = [{ value: 'page', label: 'Page' }, { value: 'layers', label: 'Layers' }, { value: 'tab-order', label: 'Tab order' }]

function Panel({ page, selection, onSelect, run, upload, disabled, onClose, charts, chart, tooltipPages = [] }: Props & { chart?: ChartDefinition }) {
  const [chosen, setChosen] = useState<ItemTab | PageTab>('style')
  const found = index(page)
  const items = selection.flatMap(id => found.get(id)?.element ?? [])
  const one = items.length === 1 ? items[0] : null
  // D14 pane title: what is being formatted, and where the style shows.
  const kind = chart ? VISUALS.find(item => item.value === chart.visual)?.label ?? 'Chart' : one ? insert.kindName(one) : ''
  const named = one && (one.name || ('title' in one && one.title) || chart?.title || insert.itemName(one))
  const subject = !items.length ? page.title : one ? (kind === named ? kind : `${kind} · ${named}`) : `${items.length} items`
  const rules = chart && charts && one ? <FormatRules chart={chart} context={charts.contextFor(one.element_id, chart)}
    onChange={next => charts.onChange(one.element_id, next)} /> : null
  // An item takes Style, Text and Rules; the page takes Page, Layers and Tab order.
  // Picking a row in Layers or Tab order keeps that list open, with Style beside it.
  const listing = chosen === 'layers' || chosen === 'tab-order'
  const tab: ItemTab | PageTab = items.length ? (chosen === 'page' ? 'style' : chosen) : (listing ? chosen : 'page')
  const tabs: { value: ItemTab | PageTab; label: string }[] = !items.length ? PAGE_TABS : listing ? [ITEM_TABS[0], ...PAGE_TABS.slice(1)] : ITEM_TABS
  const label = tabs.find(item => item.value === tab)?.label ?? ''
  return <aside aria-label='Format and layers' className='flex min-h-0 w-full flex-col bg-surface'>
    <header className='flex h-12 shrink-0 items-center gap-2 border-b border-border ps-3.5 pe-2'>
      <Palette aria-hidden className='size-3.5 shrink-0 text-lake' />
      <div className='flex min-w-0 flex-1 flex-col'>
        <h2 className='truncate type-body-medium text-foreground'>Format · {subject}</h2>
        <p className='truncate type-caption text-muted-foreground'>Style applies in view and export</p>
      </div>
      <Button variant='ghost' size='icon-sm' className='text-muted-foreground hover:text-foreground' aria-label='Close format and layers' onClick={onClose}><X /></Button>
    </header>
    <div className='flex h-10 shrink-0 items-center px-3.5'>
      <Segmented role='tablist' label='Format' value={tab} onChange={setChosen} items={tabs} />
    </div>
    <div role='tabpanel' aria-label={label} className={cn('min-h-0 flex-1 overflow-y-auto', tab === 'page' ? 'px-3.5 pt-1 pb-3.5' : tab === 'layers' || tab === 'tab-order' ? 'py-1' : 'pb-3.5')}>
      {tab === 'style' ? <StyleTab page={page} selection={selection} run={run} upload={upload} disabled={disabled} rules={rules} tooltipPages={tooltipPages} chart={chart} />
        : tab === 'text' ? <TextTab page={page} selection={selection} run={run} disabled={disabled} />
          : tab === 'rules' ? (rules ? <Group title='Conditional formatting'>{rules}</Group>
            : <p className='px-3.5 pt-2 type-caption text-muted-foreground'>Rules colour a KPI card when its value passes a limit. Select a KPI card to add them.</p>)
            : tab === 'page' ? <PageFormat page={page} run={run} upload={upload} disabled={disabled} />
              : tab === 'layers' ? <LayersTab page={page} selection={selection} onSelect={onSelect} run={run} disabled={disabled} />
                : <TabOrderTab page={page} selection={selection} onSelect={onSelect} run={run} disabled={disabled} />}
    </div>
  </aside>
}

// ── Style and text ──────────────────────────────────────────────────────

type TextRole = NonNullable<TextElement['role']>
const TEXT_ROLES: Record<TextRole, string> = { title: 'Title', heading: 'Heading', body: 'Body', caption: 'Caption' }

/** Items that draw their content inside a frame, where padding applies. */
const PADDED = new Set(['text', 'visual', 'filter'])
/** Items drawn as a card: with no fill or border of their own they show the card's. */
const CARDS = new Set(['visual', 'filter'])

function StyleTab({ page, selection, run, upload, disabled, rules, tooltipPages, chart }: {
  page: Page; selection: string[]; run: Run; upload: Upload; disabled: boolean; rules: React.ReactNode
  tooltipPages: { page_id: string; title: string }[]; chart?: ChartDefinition
}) {
  const found = index(page)
  const items = selection.flatMap(id => found.get(id)?.element ?? [])
  const one = items.length === 1 ? items[0] : null
  const style: ElementStyle = one?.style ?? {}
  const fill = style.fill
  const solid = fill && fill.kind === 'solid' ? fill.token : undefined
  const stroke = style.stroke ?? undefined
  const card = one ? CARDS.has(one.kind ?? '') : false
  const setStyle = (change: Partial<ElementStyle>, message: string) => run(insert.styleCommand(page, selection, change, message))
  const setStroke = (next: Partial<Stroke> | null, message?: string) => setStyle({ stroke: next === null ? null
    : { token: stroke?.token ?? 'border', width: stroke?.width ?? 1, dash: stroke?.dash ?? 'solid', ...next } }, message ?? (next === null ? 'Border removed' : 'Border changed'))
  const lineOnly = one?.kind === 'connector' || one?.kind === 'icon'
  const opacity = <NumberField label='Opacity' unit='%' value={style.opacity ?? 100} min={0} max={100} disabled={disabled} run={run}
    onCommit={value => setStyle({ opacity: value }, `Opacity set to ${value}%`)} />
  return <>
    {!one && <p className='px-3.5 pt-2 type-caption text-muted-foreground'>{items.length} items selected; changes apply to each</p>}
    {one?.kind === 'shape' && <Group title='Shape'><ShapeFields page={page} shape={one as ShapeElement} run={run} disabled={disabled} /></Group>}
    {one?.kind === 'icon' && <Group title='Icon'><IconFields page={page} element={one} run={run} disabled={disabled} /></Group>}
    {one?.kind === 'image' && <Group title='Picture'><ImageFields page={page} element={one as ImageElement} run={run} upload={upload} disabled={disabled} /></Group>}
    {one?.kind === 'connector' && <Group title='Ends and path'><ConnectorFields page={page} element={one as ConnectorElement} run={run} disabled={disabled} /></Group>}
    {lineOnly ? <Group title={one?.kind === 'icon' ? 'Colour and line' : 'Line'}>
      <div className='grid grid-cols-2 gap-2'>
        <Field id='format-outline' label='Colour'>
          <TokenSelect id='format-outline' label={one?.kind === 'icon' ? 'Icon colour' : 'Line colour'} value={stroke?.token} shown='border' allowNone={false} disabled={disabled}
            onChange={token => token && setStroke({ token }, 'Line changed')} />
        </Field>
        <NumberField label='Line width' unit='px' value={stroke?.width ?? 1} min={1} max={4} disabled={disabled} run={run}
          onCommit={width => setStroke({ width: width as Stroke['width'] }, `Line width set to ${width} px`)} />
        <Field id='format-dash' label='Dash'>
          <Select value={stroke?.dash ?? 'solid'} onValueChange={value => setStroke({ dash: value as Stroke['dash'] }, 'Line changed')} disabled={disabled}>
            <SelectTrigger id='format-dash' className='h-[26px] w-full rounded-[7px]'><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value='solid'>Solid</SelectItem><SelectItem value='dash'>Dashed</SelectItem><SelectItem value='dot'>Dotted</SelectItem></SelectContent>
          </Select>
        </Field>
        {opacity}
      </div>
    </Group> : <Group title='Fill and border'>
      <div className='grid grid-cols-2 gap-2'>
        <Field id='format-fill' label='Fill'>
          <TokenSelect id='format-fill' value={solid} shown={card ? 'card' : undefined} disabled={disabled}
            onChange={token => setStyle({ fill: token ? { kind: 'solid', token, opacity: 100 } : null }, token ? 'Fill changed' : 'Fill removed')} />
        </Field>
        <Field id='format-border' label='Border'>
          <TokenSelect id='format-border' value={stroke?.token} shown={card ? 'border' : undefined} disabled={disabled}
            onChange={token => setStroke(token ? { token } : null)} />
        </Field>
        <NumberField label='Border width' unit='px' value={stroke ? stroke.width ?? 1 : card ? 1 : 0} min={0} max={4} disabled={disabled} run={run}
          onCommit={width => setStroke({ width: width as Stroke['width'] }, `Border width set to ${width} px`)} />
        <NumberField label='Corner radius' unit='px' value={style.radius ?? 0} min={0} max={32} also={9999} disabled={disabled} run={run}
          onCommit={radius => setStyle({ radius }, radius ? `Corner radius set to ${radius} px` : 'Square corners')} />
        {one && PADDED.has(one.kind ?? '') && <NumberField label='Padding' unit='px' value={style.padding ?? 0} min={0} max={48} disabled={disabled} run={run}
          onCommit={padding => setStyle({ padding }, padding ? `Padding set to ${padding} px` : 'Padding removed')} />}
        {opacity}
      </div>
    </Group>}
    {!lineOnly && <Group title='Shadow'>
      {/* The caption runs the pane's width under the switch, as the frame sets it. */}
      <div className='grid'>
        <div className='flex items-center gap-2'>
          <Label htmlFor='format-shadow' className='min-w-0 flex-1 type-body text-foreground'>Show shadow</Label>
          <Switch id='format-shadow' checked={(style.shadow ?? 'none') !== 'none'} disabled={disabled} aria-describedby='format-shadow-note'
            className='translate-y-[5px]' onCheckedChange={on => setStyle({ shadow: on ? 'sm' : 'none' }, on ? 'Shadow on' : 'Shadow off')} />
        </div>
        <p id='format-shadow-note' className='type-caption text-muted-foreground'>A design setting for this card. Off by default.</p>
      </div>
    </Group>}
    {rules && <Group title='Conditional formatting'>{rules}</Group>}
    {/* A KPI card has no value under the pointer to show a tooltip page for (D14 draws no Tooltip group). */}
    {one?.kind === 'visual' && chart?.visual !== 'kpi' && <Group title='Tooltip'>
      <Field id='format-tooltip' label='On hover, show'>
        <Select value={one.tooltip_page_id ?? NONE} disabled={disabled || !tooltipPages.length}
          onValueChange={value => run(insert.propertyCommand(page, one.element_id, { tooltip_page_id: value === NONE ? null : value },
            value === NONE ? 'The chart shows its own tooltip' : `The chart shows the tooltip page ${tooltipPages.find(item => item.page_id === value)?.title ?? ''} on hover`))}>
          <SelectTrigger id='format-tooltip' className='h-[26px] w-full rounded-[7px]'><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE}>The chart's own tooltip</SelectItem>
            {tooltipPages.map(item => <SelectItem key={item.page_id} value={item.page_id}>Tooltip page “{item.title}”</SelectItem>)}
          </SelectContent>
        </Select>
      </Field>
      {!tooltipPages.length && <p className='type-caption text-muted-foreground'>Add a tooltip page under Parameters to show a page on hover.</p>}
    </Group>}
  </>
}

function TextTab({ page, selection, run, disabled }: { page: Page; selection: string[]; run: Run; disabled: boolean }) {
  const found = index(page)
  const items = selection.flatMap(id => found.get(id)?.element ?? [])
  const one = items.length === 1 ? items[0] : null
  const allDecorative = items.every(item => item.decorative)
  return <>
    {one && <Group title='Name'>
      <Field id='format-name' label='Name in the layers list'>
        <CommitInput id='format-name' value={one.name ?? ''} maxLength={120} disabled={disabled} placeholder={insert.itemName(one)}
          onCommit={name => run(insert.propertyCommand(page, one.element_id, { name }, name ? `Renamed to ${name}` : 'Name cleared'))} />
      </Field>
      {one.kind === 'text' && <Field id='format-role' label='Text style'>
        <Select value={one.role ?? 'body'} disabled={disabled}
          onValueChange={value => run(insert.propertyCommand(page, one.element_id, { role: value as TextRole }, `Text style set to ${TEXT_ROLES[value as TextRole].toLowerCase()}`))}>
          <SelectTrigger id='format-role' className='w-full'><SelectValue /></SelectTrigger>
          <SelectContent>{Object.entries(TEXT_ROLES).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
        </Select>
      </Field>}
    </Group>}
    <Group title='Screen readers'>
      {one?.kind === 'icon' && <IconLabel page={page} element={one} run={run} disabled={disabled} />}
      {one?.kind === 'image' && <ImageAlt page={page} element={one as ImageElement} run={run} disabled={disabled} />}
      <div className='flex items-center gap-3'>
        <div className='grid min-w-0 flex-1'>
          <Label htmlFor='format-decorative' className='type-body text-foreground'>Decorative</Label>
          <p className='type-caption text-muted-foreground'>Screen readers and the keyboard skip decorative items.</p>
        </div>
        <Switch id='format-decorative' checked={allDecorative} disabled={disabled}
          onCheckedChange={checked => run(insert.decorativeCommand(page, selection, checked))} />
      </div>
    </Group>
  </>
}

function ShapeFields({ page, shape, run, disabled }: { page: Page; shape: ShapeElement; run: Run; disabled: boolean }) {
  return <Field id='format-shape' label='Shape'>
    <Select value={shape.shape ?? 'rect'} disabled={disabled}
      onValueChange={value => run(insert.propertyCommand(page, shape.element_id, { shape: value as insert.ShapeKind },
        `Changed to a ${insert.SHAPE_NAMES[value as insert.ShapeKind].toLowerCase()}`))}>
      <SelectTrigger id='format-shape' className='w-full'><SelectValue /></SelectTrigger>
      <SelectContent>{Object.entries(insert.SHAPE_NAMES).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
    </Select>
  </Field>
}

function IconFields({ page, element, run, disabled }: { page: Page; element: Element; run: Run; disabled: boolean }) {
  const [picking, setPicking] = useState(false)
  if (element.kind !== 'icon') return null
  const Icon = ICONS[element.icon]
  return <>
    <Field id='format-icon' label='Icon'>
      <Button id='format-icon' variant='outline' size='sm' className='justify-start' disabled={disabled} onClick={() => setPicking(true)}>
        <Icon aria-hidden />{insert.iconWords(element.icon)}<span className='ml-auto type-caption text-muted-foreground'>Change</span>
      </Button>
    </Field>
    {picking && <IconPicker open onOpenChange={setPicking} current={element.icon}
      onPick={icon => run(insert.propertyCommand(page, element.element_id, { icon, ...(element.name === insert.iconWords(element.icon) ? { name: insert.iconWords(icon) } : {}) },
        `Changed to the ${insert.iconWords(icon).toLowerCase()} icon`))} />}
  </>
}

function IconLabel({ page, element, run, disabled }: { page: Page; element: Element; run: Run; disabled: boolean }) {
  if (element.kind !== 'icon') return null
  return <Field id='format-label' label='Label for screen readers'>
    <CommitInput id='format-label' value={element.label ?? ''} maxLength={256} disabled={disabled} placeholder='Leave empty if decorative'
      onCommit={label => run(label && element.decorative
        ? withLabel(page, element.element_id, label)
        : insert.propertyCommand(page, element.element_id, { label }, label ? `Label set to ${label}` : 'Label cleared'))} />
  </Field>
}

/** Giving a decorative icon a label also makes it read: one change with both. */
function withLabel(page: Page, id: string, label: string): commands.Command {
  return { changes: [{ op: 'elements.update', page_id: page.page_id, updates: [{ element_id: id, set: { label, decorative: false } }] }],
    message: `Label set to ${label}; screen readers now read this icon` }
}

/**
 * A button that sends a picture from this computer to the dashboard. The
 * server decides from the file's contents; a refusal is shown beside it.
 */
function PicturePick({ id, label, upload, onPicked, disabled }: {
  id: string; label: string; upload: Upload; onPicked: (image: UploadedImage) => void; disabled: boolean
}) {
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const send = async (file: File | undefined) => {
    if (!file) return
    const refused = imageProblem(file)
    setProblem(refused)
    if (refused) return
    setBusy(true)
    try { onPicked(await upload(file)) } catch (error) {
      setProblem(error instanceof Error && error.message ? error.message : 'The picture could not be added. Try again.')
    } finally {
      setBusy(false)
      if (input.current) input.current.value = ''
    }
  }
  return <div className='grid gap-1.5'>
    <Button id={id} variant='outline' size='sm' className='justify-start' disabled={disabled || busy}
      aria-describedby={problem ? `${id}-problem` : undefined} onClick={() => input.current?.click()}>
      <ImagePlus aria-hidden />{busy ? 'Uploading…' : label}
    </Button>
    <input ref={input} type='file' accept={IMAGE_ACCEPT} className='hidden' tabIndex={-1} aria-hidden
      onChange={event => void send(event.target.files?.[0])} />
    {problem && <p id={`${id}-problem`} role='alert' className='type-caption text-status-danger'>{problem}</p>}
  </div>
}

const FITS: Record<'contain' | 'cover', string> = { contain: 'Show the whole picture', cover: 'Fill the box' }

function ImageFields({ page, element, run, upload, disabled }: { page: Page; element: ImageElement; run: Run; upload: Upload; disabled: boolean }) {
  return <>
    <Field id='format-fit' label='Fit'>
      <Select value={element.fit ?? 'contain'} disabled={disabled}
        onValueChange={value => run(insert.propertyCommand(page, element.element_id, { fit: value as 'contain' | 'cover' },
          value === 'cover' ? 'The picture now fills its box' : 'The whole picture now shows'))}>
        <SelectTrigger id='format-fit' className='w-full'><SelectValue /></SelectTrigger>
        <SelectContent>{Object.entries(FITS).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
      </Select>
    </Field>
    <PicturePick id='format-replace' label='Replace picture' upload={upload} disabled={disabled}
      onPicked={image => run(insert.propertyCommand(page, element.element_id, { asset_id: image.asset_id }, 'Picture replaced'))} />
  </>
}

function ImageAlt({ page, element, run, disabled }: { page: Page; element: ImageElement; run: Run; disabled: boolean }) {
  return <Field id='format-alt' label='Description for screen readers'>
    <CommitInput id='format-alt' value={element.alt} maxLength={1000} disabled={disabled}
      onCommit={alt => run(alt
        ? insert.propertyCommand(page, element.element_id, { alt }, `Description set to ${alt}`)
        : { changes: null, message: 'An image needs a description. Mark it decorative if it only decorates the page.' })} />
  </Field>
}

function ConnectorFields({ page, element, run, disabled }: { page: Page; element: ConnectorElement; run: Run; disabled: boolean }) {
  return <div className='grid grid-cols-2 gap-2'>
    <Field id='format-head' label='Ending'>
      <Select value={element.head ?? 'arrow'} disabled={disabled}
        onValueChange={value => run(insert.propertyCommand(page, element.element_id, { head: value as ConnectorElement['head'] }, 'Line ending changed'))}>
        <SelectTrigger id='format-head' className='w-full'><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value='arrow'>Arrow</SelectItem><SelectItem value='dot'>Dot</SelectItem><SelectItem value='none'>None</SelectItem></SelectContent>
      </Select>
    </Field>
    <Field id='format-curve' label='Path'>
      <Select value={element.curve ?? 'straight'} disabled={disabled}
        onValueChange={value => run(insert.propertyCommand(page, element.element_id, { curve: value as ConnectorElement['curve'] }, 'Line path changed'))}>
        <SelectTrigger id='format-curve' className='w-full'><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value='straight'>Straight</SelectItem><SelectItem value='elbow'>Elbow</SelectItem><SelectItem value='arc'>Curved</SelectItem></SelectContent>
      </Select>
    </Field>
  </div>
}

const DIMS = [0, 10, 20, 30, 40, 50, 60, 70] as const

/** With nothing selected, Format sets the page background. */
function PageFormat({ page, run, upload, disabled }: { page: Page; run: Run; upload: Upload; disabled: boolean }) {
  const background = page.canvas?.background
  const mode = !background ? NONE : background.kind
  const gradient = background?.kind === 'gradient' ? background : null
  const solid = background?.kind === 'solid' ? background : null
  const photo = background?.kind === 'image' ? background : null
  // Choosing Image asks for a picture first; the background changes once it is uploaded.
  const [choosing, setChoosing] = useState(false)
  useEffect(() => { if (photo) setChoosing(false) }, [photo])
  const setPhoto = (change: Partial<ImageFill>, message: string) => photo && run({ ...insert.backgroundCommand(page, { ...photo, ...change }), message })
  return <div className='grid gap-4'>
    <p className='type-caption text-muted-foreground'>Nothing selected. Select an item to format it, or set the page background.</p>
    <Field id='page-background' label='Page background'>
      <Select value={choosing ? 'image' : mode} disabled={disabled} onValueChange={value => {
        setChoosing(value === 'image' && !photo)
        if (value === 'image') return
        if (value === NONE) run(insert.backgroundCommand(page, null))
        else if (value === 'solid') run(insert.backgroundCommand(page, { kind: 'solid', token: gradient?.start ?? 'muted', opacity: 100 }))
        else if (value === 'gradient') run(insert.backgroundCommand(page, { kind: 'gradient', start: solid?.token ?? 'background', end: 'muted', angle: 180 }))
      }}>
        <SelectTrigger id='page-background' className='w-full'><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value={NONE}>None</SelectItem><SelectItem value='solid'>Colour</SelectItem><SelectItem value='gradient'>Gradient</SelectItem>
          <SelectItem value='image'>Image</SelectItem>
        </SelectContent>
      </Select>
    </Field>
    {(choosing || photo) && <PicturePick id='page-picture' label={photo ? 'Replace picture' : 'Choose a picture'} upload={upload} disabled={disabled}
      onPicked={image => run({ ...insert.backgroundCommand(page, backgroundImage(image, photo)), message: photo ? 'Background picture replaced' : 'Background picture added' })} />}
    {photo && <div className='grid grid-cols-2 gap-2'>
      <Field id='page-fit' label='Fit'>
        <Select value={photo.fit ?? 'cover'} disabled={disabled}
          onValueChange={value => setPhoto({ fit: value as ImageFill['fit'] }, value === 'cover' ? 'The picture now fills the page' : 'The whole picture now shows')}>
          <SelectTrigger id='page-fit' className='w-full'><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value='cover'>Fill the page</SelectItem><SelectItem value='contain'>Show the whole picture</SelectItem></SelectContent>
        </Select>
      </Field>
      <Field id='page-dim' label='Darken'>
        <Select value={String(photo.dim ?? 0)} disabled={disabled}
          onValueChange={value => setPhoto({ dim: Number(value) }, Number(value) ? `Picture darkened by ${value}%` : 'Picture no longer darkened')}>
          <SelectTrigger id='page-dim' className='w-full'><SelectValue /></SelectTrigger>
          <SelectContent>{DIMS.map(value => <SelectItem key={value} value={String(value)}>{value ? `${value}%` : 'None'}</SelectItem>)}</SelectContent>
        </Select>
      </Field>
    </div>}
    {solid && <Field id='page-colour' label='Colour'>
      <TokenSelect id='page-colour' value={solid.token} allowNone={false} disabled={disabled}
        onChange={token => token && run(insert.backgroundCommand(page, { ...solid, token }))} />
    </Field>}
    {gradient && <>
      <div className='grid grid-cols-2 gap-2'>
        <Field id='page-from' label='From'>
          <TokenSelect id='page-from' value={gradient.start} allowNone={false} disabled={disabled}
            onChange={token => token && run(insert.backgroundCommand(page, { ...gradient, start: token }))} />
        </Field>
        <Field id='page-to' label='To'>
          <TokenSelect id='page-to' value={gradient.end} allowNone={false} disabled={disabled}
            onChange={token => token && run(insert.backgroundCommand(page, { ...gradient, end: token }))} />
        </Field>
      </div>
      <Field id='page-angle' label='Direction'>
        <Select value={String(gradient.angle ?? 180)} disabled={disabled}
          onValueChange={value => run(insert.backgroundCommand(page, { ...gradient, angle: Number(value) }))}>
          <SelectTrigger id='page-angle' className='w-full'><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value='180'>Top to bottom</SelectItem><SelectItem value='90'>Left to right</SelectItem>
            <SelectItem value='135'>Diagonal, down</SelectItem><SelectItem value='45'>Diagonal, up</SelectItem>
          </SelectContent>
        </Select>
      </Field>
    </>}
  </div>
}

// ── Layers and tab order ────────────────────────────────────────────────

type Row = { element: Element; depth: number; top: boolean }

/** Front to back, with each group's children under it (also front first). */
function layerRows(elements: readonly Element[], depth = 0): Row[] {
  return [...elements].reverse().flatMap(element => [
    { element, depth, top: depth === 0 },
    ...(element.kind === 'group' ? layerRows(element.children, depth + 1) : []),
  ])
}

function pick(event: React.MouseEvent | React.KeyboardEvent, id: string, selection: string[], onSelect: Props['onSelect']) {
  if (event.shiftKey || event.metaKey || event.ctrlKey) onSelect(selection.includes(id) ? selection.filter(item => item !== id) : [...selection, id])
  else onSelect([id])
}

/** Shift (or Ctrl/Cmd) with Enter or Space adds a row to the selection from the keyboard. */
function pickKey(event: React.KeyboardEvent, id: string, selection: string[], onSelect: Props['onSelect']): boolean {
  if ((event.key !== 'Enter' && event.key !== ' ') || !(event.shiftKey || event.metaKey || event.ctrlKey)) return false
  event.preventDefault()
  event.stopPropagation()
  pick(event, id, selection, onSelect)
  return true
}

function LayersTab({ page, selection, onSelect, run, disabled }: Omit<Props, 'onClose' | 'upload'>) {
  const rows = layerRows(page.elements ?? [])
  const top = (page.elements ?? []).length
  if (!rows.length) return <p className='type-caption text-muted-foreground px-3'>Nothing on this page yet.</p>
  return <>
    <p className='type-caption text-muted-foreground px-3 pb-2'>Front to back. Items higher in the list cover the ones below them.</p>
    <ol aria-label='Layers, front to back' className='grid'>
      {rows.map(({ element, depth, top: onPage }) => {
        const id = element.element_id
        const selected = selection.includes(id)
        const position = onPage ? top - 1 - (page.elements ?? []).findIndex(item => item.element_id === id) : -1
        const name = insert.itemName(element)
        return <li key={id} className={cn('group/row flex items-center gap-1 pr-2', selected ? 'bg-selected' : 'hover:bg-subtle')}
          style={{ paddingLeft: 12 + depth * 16 }}>
          <button type='button' aria-pressed={selected} onClick={event => pick(event, id, selection, onSelect)}
            onKeyDown={event => {
              if (pickKey(event, id, selection, onSelect)) return
              if (!onPage || !event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
              // Handled here: the editor's Alt+arrow (move the selection) must not also run.
              event.preventDefault()
              event.stopPropagation()
              run(insert.layerCommand(page, id, position + (event.key === 'ArrowUp' ? -1 : 1)))
            }}
            className={cn('type-body min-w-0 flex-1 truncate rounded-sm py-1.5 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
              selected && 'text-lake', element.hidden && 'text-muted-foreground')}>
            <span className='type-caption text-muted-foreground mr-1'>{insert.kindName(element)} </span>{name}
          </button>
          <Button variant='ghost' size='icon-sm' disabled={disabled}
            aria-label={`${element.hidden ? 'Show' : 'Hide'} ${name}`} onClick={() => run(commands.toggleCommand(page, [id], 'hidden'))}>
            {element.hidden ? <EyeOff /> : <Eye />}
          </Button>
          <Button variant='ghost' size='icon-sm' disabled={disabled}
            aria-label={`${element.locked ? 'Unlock' : 'Lock'} ${name}`} onClick={() => run(commands.toggleCommand(page, [id], 'locked'))}>
            {element.locked ? <Lock /> : <LockOpen className='opacity-50' />}
          </Button>
          {onPage && <>
            <Button variant='ghost' size='icon-sm' disabled={disabled || position === 0}
              aria-label={`Bring ${name} forward`} onClick={() => run(insert.layerCommand(page, id, position - 1))}><ChevronUp /></Button>
            <Button variant='ghost' size='icon-sm' disabled={disabled || position === top - 1}
              aria-label={`Send ${name} backward`} onClick={() => run(insert.layerCommand(page, id, position + 1))}><ChevronDown /></Button>
          </>}
        </li>
      })}
    </ol>
    <p className='type-caption text-muted-foreground px-3 pt-2'>Shift+Enter adds a name to the selection. Alt+Up or Alt+Down moves it. Items inside a group keep the group’s order.</p>
  </>
}

function TabOrderTab({ page, selection, onSelect, run, disabled }: Omit<Props, 'onClose' | 'upload'>) {
  const order = tabOrder(page, { includeHidden: true })
  const custom = (page.tab_order ?? []).length > 0
  if (!order.length) return <p className='type-caption text-muted-foreground px-3'>Nothing on this page can be reached with the keyboard yet.</p>
  return <>
    <div className='flex items-start justify-between gap-2 px-3 pb-2'>
      <p className='type-caption text-muted-foreground'>{custom ? 'The order you set. Keyboard and screen-reader users reach items in this order.'
        : 'Follows the page: top to bottom, then left to right. Move an item to set your own order.'}</p>
      {custom && <Button variant='outline' size='sm' className='h-7 shrink-0' disabled={disabled} onClick={() => run(insert.resetTabOrderCommand(page))}>Follow the page</Button>}
    </div>
    <ol aria-label='Tab order' className='grid'>
      {order.map((element, position) => {
        const id = element.element_id
        const selected = selection.includes(id)
        const name = insert.itemName(element)
        return <li key={id} className={cn('flex items-center gap-1 pr-2 pl-3', selected ? 'bg-selected' : 'hover:bg-subtle')}>
          <span className='type-caption text-muted-foreground w-6 shrink-0 tabular-nums'>{position + 1}</span>
          <button type='button' aria-pressed={selected} onClick={event => pick(event, id, selection, onSelect)}
            onKeyDown={event => {
              if (pickKey(event, id, selection, onSelect)) return
              if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
              // Handled here: the editor's Alt+arrow (move the selection) must not also run.
              event.preventDefault()
              event.stopPropagation()
              run(insert.tabOrderCommand(page, id, position + (event.key === 'ArrowUp' ? -1 : 1)))
            }}
            className={cn('type-body min-w-0 flex-1 truncate rounded-sm py-1.5 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
              selected && 'text-lake', element.hidden && 'text-muted-foreground')}>
            {name}{element.hidden && <span className='type-caption text-muted-foreground'> (hidden)</span>}
          </button>
          <Button variant='ghost' size='icon-sm' disabled={disabled || position === 0}
            aria-label={`Move ${name} earlier`} onClick={() => run(insert.tabOrderCommand(page, id, position - 1))}><ChevronUp /></Button>
          <Button variant='ghost' size='icon-sm' disabled={disabled || position === order.length - 1}
            aria-label={`Move ${name} later`} onClick={() => run(insert.tabOrderCommand(page, id, position + 1))}><ChevronDown /></Button>
        </li>
      })}
    </ol>
    <p className='type-caption text-muted-foreground px-3 pt-2'>Decorative items are left out. Alt+Up or Alt+Down on a name moves it.</p>
  </>
}
