import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import {
  ArrowDown, ArrowLeft, ArrowRight, BringToFront, ChevronsDown, Copy, Download, ExternalLink, FileSpreadsheet, FileText, Filter, Funnel, ImageIcon, Layers, LayoutDashboard, Link2, Lock, Maximize2, MessageSquareText, Minimize2, MoreHorizontal, Pencil, Rows3, Shapes, Sparkles, Table, Trash2,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuSub,
  DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import type {
  ChartDefinition, ChartWidget, ConnectorElement, DashboardDefinition, ElementPatch, ElementPlacement, FilterTree, Geometry,
  Interaction, LegacySpacer, RichText, ShapeElement, TextElement,
} from '../contracts'
import { hasImage, type ChartFileFormat } from './export'
import { DashboardPicture, PageBackgroundImage } from './picture'
import { useChartDocument } from './hooks'
import { useDatasetDefinition } from '../charts/chart-data'
import { drillContext, drillDimension, drilledChart, drillOptions, type DrillStep } from '../charts/drill'
import { NativeChart, type ValueSelection } from '../charts/native-chart'
import { LegendSlot } from '../charts/legend-slot'
import { VISUALS, type Visual } from '../charts/builder-model'
import { DrillDetail, drillPath, type DrillLevel } from './drill-detail'
import { TooltipPageCard } from './tooltip-page'
import { ReportThemeContext, themeVars, useReportTheme } from '../charts/report-theme'
import { FieldChoiceContext, fieldParameterFor, useFieldChoices, withField } from './field-parameters'
import { ToggleButtonView } from './toggle-button'
import {
  activeDrop, cellRect, DROP_TYPE, dropSize, gridWidgets, pageGrid, slotAt, widgetOf, type DropItem, type Element as PageElement,
  type Layout, type Page, type Widget,
} from './layout'
import {
  absoluteBoxes, boxStyle, clampBox, columnEdges, connectorPath, dashArray, fillCss, frameGrid, HANDLES, mobileHeight,
  mobileOrder, opacityOf, PHONE_ARROW, phoneArrow, PHONE_HALF_HEIGHT, PHONE_WIDTH, phoneSpan, reflowSpan, themeRadius, pageSize, readingOrder, resizeBox, sameBox, scaleFor, SNAP_DISTANCE, strokeColor, tabOrder,
  toGeometry, dropShadowOf, type Box, type Edges } from './frame'
import { bounds, index, otherBoxes, smartSnap, type Guide } from './authoring'
import { ICONS } from './icons'
import { BAND_Z, bandOf, itemName, layered, pinnedTo } from './insert'
import { ShapeHandles, shapeLiveStore, useShapeLive, type ShapeLiveStore } from './shape-handles'
import { shapeOutline, type ShapeKind } from './shapes'
import { ROW_PX, type CanvasPoint, type Collaborator } from './presence'
import { PresenceCursors } from './presence-ui'
import { AstroPointer, type AstroActivity } from './astro-pointer'
import { ParameterCard } from './parameter-card'

type CanvasProps = {
  /** Other people on this dashboard, and where this viewer's pointer is. */
  collaborators?: Collaborator[]
  onPointer?: (point: CanvasPoint | null) => void
  definition: DashboardDefinition
  page: Page
  draft: boolean
  editing: boolean
  /** Edit mode: the selected items, by element ID. */
  selection: readonly string[]
  onSelect: (elementIds: string[]) => void
  /** Edit mode: one completed move or resize, in page pixels. */
  onArrange: (placements: ElementPlacement[]) => void
  /** Edit a chart; `visual` opens it switched to another visual (Change visual). */
  onEditChart: (widget: Widget, chart: ChartDefinition, visual?: Visual) => void
  onDuplicate: (widget: Widget) => void
  onRemove: (widget: Widget) => void
  onAskAstro?: (widget: Widget, chart: ChartDefinition | undefined) => void
  /** The visual menu's "Explain the change": asks Astro what changed in this chart. */
  onExplain?: (widget: Widget, chart: ChartDefinition) => void
  /** Edit mode: puts the item in front of everything else on the page. */
  onBringToFront?: (widget: Widget) => void
  /** The value this chart has selected on the dashboard, for Drill down and Drill through from its menu. */
  selectionFor?: (widget: Widget) => ValueSelection | null
  contextFor: (widget: Widget, chart: ChartDefinition) => FilterTree | undefined
  onSelectValue: (widget: Widget, chart: ChartDefinition, selection: ValueSelection) => void
  /** Without Interact access, charts do not filter, drill or open links on click. */
  interactive?: boolean
  selectedValueFor?: (widget: Widget) => string[] | null
  /** Widgets the assistant just changed; they carry a brief marker. */
  highlighted?: string[]
  /** A change the assistant is making on this page: its pointer sits on the target. */
  astro?: { activity: AstroActivity; short: string } | null
  /** Links from a chart to other dashboards (drill-through). */
  linksFor?: (widget: Widget) => Interaction[]
  onOpenLink?: (link: Interaction, selection: ValueSelection) => void
  /** Edit mode: add or change a chart's link to another dashboard. */
  onEditLink?: (widget: Widget, chart: ChartDefinition) => void
  /** How the drag hint names an item ("Weekly net revenue", "KPI · Orders"); the kind's name by default. */
  nameOf?: (element: PageElement) => string
  /** Edit mode: a toolbar item was dropped on the page, at a 12-column cell. */
  onDropWidget?: (item: DropItem, cell: { x: number; y: number }) => void
  /** Edit mode: change one item's properties, such as a shape's handles or a line's ends. */
  onPatch?: (elementId: string, set: ElementPatch, message: string) => void
  /** Edit mode: the item right-clicked (null for the empty page) and where, in screen pixels. */
  onContextMenu?: (elementId: string | null, at: { x: number; y: number }) => void
  /**
   * D12: a shape picked with the pointer is drawn on the page. A drag draws its
   * box (Shift keeps its proportions); a click places it at its own size there.
   * Escape cancels.
   */
  draw?: { kind: ShapeKind; aspect: number; onDraw: (box: Box | null, at: { x: number; y: number }) => void; onCancel: () => void } | null
  /** Present only with Export access: download one chart as a file. */
  onDownload?: (chart: ChartDefinition, context: FilterTree | undefined, format: ChartFileFormat, root: HTMLElement) => void
  /** D9: what filters this chart now, one line each ("Region · All Java", "Selected · Surabaya"). */
  visualFilters?: (widget: Widget, chart: ChartDefinition) => string[]
  /** D16: the dashboard filters in words, for the drill-to-detail caption. */
  filterSummary?: string
  /** D17: the bookmark applied last, so a toggle button marks its segment. */
  activeBookmark?: string | null
  /** D17: a toggle button applies a bookmark (in view mode on click, while editing with Ctrl or Cmd). */
  onApplyBookmark?: (bookmarkId: string) => void
  /** The page tabs' zoom (1 = actual pixels); null fits the page as saved. */
  zoom?: number | null
  /** The scale that fits the page, so the zoom control can show it as a percentage. */
  onFitScale?: (scale: number) => void
}

/** A spacer kept from a grid dashboard: an empty frame that holds space, drawn above the page's items. */
type SpacerItem = LegacySpacer & { kind: 'spacer'; hidden?: false; decorative: true; name?: undefined }
/** Anything placed on the page. */
type Placed = PageElement | SpacerItem

/**
 * How the page is drawn right now: its scale, whether it is the phone column,
 * the saved page, the selection and the group being edited. None of this
 * changes while an item is dragged, so a drag redraws only what moves.
 */
type Frame = {
  scale: number; phone: boolean; reflow: boolean; page: Page; widgets: Map<string, Widget>
  selection: ReadonlySet<string>; scope: string | null; select: (id: string, additive: boolean) => void
  /** D9 focus mode: the item shown over the whole canvas while reading, and where it is drawn. */
  focused: string | null; focus: (id: string | null) => void
  focusBox: { left: number; top: number; width: number; height: number } | null
}

/** RULES §5b states: Compact is under 640 px, Medium 640–1023 px. */
const COMPACT_QUERY = '(max-width: 639px)'
export const MEDIUM_QUERY = '(min-width: 640px) and (max-width: 1023px)'
function subscribeScreen(callback: () => void) {
  const lists = [COMPACT_QUERY, MEDIUM_QUERY].map(query => window.matchMedia(query))
  lists.forEach(list => list.addEventListener('change', callback))
  return () => lists.forEach(list => list.removeEventListener('change', callback))
}
const screenState = () => window.matchMedia(COMPACT_QUERY).matches ? 'compact' : window.matchMedia(MEDIUM_QUERY).matches ? 'medium' : 'wide'

/** How far outside the screen a chart starts loading, so it is ready when scrolled to. */
const NEAR_SCREEN = '600px 0px'
/** Page pixels kept free below a scrolling page while editing, to drag into. */
const EDIT_ROOM = 216
/** A press becomes a drag after the pointer moves this many screen pixels. */
const DRAG_START = 3

/**
 * True once the element has come near the screen, and from then on. A page can
 * hold up to 150 items; only charts near the screen query and draw, so a long
 * page does not open every chart at once.
 */
function useNearScreen<T extends Element>(): [(node: T | null) => void, boolean] {
  const [node, setNode] = useState<T | null>(null)
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined')
  useEffect(() => {
    if (near || !node) return
    // The canvas scrolls inside its own box; measure against it so the margin counts there.
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setNear(true)
    }, { root: node.closest('[data-canvas-scroll]'), rootMargin: NEAR_SCREEN })
    observer.observe(node)
    return () => observer.disconnect()
  }, [near, node])
  return [setNode, near]
}

function ChartBody({ element, widget, props }: { element: PageElement; widget: ChartWidget; props: CanvasProps }) {
  const [place, near] = useNearScreen<HTMLDivElement>()
  const chart = useChartDocument(widget.chart_ref.chart_id, widget.chart_ref.revision, props.draft)
  const definition = chart.data
  const dataset = useDatasetDefinition(definition?.dataset_id, definition?.dataset_revision)
  const [steps, setSteps] = useState<DrillStep[]>([])
  const [pending, setPending] = useState<ValueSelection | null>(null)
  // D16: the rows behind a clicked value, in a modal that keeps its own drill path.
  const [detail, setDetail] = useState<DrillLevel[] | null>(null)
  // "Show as table" reads the same governed result as rows; a way of viewing, never saved.
  const [asTable, setAsTable] = useState(false)
  // D18: a chart with a tooltip page shows that page for the value under the pointer.
  const tooltipPage = element.kind === 'visual' && element.tooltip_page_id
    ? props.definition.pages.find(item => item.page_id === element.tooltip_page_id && item.kind === 'tooltip') : undefined
  const [tip, setTip] = useState<{ selection: ValueSelection; pinned: boolean } | null>(null)
  const onHoverValue = useCallback((selection: ValueSelection | null) => setTip(current => current?.pinned ? current
    : selection?.anchor ? { selection, pinned: Boolean(selection.additive) } : null), [])
  const closeTip = useCallback(() => setTip(null), [])
  const baseTitle = widget.title || definition?.title || 'Chart'
  // D18: a field parameter switches what this chart is split by, for this viewer.
  const parameter = fieldParameterFor(props.definition, element.element_id)
  const { choices, choose } = useFieldChoices()
  // Edit shows the chart as saved; the switch is for reading it.
  const chosenField = parameter && !props.editing ? choices[parameter.parameter_id] ?? parameter.default_field_id : undefined
  const switched = definition && parameter && chosenField && definition.dataset_id === parameter.dataset_id ? withField(definition, chosenField) : definition
  const showTitle = widget.style?.show_title ?? definition?.style?.show_title ?? true
  const effective = switched && widget.style ? {
    ...switched,
    style: { ...switched.style,
      ...(widget.style.show_legend !== null && widget.style.show_legend !== undefined ? { show_legend: widget.style.show_legend } : {}),
      ...(widget.style.show_labels !== null && widget.style.show_labels !== undefined ? { show_labels: widget.style.show_labels } : {}),
      ...(widget.style.palette ? { palette: widget.style.palette } : {}),
    },
  } as ChartDefinition : switched
  // Editing shows the chart as saved; drilling is a way of reading it.
  const active = props.editing ? [] : steps
  const drilled = effective ? drilledChart(effective, active) : undefined
  const shown = (drilled && asTable ? tableOf(drilled) : null) ?? drilled
  const context = effective ? drillContext(effective, active, props.contextFor(widget, effective)) : undefined
  const options = shown && !props.editing && dataset.data
    ? drillOptions(shown, dataset.data.fields, [drillDimension(effective!)?.field_id ?? '', ...active.map(step => step.field_id)])
    : []
  const download = shown && props.onDownload
    ? (format: ChartFileFormat, root: HTMLElement) => props.onDownload?.(shown, context, format, root)
    : undefined
  const links = props.editing ? [] : props.linksFor?.(widget) ?? []
  const select = (selection: ValueSelection) => {
    if (!effective || !shown) return
    // Without anything to drill into or open, a click filters the dashboard as before.
    // Adding to a selection or picking a legend entry filters directly, with no menu.
    if (selection.additive || selection.fromLegend || (!options.length && !active.length && !links.length)) {
      props.onSelectValue(widget, effective, selection)
    }
    else setPending(selection)
  }
  const openable = pending ? links.filter(link => link.mappings?.some(mapping => mapping.source.field_id === pending.field_id)) : []
  const title = active.length ? [baseTitle, ...active.map(step => step.label)].join(' › ') : baseTitle
  // A KPI card names its value beside its icon instead of in a title row.
  const kpi = definition?.visual === 'kpi'
  // D9: the visual menu acts on the value this chart has selected on the dashboard.
  const chosen = props.editing ? null : props.selectionFor?.(widget) ?? null
  const menu: VisualMenu = {
    drillDown: chosen && options.length ? () => setSteps([...active, { field_id: chosen.field_id, value: chosen.value, label: chosen.label,
      period: chosen.period, by: { field_id: options[0].field_id, date_grain: options[0].date_grain } }]) : undefined,
    drillThrough: chosen ? links.filter(link => link.mappings?.some(mapping => mapping.source.field_id === chosen.field_id))
      .map(link => ({ id: link.action_id, label: link.label ?? 'The linked dashboard', open: () => props.onOpenLink?.(link, chosen) })) : [],
    table: drilled && drilled.visual !== 'table' && tableOf(drilled) ? { on: asTable, toggle: () => setAsTable(!asTable) } : undefined,
  }
  return <WidgetFrame element={element} widget={widget} title={(showTitle && !kpi) || active.length ? title : ''}
    subtitle={showTitle && !kpi ? definition?.style?.subtitle : undefined} props={props} chart={definition}
    name={title} download={download} canImage={shown ? hasImage(shown) : false} menu={menu}
    drill={active.length ? { back: () => setSteps(active.slice(0, -1)), reset: () => setSteps([]), depth: active.length } : undefined}>
    {chart.isPending ? <div aria-busy='true' className='min-h-0 flex-1 motion-safe:animate-pulse rounded bg-muted/60' />
      : chart.isError || !shown ? <p role='alert' className='m-auto type-body text-muted-foreground'>This chart is unavailable with your current role.</p>
        : <div ref={place} className='relative flex min-h-0 flex-1 flex-col'>
          {parameter && chosenField && <div className='flex shrink-0 justify-end pb-1'>
            <Select value={chosenField} onValueChange={field => choose(parameter.parameter_id, field)}>
              <SelectTrigger size='sm' aria-label={`${parameter.title}: split ${baseTitle} by`}
                className='h-[22px] w-auto gap-1 rounded-sm px-2 type-caption'><span className='text-muted-foreground'>By</span><SelectValue /></SelectTrigger>
              <SelectContent align='end'>{parameter.options.map(option => <SelectItem key={option.field_id} value={option.field_id}>{option.label}</SelectItem>)}</SelectContent>
            </Select>
          </div>}
          {near ? <NativeChart chart={shown} draft={props.draft} context={context} kpiLabel={kpi && showTitle ? baseTitle : undefined}
            selectedLabel={active.length ? null : props.selectedValueFor?.(widget) ?? null}
            onSelectValue={props.editing || props.interactive === false ? undefined : select}
            onHoverValue={tooltipPage ? onHoverValue : undefined} />
            : <div data-waiting-chart='' className='min-h-0 flex-1 rounded bg-muted/40' />}
          {pending && <DropdownMenu open onOpenChange={open => { if (!open) setPending(null) }}>
            <DropdownMenuTrigger asChild>
              <span aria-hidden className='pointer-events-none absolute size-px'
                style={{ left: pending.anchor?.x ?? 16, top: pending.anchor?.y ?? 16 }} />
            </DropdownMenuTrigger>
            <DropdownMenuContent align='start' className='w-64'>
              <DropdownMenuLabel className='truncate type-caption text-muted-foreground'>{pending.label}</DropdownMenuLabel>
              {!active.length && effective && <DropdownMenuItem onSelect={() => props.onSelectValue(widget, effective, pending)}>
                <Filter />Filter the dashboard to this
              </DropdownMenuItem>}
              {openable.map(link => <DropdownMenuItem key={link.action_id} onSelect={() => props.onOpenLink?.(link, pending)}>
                <ExternalLink /><span className='truncate'>{link.label ?? 'Open the linked dashboard'}</span>
              </DropdownMenuItem>)}
              {effective && dataset.data && drillDimension(effective) && <DropdownMenuItem onSelect={() => setDetail(drillPath(effective, active, pending))}>
                <Rows3 />Show details
              </DropdownMenuItem>}
              {options.length > 0 && <DropdownMenuSub>
                <DropdownMenuSubTrigger><ChevronsDown />Drill into this by</DropdownMenuSubTrigger>
                <DropdownMenuSubContent className='max-h-72 overflow-y-auto'>
                  {options.map(option => <DropdownMenuItem key={`${option.field_id}:${option.date_grain ?? ''}`}
                    onSelect={() => setSteps([...active, { field_id: pending.field_id, value: pending.value, label: pending.label,
                      period: pending.period, by: { field_id: option.field_id, date_grain: option.date_grain } }])}>
                    {option.label}
                  </DropdownMenuItem>)}
                </DropdownMenuSubContent>
              </DropdownMenuSub>}
            </DropdownMenuContent>
          </DropdownMenu>}
          {tip && tooltipPage && effective && tip.selection.anchor && <TooltipPageCard page={tooltipPage} at={tip.selection.anchor} pinned={tip.pinned}
            draft={props.draft} dataset={effective.dataset_id} base={props.contextFor(widget, effective)} onClose={closeTip}
            context={drillContext(effective, [{ ...tip.selection, by: { field_id: tip.selection.field_id } }], props.contextFor(widget, effective))} />}
          {detail && effective && dataset.data && <DrillDetail chart={effective} fields={dataset.data.fields} initial={detail}
            base={props.contextFor(widget, effective)} draft={props.draft} sourceTitle={baseTitle} filterSummary={props.filterSummary ?? ''}
            dashboardId={props.definition.dashboard_id} canExport={Boolean(props.onDownload)}
            onAsk={props.onAskAstro ? () => props.onAskAstro?.(widget, effective) : undefined} onClose={() => setDetail(null)} />}
        </div>}
  </WidgetFrame>
}

/** What a chart's ⋯ menu can do beyond the common items. */
type VisualMenu = {
  drillDown?: () => void
  drillThrough: { id: string; label: string; open: () => void }[]
  table?: { on: boolean; toggle: () => void }
}

/** The chart's fields as a table over the same governed query, or null when it has no measure to list. */
function tableOf(chart: ChartDefinition): ChartDefinition | null {
  const encoding = chart.encoding as Record<string, unknown>
  const list = (key: string) => Array.isArray(encoding[key]) ? encoding[key] as unknown[] : encoding[key.slice(0, -1)] ? [encoding[key.slice(0, -1)]] : []
  const dimensions = list('dimensions'), measures = list('measures')
  if (!measures.length) return null
  return { ...chart, visual: 'table', encoding: { kind: 'table', dimensions, measures } as ChartDefinition['encoding'] }
}

function WidgetFrame({ element, widget, title, name = title, subtitle, props, chart, download, canImage = false, drill, menu, children }: {
  element: Placed; widget: Widget; title: string; name?: string; subtitle?: string; props: CanvasProps; chart?: ChartDefinition
  download?: (format: ChartFileFormat, root: HTMLElement) => void; canImage?: boolean
  drill?: { back: () => void; reset: () => void; depth: number }; menu?: VisualMenu; children: React.ReactNode
}) {
  const root = useRef<HTMLDivElement>(null)
  const [legendSlot, setLegendSlot] = useState<HTMLDivElement | null>(null)
  const { focused, focus, phone } = useFrame()
  const inFocus = focused === element.element_id
  // D9: while reading, a chart lists what filters it and opens in focus mode.
  const reading = !props.editing && !phone && widget.kind === 'chart' && Boolean(chart)
  const filtersHere = reading && chart ? props.visualFilters?.(widget, chart) ?? [] : []
  const highlighted = props.highlighted?.includes(widget.widget_id) ?? false
  const header = Boolean(title || drill)
  const explore = Boolean(menu?.drillDown || menu?.drillThrough.length || menu?.table || download)
  const hasActions = Boolean(props.onAskAstro || explore || props.editing || reading)
  const actions = (className: string) => <div className={className}>
    {props.onAskAstro && <Button variant='ghost' size='icon-sm' aria-label={`Ask Astro about ${name || 'this widget'}`}
      onClick={event => { event.stopPropagation(); props.onAskAstro?.(widget, chart) }}><Sparkles className='size-3.5' /></Button>}
    {reading && <Popover>
      <PopoverTrigger asChild><Button variant='ghost' size='icon-sm' aria-label={`Filters on ${name || 'this chart'}`}
        onClick={event => event.stopPropagation()}><Funnel className='size-3.5' /></Button></PopoverTrigger>
      <PopoverContent align='end' className='flex w-64 flex-col gap-2 p-3' onClick={event => event.stopPropagation()}>
        <p className='type-body-medium text-foreground'>Filters on this visual</p>
        {filtersHere.length
          ? <ul className='flex flex-col gap-1'>{filtersHere.map(line => <li key={line} className='type-caption text-ink-secondary'>{line}</li>)}</ul>
          : <p className='type-caption text-muted-foreground'>No filter changes this visual. It shows every row your role can see.</p>}
      </PopoverContent>
    </Popover>}
    {reading && <Button variant='ghost' size='icon-sm' aria-label={inFocus ? 'Back to the report' : `Focus on ${name || 'this chart'}`} aria-pressed={inFocus}
      onClick={event => { event.stopPropagation(); focus(inFocus ? null : element.element_id) }}>
      {inFocus ? <Minimize2 className='size-3.5' /> : <Maximize2 className='size-3.5' />}</Button>}
    {/* D9: one ⋯ menu in view and edit mode; each item shows only where it can act. */}
    {(explore || props.editing || props.onAskAstro) && <DropdownMenu>
      <DropdownMenuTrigger asChild><Button variant='ghost' size='icon-sm' aria-label={`${name || 'Widget'} actions`}
        onClick={event => event.stopPropagation()}><MoreHorizontal className='size-3.5' /></Button></DropdownMenuTrigger>
      <DropdownMenuContent align='end' className='w-60'>
        {props.onAskAstro && <DropdownMenuItem onSelect={() => props.onAskAstro?.(widget, chart)}><Sparkles />Ask Astro about this</DropdownMenuItem>}
        {props.onAskAstro && widget.kind === 'chart' && chart && props.onExplain && <DropdownMenuItem onSelect={() => props.onExplain?.(widget, chart)}><MessageSquareText />Explain the change</DropdownMenuItem>}
        {props.onAskAstro && (explore || props.editing) && <DropdownMenuSeparator />}
        {menu?.drillDown && <DropdownMenuItem onSelect={menu.drillDown}><ArrowDown />Drill down</DropdownMenuItem>}
        {menu && menu.drillThrough.length > 0 && <DropdownMenuSub>
          <DropdownMenuSubTrigger><ArrowRight />Drill through</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className='w-[200px]'>
            <DropdownMenuLabel className='type-caption text-muted-foreground'>Drill through to</DropdownMenuLabel>
            {menu.drillThrough.map(link => <DropdownMenuItem key={link.id} onSelect={link.open}><LayoutDashboard /><span className='min-w-0 flex-1'>{link.label}</span></DropdownMenuItem>)}
          </DropdownMenuSubContent>
        </DropdownMenuSub>}
        {menu?.table && <DropdownMenuItem onSelect={menu.table.toggle}><Table />{menu.table.on ? 'Show as chart' : 'Show as table'}</DropdownMenuItem>}
        {download && <DropdownMenuSub>
          <DropdownMenuSubTrigger aria-label={`Download ${name || 'chart'}`}><Download />Export data</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            {canImage && <DropdownMenuItem onSelect={() => root.current && download('png', root.current)}><ImageIcon />Image (PNG)</DropdownMenuItem>}
            <DropdownMenuItem onSelect={() => root.current && download('csv', root.current)}><FileText />Data (CSV)</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => root.current && download('xlsx', root.current)}><FileSpreadsheet />Data (Excel)</DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>}
        {props.editing && <>
          {explore && <DropdownMenuSeparator />}
          {widget.kind === 'chart' && chart && <DropdownMenuItem onSelect={() => props.onEditChart(widget, chart)}><Pencil />Edit chart</DropdownMenuItem>}
          {/* Every visual, including those the Build pane's sixteen tiles leave out (Bar list). */}
          {widget.kind === 'chart' && chart && <DropdownMenuSub>
            <DropdownMenuSubTrigger><Shapes />Change visual</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className='max-h-80 w-44 overflow-y-auto'>
              <DropdownMenuRadioGroup value={chart.visual} onValueChange={visual => props.onEditChart(widget, chart, visual as Visual)}>
                {VISUALS.map(item => <DropdownMenuRadioItem key={item.value} value={item.value}>{item.label}</DropdownMenuRadioItem>)}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>}
          <DropdownMenuItem onSelect={() => props.onDuplicate(widget)}><Copy />Duplicate</DropdownMenuItem>
          {props.onBringToFront && <DropdownMenuItem onSelect={() => props.onBringToFront?.(widget)}><BringToFront />Bring to front</DropdownMenuItem>}
          {widget.kind === 'chart' && chart && props.onEditLink && <DropdownMenuItem onSelect={() => props.onEditLink?.(widget, chart)}><Link2 />Link to a dashboard…</DropdownMenuItem>}
          <DropdownMenuSeparator />
          <DropdownMenuItem variant='destructive' onSelect={() => props.onRemove(widget)}><Trash2 />Remove</DropdownMenuItem>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>}
  </div>
  // LakeSpace D2/D9: the title in Title/Section with an optional Caption line
  // under it, a chart's legend at the right of that row, and the card's
  // actions in a 26 px bar over its top-right corner, shown on hover, focus or
  // selection, so they never push the title or the chart.
  return <div ref={root} data-element-body='' className={cn('relative flex size-full flex-col overflow-hidden',
    !props.editing && 'outline-input group-hover/widget:outline group-hover/widget:outline-1',
    // A KPI rule's effect reaches the card: its border, or its fill (LakeSpace D14).
    'has-[[data-kpi-rule$=border_and_value][data-kpi-rule^=negative]]:!border-status-danger has-[[data-kpi-rule$=border_and_value][data-kpi-rule^=negative]]:!bg-status-danger/5 has-[[data-kpi-rule$=border_and_value][data-kpi-rule^=warning]]:!border-warning-strong',
    'has-[[data-kpi-rule$=border_and_value][data-kpi-rule^=positive]]:!border-success-strong',
    'has-[[data-kpi-rule$=fill][data-kpi-rule^=negative]]:!bg-status-danger-bg has-[[data-kpi-rule$=fill][data-kpi-rule^=warning]]:!bg-status-warning-bg has-[[data-kpi-rule$=fill][data-kpi-rule^=positive]]:!bg-status-success-bg',
    highlighted && 'ring-2 ring-brand/60 motion-safe:transition-shadow')} style={boxStyle(element.style)}>
    {header && <div data-widget-header='' className='-mt-0.5 flex shrink-0 items-start justify-between gap-3'>
      <div className='flex min-w-0 items-start gap-1'>
        {drill && <Button variant='ghost' size='icon-sm' className='-ms-1 shrink-0' aria-label='Back up one level'
          onClick={event => { event.stopPropagation(); drill.back() }}><ArrowLeft className='size-4' /></Button>}
        <div className='min-w-0'>
          <h3 className='truncate type-title-section text-foreground' title={title}>{title}</h3>
          {subtitle && <p className='truncate type-caption text-muted-foreground' title={subtitle}>{subtitle}</p>}
        </div>
        {drill && drill.depth > 1 && <Button variant='link' size='sm' className='h-[22px] shrink-0 px-1 type-caption text-muted-foreground'
          onClick={event => { event.stopPropagation(); drill.reset() }}>Reset</Button>}
      </div>
      <div ref={setLegendSlot} data-legend-slot='' className='flex min-w-0 shrink items-center pt-0.5 empty:hidden' />
    </div>}
    {hasActions && actions(cn('absolute top-[7px] right-[7px] z-10 flex h-[26px] items-center gap-0.5 rounded-md border border-border bg-surface px-0.5',
      inFocus ? 'opacity-100' : 'opacity-0 focus-within:opacity-100 has-[[aria-expanded=true]]:opacity-100 group-hover/widget:opacity-100 group-data-selected/widget:opacity-100 motion-safe:transition-opacity'))}
    <LegendSlot.Provider value={legendSlot}>
    <div className='flex min-h-0 flex-1 flex-col'>{children}</div>
    </LegendSlot.Provider>
    {highlighted && <span role='status' className='pointer-events-none absolute top-1 right-1 flex items-center gap-1 rounded-full bg-primary px-2 py-0.5 type-caption text-primary-foreground motion-safe:animate-in motion-safe:fade-in'>
      <Sparkles className='size-3' aria-hidden />Changed by Astro
    </span>}
  </div>
}

const TEXT_ROLE: Record<NonNullable<TextElement['role']>, string> = {
  title: 'type-display-small', heading: 'type-title-page',
  body: 'type-body text-muted-foreground', caption: 'type-caption text-muted-foreground',
}

function Runs({ text }: { text: RichText | undefined }) {
  return (text?.runs ?? []).map((run, index) => !('text' in run)
    // A value reads from its chart's result; until that is wired, show that it is missing rather than guess.
    ? <span key={index} aria-label='Value not available'>—</span>
    : run.weight ? <span key={index} style={{ fontWeight: run.weight }}>{run.text}</span> : run.text)
}

function TextBody({ element, widget, props }: { element: TextElement; widget: Widget; props: CanvasProps }) {
  return <WidgetFrame element={element} widget={widget} title={element.title ?? ''} props={props}>
    <p className={cn('min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words', TEXT_ROLE[element.role ?? 'body'])}>
      <Runs text={element.text} />
    </p>
  </WidgetFrame>
}

function gradientEnds(angle: number) {
  const radians = (angle - 90) * Math.PI / 180
  const x = Math.cos(radians) / 2
  const y = Math.sin(radians) / 2
  return { x1: 0.5 - x, y1: 0.5 - y, x2: 0.5 + x, y2: 0.5 + y }
}

/**
 * A shape drawn over its box. Its outline keeps its width at any scale, and
 * only the painted part takes the pointer, so a visual under the empty corners
 * of an arrow still answers clicks (RULES §10b). Words sit in the shape's text box.
 */
/**
 * M12: a block arrow in the phone column, turned along the column, with the
 * words it carried on the page set beside it in the arrow's colour.
 */
function PhoneArrowBody({ element, direction }: { element: ShapeElement; direction: 'down' | 'up' }) {
  const { w, h } = PHONE_ARROW
  const fill = element.style?.fill
  // A gradient or picture fill has no single colour; the arrow then takes the lake accent.
  const colour = (fill && 'token' in fill ? fillCss(fill) : undefined) ?? 'var(--accent-lake)'
  const path = `M${w * 0.28} 0L${w * 0.72} 0L${w * 0.72} ${h * 0.52}L${w} ${h * 0.52}L${w / 2} ${h}L0 ${h * 0.52}L${w * 0.28} ${h * 0.52}Z`
  return <div className='flex size-full items-center gap-3 ps-10'>
    <svg aria-hidden width={w} height={h} viewBox={`0 0 ${w} ${h}`} className='shrink-0' style={direction === 'up' ? { transform: 'rotate(180deg)' } : undefined}>
      <path d={path} fill={colour} />
    </svg>
    {(element.text?.runs?.length ?? 0) > 0 && <span className='min-w-0 type-body-medium' style={{ color: colour }}><Runs text={element.text} /></span>}
  </div>
}

function ShapeBody({ element, w: width, h: height }: { element: ShapeElement; w: number; h: number }) {
  const { scale } = useFrame()
  const live = useShapeLive(useContext(ShapeLiveContext), element.element_id)
  const w = width * scale
  const h = height * scale
  const style = element.style
  const stroke = style?.stroke
  const sw = stroke && (stroke.width ?? 1) > 0 ? stroke.width ?? 1 : 0
  const fill = style?.fill
  const gradientId = `fill-${element.element_id}`
  const paint = fill && 'start' in fill ? `url(#${CSS.escape(gradientId)})` : fillCss(fill) ?? 'none'
  const common = { fill: paint, stroke: strokeColor(stroke) ?? 'none', strokeWidth: sw, strokeDasharray: dashArray(stroke),
    style: { pointerEvents: 'visiblePainted' } as React.CSSProperties }
  const kind = (element.shape ?? 'rect') as ShapeKind
  const outline = shapeOutline(kind, width, height, live?.adjust ?? element.adjust)
  const inset = sw / 2
  const pill = kind === 'pill' || (style?.radius ?? 0) >= 9999
  const corner = pill ? Math.min(w, h) / 2 : undefined
  const words = (element.text?.runs ?? []).map(run => 'text' in run ? run.text : '').join('')
  const text = element.text_style
  // A turn being dragged shows on the outline; the saved turn is on the item's box.
  const turn = live?.rotation !== undefined ? live.rotation - (element.geometry.rotation ?? 0) : 0
  let shape: React.ReactNode
  if (kind === 'rect') shape = <rect x={inset} y={inset} width={Math.max(0, w - sw)} height={Math.max(0, h - sw)} rx={corner} {...common}
    style={{ ...common.style, ...(corner === undefined ? { rx: themeRadius(style?.radius), ry: themeRadius(style?.radius) } : {}) } as React.CSSProperties} />
  else if (kind === 'line') shape = <path d={outline.d} {...common} fill='none' stroke={strokeColor(stroke) ?? fillCss(fill) ?? 'var(--foreground)'} strokeWidth={Math.max(1, sw)} vectorEffect='non-scaling-stroke' />
  else shape = <path d={outline.d} {...common} vectorEffect='non-scaling-stroke' strokeLinejoin='round' />
  return <div className='pointer-events-none relative size-full' style={turn ? { transform: `rotate(${turn}deg)` } : undefined}>
    <svg aria-hidden width={w} height={h} className='pointer-events-none block overflow-visible' style={{ opacity: opacityOf(style), filter: dropShadowOf(style) }}
      {...(kind === 'rect' ? {} : { viewBox: `0 0 ${Math.max(1, width)} ${Math.max(1, height)}`, preserveAspectRatio: 'none' })}>
      {fill && 'start' in fill && <defs><linearGradient id={gradientId} {...gradientEnds(fill.angle ?? 180)}>
        <stop offset='0' style={{ stopColor: `var(--${fill.start})` }} /><stop offset='1' style={{ stopColor: `var(--${fill.end})` }} />
      </linearGradient></defs>}
      {shape}
    </svg>
    {words && <div data-shape-text='' className={cn('pointer-events-none absolute flex items-center overflow-hidden px-[0.4em] leading-tight font-medium break-words',
      text?.align === 'start' ? 'justify-start text-left' : text?.align === 'end' ? 'justify-end text-right' : 'justify-center text-center')}
      style={{ left: outline.text.x * scale, top: outline.text.y * scale, width: outline.text.w * scale, height: outline.text.h * scale,
        fontSize: (text?.size ?? 13) * scale, color: `var(--${text?.token ?? 'foreground'})` }}>
      <span className='min-w-0 whitespace-pre-wrap'>{words}</span>
    </div>}
  </div>
}

type Side = 'n' | 'e' | 's' | 'w'
const SIDE_WORDS: Record<Side, string> = { n: 'top', e: 'right', s: 'bottom', w: 'left' }
const anchorOf = (box: Box, side: Side) => side === 'n' ? { x: box.x + box.w / 2, y: box.y } : side === 's' ? { x: box.x + box.w / 2, y: box.y + box.h }
  : side === 'e' ? { x: box.x + box.w, y: box.y + box.h / 2 } : { x: box.x, y: box.y + box.h / 2 }

/** The points of a connector path, from its `d`. */
function pathPoints(d: string): { x: number; y: number }[] {
  const numbers = (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number)
  const points: { x: number; y: number }[] = []
  for (let index = 0; index + 1 < numbers.length; index += 2) points.push({ x: numbers[index], y: numbers[index + 1] })
  return points
}

/** Where a line's label sits: near its start, in the middle of its path, or near its end. */
function labelPoint(d: string, at: 'start' | 'middle' | 'end'): { x: number; y: number } {
  const points = pathPoints(d)
  const first = points[0]
  const last = points[points.length - 1]
  if (at !== 'middle') {
    const t = at === 'start' ? 0.18 : 0.82
    return { x: first.x + (last.x - first.x) * t, y: first.y + (last.y - first.y) * t }
  }
  if (/ Q /.test(d) && points.length === 3) {
    const [p, c, q] = points
    return { x: 0.25 * p.x + 0.5 * c.x + 0.25 * q.x, y: 0.25 * p.y + 0.5 * c.y + 0.25 * q.y }
  }
  if (points.length === 4) return { x: (points[1].x + points[2].x) / 2, y: (points[1].y + points[2].y) / 2 }
  return { x: (first.x + last.x) / 2, y: (first.y + last.y) / 2 }
}

/** The item and side an end dropped at `point` attaches to: the top item whose box (with a margin) holds it. */
function attachAt(point: { x: number; y: number }, page: Page, boxes: Map<string, Box>, self: string): { id: string; side: Side } | null {
  const margin = 12
  const top = [...(page.elements ?? [])].reverse()
    .filter(item => item.element_id !== self && item.kind !== 'connector' && !item.hidden)
    .find(item => { const box = boxes.get(item.element_id); return box && point.x >= box.x - margin && point.x <= box.x + box.w + margin && point.y >= box.y - margin && point.y <= box.y + box.h + margin })
  if (!top) return null
  const box = boxes.get(top.element_id)!
  const side = (['n', 'e', 's', 'w'] as Side[]).map(item => ({ item, gap: Math.hypot(anchorOf(box, item).x - point.x, anchorOf(box, item).y - point.y) }))
    .sort((a, b) => a.gap - b.gap)[0].item
  return { id: top.element_id, side }
}

/**
 * A connector between two items (or points), drawn on the page's vector layer.
 * An end that cannot be found, such as a data point that is not resolved,
 * hides the line instead of drawing it somewhere wrong. Selected in Edit, its
 * ends can be dragged onto a card's top, right, bottom or left anchor; from
 * then on the line follows the card (LakeSpace D13).
 */
function ConnectorView({ element: saved, origin, boxes, props, z }: {
  element: ConnectorElement; origin: { x: number; y: number }; boxes: Map<string, Box>; props: CanvasProps; z: number
}) {
  const { scale, page, selection, select } = useFrame()
  const [dragging, setDragging] = useState<{ end: 'start' | 'end'; point: { x: number; y: number }; target: { id: string; side: Side } | null } | null>(null)
  // While items are dragged, lines follow their live boxes.
  const liveBoxes = (useDragView()?.boxes as Map<string, Box> | undefined) ?? boxes
  const element: ConnectorElement = dragging
    ? { ...saved, [dragging.end]: dragging.target ? { kind: 'element', element_id: dragging.target.id, side: dragging.target.side } : { kind: 'point', ...dragging.point } }
    : saved
  const path = connectorPath(element, liveBoxes)
  if (!path) return null
  const { width, height } = pageSize(page)
  const stroke = element.style?.stroke ?? { token: 'muted-foreground', width: 2, dash: 'solid' as const }
  const sw = stroke.width ?? 2
  const colour = strokeColor(stroke) ?? 'var(--muted-foreground)'
  const selected = selection.has(element.element_id)
  const label = element.name || 'Connector'
  const head = element.head ?? 'arrow'
  const tail = element.tail ?? 'none'
  const points = pathPoints(path.d)
  const startAngle = points.length > 1 ? Math.atan2(points[0].y - points[1].y, points[0].x - points[1].x) * 180 / Math.PI : 0
  const ending = (kind: string, at: { x: number; y: number }, angle: number) => kind === 'arrow'
    ? <path d={`M 0 0 L ${-3 - 3 * sw} ${-2 - 1.5 * sw} L ${-3 - 3 * sw} ${2 + 1.5 * sw} Z`} fill={colour}
      transform={`translate(${at.x} ${at.y}) rotate(${angle}) scale(${1 / scale})`} />
    : kind === 'dot' ? <circle cx={at.x} cy={at.y} r={(2 + sw) / scale} fill={colour} /> : null
  const words = element.label ?? ''
  const where = words ? labelPoint(path.d, element.label_at ?? 'middle') : null
  const labelWidth = (16 + words.length * 6.6) / scale
  const ends = props.editing && selected && props.onPatch && !element.locked
  const targetBox = dragging?.target ? liveBoxes.get(dragging.target.id) : undefined
  // D13: a selected line shows the anchors of the cards it is attached to.
  const attached = ends && !dragging ? [saved.start, saved.end].flatMap(end => end.kind === 'element' ? [liveBoxes.get(end.element_id)].filter((box): box is Box => Boolean(box)) : []) : []
  const targetName = dragging?.target ? (index(page).get(dragging.target.id)?.element ?? null) : null
  const targetLabel = targetName ? (props.nameOf ?? itemName)(targetName) : ''

  const dragEnd = (end: 'start' | 'end') => (event: React.PointerEvent<SVGCircleElement>) => {
    if (event.button !== 0) return
    event.stopPropagation()
    event.preventDefault()
    const svg = event.currentTarget.ownerSVGElement
    if (!svg) return
    const toPage = (next: PointerEvent) => {
      const rect = svg.getBoundingClientRect()
      return { x: Math.round((next.clientX - rect.left) / scale), y: Math.round((next.clientY - rect.top) / scale) }
    }
    let last: NonNullable<typeof dragging> | null = null
    const move = (next: PointerEvent) => {
      const point = toPage(next)
      // Alt places the end where it is, without attaching it.
      last = { end, point, target: next.altKey ? null : attachAt(point, page, liveBoxes, saved.element_id) }
      setDragging(last)
    }
    const finish = (commit: boolean) => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancel)
      setDragging(null)
      if (!commit || !last) return
      const other = end === 'start' ? saved.end : saved.start
      if (last.target && 'element_id' in other && other.element_id === last.target.id) return
      const found = last.target ? index(page).get(last.target.id)?.element : undefined
      props.onPatch?.(saved.element_id, { [end]: last.target ? { kind: 'element', element_id: last.target.id, side: last.target.side } : { kind: 'point', x: last.point.x, y: last.point.y } },
        last.target && found ? `Attached the ${end} to ${itemName(found)}, ${SIDE_WORDS[last.target.side]} anchor` : `Detached the ${end} of the line`)
    }
    const up = () => finish(true)
    const cancel = () => finish(false)
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
  }

  return <svg data-element-id={element.element_id} data-kind='connector' className='pointer-events-none absolute overflow-visible'
    style={{ left: -origin.x * scale, top: -origin.y * scale, width: width * scale, height: height * scale, zIndex: dragging ? 999 : z,
      opacity: opacityOf(element.style) }}
    viewBox={`0 0 ${width} ${height}`} preserveAspectRatio='none'
    aria-hidden={!props.editing && element.decorative ? true : undefined}>
    {attached.map((box, at) => <g key={at} aria-hidden data-testid='connector-anchors'>
      {(['n', 'e', 's', 'w'] as Side[]).map(side => { const point = anchorOf(box, side); return <circle key={side} cx={point.x} cy={point.y} r={3.5 / scale} fill='var(--background)' stroke='var(--accent-lake)' strokeWidth={1.5 / scale} /> })}
    </g>)}
    {targetBox && <g aria-hidden data-testid='connector-target'>
      <rect x={targetBox.x} y={targetBox.y} width={targetBox.w} height={targetBox.h} rx={11 / scale} fill='none' stroke='var(--accent-lake)' strokeWidth={1.5 / scale} strokeDasharray={`${5 / scale} ${4 / scale}`} />
      {(['n', 'e', 's', 'w'] as Side[]).map(side => { const at = anchorOf(targetBox, side); return <circle key={side} cx={at.x} cy={at.y} r={4 / scale} fill='var(--background)' stroke='var(--accent-lake)' strokeWidth={1.5 / scale} /> })}
    </g>}
    <g role={props.editing || !element.decorative ? 'img' : undefined} aria-label={props.editing || !element.decorative ? `${label}${words ? `, ${words}` : ''}` : undefined}
      tabIndex={props.editing ? 0 : undefined} className={cn(props.editing && 'pointer-events-auto cursor-pointer outline-none', element.hidden && 'opacity-40')}
      onFocus={props.editing ? event => { if ((event.currentTarget as Element).matches(':focus-visible')) select(element.element_id, false) } : undefined}
      onClick={props.editing ? event => { event.stopPropagation(); select(element.element_id, event.shiftKey || event.metaKey || event.ctrlKey) } : undefined}>
      {props.editing && <path d={path.d} fill='none' stroke='transparent' strokeWidth={12 / scale} />}
      <path d={path.d} fill='none' stroke={colour} strokeWidth={sw / scale} strokeDasharray={dashArray(stroke)} vectorEffect='non-scaling-stroke'
        strokeLinecap='round' strokeLinejoin='round' />
      {ending(head, path.end, path.angle)}
      {ending(tail, path.start, startAngle)}
      {selected && <path d={path.d} fill='none' stroke='var(--ring)' strokeWidth={(sw + 4) / scale} strokeOpacity={0.35} />}
      {where && <g data-connector-label=''>
        <rect x={where.x - labelWidth / 2} y={where.y - 11 / scale} width={labelWidth} height={22 / scale} rx={11 / scale}
          fill={`var(--${element.label_fill ?? 'card'})`} stroke={colour} strokeWidth={1 / scale} />
        <text x={where.x} y={where.y + 4 / scale} textAnchor='middle' fontSize={12 / scale} fontWeight={500} fill={colour}>{words}</text>
      </g>}
    </g>
    {ends && (['start', 'end'] as const).map(end => { const at = end === 'start' ? path.start : path.end
      return <circle key={end} data-handle={`connector-${end}`} cx={at.x} cy={at.y} r={6 / scale} fill='var(--background)' stroke='var(--accent-lake)' strokeWidth={2 / scale}
        className='pointer-events-auto cursor-move' onPointerDown={dragEnd(end)}>
        <title>{`Drag the ${end} onto a card to attach it. Alt places it without attaching`}</title>
      </circle> })}
    {dragging?.target && targetName && <g aria-hidden>
      <rect x={dragging.point.x + 10 / scale} y={dragging.point.y + 6 / scale} width={(28 + (targetLabel.length + SIDE_WORDS[dragging.target.side].length + 3) * 6.2) / scale} height={20 / scale} rx={5 / scale} fill='var(--accent-lake)' />
      <text x={dragging.point.x + 18 / scale} y={dragging.point.y + 20 / scale} fontSize={11 / scale} fill='var(--background)'>{`${targetLabel} · ${SIDE_WORDS[dragging.target.side]}`}</text>
    </g>}
  </svg>
}

/** What a drag in progress shows: its guides and every item's live box (page pixels, spacers included). */
type DragView = {
  guides: readonly Guide[]; boxes: ReadonlyMap<string, Box>
  /** A move: where the moved items are now, and whether they are free shapes (no grid). */
  at?: Box; loose?: boolean
}
type DragStore = { get: () => DragView | null; set: (view: DragView | null) => void; subscribe: (listener: () => void) => () => void }

/**
 * The drag view lives outside React state, so a frame of a drag re-renders only
 * what draws it (guides, selection bounds and lines), not the canvas.
 */
function dragStore(): DragStore {
  let view: DragView | null = null
  const listeners = new Set<() => void>()
  return {
    get: () => view,
    set: next => { view = next; listeners.forEach(listener => listener()) },
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}
const DragContext = createContext<DragStore>(dragStore())
const ShapeLiveContext = createContext<ShapeLiveStore>(shapeLiveStore())
const useDragView = () => {
  const store = useContext(DragContext)
  return useSyncExternalStore(store.subscribe, store.get)
}

/** Above every layer band (BAND_Z tops out at 600 plus the items in it). */
const FOCUS_Z = 5000

const FrameContext = createContext<Frame>({
  scale: 1, phone: false, reflow: false, page: { page_id: '', title: '' } as Page, widgets: new Map(),
  selection: new Set(), scope: null, select: () => undefined, focused: null, focus: () => undefined, focusBox: null,
})
const useFrame = () => useContext(FrameContext)

function labelOf(element: Placed, widgets: Map<string, Widget>): string {
  switch (element.kind) {
    case 'visual': return element.title || element.name || 'Chart'
    case 'text': {
      const plain = (element.text?.runs ?? []).map(run => 'text' in run ? run.text : '').join('').trim()
      return element.title || element.name || (plain.length > 60 ? `${plain.slice(0, 57)}…` : plain) || 'Text'
    }
    case 'image': return element.title || element.alt || 'Image'
    case 'filter': return element.title || element.name || 'Filter'
    case 'icon': return element.label || element.name || 'Icon'
    case 'shape': return element.name || 'Shape'
    case 'annotation': return element.name || 'Note'
    case 'group': return element.name || 'Group'
    case 'button': return element.name || element.tooltip || 'Toggle button'
    case 'parameter': return element.title || element.name || 'What-if parameter'
    case 'spacer': return element.title || 'Spacer'
    default: return widgets.get(element.element_id)?.title || 'Item'
  }
}

/** Starts a move (or, from a handle, a resize) of an item whose parent group is `parent`. */
type Gesture = (element: Placed, parent: string | null, mode: 'move' | Edges) => (event: React.PointerEvent) => void
/** Geometry of items being dragged, by element ID, in their parent's coordinates. */
type Live = ReadonlyMap<string, Geometry>

const EDGE_CURSOR: Record<Edges, string> = {
  n: 'cursor-ns-resize', s: 'cursor-ns-resize', e: 'cursor-ew-resize', w: 'cursor-ew-resize',
  ne: 'cursor-nesw-resize', sw: 'cursor-nesw-resize', nw: 'cursor-nwse-resize', se: 'cursor-nwse-resize',
}
const EDGE_PLACE: Record<Edges, string> = {
  nw: '-top-1 -left-1', n: '-top-1 left-1/2 -translate-x-1/2', ne: '-top-1 -right-1', e: 'top-1/2 -right-1 -translate-y-1/2',
  se: '-right-1 -bottom-1', s: '-bottom-1 left-1/2 -translate-x-1/2', sw: '-bottom-1 -left-1', w: 'top-1/2 -left-1 -translate-y-1/2',
}
const ORIGIN = { x: 0, y: 0 }

/** Order siblings for the keyboard and screen readers; stacking stays the saved order. */
function domOrder(elements: readonly PageElement[], page: Page, top: boolean, editing: boolean): PageElement[] {
  const shown = elements.filter(item => editing || !item.hidden)
  const ordered = top ? tabOrder({ ...page, elements: shown }, { includeHidden: true }) : readingOrder(shown.filter(item => !item.decorative))
  const rest = shown.filter(item => !ordered.includes(item))
  return [...ordered, ...rest]
}

function holds(element: PageElement, live: Live): boolean {
  return element.kind === 'group' && element.children.some(child => live.has(child.element_id) || holds(child, live))
}

/**
 * A layer of items. It is memoised, so moving items by translating their nodes
 * renders nothing here; only lines, which read the live boxes, redraw.
 */
const ElementsLayer = memo(function ElementsLayer({ elements, origin, boxes, props, gesture, parent, live }: {
  elements: readonly PageElement[]; origin: { x: number; y: number }; boxes: Map<string, Box>
  props: CanvasProps; gesture: Gesture; parent: string | null; live: Live | null
}) {
  const { page } = useFrame()
  const stack = new Map(elements.map((item, index) => [item.element_id, index + 1]))
  const ordered = useMemo(() => domOrder(elements, page, parent === null, props.editing), [elements, page, parent, props.editing])
  return ordered.map(element => {
    // Shapes in front, visuals, behind visuals and background stack as bands (RULES §10b); page order inside a band.
    const z = (parent === null ? BAND_Z[bandOf(element)] : 0) + (stack.get(element.element_id) ?? 1)
    if (element.kind === 'connector') return <ConnectorView key={element.element_id} element={element} origin={origin} boxes={boxes} props={props} z={z} />
    // A note sits on a data point; until it can be located it is shown only while editing.
    if (element.kind === 'annotation' && !props.editing) return null
    const group = element.kind === 'group'
    return <ElementView key={element.element_id} element={element} origin={origin} props={props} gesture={gesture} parent={parent} z={z}
      override={live?.get(element.element_id)} live={group && live && holds(element, live) ? live : null} boxes={group ? boxes : null} />
  })
})

/**
 * One placed item. It is memoised: while something else is dragged it does not
 * redraw, and its content (a chart, say) keeps its own render while only its
 * box moves.
 */
const ElementView = memo(function ElementView({ element, origin, props, gesture, parent, z, override, live, boxes }: {
  element: Placed; origin: { x: number; y: number }; props: CanvasProps; gesture: Gesture
  parent: string | null; z: number; override?: Geometry; live: Live | null; boxes: Map<string, Box> | null
}) {
  const frame = useFrame()
  const shapeLive = useContext(ShapeLiveContext)
  const { scale, phone, reflow, page, widgets, selection, scope, select, focused, focusBox } = frame
  const widget = widgets.get(element.element_id)
  const chart = useVisualChart(element, props.draft)
  const chartLabel = chart?.title
  const label = element.kind === 'visual' && !element.title ? chartLabel ?? labelOf(element, widgets) : labelOf(element, widgets)
  const editable = props.editing && !phone
  const selected = selection.has(element.element_id)
  const only = selected && selection.size === 1
  // Inside a group, an item answers the pointer once the group is open for editing.
  const reachable = parent === null || parent === scope
  const decorative = element.decorative ?? false
  const box = override ?? element.geometry
  const rotation = box.rotation ?? 0
  const astro = props.astro?.activity.widget_ids.includes(element.element_id) ? props.astro.activity.state : undefined
  const arrow = phone && !reflow && element.kind === 'shape' ? phoneArrow(element) : null
  const half = phone && !reflow && parent === null && !arrow && phoneSpan(element, pageSize(page).width) === 1
  // M11 / M12 / M15: on a phone or a reflowed tablet page a KPI card is 84 high.
  const phoneKpi = phone && chart?.visual === 'kpi'
  const position: React.CSSProperties = phone
    ? { ...(element.kind === 'text' ? { maxHeight: 640 } : { height: arrow ? PHONE_ARROW.h : half || phoneKpi ? PHONE_HALF_HEIGHT : element.kind === 'icon' ? Math.min(element.geometry.h, 96) : mobileHeight(element) }),
      gridColumn: reflow ? `span ${reflowSpan(element, pageSize(page).width)}` : `span ${half ? 1 : 2}` }
    : { left: box.x * scale, top: box.y * scale, width: box.w * scale, height: box.h * scale, zIndex: z,
      transform: rotation ? `rotate(${rotation}deg)` : undefined }
  // D9 focus mode: the chart fills the canvas area, over a scrim, until Esc or Back to the report.
  if (focused === element.element_id && focusBox) Object.assign(position, { position: 'fixed', ...focusBox, zIndex: FOCUS_Z + 1, transform: undefined })
  const shapeSize = element.kind === 'shape' ? `${box.w}x${box.h}` : ''
  const body = useMemo(() => {
    switch (element.kind) {
      case 'visual':
        return widget?.kind === 'chart' ? <ChartBody element={element} widget={widget as ChartWidget} props={props} /> : null
      case 'text':
        return widget ? <TextBody element={element} widget={widget} props={props} /> : null
      case 'image':
        return widget ? <WidgetFrame element={element} widget={widget} title={element.title ?? ''} props={props}>
          <DashboardPicture dashboardId={props.definition.dashboard_id} assetId={element.asset_id}
            alt={decorative ? '' : element.alt} fit={element.fit ?? 'contain'} />
        </WidgetFrame> : null
      case 'filter':
      case 'spacer':
        return widget ? <WidgetFrame element={element} widget={widget} title={element.title ?? ''} props={props}><span /></WidgetFrame> : null
      case 'shape': {
        if (arrow) return <PhoneArrowBody element={element} direction={arrow} />
        const [w, h] = shapeSize.split('x').map(Number)
        return <ShapeBody element={element} w={w} h={h} />
      }
      case 'icon': {
        const Icon = ICONS[element.icon]
        return <div className='flex size-full items-center justify-center' style={boxStyle({ ...element.style, stroke: null })}>
          <Icon className='size-full' style={{ color: strokeColor(element.style?.stroke) ?? 'var(--foreground)' }}
            strokeWidth={element.style?.stroke?.width || 2} aria-hidden />
        </div>
      }
      case 'parameter':
        return <ParameterCard element={element} definition={props.definition} />
      case 'button':
        return <ToggleButtonView element={element} active={props.activeBookmark ?? null} editing={props.editing} onApply={props.onApplyBookmark} />
      case 'annotation':
        return <div className='size-full overflow-hidden border border-dashed border-muted-foreground/60 type-caption text-muted-foreground' style={boxStyle({ ...element.style, stroke: null })}>
          <Runs text={element.text} />
        </div>
      default:
        return null
    }
  }, [element, widget, props, shapeSize, arrow])
  const named = !decorative || props.editing
  return <div data-element-id={element.element_id} data-kind={element.kind}
    data-astro-target={astro} data-selected={selected ? '' : undefined}
    className={cn('lakespace-dataviz-element group/widget', phone ? 'relative w-full shrink-0' : 'absolute',
      editable && reachable && !element.locked && 'cursor-grab active:cursor-grabbing',
      element.kind === 'shape' && 'pointer-events-none [&_[data-handle]]:pointer-events-auto',
      editable && 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
      selected && 'outline-2 outline-offset-2 outline-ring',
      element.kind === 'group' && scope === element.element_id && 'outline-1 outline-offset-4 outline-dashed outline-ring/70',
      element.hidden && 'opacity-40')}
    style={position}
    role={named ? 'group' : undefined}
    aria-hidden={named ? undefined : true}
    aria-label={!named ? undefined : props.editing
      ? `${label}${element.hidden ? ', hidden' : ''}${element.locked ? ', locked' : editable ? ', press Alt and an arrow key to move it' : ''}`
      : label}
    tabIndex={props.editing ? 0 : undefined}
    // Tabbing to an item selects it, unless several items are selected: then Tab
    // passes over items on the way to a command without losing that selection.
    // A press selects through the pointer gesture instead.
    onFocus={props.editing ? event => {
      if (event.target === event.currentTarget && event.currentTarget.matches(':focus-visible') && !selection.has(element.element_id)
        && selection.size <= 1) select(element.element_id, false)
    } : undefined}
    onClick={props.editing && reachable ? event => event.stopPropagation() : undefined}
    onDoubleClick={editable && element.kind === 'group' ? event => {
      event.stopPropagation()
      // Open the group and select the child that was double-clicked.
      let node = (event.target as HTMLElement).closest('[data-element-id]')
      let child: string | null = null
      while (node && node !== event.currentTarget) {
        child = node.getAttribute('data-element-id')
        node = node.parentElement?.closest('[data-element-id]') ?? null
      }
      if (child) select(child, false)
    } : undefined}
    onPointerDown={editable ? gesture(element, parent, 'move') : undefined}>
    {element.kind === 'group'
      ? <div className='absolute inset-0' style={boxStyle(element.style)}>
        <ElementsLayer elements={element.children} origin={{ x: origin.x + box.x, y: origin.y + box.y }} boxes={boxes ?? new Map()}
          props={props} gesture={gesture} parent={element.element_id} live={live} />
      </div>
      : body}
    {editable && element.locked && selected && <Lock aria-hidden className='absolute top-1 left-1 size-3.5 text-muted-foreground' />}
    {editable && only && reachable && !element.locked && element.kind === 'shape' && props.onPatch &&
      <ShapeHandles element={element} box={box} scale={scale} store={shapeLive} onPatch={props.onPatch} />}
    {editable && only && reachable && !element.locked && HANDLES.map(edge => <span key={edge} aria-hidden data-handle={edge}
      className={cn('absolute z-10 size-2.5 rounded-[2px] border border-ring bg-background', EDGE_PLACE[edge], EDGE_CURSOR[edge])}
      onPointerDown={gesture(element, parent, edge)} />)}
  </div>
})

/** A chart's own title, for an item that does not set one. */
/** A visual's chart: its title when the element has none, and its kind (M12 sizes phone KPI cards by it). */
function useVisualChart(element: Placed, draft: boolean) {
  const visual = element.kind === 'visual' ? element : null
  // The same query the chart body reads, so this costs no extra request.
  const chart = useChartDocument(visual?.chart_ref.chart_id ?? '', visual?.chart_ref.revision ?? 0, draft, Boolean(visual))
  return chart.data
}

/** Replace some elements' geometry, at any depth. */
function withGeometry(elements: readonly PageElement[], live: Live): PageElement[] {
  return elements.map(item => {
    const geometry = live.get(item.element_id)
    const moved = geometry ? { ...item, geometry } : item
    return moved.kind === 'group' ? { ...moved, children: withGeometry(moved.children, live) as typeof moved.children } : moved
  })
}

/** The shape being drawn (D12): its outline in a dashed box, and its size under it. */
function DrawPreview({ kind, box, scale }: { kind: ShapeKind; box: Box | null; scale: number }) {
  if (!box) return <div aria-hidden className='absolute inset-0 cursor-crosshair' style={{ zIndex: 1001 }} />
  const outline = shapeOutline(kind, box.w * scale, box.h * scale)
  const readout = `W ${box.w} · H ${box.h}`
  return <svg aria-hidden data-testid='draw-preview' className='pointer-events-none absolute inset-0 size-full cursor-crosshair overflow-visible' style={{ zIndex: 1001 }}>
    <g transform={`translate(${box.x * scale} ${box.y * scale})`}>
      <rect width={box.w * scale} height={box.h * scale} fill='none' stroke='var(--accent-lake)' strokeWidth={1} strokeDasharray='4 3' />
      <path d={outline.d} fill={outline.open ? 'none' : 'color-mix(in oklab, var(--accent-lake) 14%, transparent)'} stroke='var(--accent-lake)' strokeWidth={1.5} />
      <rect x={box.w * scale / 2 - (12 + readout.length * 6.2) / 2} y={box.h * scale + 8} width={12 + readout.length * 6.2} height={18} rx={5} fill='var(--accent-lake)' />
      <text x={box.w * scale / 2} y={box.h * scale + 21} textAnchor='middle' fontSize={11} fill='var(--background)' className='tabular-nums'>{readout}</text>
    </g>
  </svg>
}

/** Guides, the marquee and the bounds of a multiple selection, over the page. */
/**
 * D12c, for a free move: what the moved box lines up with and the nearest item,
 * by name: "Centred on Late deliveries · 12 px to Weekly revenue".
 */
function describeMove(at: Box, saved: ReadonlyMap<string, Box>, moving: readonly string[], nameOf: (id: string) => string) {
  let centred: string | null = null
  let nearest: { id: string; gap: number } | null = null
  const cx = at.x + at.w / 2
  const cy = at.y + at.h / 2
  for (const [id, box] of saved) {
    if (moving.includes(id)) continue
    const dx = Math.max(box.x - (at.x + at.w), at.x - (box.x + box.w), 0)
    const dy = Math.max(box.y - (at.y + at.h), at.y - (box.y + box.h), 0)
    const gap = Math.round(Math.max(dx, dy))
    if (!centred && (Math.abs(box.x + box.w / 2 - cx) <= 1 || Math.abs(box.y + box.h / 2 - cy) <= 1) && gap <= 48) centred = id
    if (gap > 0 && (!nearest || gap < nearest.gap)) nearest = { id, gap }
  }
  const parts = [centred ? `Centred on ${nameOf(centred)}` : null, nearest ? `${nearest.gap} px to ${nameOf(nearest.id)}` : null].filter(Boolean)
  return parts.length ? parts.join(' · ') : null
}

function Overlay({ marquee, selection, boxes: saved, scale, nameOf, pageWidth }: {
  marquee: Box | null; selection: readonly string[]; boxes: ReadonlyMap<string, Box>; scale: number; nameOf: (id: string) => string; pageWidth: number
}) {
  const view = useDragView()
  const guides = view?.guides ?? []
  // Several selected items show one dashed outline around them, following a drag.
  const source = view?.boxes ?? saved
  const chosen = selection.length > 1 ? selection.map(id => source.get(id)).filter((box): box is Box => Boolean(box)) : []
  const around = chosen.length > 1 ? bounds(chosen) : null
  const at = view?.at
  if (!guides.length && !marquee && !around && !at) return null
  const said = at && view?.loose ? describeMove(at, saved, selection, nameOf) : null
  // Where the moved items were, dashed, while they move freely.
  const started = at && view?.loose ? selection.map(id => saved.get(id)).filter((box): box is Box => Boolean(box)) : []
  const origin = started.length ? bounds(started) : null
  // D12c: Caption lines, 6 × 9 padding, hugging the longer line; it drops below the shape at the page's right edge.
  const hintWidth = 18 + Math.max(said?.length ?? 0, 27) * 6.1
  const hintHeight = said ? 46 : 28
  const readout = at ? `X ${Math.round(at.x)} · Y ${Math.round(at.y)}` : ''
  const hintRight = at ? (at.x + at.w) * scale + 14 + hintWidth <= pageWidth * scale : true
  const hintX = at ? (hintRight ? (at.x + at.w) * scale + 14 : Math.max(0, (at.x + at.w) * scale - hintWidth)) : 0
  const hintY = at ? (hintRight ? (at.y + at.h / 2) * scale - 1 : (at.y + at.h) * scale + 10) : 0
  const noteWidth = 16 + 17 + 44 * 6.1
  return <svg aria-hidden data-testid='canvas-overlay' className='pointer-events-none absolute inset-0 size-full overflow-visible' style={{ zIndex: 1000 }}>
    {around && <rect x={around.x * scale - 4} y={around.y * scale - 4} width={around.w * scale + 8} height={around.h * scale + 8}
      fill='none' stroke='var(--ring)' strokeWidth={1} strokeDasharray='4 3' />}
    {marquee && <rect data-testid='marquee' x={marquee.x * scale} y={marquee.y * scale} width={marquee.w * scale} height={marquee.h * scale}
      fill='color-mix(in oklab, var(--ring) 12%, transparent)' stroke='var(--ring)' strokeWidth={1} />}
    {at && <g data-testid='drag-position'>
      <rect x={(at.x + at.w / 2) * scale - (12 + readout.length * 6.2) / 2} y={at.y * scale - 26} width={12 + readout.length * 6.2} height={18} rx={5} fill='var(--brand)' />
      <text x={(at.x + at.w / 2) * scale} y={at.y * scale - 13} textAnchor='middle' fontSize={11} fill='var(--primary-foreground)' className='tabular-nums'>{readout}</text>
    </g>}
    {origin && <rect data-testid='move-origin' x={origin.x * scale} y={origin.y * scale} width={origin.w * scale} height={origin.h * scale}
      fill='none' stroke='var(--accent-lake)' strokeWidth={1} strokeDasharray='4 3' />}
    {at && view?.loose && <rect x={at.x * scale} y={at.y * scale} width={at.w * scale} height={at.h * scale} fill='none' stroke='var(--brand)' strokeWidth={1} />}
    {at && view?.loose && <g data-testid='guide-hint'>
      <rect x={hintX} y={hintY} width={hintWidth} height={hintHeight} rx={6} fill='var(--ink)' />
      {said && <text x={hintX + 9} y={hintY + 18} fontSize={11} fill='var(--background)'>{said}</text>}
      <text x={hintX + 9} y={hintY + (said ? 36 : 18)} fontSize={11} fill='var(--muted-foreground)'>Hold Alt to turn off guides</text>
    </g>}
    {at && view?.loose && <g data-testid='free-move'>
      <rect x={pageWidth * scale - 12 - noteWidth} y={12} width={noteWidth} height={22} rx={11} fill='var(--background)' stroke='var(--surface-border)' />
      <Layers x={pageWidth * scale - 12 - noteWidth + 8} y={17} width={12} height={12} stroke='var(--brand)' />
      <text x={pageWidth * scale - 12 - noteWidth + 25} y={27} fontSize={11} fill='var(--ink-secondary)'>Shapes move freely · not snapped to the grid</text>
    </g>}
    {guides.map((guide, index) => {
      const vertical = guide.axis === 'x'
      if (guide.kind === 'line') {
        return vertical
          ? <line key={index} data-guide='line' x1={guide.at * scale} x2={guide.at * scale} y1={guide.from * scale} y2={guide.to * scale} stroke='var(--brand)' strokeWidth={1} />
          : <line key={index} data-guide='line' y1={guide.at * scale} y2={guide.at * scale} x1={guide.from * scale} x2={guide.to * scale} stroke='var(--brand)' strokeWidth={1} />
      }
      const mid = (guide.from + guide.to) / 2 * scale
      const cx = vertical ? mid : guide.at * scale
      const cy = vertical ? guide.at * scale : mid
      const label = view?.loose ? `${guide.label} px` : guide.label
      const width = 8 + label.length * 7
      return <g key={index} data-guide='gap'>
        {vertical
          ? <line x1={guide.from * scale} x2={guide.to * scale} y1={cy} y2={cy} stroke='var(--status-danger)' strokeWidth={1} />
          : <line y1={guide.from * scale} y2={guide.to * scale} x1={cx} x2={cx} stroke='var(--status-danger)' strokeWidth={1} />}
        <rect x={cx - width / 2} y={cy - 9} width={width} height={18} rx={4} fill='var(--status-danger)' />
        <text x={cx} y={cy + 4} textAnchor='middle' fontSize={11} fill='var(--background)' className='tabular-nums'>{label}</text>
      </g>
    })}
  </svg>
}

/**
 * The dashboard page as a frame: a page of fixed logical size scaled to the
 * space available, with every item placed absolutely at its saved pixels and
 * stacked in saved order. Lines and shapes are vectors. The DOM follows the
 * reading order, so the keyboard and screen readers read top to bottom, left
 * to right (or the page's own tab order). On a phone the page becomes one
 * column in its phone order.
 *
 * In Edit, a press selects (Shift, ⌘ or Ctrl adds to the selection) and a drag
 * on empty page draws a marquee. Selected items move together; one item also
 * resizes from its handles. Moves snap to the grid and to other items' edges
 * and centres with guides (Alt or ⌘ suspends snapping), and commit once per
 * gesture. Double-clicking a group opens it to edit its children.
 */
export function DashboardCanvas(props: CanvasProps) {
  // D18: the viewer's field-parameter choices, shared by every chart a parameter drives.
  const [choices, setChoices] = useState<Record<string, string>>({})
  const value = useMemo(() => ({ choices, choose: (parameterId: string, fieldId: string) =>
    setChoices(current => ({ ...current, [parameterId]: fieldId })) }), [choices])
  return <ReportThemeContext.Provider value={props.definition.theme ?? null}>
    <FieldChoiceContext.Provider value={value}><CanvasBody {...props} /></FieldChoiceContext.Provider>
  </ReportThemeContext.Provider>
}

function CanvasBody(props: CanvasProps) {
  const scroller = useRef<HTMLDivElement | null>(null)
  const host = useRef<HTMLDivElement | null>(null)
  const [available, setAvailable] = useState({ width: 0, height: 0 })
  const theme = useReportTheme()
  useLayoutEffect(() => {
    const node = scroller.current
    if (!node) return
    const measure = () => {
      const style = getComputedStyle(node)
      const width = node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
      const height = node.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
      setAvailable(current => current.width === width && current.height === height ? current : { width, height })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const page = props.page
  // A resize, or a move inside a group, re-renders the items it changes; committed on release.
  const [live, setLive] = useState<Live | null>(null)
  const drag = useMemo(dragStore, [])
  const shapeLive = useMemo(shapeLiveStore, [])
  // How far down a drag has reached, in 120-pixel steps, so a scrolling page grows to follow it.
  const [reach, setReach] = useState(0)
  // Nodes still translated after a move, until the page with their new places arrives.
  const translatedNodes = useRef<HTMLElement[]>([])
  const [marquee, setMarquee] = useState<Box | null>(null)
  const [drawn, setDrawn] = useState<Box | null>(null)
  const nameOfRef = useRef(props.nameOf)
  useLayoutEffect(() => { nameOfRef.current = props.nameOf })
  const overlayName = useCallback((id: string) => { const found = index(pageRef.current).get(id)?.element; return found ? (nameOfRef.current ?? itemName)(found) : 'an item' }, [])
  const drawTool = props.editing ? props.draw ?? null : null
  useEffect(() => {
    if (!drawTool) return
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); setDrawn(null); drawTool.onCancel() } }
    window.addEventListener('keydown', escape, true)
    return () => window.removeEventListener('keydown', escape, true)
  }, [drawTool])
  // A Compact screen reads the page as one column and a Medium screen in columns,
  // instead of shrinking it (RULES §5b); editing on a Medium screen keeps the page.
  const screenSize = useSyncExternalStore(subscribeScreen, screenState, () => 'wide')
  const narrow = available.width > 0 && (available.width < PHONE_WIDTH || (screenSize === 'compact' && available.width < 640))
  const reflow = !narrow && !props.editing && screenSize === 'medium' && available.width > 0
  const phone = narrow || reflow
  const fitScale = scaleFor(page, available)
  const scale = props.zoom && !phone ? props.zoom : fitScale
  const onFitScale = props.onFitScale
  useEffect(() => { onFitScale?.(fitScale) }, [fitScale, onFitScale])
  const { width, height } = pageSize(page)
  const grid = frameGrid(page)
  const scrolls = page.canvas?.fit === 'width'
  const elements = page.elements ?? []
  const spacers = useMemo<SpacerItem[]>(() => (page.legacy_spacers ?? []).map(item => ({ ...item, kind: 'spacer', decorative: true })),
    [page.legacy_spacers])
  const widgets = useMemo(() => {
    const { grid: cells, width: across } = pageGrid(page)
    const map = new Map<string, Widget>()
    const walk = (items: readonly PageElement[]) => items.forEach(item => {
      const widget = widgetOf(item, cells, across)
      if (widget) map.set(item.element_id, widget)
      if (item.kind === 'group') walk(item.children)
    })
    walk(page.elements ?? [])
    for (const widget of gridWidgets(page)) if (widget.kind === 'spacer') map.set(widget.widget_id, widget)
    return map
  }, [page])

  // The group open for editing: a double-click opens it, selecting outside it closes it.
  const [scope, setScope] = useState<string | null>(null)
  const parents = useMemo(() => {
    const map = new Map<string, string | null>()
    const walk = (items: readonly PageElement[], parent: string | null) => items.forEach(item => {
      map.set(item.element_id, parent)
      if (item.kind === 'group') walk(item.children, item.element_id)
    })
    walk(elements, null)
    for (const spacer of spacers) map.set(spacer.element_id, null)
    return map
  }, [elements, spacers])
  useEffect(() => {
    const first = props.selection[0]
    if (!first) return
    const parent = parents.get(first) ?? null
    if (parent !== scope && !(parent === null && scope !== null && props.selection.every(id => id === scope))) setScope(parent)
  }, [props.selection, parents, scope])
  useEffect(() => { if (!props.editing) setScope(null) }, [props.editing])

  const selection = useMemo(() => new Set(props.selection), [props.selection])
  const selectionRef = useRef(props.selection)
  selectionRef.current = props.selection
  const onSelectRef = useRef(props.onSelect)
  onSelectRef.current = props.onSelect
  const select = useCallback((id: string, additive: boolean) => {
    const current = selectionRef.current
    onSelectRef.current(additive ? current.includes(id) ? current.filter(item => item !== id) : [...current, id] : [id])
  }, [])
  // D9 focus mode, while reading only; it ends with Esc, on another page or in Edit.
  const [focusRequest, setFocusRequest] = useState<string | null>(null)
  const focused = !props.editing && !phone && focusRequest && (page.elements ?? []).some(item => item.element_id === focusRequest) ? focusRequest : null
  const [focusBox, setFocusBox] = useState<Frame['focusBox']>(null)
  useLayoutEffect(() => {
    const node = scroller.current
    if (!focused || !node) { setFocusBox(null); return }
    const rect = node.getBoundingClientRect()
    setFocusBox({ left: rect.left + 16, top: rect.top + 16, width: rect.width - 32, height: rect.height - 32 })
  }, [focused, available])
  useEffect(() => {
    if (!focused) return
    // Esc inside an open menu, popover or dialog closes that first.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if ((event.target as HTMLElement | null)?.closest('[role="dialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]')) return
      setFocusRequest(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [focused])
  const frame = useMemo<Frame>(() => ({ scale, phone, reflow, page, widgets, selection, scope, select, focused, focus: setFocusRequest, focusBox }),
    [scale, phone, reflow, page, widgets, selection, scope, select, focused, focusBox])

  const liveElements = useMemo(() => live ? withGeometry(elements, live) : elements, [elements, live])
  const boxes = useMemo(() => absoluteBoxes(liveElements), [liveElements])
  useLayoutEffect(() => {
    const nodes = translatedNodes.current.splice(0)
    for (const node of nodes) node.style.translate = ''
    setReach(0)
  }, [page])
  const liveSpacers = live ? spacers.map(item => ({ ...item, geometry: live.get(item.element_id) ?? item.geometry })) : spacers
  // Every item's box with spacers, for the selection outline.
  const allBoxes = useMemo(() => {
    const all = new Map(boxes)
    for (const spacer of liveSpacers) all.set(spacer.element_id, spacer.geometry)
    return all
  }, [boxes, liveSpacers])
  const bottom = Math.max(reach, ...[...allBoxes.values()].map(box => box.y + box.h))
  const logicalHeight = scrolls ? Math.max(height, bottom) + (props.editing ? EDIT_ROOM : 0) : height

  const scaleRef = useRef(scale)
  scaleRef.current = scale
  const pageRef = useRef(page)
  pageRef.current = page
  const scopeRef = useRef(scope)
  scopeRef.current = scope
  const arrange = useRef(props.onArrange)
  useEffect(() => { arrange.current = props.onArrange }, [props.onArrange])
  const suppressClick = useRef(false)

  const gesture = useCallback<Gesture>((element, parent, mode) => event => {
    if (event.button !== 0) return
    if (mode === 'move' && (event.target as HTMLElement).closest('button, a, input, select, textarea, [role="menuitem"], [data-handle]')) return
    // A closed group's child lets the press reach the group.
    if (parent !== null && parent !== scopeRef.current) return
    event.stopPropagation()
    const id = element.element_id
    if (mode === 'move' && (event.shiftKey || event.metaKey || event.ctrlKey)) {
      const current = selectionRef.current
      onSelectRef.current(current.includes(id) ? current.filter(item => item !== id) : [...current, id])
      return
    }
    let chosen: readonly string[] = selectionRef.current
    if (!chosen.includes(id) || mode !== 'move') {
      chosen = [id]
      onSelectRef.current([id])
    }
    const current = pageRef.current
    const found = index(current)
    const spacersNow = current.legacy_spacers ?? []
    const geometryOf = (item: string) => found.get(item)?.element.geometry ?? spacersNow.find(spacer => spacer.element_id === item)?.geometry
    const lockedOf = (item: string) => found.get(item)?.element.locked ?? spacersNow.find(spacer => spacer.element_id === item)?.locked ?? false
    const parentOf = (item: string) => found.get(item)?.parent ?? null
    // Items selected together move together; locked ones and ones in another group stay.
    const moving = chosen.filter(item => parentOf(item) === parent && !lockedOf(item) && geometryOf(item))
    if (!moving.length) return
    const origins = new Map(moving.map(item => [item, geometryOf(item)!]))
    const before = bounds([...origins.values()])
    // Shapes pinned to a moving card travel with it, by the same distance.
    const followers = new Map((mode === 'move' && parent === null ? pinnedTo(current, new Set(moving)) : [])
      .flatMap(item => { const geometry = geometryOf(item); return geometry ? [[item, geometry] as [string, Geometry]] : [] }))
    // Shapes, icons and lines are free of the grid: they snap only to items, with guides.
    const loose = moving.every(item => { const hit = found.get(item)?.element; return Boolean(hit && layered(hit)) })
    const start = { x: event.clientX, y: event.clientY }
    const gridNow = frameGrid(current)
    const { width: across, height: down } = pageSize(current)
    const others = [...otherBoxes(current, new Set([...moving, ...followers.keys()])), ...spacersNow.filter(item => !origins.has(item.element_id)).map(item => item.geometry)]
    const nested = parent !== null
    // A move on the page translates the moving nodes each frame: no item re-renders, so
    // a drag costs the same with 6 items or 60. Lines and guides still render.
    const translate = mode === 'move' && !nested
    let nodes: [HTMLElement, Geometry][] | null = null
    const release = () => { for (const [node] of nodes ?? []) node.style.translate = '' }
    let moved = false
    let last: PointerEvent | null = null
    let frameId = 0
    let result: { geometry: Map<string, Geometry>; guides: Guide[]; box: Box } | null = null
    const compute = (next: PointerEvent) => {
      const k = scaleRef.current || 1
      const dx = (next.clientX - start.x) / k
      const dy = (next.clientY - start.y) / k
      const free = next.altKey || next.metaKey
      const context = { grid: gridNow, width: across, height: down, others, threshold: SNAP_DISTANCE,
        snapGrid: !free && !nested && !loose && (current.canvas?.grid?.snap ?? true),
        snapElements: !free && !nested && (current.canvas?.grid?.snap_to_elements ?? true) }
      const candidate = mode === 'move' ? { ...before, x: before.x + dx, y: before.y + dy } : resizeBox(before, mode, dx, dy)
      const snapped = context.snapGrid || context.snapElements ? smartSnap(candidate, context, mode === 'move' ? 'move' : { edges: mode }) : { box: candidate, guides: [] }
      const box = clampBox(snapped.box, current, { nested, resize: mode !== 'move' })
      const geometry = new Map<string, Geometry>()
      for (const [item, origin] of origins) {
        geometry.set(item, mode === 'move'
          ? toGeometry({ x: origin.x + box.x - before.x, y: origin.y + box.y - before.y, w: origin.w, h: origin.h }, origin.rotation ?? 0)
          : toGeometry(box, origin.rotation ?? 0))
      }
      for (const [item, origin] of followers) {
        geometry.set(item, toGeometry(clampBox({ x: origin.x + box.x - before.x, y: origin.y + box.y - before.y, w: origin.w, h: origin.h }, current), origin.rotation ?? 0))
      }
      return { geometry, guides: snapped.guides, box }
    }
    const draw = () => {
      frameId = 0
      if (!last) return
      result = compute(last)
      const shown = result
      if (translate) {
        nodes ??= [...moving, ...followers.keys()].flatMap(item => {
          const node = host.current?.querySelector<HTMLElement>(`[data-element-id="${CSS.escape(item)}"]`)
          return node && node.dataset.kind !== 'connector' ? [[node, origins.get(item)!] as [HTMLElement, Geometry]] : []
        })
        const k = scaleRef.current || 1
        for (const [node, origin] of nodes) {
          const geometry = shown.geometry.get(node.dataset.elementId!)!
          node.style.translate = `${(geometry.x - origin.x) * k}px ${(geometry.y - origin.y) * k}px`
        }
      }
      const boxesNow = absoluteBoxes(withGeometry(current.elements ?? [], shown.geometry))
      for (const spacer of spacersNow) boxesNow.set(spacer.element_id, shown.geometry.get(spacer.element_id) ?? spacer.geometry)
      const lowest = Math.max(0, ...[...shown.geometry.keys()].map(item => { const box = boxesNow.get(item); return box ? box.y + box.h : 0 }))
      // One render per animation frame, committed in that frame: guides and lines,
      // the page height in 120-pixel steps, and the changed items unless they were translated.
      flushSync(() => {
        drag.set({ guides: shown.guides, boxes: boxesNow, ...(mode === 'move' && !nested ? { at: shown.box, loose } : {}) })
        setReach(current => Math.max(current, Math.ceil(lowest / 120) * 120))
        if (!translate) setLive(shown.geometry)
      })
    }
    const move = (next: PointerEvent) => {
      if (!moved && Math.hypot(next.clientX - start.x, next.clientY - start.y) < DRAG_START) return
      moved = true
      last = next
      if (!frameId) frameId = requestAnimationFrame(draw)
    }
    const finish = (commit: boolean) => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('keydown', escape, true)
      if (frameId) cancelAnimationFrame(frameId)
      setLive(null)
      drag.set(null)
      if (!commit || !moved || !last) return release()
      const final = compute(last)
      const placements = [...final.geometry].filter(([item, geometry]) => !sameBox(geometry, origins.get(item)!))
        .map(([item, geometry]) => ({ element_id: item, geometry }))
      if (!placements.length) return release()
      if (nodes) {
        // Keep the nodes where they were dropped until the moved page renders, then let go.
        const k = scaleRef.current || 1
        for (const [node, origin] of nodes) {
          const geometry = final.geometry.get(node.dataset.elementId!)!
          node.style.translate = `${(geometry.x - origin.x) * k}px ${(geometry.y - origin.y) * k}px`
        }
        translatedNodes.current.push(...nodes.map(([node]) => node))
      }
      arrange.current(placements)
    }
    const up = () => finish(true)
    const cancel = () => finish(false)
    const escape = (key: KeyboardEvent) => {
      if (key.key !== 'Escape') return
      key.preventDefault()
      key.stopImmediatePropagation()
      finish(false)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('keydown', escape, true)
  }, [drag])

  const pointAt = (event: { clientX: number; clientY: number }) => {
    const rect = host.current?.getBoundingClientRect()
    if (!rect?.width) return null
    return { x: (event.clientX - rect.left) / scale, y: (event.clientY - rect.top) / scale }
  }

  // With a shape picked, a press anywhere on the page draws it, over the items too.
  const startDraw = (event: React.PointerEvent) => {
    if (!drawTool || event.button !== 0) return
    const origin = pointAt(event)
    if (!origin) return
    event.preventDefault()
    event.stopPropagation()
    let rect: Box | null = null
    const move = (next: PointerEvent) => {
      const point = pointAt(next)
      if (!point) return
      let w = Math.abs(point.x - origin.x)
      let h = Math.abs(point.y - origin.y)
      if (next.shiftKey) { if (w / drawTool.aspect > h) h = w / drawTool.aspect; else w = h * drawTool.aspect }
      rect = { x: Math.round(point.x < origin.x ? origin.x - w : origin.x), y: Math.round(point.y < origin.y ? origin.y - h : origin.y), w: Math.round(w), h: Math.round(h) }
      setDrawn(rect.w * scaleRef.current < DRAG_START && rect.h * scaleRef.current < DRAG_START ? null : rect)
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      setDrawn(null)
      suppressClick.current = true
      const big = rect && (rect.w * scaleRef.current >= DRAG_START || rect.h * scaleRef.current >= DRAG_START)
      drawTool.onDraw(big && rect ? { ...rect, w: Math.max(8, rect.w), h: Math.max(8, rect.h) } : null, { x: Math.round(origin.x), y: Math.round(origin.y) })
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  // A drag on empty page draws a marquee that selects what it touches.
  const startMarquee = (event: React.PointerEvent) => {
    if (!props.editing || phone || event.button !== 0) return
    if ((event.target as HTMLElement).closest('[data-element-id], button, a, input')) return
    const origin = pointAt(event)
    if (!origin) return
    const additive = event.shiftKey || event.metaKey || event.ctrlKey
    const startSelection = selectionRef.current
    const startScope = scopeRef.current
    let rect: Box | null = null
    const move = (next: PointerEvent) => {
      const point = pointAt(next)
      if (!point) return
      rect = { x: Math.min(origin.x, point.x), y: Math.min(origin.y, point.y), w: Math.abs(point.x - origin.x), h: Math.abs(point.y - origin.y) }
      if (rect.w * scaleRef.current < DRAG_START && rect.h * scaleRef.current < DRAG_START) return
      setMarquee(rect)
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      setMarquee(null)
      if (!rect || (rect.w * scaleRef.current < DRAG_START && rect.h * scaleRef.current < DRAG_START)) return
      suppressClick.current = true
      const current = pageRef.current
      const found = index(current)
      const area = rect
      const candidates = [...found.values()].filter(item => item.parent === startScope).map(item => ({ id: item.element.element_id, box: item.box }))
      if (startScope === null) for (const spacer of current.legacy_spacers ?? []) candidates.push({ id: spacer.element_id, box: spacer.geometry })
      const hits = candidates.filter(({ box }) => box.x < area.x + area.w && area.x < box.x + box.w && box.y < area.y + area.h && area.y < box.y + box.h)
        .map(item => item.id)
      onSelectRef.current(additive ? [...startSelection, ...hits.filter(id => !startSelection.includes(id))] : [...hits])
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  // A toolbar item dragged over the page shows where it will land.
  const [drop, setDrop] = useState<Layout | null>(null)
  const dropping = props.editing && !phone && Boolean(props.onDropWidget)
  const cells = pageGrid(page)
  const cellAt = (event: { clientX: number; clientY: number }) => {
    const point = pointAt(event)
    if (!point) return null
    return { x: Math.max(0, Math.floor(point.x / (width / 12))), y: Math.max(0, Math.floor(point.y / ROW_PX)) }
  }
  const accepts = (event: React.DragEvent) => dropping && event.dataTransfer.types.includes(DROP_TYPE)
  const onDragOver = (event: React.DragEvent) => {
    if (!accepts(event)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
    const cell = cellAt(event)
    const item = activeDrop.item
    if (!cell || !item) return
    const size = dropSize(item)
    const next = slotAt(gridWidgets(page), size.w, size.h, cell)
    setDrop(current => current && current.x === next.x && current.y === next.y && current.w === next.w && current.h === next.h ? current : next)
  }
  const onDrop = (event: React.DragEvent) => {
    if (!accepts(event)) return
    event.preventDefault()
    setDrop(null)
    const cell = cellAt(event)
    let item: DropItem | null
    try { item = JSON.parse(event.dataTransfer.getData(DROP_TYPE)) as DropItem } catch { item = null }
    if (cell && item && (item.kind === 'text' || (item.kind === 'chart' && typeof item.visual === 'string'))) props.onDropWidget?.(item, cell)
  }
  const dropBox = drop ? cellRect(drop, cells.grid, cells.width) : null
  const columns = props.editing && !phone && (page.canvas?.grid?.show ?? true) ? columnEdges(grid, width) : null

  // Right-click on an item selects it (unless it is already selected) and opens the item menu.
  const openMenu = (event: React.MouseEvent) => {
    if (!props.editing || phone || !props.onContextMenu) return
    const node = (event.target as HTMLElement).closest<HTMLElement>('[data-element-id]')
    if (node && !host.current?.contains(node)) return
    event.preventDefault()
    const id = node?.dataset.elementId ?? null
    if (id && !selectionRef.current.includes(id)) onSelectRef.current([id])
    // Empty page: the page menu, for nothing selected.
    if (!id && selectionRef.current.length) onSelectRef.current([])
    props.onContextMenu(id, { x: event.clientX, y: event.clientY })
  }
  // The menu key or Shift+F10 opens the same menu for the focused item, at its corner.
  const menuKey = (event: React.KeyboardEvent) => {
    if (!props.editing || phone || !props.onContextMenu) return
    if (!(event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))) return
    const node = (event.target as HTMLElement).closest<HTMLElement>('[data-element-id]')
    const id = node?.dataset.elementId ?? null
    event.preventDefault()
    if (id && !selectionRef.current.includes(id)) onSelectRef.current([id])
    const rect = (node ?? event.currentTarget).getBoundingClientRect()
    props.onContextMenu(id, { x: rect.left + 8, y: rect.top + 8 })
  }

  const empty = !elements.length && !spacers.length
    ? <div className={cn('flex flex-col items-center gap-1 text-center', phone ? 'm-1.5 rounded-lg border border-dashed px-6 py-12' : 'pointer-events-none absolute inset-0 justify-center px-6')}>
      <p className='type-title-section text-foreground'>This page is empty</p>
      <p className='max-w-sm type-caption text-muted-foreground'>{props.editing ? 'Add a chart, KPI or text from the toolbar, or ask Astro to build one for you.' : 'Nothing has been added to this page yet.'}</p>
    </div>
    : null

  return <DragContext.Provider value={drag}><ShapeLiveContext.Provider value={shapeLive}><FrameContext.Provider value={frame}>
    <div ref={scroller} data-canvas-scroll='' className={cn('min-h-0 flex-1 bg-muted', phone && !reflow ? 'p-0' : 'p-4', (scrolls || phone) && !props.zoom ? 'overflow-y-auto' : 'overflow-auto')}
      onClick={() => {
        if (suppressClick.current) { suppressClick.current = false; return }
        if (props.editing) { props.onSelect([]); setScope(null) }
      }}>
      {props.editing && phone && <p role='status' className='m-1.5 rounded-md border border-dashed p-2 type-caption text-muted-foreground'>
        Widen the window to move or resize items. A phone shows this page as one column, in reading order.
      </p>}
      {phone && empty}
      {phone
        ? <div ref={host} role='group' aria-label={`${page.title} canvas`} data-mode={props.editing ? 'edit' : 'view'} data-layout={reflow ? 'columns' : 'phone'}
          style={{ ...themeVars(theme), ...(theme?.page ? { background: theme.page } : {}) }}
          // M11-M13: the phone column sits 16 px from the screen edges, 4 px under the page tabs.
          className={cn('lakespace-dataviz-canvas light grid content-start gap-2 bg-background text-foreground', reflow ? 'grid-cols-4 p-1.5' : 'min-h-full grid-cols-2 px-4 pt-1 pb-4')}>
          {mobileOrder(page).map(element => <ElementView key={element.element_id} element={element} origin={ORIGIN}
            props={props} gesture={gesture} parent={null} z={1} live={null} boxes={element.kind === 'group' ? boxes : null} />)}
        </div>
        : <div data-canvas-frame='' data-testid='canvas-frame' className={cn('light relative isolate mx-auto shrink-0 bg-background text-foreground', !scrolls && 'rounded-sm ring-1 ring-surface-border')}
          style={{ ...themeVars(theme), width: width * scale, height: logicalHeight * scale,
            // D3: the theme's page colour, unless the page sets its own background.
            background: fillCss(page.canvas?.background) ?? theme?.page ?? undefined }}
          onPointerDown={props.editing ? startMarquee : undefined}
          onPointerDownCapture={drawTool ? startDraw : undefined}
          onContextMenu={props.editing && props.onContextMenu ? openMenu : undefined}
          onKeyDown={props.editing && props.onContextMenu ? menuKey : undefined}
          onDragOver={dropping ? onDragOver : undefined} onDrop={dropping ? onDrop : undefined}
          onDragLeave={dropping ? event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDrop(null) } : undefined}
          onPointerMove={props.onPointer ? event => {
            const point = pointAt(event)
            if (point) props.onPointer?.({ x: point.x / width, y: point.y / ROW_PX })
          } : undefined}
          onPointerLeave={props.onPointer ? () => props.onPointer?.(null) : undefined}>
          {page.canvas?.background?.kind === 'image' && <PageBackgroundImage dashboardId={props.definition.dashboard_id} fill={page.canvas.background} />}
          {columns && <div aria-hidden data-testid='canvas-grid' className='lakespace-dataviz-grid'>
            {columns.starts.map((start, index) => <span key={index}
              style={{ left: start * scale, width: (columns.ends[index] - start) * scale }} />)}
          </div>}
          <div ref={host} role='group' aria-label={`${page.title} canvas`} data-mode={props.editing ? 'edit' : 'view'} data-layout='frame'
            className='lakespace-dataviz-canvas absolute inset-0 isolate'>
            {focused && focusBox && <div aria-hidden data-testid='focus-scrim' className='fixed rounded-lg bg-muted'
              style={{ left: focusBox.left - 16, top: focusBox.top - 16, width: focusBox.width + 32, height: focusBox.height + 32, zIndex: FOCUS_Z }}
              onClick={event => { event.stopPropagation(); setFocusRequest(null) }} />}
            <ElementsLayer elements={elements} origin={ORIGIN} boxes={boxes} props={props} gesture={gesture} parent={null} live={live} />
            {spacers.map((item, index) => <ElementView key={item.element_id} element={item} origin={ORIGIN} override={live?.get(item.element_id)}
              props={props} gesture={gesture} parent={null} z={BAND_Z.visuals + elements.length + index + 1} live={null} boxes={null} />)}
          </div>
          <Overlay marquee={marquee} selection={props.editing ? props.selection : []} boxes={allBoxes} scale={scale} nameOf={overlayName} pageWidth={width} />
          {drawTool && <DrawPreview kind={drawTool.kind} box={drawn} scale={scale} />}
          {dropBox && <div aria-hidden data-testid='drop-preview' className='lakespace-dataviz-drop'
            style={{ left: dropBox.x * scale, top: dropBox.y * scale, width: dropBox.w * scale, height: dropBox.h * scale }} />}
          {/* An empty page says so on the page itself, not in a second box stacked above it. */}
          {!phone && empty}
          {props.collaborators?.length ? <PresenceCursors others={props.collaborators} pageId={page.page_id} scale={scale} /> : null}
          {props.astro && (!props.astro.activity.page_id || props.astro.activity.page_id === page.page_id)
            ? <AstroPointer activity={props.astro.activity} short={props.astro.short} host={host} /> : null}
        </div>}
    </div>
  </FrameContext.Provider></ShapeLiveContext.Provider></DragContext.Provider>
}
