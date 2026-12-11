import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowLeft, BarChart3, ChevronLeft, Ellipsis, Star, LayoutDashboard, CalendarClock, Check, Download, FileSpreadsheet, Filter, Hash, History, ImagePlus, Layers, Loader2, Magnet, MousePointerClick, Pencil, Plus, SquareFunction,
  MessageSquare, Printer, Redo2, Funnel, Variable, RefreshCw, Share2, Sparkles, Table2, Trash2, Type, Undo2, Upload, Bookmark as BookmarkIcon,
} from 'lucide-react'
import { toast } from 'sonner'
import { StatusBadge } from '@/components/ui/status-badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { NativeViewFilter } from '@/features/agents/api'
import { ApiError } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import type { ChartDefinition, DashboardDefinition, ElementPlacement, FilterTree, Interaction, Operation, OperationReceipt } from '../contracts'
import { DashboardDataTab } from '../dashboard-data-tab'
import { nativeDocuments } from '../documents'
import { ChartInspector } from '../charts/chart-inspector'
import { CalculatedFieldDialog } from '../charts/calculated-field-dialog'
import { CalculationScopeProvider } from '../charts/calculation-scope'
import type { Visual } from '../charts/builder-model'
import type { ValueSelection } from '../charts/native-chart'
import { DashboardCanvas, MEDIUM_QUERY } from './canvas'
import { LinkDialog } from './link-dialog'
import {
  authorizeExport, chartImage, chartSettled, fileName, hasImage, printHtml, reportHtml, resultTable, saveFile, toCsv, toXlsx,
  type ChartFileFormat, type ReportItem, type ResultTable,
} from './export'
import { canDeleteDashboard, chartDocumentQuery } from './hooks'
import { chartRequest, combinesOther, freshChartData, remainderOf, totalsRequest } from '../charts/chart-data'
import { printImage } from '../charts/print-image'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { readToken } from '@/lib/read-token'
import { FilterBar, FilterBuilder } from './filters'
import { describeFilterValue } from './filter-describe'
import { viewFilters } from './view-filters'
import { chartContext, defaultValue, shownOn, type CrossFilter, type FilterDefinition, type FilterValue } from './filter-model'
import { activeDrop, DROP_TYPE, gridWidgets, sizeFor, slotOnPage, type DropItem, type Element as CanvasElement, type Widget } from './layout'
import { NATIVE_DASHBOARD_ACTIVITY, NATIVE_DASHBOARD_CHANGED, NATIVE_DASHBOARD_OPEN, type LinkedSelection, type NativeDashboardActivity, type NativeDashboardChanged, type NativeDashboardOpen } from './events'
import { astroWords, type AstroActivity } from './astro-pointer'
import { applyLocal, inverseAll, type Change } from './operations'
import { countElements, tabOrder, type Arrow } from './frame'
import { PageSettings, PageSizeButton } from './arrange-menu'
import * as commands from './commands'
import * as insert from './insert'
import { ImageDialog, INSERT_ITEM, InsertItem, ShapesPicker, ToolLabel } from './insert-menu'
import { ThemeItem } from './theme-popover'
import { PhoneFilterChips, PhoneFilterSheet } from './phone-filter-sheet'
import { PhoneLayoutEditor } from './phone-layout-editor'
import { useMediaQuery } from '@/hooks/use-mobile'
import { StagePictureDialog } from './stage-picture-dialog'
import { fetchStages } from '@/features/stages/api'
import { ReportThemeContext } from '../charts/report-theme'
import { LayersPane } from './layers-pane'
import { ConnectorPanel, ShapePanel } from './shape-panel'
import { ShapeContextMenu } from './shape-menu'
import { shapeName, SHAPES, type ShapeKind } from './shapes'
import { Switch } from '@/components/ui/switch'
import { BarSeparator, Segmented } from '../lake-kit'
import { addImageCommand, addStagePicture, uploadImage } from './images'
import { ItemPanel } from './item-panel'
import { FilterPane } from './filter-pane'
import { ParametersPane } from './parameters-pane'
import { ShareDialog } from './share-dialog'
import { PublishDialog } from './publish-dialog'
import { publishChanges, releaseNotes } from './publish-changes'
import { VersionHistory } from './version-history'
import { ScheduleDialog } from './schedule-dialog'
import { CommentsPanel } from './comments-panel'
import { useComments } from './comments'
import { usePresence } from './presence'
import { PresenceAvatars } from './presence-ui'
import { FavoriteStar, useFavorites } from './favorites'
import { DeleteDashboardDialog } from './delete-dashboard'
import { AS_OF, useDataAsOf, ZoomControl } from './view-chrome'
import { bookmarkView, captureBookmark, hiddenOn, withHidden } from './bookmarks'
import { BookmarksPane, withoutBookmark } from './bookmarks-pane'
import { ButtonPanel } from './button-panel'

/** The id of the host top bar's action slot (LakeStudio on a tablet, M15). */
import { HOST_ACTIONS_SLOT } from './host-slot'
export { HOST_ACTIONS_SLOT }

export type NativeDashboardContext = {
  dashboard_id: string
  revision: number
  page_id: string | null
  selected_widget_id: string | null
  view_filters?: NativeViewFilter[]
}

type Props = {
  dashboardId: string
  workspaceId: string
  onBack: () => void
  /** Bumped by the host when the assistant reports a committed change. */
  refreshToken?: number
  onContextChange?: (context: NativeDashboardContext | null) => void
  onAskAstro?: (prompt: string) => void
  /** The host's breadcrumb: the dashboard title, then "Edit" while editing (D2, D17). */
  onCrumbsChange?: (crumbs: string[] | null) => void
  /** The Agent panel uses compact chrome around the same editor. */
  density?: 'full' | 'panel'
  /** Values carried in by a link from another dashboard. */
  initialSelections?: LinkedSelection[]
}

/** Selections carried in by a dashboard link belong to no widget here. */
const LINKED_SOURCE = 'linked'

type Status = 'saved' | 'saving' | 'conflict' | 'error'
/** Lets a toolbar button be dragged onto a canvas cell; clicking still adds at the first free slot. */
function dragged(item: DropItem) {
  return {
    draggable: true,
    onDragStart: (event: React.DragEvent) => {
      activeDrop.item = item
      event.dataTransfer.setData(DROP_TYPE, JSON.stringify(item))
      event.dataTransfer.effectAllowed = 'copy'
    },
    onDragEnd: () => { activeDrop.item = null },
  }
}

/** A new chart may carry the canvas cell it was dropped on. */
/** The contract's page cap, counting every item (grouped ones too); more go on another page. */
export const MAX_WIDGETS = 150
const PAGE_FULL = `This page has ${MAX_WIDGETS} items, the most a page can hold. Add a page for more.`

type Inspector = { mode: 'new'; visual: Visual; at?: { x: number; y: number } } | { mode: 'edit'; widget: Widget; chart: ChartDefinition; visual?: Visual }

function message(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 409) return 'Someone else changed this dashboard. The latest version was loaded; review it and try again.'
    if ([401, 403, 404].includes(error.status)) return 'You no longer have permission for this change.'
    if (error.status === 422) return 'This change is not valid for the dashboard. It was not saved.'
    if (error.status === 503) return 'Saving is paused for maintenance. Your change was not saved.'
  }
  return 'The change could not be saved. Check your connection and try again.'
}

export function DashboardEditor(props: Props) {
  const epoch = useAuthStore(state => state.securityEpoch)
  return <Editor key={`${props.dashboardId}:${epoch}`} {...props} epoch={epoch} />
}

function Editor({ dashboardId, workspaceId, onBack, refreshToken, onContextChange, onAskAstro, onCrumbsChange, density = 'full', initialSelections, epoch }: Props & { epoch: number }) {
  const documents = useMemo(() => nativeDocuments(epoch), [epoch])
  const client = useQueryClient()
  const permissions = useQuery({
    queryKey: ['native-dataviz', 'permissions', epoch, dashboardId],
    queryFn: ({ signal }) => documents.permissions('dashboards', dashboardId, { signal }),
    retry: false,
  })
  const canEdit = permissions.data?.includes('edit') ?? false
  const canPublish = permissions.data?.includes('publish') ?? false
  const canManage = permissions.data?.includes('manage') ?? false
  const canExport = permissions.data?.includes('export') ?? false
  // Interact covers filters, selections, drill-down and links; editing implies it.
  const canInteract = canEdit || (permissions.data?.includes('interact') ?? false)
  const canComment = canEdit || (permissions.data?.includes('comment') ?? false)
  const snapshot = useQuery({
    queryKey: ['native-dataviz', 'dashboard', epoch, dashboardId, canEdit],
    queryFn: ({ signal }) => documents.read('dashboards', dashboardId, { draft: canEdit, signal }),
    enabled: permissions.isSuccess, retry: false, refetchOnWindowFocus: false,
  })
  const [definition, setDefinition] = useState<DashboardDefinition | null>(null)
  const [revision, setRevision] = useState(0)
  const [publicationId, setPublicationId] = useState<string | null>(null)
  useEffect(() => {
    if (!snapshot.data) return
    setDefinition(snapshot.data.definition as DashboardDefinition)
    setRevision(snapshot.data.revision)
    setPublicationId(snapshot.data.publication_id ?? null)
  }, [snapshot.data])
  const published = useQuery({
    queryKey: ['native-dataviz', 'dashboard-publication', epoch, dashboardId, publicationId],
    queryFn: ({ signal }) => documents.read('dashboards', dashboardId, { draft: false, signal }),
    enabled: Boolean(publicationId) && canEdit, retry: false,
  })

  const [tab, setTab] = useState<'canvas' | 'data'>('canvas')
  const [editing, setEditing] = useState(false)
  const [pageId, setPageId] = useState<string | null>(null)
  const [selection, setSelection] = useState<string[]>([])
  // The item last picked; comments and Astro's page context follow it.
  const selected = selection[selection.length - 1] ?? null
  const clearSelection = () => setSelection([])
  const [status, setStatus] = useState<Status>('saved')
  const [inspector, setInspector] = useState<Inspector | null>(null)
  // The Format and layers panel; a chart's inspector takes its place while open.
  const [panelOpen, setPanelOpen] = useState(false)
  // D12e: the Layers pane on the left of the canvas; D12d: the right-click menu, at the pointer.
  const [layersOpen, setLayersOpen] = useState(false)
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null)
  const [imageOpen, setImageOpen] = useState(false)
  const [pageSettingsOpen, setPageSettingsOpen] = useState(false)
  // D12: the shape picked with the pointer, drawn by the next drag on the page.
  const [drawShape, setDrawShape] = useState<ShapeKind | null>(null)
  // The item whose pane was closed; selecting another item opens its pane again.
  const [paneClosedFor, setPaneClosedFor] = useState<string | null>(null)
  // The cell a Text item was dropped on, until the text is added or the dialog closes.
  const [textAt, setTextAt] = useState<{ x: number; y: number } | null>(null)
  const [inspectorError, setInspectorError] = useState<string>()
  const [savingChart, setSavingChart] = useState(false)
  const [filterValues, setFilterValues] = useState<Record<string, FilterValue>>({})
  const [crossFilters, setCrossFilters] = useState<CrossFilter[]>(() =>
    (initialSelections ?? []).map(item => ({ ...item, source_widget_id: LINKED_SOURCE })))
  const [filtersOpen, setFiltersOpen] = useState(false)
  // D15 / D18: the docked Filters pane, or the Parameters and tooltips pane.
  const [dock, setDock] = useState<'filters' | 'parameters' | null>(null)
  // D5: the formula editor, for a dataset of this dashboard.
  const [calcFor, setCalcFor] = useState<{ id: string; revision: number } | null>(null)
  const [savingCalc, setSavingCalc] = useState(false)
  // Closing the filters dialog returns focus to whatever opened it.
  const filtersOpener = useRef<HTMLElement | null>(null)
  const openFilters = () => { filtersOpener.current = document.activeElement as HTMLElement | null; setFiltersOpen(true) }
  const closeFilters = (open: boolean) => {
    setFiltersOpen(open)
    if (!open) setTimeout(() => filtersOpener.current?.focus())
  }
  const [publishOpen, setPublishOpen] = useState(false)
  const [shareOpen, setShareOpen] = useState(false)
  const [scheduleOpen, setScheduleOpen] = useState(false)
  const [commentsOpen, setCommentsOpen] = useState(false)
  // Screen readers hear where a keyboard move or resize put the widget.
  const [announcement, setAnnouncement] = useState('')
  const [historyOpen, setHistoryOpen] = useState(false)
  const [textOpen, setTextOpen] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [undo, setUndo] = useState<{ forward: Change[]; backward: Change[] }[]>([])
  const [redo, setRedo] = useState<{ forward: Change[]; backward: Change[] }[]>([])
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  // Measured on the editor's root, which keeps its width when a right pane opens beside the column.
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const [rightSlot, setRightSlot] = useState<HTMLDivElement | null>(null)
  const [bodyWidth, setBodyWidth] = useState(1280)
  useEffect(() => {
    const node = bodyRef.current
    if (!node || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => setBodyWidth(node.clientWidth))
    observer.observe(node)
    setBodyWidth(node.clientWidth)
    return () => observer.disconnect()
  }, [tab, definition === null])
  const lastSequence = useRef(0)
  const revisionRef = useRef(revision)
  useEffect(() => { revisionRef.current = revision }, [revision])

  const datasets = useQuery({
    queryKey: ['native-dataviz', 'dashboard-datasets', epoch, dashboardId, revision],
    queryFn: ({ signal }) => documents.dashboardDatasets(dashboardId, revision, { signal }),
    enabled: canEdit && revision > 0, retry: false,
  })

  const page = definition?.pages.find(item => item.page_id === pageId) ?? definition?.pages[0]
  useEffect(() => {
    if (definition && !definition.pages.some(item => item.page_id === pageId)) setPageId(definition.pages[0]?.page_id ?? null)
  }, [definition, pageId])
  const presence = usePresence({ dashboardId, pageId: page?.page_id ?? null, editing })
  const favorites = useFavorites()
  // Only the owner may delete a dashboard. The owner's entry in this workspace's
  // draft list names them; it is the same list the Dashboards page reads.
  const me = useAuthStore(state => state.auth.user?.username)
  const drafts = useQuery({
    queryKey: ['native-dataviz', 'dashboards', epoch, workspaceId, true],
    queryFn: ({ signal }) => documents.list('dashboards', workspaceId, { draft: true, limit: 100, signal }),
    enabled: canEdit && Boolean(me), retry: false,
  })
  const canDelete = canEdit && canDeleteDashboard(
    drafts.data?.find(item => item.resource_id === dashboardId.toLowerCase())?.owner_name, me)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const grants = useQuery({
    queryKey: ['native-dataviz', 'grants', epoch, dashboardId],
    queryFn: ({ signal }) => documents.grants('dashboards', dashboardId, { signal }),
    enabled: canManage, retry: false,
  })
  const dataAsOf = useDataAsOf()
  // The viewer's zoom (null fits the page) and the scale that fits it, for the page tabs.
  const [zoom, setZoom] = useState<number | null>(null)
  // D3: editing opens the page at 100 % and scrolls; Fit the page stays one click away. Viewing fits.
  const [zoomFor, setZoomFor] = useState(editing)
  if (zoomFor !== editing) { setZoomFor(editing); setZoom(editing ? 1 : null) }
  const [fitScale, setFitScale] = useState(1)
  const openComments = (useComments(dashboardId).data ?? []).filter(item => !item.resolved_at).length

  // Default filter values apply once per loaded definition.
  const filterSignature = JSON.stringify(definition?.filters ?? [])
  useEffect(() => {
    if (!definition) return
    setFilterValues(current => {
      const next: Record<string, FilterValue> = {}
      for (const filter of definition.filters ?? []) {
        const value = filter.filter_id in current ? current[filter.filter_id] : defaultValue(filter)
        if (value) next[filter.filter_id] = value
      }
      return next
    })
  }, [filterSignature])

  useEffect(() => {
    onContextChange?.(definition && page ? { dashboard_id: dashboardId, revision, page_id: page.page_id, selected_widget_id: selected,
      view_filters: viewFilters(definition, filterValues, crossFilters) } : null)
  }, [onContextChange, dashboardId, revision, page, selected, definition, filterValues, crossFilters])
  useEffect(() => () => onContextChange?.(null), [onContextChange])
  const crumbTitle = definition?.title
  useEffect(() => { onCrumbsChange?.(crumbTitle ? editing ? [crumbTitle, 'Edit'] : [crumbTitle] : null) }, [onCrumbsChange, crumbTitle, editing])
  useEffect(() => () => onCrumbsChange?.(null), [onCrumbsChange])

  const reload = useCallback(async () => {
    const result = await snapshot.refetch()
    if (!result.data) return undefined
    setDefinition(result.data.definition as DashboardDefinition)
    setRevision(result.data.revision)
    setPublicationId(result.data.publication_id ?? null)
    return result.data.definition as DashboardDefinition
  }, [snapshot])

  // Changes by the assistant or another editor arrive as committed document events.
  useEffect(() => { if (refreshToken) void reload() }, [refreshToken])
  const [astroChanged, setAstroChanged] = useState<string[]>([])
  // The assistant's pointer: the change it makes here, until it is saved or dropped.
  const [astro, setAstro] = useState<AstroActivity | null>(null)
  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<NativeDashboardActivity>).detail
      if (!detail) return
      if (detail.kind === 'proposed') {
        if (detail.dashboard_id.toLowerCase() !== dashboardId.toLowerCase()) return
        setAstro({ tool_call_id: detail.tool_call_id, action: detail.action, widget_ids: detail.widget_ids, page_id: detail.page_id, state: detail.state })
      } else {
        setAstro(current => current && current.tool_call_id === detail.tool_call_id && current.state !== detail.state
          && !(['saved', 'failed', 'stopped'] as string[]).includes(current.state) ? { ...current, state: detail.state } : current)
      }
    }
    window.addEventListener(NATIVE_DASHBOARD_ACTIVITY, listener)
    return () => window.removeEventListener(NATIVE_DASHBOARD_ACTIVITY, listener)
  }, [dashboardId])
  const astroText = useMemo(() => {
    if (!astro || !definition) return null
    const widgets = definition.pages.flatMap(gridWidgets)
    return astroWords(astro, id => {
      const widget = widgets.find(item => item.widget_id === id)
      if (!widget) return undefined
      if (widget.kind === 'chart') {
        const chart = client.getQueryData<ChartDefinition>(chartDocumentQuery(epoch, widget.chart_ref.chart_id, widget.chart_ref.revision, editing).queryKey)
        if (chart?.title) return chart.title
      }
      return 'title' in widget && typeof widget.title === 'string' && widget.title ? widget.title : undefined
    })
  }, [astro, definition, client, epoch, editing])
  const astroShown = astro && astroText ? { activity: astro, short: astroText.short } : null
  useEffect(() => {
    if (!astro || astro.state === 'saving') return
    const timer = window.setTimeout(() => setAstro(current => current?.tool_call_id === astro.tool_call_id ? null : current),
      astro.state === 'saved' ? 2500 : 8000)
    return () => window.clearTimeout(timer)
  }, [astro])
  useEffect(() => {
    if (!astroChanged.length) return
    const timer = window.setTimeout(() => setAstroChanged([]), 4000)
    return () => window.clearTimeout(timer)
  }, [astroChanged])
  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<NativeDashboardChanged>).detail
      if (detail?.dashboard_id?.toLowerCase() === dashboardId.toLowerCase() && detail.revision !== revisionRef.current) {
        const before = definitionRef.current
        void reload().then(after => {
          // Point at what the assistant changed: new widgets and widgets whose content or place moved.
          if (!before || !after) return
          const previous = new Map(before.pages.flatMap(gridWidgets).map(widget => [widget.widget_id, JSON.stringify(widget)]))
          setAstroChanged(after.pages.flatMap(gridWidgets)
            .filter(widget => previous.get(widget.widget_id) !== JSON.stringify(widget)).map(widget => widget.widget_id))
        })
        void datasets.refetch()
      }
    }
    window.addEventListener(NATIVE_DASHBOARD_CHANGED, listener)
    return () => window.removeEventListener(NATIVE_DASHBOARD_CHANGED, listener)
  }, [dashboardId, reload, datasets])
  useEffect(() => {
    if (!canEdit) return
    let stopped = false
    const poll = async () => {
      try {
        const seen = lastSequence.current
        const page = await documents.events('dashboards', dashboardId, { after: seen, limit: 100 })
        if (seen === 0) { lastSequence.current = page.next_sequence; return }
        // The cursor and the shown revision only move forward. A repeated or late
        // event changes nothing; a head older than the newest event, or a change
        // seen while saving, leaves the cursor so the next poll asks again.
        const newest = Math.max(seen, ...page.events.map(event => event.sequence))
        let next = Math.max(seen, page.next_sequence)
        if (newest > seen) {
          if (status === 'saving') next = seen
          else {
            const latest = await documents.read('dashboards', dashboardId, { draft: true })
            if (latest.metadata_revision < newest) next = seen
            else if (!stopped && latest.revision > revisionRef.current) {
              setDefinition(latest.definition as DashboardDefinition)
              setRevision(latest.revision)
              setPublicationId(latest.publication_id ?? null)
            }
          }
        }
        if (!stopped) lastSequence.current = Math.max(lastSequence.current, next)
      } catch { /* the next poll retries; editing state is unaffected */ }
    }
    void poll()
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') void poll() }, 4000)
    return () => { stopped = true; window.clearInterval(timer) }
  }, [canEdit, dashboardId, documents, status])

  const apply = useCallback((changes: Change[], options: { record?: boolean; label?: string } = {}) => {
    const run = async () => {
      const before = definitionRef.current
      if (!before) return false
      const operation: Operation = { operation_id: crypto.randomUUID(), expected_revision: revisionRef.current, changes }
      setDefinition(changes.reduce(applyLocal, before))
      setStatus('saving')
      try {
        let receipt: OperationReceipt
        try {
          receipt = await documents.apply(dashboardId, operation)
        } catch (error) {
          // A refused save is final. Any other failure may have been saved before the
          // reply was lost, so ask for this operation's receipt instead of guessing.
          if (error instanceof ApiError && error.status >= 400 && error.status < 500) throw error
          const found = await documents.receipt(operation.operation_id).catch((lookup: unknown) =>
            lookup instanceof ApiError && lookup.status === 404 ? null : undefined)
          if (found === null) throw error
          if (found === undefined) {
            setDefinition(before)
            setStatus('error')
            // Once reloaded, the screen shows exactly what is saved, with or without this change.
            if (await reload().catch(() => undefined)) {
              setStatus('saved')
              toast.error('The save could not be confirmed. The dashboard was reloaded to show what is saved.')
            } else toast.error('The save could not be confirmed. Reload the dashboard before making another change.')
            return false
          }
          receipt = found
        }
        setRevision(receipt.new_revision)
        revisionRef.current = receipt.new_revision
        lastSequence.current = Math.max(lastSequence.current, receipt.event_sequence)
        setStatus('saved')
        if (options.record !== false) {
          const backward = inverseAll(changes, before)
          if (backward) setUndo(stack => [...stack.slice(-49), { forward: changes, backward }])
          // A change that cannot be undone ends the history, so Undo never skips over it.
          else setUndo([])
          setRedo([])
        }
        return true
      } catch (error) {
        setDefinition(before)
        if (error instanceof ApiError && error.status === 409) {
          setStatus('conflict')
          await reload()
        } else setStatus('error')
        toast.error(message(error))
        return false
      }
    }
    const next = queue.current.then(run, run)
    queue.current = next
    return next
  }, [dashboardId, documents, reload])
  const definitionRef = useRef(definition)
  useEffect(() => { definitionRef.current = definition }, [definition])

  const undoLast = () => {
    const entry = undo[undo.length - 1]
    if (!entry) return
    void apply(entry.backward, { record: false }).then(ok => {
      if (ok) { setUndo(stack => stack.slice(0, -1)); setRedo(stack => [...stack, entry]) }
    })
  }
  const redoLast = () => {
    const entry = redo[redo.length - 1]
    if (!entry) return
    void apply(entry.forward, { record: false }).then(ok => {
      if (ok) { setRedo(stack => stack.slice(0, -1)); setUndo(stack => [...stack, entry]) }
    })
  }
  // A picture goes to the dashboard first; the item or background that shows it is the undoable step.
  const upload = useCallback((file: File) => uploadImage(dashboardId, file, epoch), [dashboardId, epoch])
  // D12 "From a stage": the stages this role may read, named by the one used last in this session.
  // M13: below 640 px the Filters pane opens as a bottom sheet.
  const phoneWidth = useMediaQuery('(max-width: 639px)')
  const mediumScreen = useMediaQuery(MEDIUM_QUERY)
  // M15: on a tablet the host's top bar (LakeStudio) offers a slot for the
  // reading actions, so the dashboard needs no header row of its own.
  const [hostSlot, setHostSlot] = useState<HTMLElement | null>(null)
  useEffect(() => { setHostSlot(mediumScreen ? document.getElementById(HOST_ACTIONS_SLOT) : null) }, [mediumScreen])
  // M16: while editing, Web is the page itself and Phone is its phone layout.
  const [layout, setLayout] = useState<'web' | 'phone'>('web')
  const phoneLayout = editing && layout === 'phone'
  const [stageOpen, setStageOpen] = useState(false)
  const [lastStage, setLastStage] = useState<string | null>(null)
  const stagesQuery = useQuery({ queryKey: ['native-dataviz', 'stages', epoch], queryFn: fetchStages, enabled: editing, staleTime: 60_000, retry: false })
  const stageChoices = useMemo(() => (stagesQuery.data?.stages ?? []).map(stage => ({ id: stage.id, name: stage.name })), [stagesQuery.data])
  // Runs an editor command: its changes as one undoable step, its sentence for screen readers.
  const run = (command: commands.Command) => {
    setAnnouncement(command.message)
    if (!command.changes) return
    if (command.select) setSelection(command.select)
    void apply(command.changes)
  }
  const allItems = () => page ? [...(page.elements ?? []), ...(page.legacy_spacers ?? [])].map(item => item.element_id) : []
  useEffect(() => {
    if (!editing) return
    const handler = (event: KeyboardEvent) => {
      // A control that handled the key itself (a Layers row's Alt+arrow) is not also a page shortcut.
      if (event.defaultPrevented) return
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, select, [contenteditable="true"], .monaco-editor, [role="dialog"], [role="menu"]')) return
      if (!page) return
      const command = event.metaKey || event.ctrlKey
      const key = event.key.toLowerCase()
      const shortcut = (handled: () => void) => { event.preventDefault(); handled() }
      if (command && key === 'z') return shortcut(() => event.shiftKey ? redoLast() : undoLast())
      if (command && key === 'y') return shortcut(redoLast)
      if (event.key === 'Escape' && selection.length) return shortcut(clearSelection)
      if (command && key === 'a') return shortcut(() => {
        const all = allItems()
        setSelection(all)
        setAnnouncement(`${all.length} item${all.length === 1 ? '' : 's'} selected`)
      })
      // A focused item that is not selected is what the keyboard acts on.
      const focused = target?.closest<HTMLElement>('[data-element-id]')?.dataset.elementId
      // Shift+Space (or Ctrl/Cmd+Space) adds the focused item to the selection, or takes it out.
      if (focused && event.key === ' ' && (event.shiftKey || command)) return shortcut(() => {
        const next = selection.includes(focused) ? selection.filter(id => id !== focused) : [...selection, focused]
        setSelection(next)
        setAnnouncement(`${next.length} item${next.length === 1 ? '' : 's'} selected`)
      })
      const targets = focused && !selection.includes(focused) ? [focused] : selection
      if (!targets.length) return
      const id = () => crypto.randomUUID()
      if (event.key === 'Delete' || event.key === 'Backspace') return shortcut(() => run(commands.removeCommand(page, targets)))
      if (command && key === 'g') return shortcut(() => run(event.shiftKey ? commands.ungroupCommand(page, targets) : commands.groupCommand(page, targets, id())))
      if (command && key === 'd') return shortcut(() => run(commands.duplicateCommand(page, targets, id)))
      if (command && event.shiftKey && key === 'l') return shortcut(() => run(commands.toggleCommand(page, targets, 'locked')))
      if (command && event.shiftKey && key === 'h') return shortcut(() => run(commands.toggleCommand(page, targets, 'hidden')))
      if (command && (event.code === 'BracketRight' || event.code === 'BracketLeft')) {
        const up = event.code === 'BracketRight'
        return shortcut(() => run(commands.restackCommand(page, targets, event.shiftKey ? up ? 'front' : 'back' : up ? 'forward' : 'backward')))
      }
      if (event.altKey && !command && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
        return shortcut(() => run(commands.nudgeCommand(page, targets, event.key as Arrow, event.shiftKey)))
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  })

  const onArrange = useCallback((placements: ElementPlacement[]) => {
    const current = definitionRef.current?.pages.find(item => item.page_id === pageIdRef.current) ?? definitionRef.current?.pages[0]
    if (!current || !placements.length) return
    void apply([{ op: 'elements.arrange', page_id: current.page_id, placements }])
  }, [apply])
  const pageIdRef = useRef(pageId)
  useEffect(() => { pageIdRef.current = page?.page_id ?? null }, [page])

  const pageFull = (page ? countElements(page.elements ?? []) : 0) >= MAX_WIDGETS

  async function saveChart(chart: ChartDefinition) {
    if (!page) return
    // Refuse before creating the chart, so a full page leaves no chart behind.
    if (inspector?.mode !== 'edit' && pageFull) {
      setInspectorError(PAGE_FULL)
      return
    }
    setSavingChart(true)
    setInspectorError(undefined)
    try {
      if (inspector?.mode === 'edit') {
        const head = await documents.read('charts', chart.chart_id, { draft: true })
        const receipt = await documents.replaceChart(chart, { operation_id: crypto.randomUUID(), expected_revision: head.revision })
        const widget = { ...inspector.widget, chart_ref: { chart_id: chart.chart_id, revision: receipt.new_revision } } as Widget
        if (await apply([{ op: 'widget.replace', page_id: page.page_id, widget }])) setInspector(null)
      } else {
        await documents.createChart({ workspace_id: workspaceId, definition: chart }, crypto.randomUUID())
        const size = sizeFor(chart.visual)
        const widget = { kind: 'chart', widget_id: crypto.randomUUID(), title: '', locked: false,
          layout: slotOnPage(page, size.w, size.h, inspector?.mode === 'new' ? inspector.at : null), chart_ref: { chart_id: chart.chart_id, revision: 1 } } as Widget
        if (await apply([{ op: 'widget.add', page_id: page.page_id, widget }])) {
          setInspector(null)
          setSelection([widget.widget_id])
        }
      }
      await client.invalidateQueries({ queryKey: ['native-dataviz', 'chart', epoch, chart.chart_id] })
    } catch (error) {
      setInspectorError(message(error))
    } finally {
      setSavingChart(false)
    }
  }

  // An edited chart saves itself (D4): one chart revision per burst of changes,
  // in order, and the widget then points at it. The pane may already be closed.
  const commits = useRef<Promise<void>>(Promise.resolve())
  function commitChart(chart: ChartDefinition, widgetId: string) {
    commits.current = commits.current.then(async () => {
      setSavingChart(true)
      setInspectorError(undefined)
      try {
        const head = await documents.read('charts', chart.chart_id, { draft: true })
        const receipt = await documents.replaceChart(chart, { operation_id: crypto.randomUUID(), expected_revision: head.revision })
        const pageOf = definitionRef.current?.pages.find(item => gridWidgets(item).some(widget => widget.widget_id === widgetId))
        const widget = pageOf && gridWidgets(pageOf).find(item => item.widget_id === widgetId)
        if (pageOf && widget) {
          await apply([{ op: 'widget.replace', page_id: pageOf.page_id,
            widget: { ...widget, chart_ref: { chart_id: chart.chart_id, revision: receipt.new_revision } } as Widget }], { label: 'Edit chart' })
        }
        await client.invalidateQueries({ queryKey: ['native-dataviz', 'chart', epoch, chart.chart_id] })
      } catch (error) {
        setInspectorError(message(error))
        toast.error(`The chart was not saved: ${message(error)}`)
      } finally {
        setSavingChart(false)
      }
    })
  }

  function addText(text: string, style: 'title' | 'body') {
    if (!page) return
    if (pageFull) { toast.info(PAGE_FULL); return }
    const widget = { kind: 'text', widget_id: crypto.randomUUID(), title: '', locked: false, text, style,
      layout: slotOnPage(page, 12, 2, textAt) } as Widget
    setTextAt(null)
    void apply([{ op: 'widget.add', page_id: page.page_id, widget }])
  }

  function duplicate(widget: Widget) {
    if (!page) return
    if (pageFull) { toast.info(PAGE_FULL); return }
    const copy = { ...widget, widget_id: crypto.randomUUID(), layout: slotOnPage(page, widget.layout.w, widget.layout.h) } as Widget
    void apply([{ op: 'widget.add', page_id: page.page_id, widget: copy }])
  }

  function addPage() {
    if (!definition) return
    const created = { page_id: crypto.randomUUID(), title: `Page ${definition.pages.length + 1}`, widgets: [] }
    void apply([{ op: 'page.add', page: created }]).then(ok => { if (ok) setPageId(created.page_id) })
  }

  // Rapid filter clicks settle before widgets re-query.
  const [appliedValues, setAppliedValues] = useState(filterValues)
  useEffect(() => {
    const timer = window.setTimeout(() => setAppliedValues(filterValues), 300)
    return () => window.clearTimeout(timer)
  }, [filterValues])
  const contextFor = useCallback((widget: Widget, chart: ChartDefinition) => definition && page
    ? chartContext({ definition, chart, widgetId: widget.widget_id, pageId: page.page_id, values: appliedValues, crossFilters })
    : undefined, [definition, page, appliedValues, crossFilters])

  const onSelectValue = useCallback((widget: Widget, _chart: ChartDefinition, selection: ValueSelection) => {
    const chart = _chart
    setCrossFilters(current => {
      const same = (item: CrossFilter) => item.source_widget_id === widget.widget_id
        && item.field.field_id === selection.field_id && JSON.stringify(item.value) === JSON.stringify(selection.value)
      // Clicking a selected value again clears it; Shift/Ctrl/Cmd adds values on the same field.
      if (current.some(same)) return current.filter(item => !same(item))
      const others = current.filter(item => item.source_widget_id !== widget.widget_id
        || (selection.additive && item.field.field_id === selection.field_id))
      return [...others, { source_widget_id: widget.widget_id, label: selection.label, value: selection.value,
        ...(selection.period ? { period: selection.period } : {}),
        field: { dataset_id: chart.dataset_id, dataset_revision: chart.dataset_revision, field_id: selection.field_id } }]
    })
  }, [])

  // Removing a chart also removes its links, in one change, so Undo restores both.
  const removal = (widget: Widget): Change[] => {
    const remove: Change = { op: 'widget.remove', page_id: page?.page_id ?? '', widget_id: widget.widget_id }
    const actions = definition?.actions ?? []
    const kept = actions.filter(action => action.source_widget_id !== widget.widget_id)
    return kept.length === actions.length ? [remove] : [{ op: 'actions.replace', actions: kept }, remove]
  }
  const [linking, setLinking] = useState<{ widget: Widget; chart: ChartDefinition } | null>(null)
  const [savingLink, setSavingLink] = useState(false)
  const linksFor = useCallback((widget: Widget) => (definition?.actions ?? [])
    .filter(action => action.source_widget_id === widget.widget_id && action.target_dashboard_id), [definition])
  const openLink = useCallback((link: Interaction, selection: ValueSelection) => {
    const mapping = link.mappings?.find(item => item.source.field_id === selection.field_id)
    if (!mapping || !link.target_dashboard_id || !link.target_workspace_id) return
    // The other dashboard opens under the viewer's own access; a dashboard they
    // cannot open shows its usual "unavailable" state.
    window.dispatchEvent(new CustomEvent<NativeDashboardOpen>(NATIVE_DASHBOARD_OPEN, { detail: {
      dashboardId: link.target_dashboard_id, workspaceId: link.target_workspace_id,
      selections: [{ field: mapping.target, value: selection.value, label: selection.label,
        ...(selection.period ? { period: selection.period } : {}) }],
    } }))
  }, [])
  const saveLink = async (link: Interaction | null) => {
    if (!definition || !linking) return
    setSavingLink(true)
    const others = (definition.actions ?? []).filter(action =>
      !(action.source_widget_id === linking.widget.widget_id && action.target_dashboard_id))
    const ok = await apply([{ op: 'actions.replace', actions: link ? [...others, link] : others }])
    setSavingLink(false)
    if (ok) setLinking(null)
  }
  // D17: bookmarks, the selection pane and toggle buttons. In view mode a bookmark's
  // visibility is view state (never saved); while editing, showing or hiding changes the draft.
  const [bookmarksOpen, setBookmarksOpen] = useState(false)
  const [activeBookmark, setActiveBookmark] = useState<string | null>(null)
  const [viewHidden, setViewHidden] = useState<Record<string, string[]>>({})
  const shownPage = page && !editing && viewHidden[page.page_id] ? withHidden(page, viewHidden[page.page_id]) : page
  const applyBookmark = (bookmarkId: string) => {
    const bookmark = definition?.bookmarks?.find(item => item.bookmark_id === bookmarkId)
    if (!definition || !bookmark) return
    const view = bookmarkView(definition, bookmark)
    const target = view.pageId ?? page?.page_id ?? null
    if (view.pageId) { setPageId(view.pageId); clearSelection() }
    if (view.values) { setFilterValues(view.values); setCrossFilters([]) }
    if (view.hidden && target) setViewHidden(current => ({ ...current, [target]: view.hidden! }))
    setActiveBookmark(bookmarkId)
    setAnnouncement(`Showing ${bookmark.name}`)
  }
  const replaceBookmarks = (bookmarks: NonNullable<DashboardDefinition['bookmarks']>, label: string) =>
    apply([{ op: 'bookmarks.replace', bookmarks }], { label })
  const captured = (id: string, name: string, flags: { data?: boolean; display?: boolean; pageCapture?: boolean } = {}) => {
    const current = shownPage ?? page!
    return captureBookmark({ id, name, page: current, values: filterValues, definition: definition!, ...flags })
  }

  const [exporting, setExporting] = useState(false)
  const exportFailed = (error: unknown) => toast.error(error instanceof ApiError && error.status === 403
    ? 'Your access to this dashboard does not include downloading it.'
    : 'The download could not be made. Try again in a moment.')
  const downloadChart = useCallback(async (chart: ChartDefinition, context: FilterTree | undefined,
    format: ChartFileFormat, root: HTMLElement) => {
    try {
      // An image is a picture of the screen: wait for the current result to finish
      // drawing before the audited export check, so a refused wait records nothing.
      if (format === 'png' && !await chartSettled(root)) {
        toast.error('The chart is still updating. Download it again once it has finished.')
        return
      }
      await authorizeExport(dashboardId, format, chart.chart_id)
      if (format === 'png') {
        const image = await chartImage(root, {
          title: chart.title, background: readToken('--card', '#ffffff'),
          color: readToken('--foreground', '#111111'), font: getComputedStyle(root).fontFamily,
        })
        if (!image) throw new Error('The chart has no image yet')
        saveFile(image, fileName(chart.title, 'png'))
        return
      }
      const request = chartRequest({ chart, draft: editing, context })
      if (!request) throw new Error('The chart cannot run')
      const table = resultTable(await freshChartData(client, epoch, chart, request))
      saveFile(format === 'csv' ? toCsv(table) : await toXlsx([{ title: chart.title, table }]),
        fileName(chart.title, format))
    } catch (error) {
      exportFailed(error)
    }
  }, [client, dashboardId, editing, epoch])
  if (permissions.isError || snapshot.isError) {
    return <div className='flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center'>
      <p className='font-medium'>This dashboard is unavailable</p>
      <p className='max-w-sm type-body text-muted-foreground'>It may have been removed, or your current role does not have access.</p>
      <Button variant='outline' onClick={onBack}><ArrowLeft />Back to dashboards</Button>
    </div>
  }
  if (!definition || !page) return <div role='status' aria-label='Loading dashboard' className='flex flex-1 items-center justify-center'>
    <Loader2 className='size-5 motion-safe:animate-spin text-muted-foreground' />
  </div>

  const sources = datasets.data?.datasets ?? []
  const publishedRevision = published.data?.revision
  const downloadWorkbook = async () => {
    if (!definition || !page) return
    setExporting(true)
    try {
      await authorizeExport(dashboardId, 'xlsx')
      const sheets: { title: string; table: ResultTable }[] = []
      for (const widget of gridWidgets(page)) {
        if (widget.kind !== 'chart' || !('chart_ref' in widget)) continue
        const chart = await client.fetchQuery(chartDocumentQuery(epoch, widget.chart_ref.chart_id, widget.chart_ref.revision, editing))
        const request = chartRequest({ chart, draft: editing, context: contextFor(widget, chart) })
        if (!request) continue
        const result = await freshChartData(client, epoch, chart, request)
        sheets.push({ title: widget.title || chart.title, table: resultTable(result) })
      }
      if (!sheets.length) toast.info('This page has no charts to download yet.')
      else saveFile(await toXlsx(sheets), fileName(`${definition.title} - ${page.title}`, 'xlsx'))
    } catch (error) {
      exportFailed(error)
    } finally {
      setExporting(false)
    }
  }
  const printDashboard = async () => {
    if (!definition || !page) return
    setExporting(true)
    try {
      await authorizeExport(dashboardId, 'pdf')
      const items: ReportItem[] = []
      const many = definition.pages.length > 1
      for (const sheet of definition.pages) {
      if (many) items.push({ kind: 'page', title: sheet.title })
      // In reading order (or the page's own tab order), as a screen reader reads it.
      const byId = new Map(gridWidgets(sheet).map(widget => [widget.widget_id, widget]))
      const ordered = tabOrder(sheet).map(element => byId.get(element.element_id)).filter((widget): widget is Widget => Boolean(widget))
      for (const widget of ordered) {
        if (widget.kind === 'text' && 'text' in widget) {
          items.push({ kind: 'text', title: widget.title ?? '', text: widget.text })
          continue
        }
        if (widget.kind !== 'chart' || !('chart_ref' in widget)) continue
        const chart = await client.fetchQuery(chartDocumentQuery(epoch, widget.chart_ref.chart_id, widget.chart_ref.revision, editing))
        const title = widget.title || chart.title
        // Each page with the filters and selections that apply to it.
        const context = chartContext({ definition, chart, widgetId: widget.widget_id, pageId: sheet.page_id, values: appliedValues, crossFilters })
        const request = chartRequest({ chart, draft: editing, context })
        if (!request) continue
        const result = await freshChartData(client, epoch, chart, request)
        if (chart.visual === 'map') {
          // A map prints as drawn on screen, basemap included; off screen it prints its rows.
          const canvas = document.querySelector<HTMLCanvasElement>(`[data-element-id="${CSS.escape(widget.widget_id)}"] canvas`)
          if (canvas?.width) {
            const width = Math.round(Math.min(720, canvas.getBoundingClientRect().width || 640))
            items.push({ kind: 'image', title, src: canvas.toDataURL('image/png'), width })
            continue
          }
        } else if (hasImage(chart)) {
          // Same size as on screen, redrawn in the light theme for paper.
          const box = document.querySelector<HTMLElement>(`[data-element-id="${CSS.escape(widget.widget_id)}"] [role="img"]`)?.getBoundingClientRect()
          const width = Math.round(Math.min(720, Math.max(360, box?.width ?? 640)))
          const height = Math.round(Math.max(220, Math.min(420, box?.height ?? 320)))
          // A capped pie prints its Other slice from a fresh governed total, as on screen.
          const totals = combinesOther(chart) && result.truncated ? totalsRequest(request) : null
          const remainder = totals ? remainderOf(result, await freshChartData(client, epoch, chart, totals)) : null
          items.push({ kind: 'image', title, src: await printImage(chart, result, width, height, remainder), width })
          continue
        }
        const table = resultTable(result)
        const first = table.rows[0]?.find(value => typeof value === 'number')
        items.push(chart.visual === 'kpi' && typeof first === 'number'
          ? { kind: 'kpi', title, value: new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(first) }
          : { kind: 'table', title, table })
      }
      }
      const made = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date())
      const filters = [
        ...(definition.filters ?? []).filter(item => appliedValues[item.filter_id]).map(item => `${item.title}: ${describeFilterValue(appliedValues[item.filter_id])}`),
        ...crossFilters.map(item => `Selected ${item.label}`),
      ]
      await printHtml(reportHtml({ title: definition.title, subtitle: `${many ? `${definition.pages.length} pages` : page.title} · Data as of ${made}`, items, filters }))
    } catch (error) {
      exportFailed(error)
    } finally {
      setExporting(false)
    }
  }
  const state = !publicationId ? 'Draft' : publishedRevision === revision ? 'Published' : 'Unpublished changes'
  // D10: what the draft changes against the published version, named as on the canvas.
  const elementTitle: NonNullable<Parameters<typeof publishChanges>[2]> = element => {
    if (element.name) return element.name
    if ('title' in element && typeof element.title === 'string' && element.title) return element.title
    if ('chart_ref' in element) return client.getQueryData<ChartDefinition>(chartDocumentQuery(epoch, element.chart_ref.chart_id, element.chart_ref.revision, true).queryKey)?.title
    return undefined
  }
  const publishList = publishOpen || historyOpen ? publishChanges(publicationId ? published.data?.definition as DashboardDefinition | undefined : undefined, definition, elementTitle) : []
  const compact = density === 'panel'

  const sideInspector = bodyWidth >= 960 && !compact
  const fieldsPane = sideInspector && bodyWidth >= 1100
  // D12b / D13: one selected shape or connector opens its own pane on the right until it is closed.
  const selectedOne = selection.length === 1 ? (page?.elements ?? []).find(item => item.element_id === selection[0]) : undefined
  const paneItem = selectedOne && (selectedOne.kind === 'shape' || selectedOne.kind === 'connector') && paneClosedFor !== selectedOne.element_id
    ? selectedOne : undefined
  const shapePane = paneItem?.kind === 'shape' ? paneItem : undefined
  // Charts are named by their own titles in the Layers pane and the shape panes.
  const nameOf = (element: CanvasElement): string => {
    if (element.name) return element.name
    if ('title' in element && typeof element.title === 'string' && element.title) return element.title
    const chart = 'chart_ref' in element
      ? client.getQueryData<ChartDefinition>(chartDocumentQuery(epoch, element.chart_ref.chart_id, element.chart_ref.revision, editing).queryKey) : undefined
    // D12e and D13 name a KPI card "KPI · Orders".
    if (chart?.title) return chart.visual === 'kpi' ? `KPI · ${chart.title}` : chart.title
    return insert.itemName(element)
  }
  const connectorPane = paneItem?.kind === 'connector' ? paneItem : undefined
  // D3: any other selection opens the Format panel beside the page; closing it hides it until the selection changes.
  const selectionKey = selection.join(',')
  const formatOpen = (panelOpen && !paneItem) || (selection.length > 0 && !paneItem && paneClosedFor !== selectionKey)
  const paneOpen = editing && (Boolean(paneItem) || formatOpen || layersOpen)
  // D3: with a pane open, Image and Filter keep only their icon; on a narrow body every item but Shapes does.
  // A toggle button switches between saved bookmarks; without any, the bookmarks pane opens to save one first.
  const addToggleButton = () => {
    if (!definition || !shownPage) return
    if (!(definition.bookmarks ?? []).length) {
      setBookmarksOpen(true)
      toast.message('Save a bookmark first. A toggle button switches between bookmarks.')
      return
    }
            const states = (definition.bookmarks ?? []).slice(0, 4).map(item => ({ label: item.name.slice(0, 60), bookmark_id: item.bookmark_id }))
            const box = insert.freeSpot(shownPage, 64 * states.length + 32, 32)
            const id = crypto.randomUUID()
            void apply([{ op: 'elements.add', page_id: shownPage.page_id, elements: [{ kind: 'button', element_id: id, name: 'Toggle button',
              locked: false, hidden: false, decorative: false, geometry: { x: box.x, y: box.y, w: box.w, h: box.h }, action: 'bookmark', states }] }],
            { label: 'Added a toggle button' }).then(ok => { if (ok) setSelection([id]) })
          }
  const insertCompact = paneOpen || !sideInspector
  const insertTight = paneOpen && !fieldsPane
  const snapOn = page?.canvas?.grid?.snap ?? true
  const saveText = status === 'saving' ? 'Saving…' : status === 'conflict' ? 'Reloaded after someone else\u2019s change'
    : status === 'error' ? 'Last change not saved' : 'All changes saved'
  // D2: "Shared with 2 roles · data as of 09:40". Dashboards are shared with roles only (decided 2026-11-08).
  const sharedRoles = new Set((grants.data?.grants ?? []).filter(item => item.subject_type === 'role').map(item => item.subject_id)).size
  const viewLine = [
    canManage && grants.isSuccess ? (sharedRoles ? `Shared with ${sharedRoles} ${sharedRoles === 1 ? 'role' : 'roles'}` : 'Not shared yet') : null,
    dataAsOf ? `data as of ${AS_OF.format(dataAsOf)}` : null,
  ].filter(Boolean).join(' · ') || saveText
  const label = '@max-3xl/editor:sr-only'
  // D17: beside a right pane, Ask Astro and Share keep only their icon so Publish is never cut off.
  // D3: the Layers and Format panes count as well.
  const shortLabel = editing && (paneOpen || inspector || paneItem || panelOpen || selectedOne?.kind === 'button') ? 'sr-only' : label
  const docked = !inspector && !(editing && (paneItem || panelOpen)) && page ? dock : null
  const chartOf = (element: { chart_ref: { chart_id: string; revision: number } }) =>
    client.getQueryData<ChartDefinition>(chartDocumentQuery(epoch, element.chart_ref.chart_id, element.chart_ref.revision, editing).queryKey)
  const calcDataset = calcFor && sources.find(item => item.dataset_id === calcFor.id)
  const hosted = Boolean(hostSlot) && !editing && !compact
  const readingMenu = (
          <DropdownMenuContent align='end' className='min-w-52'>
            {onAskAstro && <DropdownMenuItem onSelect={() => onAskAstro(`Help me improve the dashboard “${definition.title}”.`)}><Sparkles />Ask Astro</DropdownMenuItem>}
            {hosted && <DropdownMenuItem onSelect={onBack}><ArrowLeft />Back to dashboards</DropdownMenuItem>}
            {tab === 'canvas' && (definition.filters ?? []).length > 0 && <DropdownMenuItem onSelect={() => setDock(dock === 'filters' ? null : 'filters')}><Funnel />Filters</DropdownMenuItem>}
            <DropdownMenuItem onSelect={() => void client.invalidateQueries({ queryKey: ['native-dataviz', 'chart-data'] })}><RefreshCw />Refresh data</DropdownMenuItem>
            {canExport && tab === 'canvas' && <DropdownMenuItem onSelect={() => void downloadWorkbook()}><FileSpreadsheet />Data of this page (Excel)</DropdownMenuItem>}
            <DropdownMenuItem onSelect={() => setCommentsOpen(true)}><MessageSquare />{openComments ? `Comments (${openComments})` : 'Comments'}</DropdownMenuItem>
            {(canEdit || Boolean(definition.bookmarks?.length)) && <DropdownMenuItem onSelect={() => setBookmarksOpen(!bookmarksOpen)}><BookmarkIcon />Selection and bookmarks</DropdownMenuItem>}
            <DropdownMenuItem onSelect={() => favorites.toggle(dashboardId, !favorites.has(dashboardId))}>
              <Star />{favorites.has(dashboardId) ? 'Remove from favorites' : 'Add to favorites'}
            </DropdownMenuItem>
            {canEdit && <DropdownMenuItem onSelect={() => setHistoryOpen(true)}><History />Version history</DropdownMenuItem>}
            {canEdit && <><DropdownMenuSeparator /><DropdownMenuItem onSelect={() => { setEditing(true); clearSelection(); setInspector(null) }}><Pencil />Edit</DropdownMenuItem></>}
            {canPublish && state !== 'Published' && <DropdownMenuItem disabled={status === 'saving'} onSelect={() => setPublishOpen(true)}><Upload />Publish</DropdownMenuItem>}
            {canDelete && <><DropdownMenuSeparator /><DropdownMenuItem variant='destructive' disabled={status === 'saving'} onSelect={() => setDeleteOpen(true)}><Trash2 />Delete</DropdownMenuItem></>}
          </DropdownMenuContent>
  )
  const tapIcon = 'size-11 rounded-[10px] text-ink-secondary [&_svg]:size-5'
  return <CalculationScopeProvider dashboardId={dashboardId} revision={revision} draft={editing} definition={definition}>
  <div ref={bodyRef} className='flex min-h-0 min-w-0 flex-1 bg-background'>
  <div className='@container/editor flex min-h-0 min-w-0 flex-1 flex-col'>
    <p role='status' className='sr-only'>{announcement}</p>
    <p role='status' aria-label='Assistant' data-testid='astro-status' className='sr-only'>{astroText?.sentence ?? ''}</p>
    {hosted && hostSlot && createPortal(<>
      {tab === 'canvas' && (definition.filters ?? []).length > 0 && <Button variant='ghost' size='icon' className={tapIcon} aria-label='Filters'
        aria-pressed={dock === 'filters'} onClick={() => setDock(dock === 'filters' ? null : 'filters')}><Funnel className='size-5' /></Button>}
      <FavoriteStar title={definition.title} size='tap' on={favorites.has(dashboardId)} onChange={next => favorites.toggle(dashboardId, next)} />
      {canManage && <Button variant='ghost' size='icon' className={tapIcon} aria-label='Share' onClick={() => setShareOpen(true)}><Share2 className='size-5' /></Button>}
      <DropdownMenu>
        <DropdownMenuTrigger asChild><Button variant='ghost' size='icon' className={tapIcon} aria-label='More actions'><Ellipsis className='size-5' /></Button></DropdownMenuTrigger>
        {readingMenu}
      </DropdownMenu>
    </>, hostSlot)}
    <header className={cn('flex h-[52px] shrink-0 items-center gap-1.5 border-b border-border', compact ? 'px-3' : 'pr-3 pl-3.5', hosted && 'hidden')}>
      {/* D2: the dashboard's 28 px tile leads the header; it also goes back to the list. */}
      {/* M11: a phone leads with a 44 px back button instead of the tile. */}
      {!compact && <Button variant='ghost' size='icon' className='hidden size-11 shrink-0 @max-md/editor:inline-flex' aria-label='Back to dashboards' onClick={onBack}><ChevronLeft className='size-5' /></Button>}
      {!compact && <Tooltip><TooltipTrigger asChild>
        <button type='button' aria-label='Back to dashboards' onClick={onBack}
          className='group/back @max-md/editor:hidden inline-flex size-7 shrink-0 items-center justify-center rounded-md bg-ink text-surface outline-none focus-visible:ring-2 focus-visible:ring-ring'>
          <LayoutDashboard aria-hidden className='size-4 group-hover/back:hidden group-focus-visible/back:hidden' />
          <ArrowLeft aria-hidden className='hidden size-4 group-hover/back:block group-focus-visible/back:block' />
        </button>
      </TooltipTrigger><TooltipContent>Back to dashboards</TooltipContent></Tooltip>}
      <div className={cn('flex min-w-0 shrink flex-col justify-center', !compact && 'ms-0.5')}>
        <div className='flex min-w-0 items-center gap-2'>
          {renaming && canEdit ? <Input autoFocus defaultValue={definition.title} maxLength={256} aria-label='Dashboard title'
            className='h-[26px] max-w-md type-body-medium'
            onBlur={event => {
              setRenaming(false)
              const title = event.target.value.trim()
              if (title && title !== definition.title) void apply([{ op: 'dashboard.rename', title }])
            }}
            onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); if (event.key === 'Escape') setRenaming(false) }} />
            : <h2 className='truncate type-body-medium text-foreground @max-md/editor:type-title-section' title={canEdit ? 'Double-click to rename' : undefined}
              onDoubleClick={() => canEdit && setRenaming(true)}>{definition.title}</h2>}
          <StatusBadge tone={state === 'Published' ? 'success' : state === 'Draft' ? 'neutral' : 'warning'} className='@max-md/editor:hidden'>{state}</StatusBadge>
        </div>
        <p aria-live='polite' className={cn('truncate type-caption text-muted-foreground', (status === 'conflict' || status === 'error') && 'text-status-danger')}>
          <span className='@md/editor:hidden'>{state} · </span>{editing || status !== 'saved' ? saveText : viewLine}
        </p>
      </div>
      {canEdit && <Segmented role='tablist' label='Dashboard view' className='ms-2 @max-xl/editor:hidden' value={tab} onChange={value => setTab(value)}
        items={[{ value: 'canvas', label: 'Canvas' }, { value: 'data', label: 'Data' }]} />}
      <div className='ms-auto flex shrink-0 items-center gap-1.5'>
        <PresenceAvatars others={presence.others} more={presence.more} />
        {onAskAstro && <Button variant='ghost' size='sm' className='@max-md/editor:hidden' aria-label='Ask Astro'
          onClick={() => onAskAstro(`Help me improve the dashboard “${definition.title}”.`)}>
          <Sparkles /><span className={shortLabel}>Ask Astro</span>
        </Button>}
        {/* D2/D17: Download and Refresh belong to reading; while editing the header drops them. */}
        {canExport && tab === 'canvas' && !editing && <DropdownMenu>
          <Tooltip><TooltipTrigger asChild><DropdownMenuTrigger asChild>
            <Button variant='ghost' size='icon-sm' className='@max-md/editor:hidden' aria-label='Download' disabled={exporting}><Download /></Button>
          </DropdownMenuTrigger></TooltipTrigger><TooltipContent>Download</TooltipContent></Tooltip>
          <DropdownMenuContent align='end'>
            <DropdownMenuItem onSelect={() => void downloadWorkbook()}><FileSpreadsheet />Data of this page (Excel)</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void printDashboard()}><Printer />Print or save as PDF</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => setScheduleOpen(true)}><CalendarClock />Schedule Excel export…</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>}
        {!editing && tab === 'canvas' && (definition.filters ?? []).length > 0 && <Tooltip><TooltipTrigger asChild>
          <Button variant='ghost' size='icon-sm' className='@4xl/editor:hidden @max-md/editor:hidden' aria-label='Filters' aria-pressed={dock === 'filters'} onClick={() => setDock(dock === 'filters' ? null : 'filters')}><Funnel /></Button>
        </TooltipTrigger><TooltipContent>Filters</TooltipContent></Tooltip>}
        {!editing && <Tooltip><TooltipTrigger asChild><Button variant='ghost' size='icon-sm' className='@max-md/editor:hidden' aria-label='Refresh data'
          onClick={() => void client.invalidateQueries({ queryKey: ['native-dataviz', 'chart-data'] })}><RefreshCw /></Button>
        </TooltipTrigger><TooltipContent>Refresh data</TooltipContent></Tooltip>}
        <Tooltip><TooltipTrigger asChild><Button variant='ghost' size='icon-sm' className='relative @max-md/editor:hidden'
          aria-label={openComments ? `Comments, ${openComments} open` : 'Comments'} onClick={() => setCommentsOpen(true)}>
          <MessageSquare />
          {openComments > 0 && <span aria-hidden className='absolute -top-1 -right-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-1 text-[11px] leading-none text-primary-foreground tabular-nums'>{openComments > 99 ? '99+' : openComments}</span>}
        </Button></TooltipTrigger><TooltipContent>Comments</TooltipContent></Tooltip>
        {canEdit && <Tooltip><TooltipTrigger asChild><Button variant='ghost' size='icon-sm' className='@max-md/editor:hidden' aria-label='Version history' onClick={() => setHistoryOpen(true)}><History /></Button></TooltipTrigger><TooltipContent>Version history</TooltipContent></Tooltip>}
        {(canEdit || Boolean(definition.bookmarks?.length)) && <Tooltip><TooltipTrigger asChild><Button variant='ghost' size='icon-sm'
          aria-label='Selection and bookmarks' aria-pressed={bookmarksOpen} className={cn('@max-md/editor:hidden', bookmarksOpen && 'bg-emphasis text-foreground')}
          onClick={() => setBookmarksOpen(!bookmarksOpen)}><BookmarkIcon /></Button></TooltipTrigger><TooltipContent>Selection and bookmarks</TooltipContent></Tooltip>}
        <FavoriteStar title={definition.title} className='@max-md/editor:hidden' on={favorites.has(dashboardId)} onChange={next => favorites.toggle(dashboardId, next)} />
        {canManage && <Button variant='ghost' size='sm' aria-label='Share' onClick={() => setShareOpen(true)}><Share2 /><span className={shortLabel}>Share</span></Button>}
        {editing && <Segmented label='Layout' value={layout} onChange={next => { setLayout(next); clearSelection(); setInspector(null) }}
          items={[{ value: 'web', label: 'Web' }, { value: 'phone', label: 'Phone' }]} />}
        {canEdit && <Button variant='outline' size='sm' className={editing ? undefined : '@max-md/editor:hidden'} aria-label={editing ? 'Done' : 'Edit'}
          onClick={() => { setEditing(!editing); setLayout('web'); clearSelection(); setInspector(null) }}>
          {editing ? <><Check /><span className={label}>Done</span></> : <><Pencil /><span className={label}>Edit</span></>}
        </Button>}
        {/* D2 keeps Publish in the header; with nothing new to publish it is disabled and says why. */}
        {canPublish && <Tooltip><TooltipTrigger asChild><span className={cn('inline-flex', !editing && '@max-md/editor:hidden')} tabIndex={state === 'Published' ? 0 : undefined}>
          <Button size='sm' aria-label='Publish' disabled={status === 'saving' || state === 'Published'} onClick={() => setPublishOpen(true)}>
            <Upload className='@3xl/editor:hidden' /><span className={label}>Publish</span>
          </Button>
        </span></TooltipTrigger><TooltipContent>{state === 'Published' ? 'This version is published. Edit to make changes.' : 'Publish changes'}</TooltipContent></Tooltip>}
        {/* M11: on a phone the reading actions sit in one menu beside Share. */}
        {!editing && <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant='ghost' size='icon' className='hidden size-11 @max-md/editor:inline-flex' aria-label='More actions'><Ellipsis className='size-5' /></Button>
          </DropdownMenuTrigger>
          {readingMenu}
        </DropdownMenu>}
      </div>
    </header>
    {canEdit && <div className={cn('flex h-9 shrink-0 items-center border-b border-border px-3 @xl/editor:hidden', !editing && '@max-md/editor:hidden')}>
      <Segmented role='tablist' label='Dashboard view' value={tab} onChange={value => setTab(value)}
        items={[{ value: 'canvas', label: 'Canvas' }, { value: 'data', label: 'Data' }]} />
    </div>}

    {tab === 'canvas' && editing && !phoneLayout && <div role='toolbar' aria-label='Add to dashboard'
      className='@container/toolbar flex h-10 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border bg-subtle px-2.5 no-scrollbar'>
      <Button variant='ghost' size='sm' className={INSERT_ITEM} disabled={pageFull} {...dragged({ kind: 'chart', visual: 'bar' })} onClick={() => setInspector({ mode: 'new', visual: 'bar' })}><BarChart3 /><ToolLabel>Chart</ToolLabel></Button>
      <Button variant='ghost' size='sm' className={INSERT_ITEM} disabled={pageFull} {...dragged({ kind: 'chart', visual: 'kpi' })} onClick={() => setInspector({ mode: 'new', visual: 'kpi' })}><Hash /><ToolLabel>KPI</ToolLabel></Button>
      <Button variant='ghost' size='sm' className={INSERT_ITEM} disabled={pageFull} {...dragged({ kind: 'chart', visual: 'table' })} onClick={() => setInspector({ mode: 'new', visual: 'table' })}><Table2 /><ToolLabel>Table</ToolLabel></Button>
      <Button variant='ghost' size='sm' className={INSERT_ITEM} disabled={pageFull} {...dragged({ kind: 'text' })} onClick={() => { setTextAt(null); setTextOpen(true) }}><Type /><ToolLabel>Text</ToolLabel></Button>
      <ShapesPicker disabled={pageFull || status === 'saving'} iconOnly={insertTight}
        onShape={(shape, pointer) => {
          if (!pointer) { run(insert.addShapeCommand(page, shape, crypto.randomUUID())); return }
          setDrawShape(shape)
          toast.message(`Drag on the page to draw a ${shapeName(shape).toLowerCase()}, or click to place it. Esc cancels.`)
        }}
        onConnector={kind => run(insert.addConnectorCommand(page, kind, crypto.randomUUID()))}
        onIcon={icon => run(insert.addIconCommand(page, icon, crypto.randomUUID()))} onImage={() => setImageOpen(true)}
        stageName={stageChoices.find(item => item.id === lastStage)?.name ?? stageChoices[0]?.name} onStage={() => setStageOpen(true)} />
      {/* With a pane open the less used items keep only their icon, with the label as a tooltip (D3). */}
      <InsertItem label='Image' iconOnly={insertCompact} disabled={pageFull || status === 'saving'} onClick={() => setImageOpen(true)}><ImagePlus /></InsertItem>
      <InsertItem label='Filter' iconOnly={insertCompact} onClick={() => setDock(dock === 'filters' ? null : 'filters')}><Filter /></InsertItem>
      <InsertItem label='Parameters' iconOnly={insertCompact} onClick={() => setDock(dock === 'parameters' ? null : 'parameters')}><Variable /></InsertItem>
      <InsertItem label='Button' iconOnly={insertCompact} disabled={pageFull || status === 'saving'} onClick={addToggleButton}><MousePointerClick /></InsertItem>
      <InsertItem label='Calculated field' iconOnly={insertCompact} disabled={!definition?.datasets?.length}
        onClick={() => { const first = definition?.datasets?.[0]; if (first) setCalcFor({ id: first.dataset_id, revision: first.revision }) }}><SquareFunction /></InsertItem>
      {definition && <ThemeItem theme={definition.theme ?? null} iconOnly={insertCompact} disabled={status === 'saving'}
        onApply={theme => run({ message: theme ? `The dashboard uses the theme ${theme.name}` : 'The dashboard uses LakeSpace colours',
          changes: [{ op: 'theme.set', theme }] })} />}
      {pageFull && <p role='status' className='ms-2 truncate type-caption text-muted-foreground'>{PAGE_FULL}</p>}
      <span className='ms-auto' />
      <Tooltip><TooltipTrigger asChild><Button variant='ghost' size='icon-sm' aria-label='Undo' disabled={!undo.length || status === 'saving'} onClick={undoLast}><Undo2 /></Button></TooltipTrigger><TooltipContent>Undo</TooltipContent></Tooltip>
      <Tooltip><TooltipTrigger asChild><Button variant='ghost' size='icon-sm' aria-label='Redo' disabled={!redo.length || status === 'saving'} onClick={redoLast}><Redo2 /></Button></TooltipTrigger><TooltipContent>Redo</TooltipContent></Tooltip>
      <BarSeparator />
      <label className='flex h-7 shrink-0 items-center gap-1.5 px-1.5 type-caption text-ink-secondary'>
        <Magnet aria-hidden className='size-3.5' />{!insertTight && <span>Snap</span>}
        <Switch aria-label='Snap' checked={snapOn} disabled={status === 'saving'} onCheckedChange={on => run(insert.snapCommand(page, on === true))} />
      </label>
      <Button variant='ghost' size='sm' className={cn(INSERT_ITEM, 'has-[>svg]:px-[7px]', layersOpen && 'bg-emphasis text-foreground')}
        aria-pressed={layersOpen} onClick={() => setLayersOpen(!layersOpen)}><Layers /><span>Layers</span></Button>
    </div>}

    {tab === 'data' && canEdit ? <DashboardDataTab dashboardId={dashboardId} workspaceId={workspaceId} revision={revision}
      onCommitted={receipt => { setRevision(receipt.new_revision); void reload(); void datasets.refetch() }} onReload={() => void reload()} />
      : <div className='relative flex min-h-0 flex-1'>
        {bookmarksOpen && shownPage && <BookmarksPane definition={definition} page={shownPage} draft={editing} hidden={new Set(hiddenOn(shownPage))}
          active={activeBookmark} canEdit={canEdit} disabled={status === 'saving'} onClose={() => setBookmarksOpen(false)}
          selection={editing ? selection : undefined} onSelect={editing ? id => setSelection([id]) : undefined}
          onApply={bookmark => applyBookmark(bookmark.bookmark_id)}
          onCapture={() => {
            const id = crypto.randomUUID()
            const bookmarks = definition.bookmarks ?? []
            void replaceBookmarks([...bookmarks, captured(id, `Bookmark ${bookmarks.length + 1}`)], 'Added a bookmark')
              .then(ok => { if (ok) setActiveBookmark(id) })
          }}
          onUpdate={bookmark => void replaceBookmarks((definition.bookmarks ?? []).map(item => item.bookmark_id === bookmark.bookmark_id
            ? captured(bookmark.bookmark_id, bookmark.name, { data: bookmark.data ?? true, display: bookmark.display ?? true, pageCapture: Boolean(bookmark.page_id) })
            : item), `Updated ${bookmark.name}`)}
          onRename={(bookmark, name) => void replaceBookmarks((definition.bookmarks ?? []).map(item => item.bookmark_id === bookmark.bookmark_id
            ? { ...item, name } : item), `Renamed ${bookmark.name}`)}
          onRemove={bookmark => {
            const { bookmarks, buttons } = withoutBookmark(definition, bookmark.bookmark_id)
            // Toggle buttons stop pointing at the bookmark in the same step, so the dashboard stays valid.
            void apply([
              ...buttons.flatMap(({ page: target, remove, update }) => [
                ...(update.length ? [{ op: 'elements.update' as const, page_id: target.page_id, updates: update.map(item => ({ element_id: item.element_id, set: { states: item.states } })) }] : []),
                ...(remove.length ? [{ op: 'elements.remove' as const, page_id: target.page_id, element_ids: remove }] : []),
              ]),
              { op: 'bookmarks.replace', bookmarks },
            ], { label: `Deleted ${bookmark.name}` })
            if (activeBookmark === bookmark.bookmark_id) setActiveBookmark(null)
          }}
          onCaptures={(bookmark, change) => {
            const fresh = captured(bookmark.bookmark_id, bookmark.name)
            const next = { ...bookmark }
            if (change.page !== undefined) next.page_id = change.page ? bookmark.page_id ?? fresh.page_id : null
            if (change.data !== undefined) { next.data = change.data; next.filters = change.data ? fresh.filters : [] }
            if (change.display !== undefined) { next.display = change.display; next.hidden = change.display ? fresh.hidden : [] }
            void replaceBookmarks((definition.bookmarks ?? []).map(item => item.bookmark_id === bookmark.bookmark_id ? next : item), `Changed what ${bookmark.name} brings back`)
          }}
          onToggle={(element, hide) => {
            if (editing) {
              void apply([{ op: 'elements.update', page_id: shownPage.page_id, updates: [{ element_id: element.element_id, set: { hidden: hide } }] }],
                { label: `${hide ? 'Hid' : 'Showed'} ${element.name ?? 'an item'}` })
              return
            }
            const current = hiddenOn(shownPage).filter(id => id !== element.element_id)
            setViewHidden(previous => ({ ...previous, [shownPage.page_id]: hide ? [...current, element.element_id] : current }))
            setActiveBookmark(null)
          }}
          onShowAll={show => {
            const all: string[] = []
            const walk = (items: readonly { element_id: string; kind?: string; children?: readonly unknown[] }[]) => items.forEach(item => {
              all.push(item.element_id)
              if (item.kind === 'group') walk(item.children as typeof items)
            })
            walk(shownPage.elements ?? [])
            if (editing) {
              const updates = all.map(id => ({ element_id: id, set: { hidden: !show } }))
              if (updates.length) void apply([{ op: 'elements.update', page_id: shownPage.page_id, updates }], { label: show ? 'Showed every item' : 'Hid every item' })
              return
            }
            setViewHidden(previous => ({ ...previous, [shownPage.page_id]: show ? [] : all }))
            setActiveBookmark(null)
          }}
          onAddButton={editing ? addToggleButton : undefined} />}
        {layersOpen && editing && page && <LayersPane page={page} selection={selection} onSelect={setSelection} run={run}
          disabled={status === 'saving'} onClose={() => setLayersOpen(false)} nameOf={nameOf} />}
        <div className='flex min-h-0 min-w-0 flex-1 flex-col'>
          {phoneLayout ? <PhoneLayoutEditor definition={definition} page={page} chartOf={chartOf} contextFor={contextFor} saving={status === 'saving'}
            apply={(changes, message) => void apply(changes as Change[], { label: message })} /> : <>
          {/* M15: on a tablet the filters open from the top bar; the bar stays for cross-filters. */}
          {phoneWidth && !editing ? <PhoneFilterChips definition={definition} pageId={page.page_id} values={filterValues} crossFilters={crossFilters}
            onOpen={() => setDock('filters')} onClearCross={index => setCrossFilters(crossFilters.filter((_, i) => i !== index))} />
          : !(hosted && crossFilters.length === 0) && <FilterBar definition={definition} pageId={page.page_id} values={filterValues} draft={editing} canAuthor={canEdit}
            onChange={(id, value) => setFilterValues(current => {
              const next = { ...current }
              if (value) next[id] = value; else delete next[id]
              return next
            })}
            crossFilters={crossFilters} onClearCross={index => setCrossFilters(index === null ? [] : crossFilters.filter((_, i) => i !== index))}
            editing={editing} onEdit={openFilters} readOnly={!canInteract && !editing} />}
          <DashboardCanvas definition={definition} page={shownPage ?? page} draft={editing} editing={editing}
            collaborators={presence.others} onPointer={presence.point}
            selection={selection} onSelect={setSelection} onArrange={onArrange}
            onPatch={(id, set, message) => run(insert.propertyCommand(page, id, set, message))}
            onContextMenu={(_id, at) => setMenuAt(at)} nameOf={nameOf}
            draw={drawShape ? { kind: drawShape, aspect: SHAPES[drawShape].w / SHAPES[drawShape].h, onCancel: () => setDrawShape(null),
              onDraw: (box, at) => {
                const spec = SHAPES[drawShape]
                run(insert.addShapeCommand(page, drawShape, crypto.randomUUID(), box ?? { x: at.x - spec.w / 2, y: at.y - spec.h / 2, w: spec.w, h: spec.h }))
                setDrawShape(null)
              } } : null}
            onEditChart={(widget, chart, visual) => setInspector({ mode: 'edit', widget, chart, visual })}
            onDropWidget={(item, cell) => {
              if (pageFull) toast.info(PAGE_FULL)
              else if (item.kind === 'text') { setTextAt(cell); setTextOpen(true) }
              else setInspector({ mode: 'new', visual: item.visual as Visual, at: cell })
            }}
            onDuplicate={duplicate} onRemove={widget => void apply(removal(widget))}
            linksFor={linksFor} onOpenLink={openLink}
            onEditLink={canEdit ? (widget, chart) => setLinking({ widget, chart }) : undefined}
            onAskAstro={onAskAstro ? (_widget, chart) => onAskAstro(chart ? `Explain the chart “${chart.title}” on this dashboard and suggest improvements.` : 'Help me with this widget.') : undefined}
            onExplain={onAskAstro ? (_widget, chart) => onAskAstro(`Explain what changed in “${chart.title}” and why.`) : undefined}
            onBringToFront={canEdit ? widget => run(commands.restackCommand(page, [widget.widget_id], 'front')) : undefined}
            selectionFor={widget => {
              const chosen = crossFilters.filter(item => item.source_widget_id === widget.widget_id)
              return chosen.length === 1 ? { field_id: chosen[0].field.field_id, value: chosen[0].value, label: chosen[0].label,
                ...(chosen[0].period ? { period: chosen[0].period } : {}) } : null
            }}
            contextFor={contextFor} onSelectValue={onSelectValue} interactive={canInteract}
            selectedValueFor={widget => {
              const labels = crossFilters.filter(item => item.source_widget_id === widget.widget_id).map(item => item.label)
              return labels.length ? labels : null
            }}
            highlighted={astroChanged} astro={astroShown} onDownload={canExport ? (chart, context, format, root) => void downloadChart(chart, context, format, root) : undefined}
            zoom={zoom} onFitScale={setFitScale} activeBookmark={activeBookmark} onApplyBookmark={applyBookmark}
            // D9: the chart's funnel lists the filters on its dataset and the selections made on other charts.
            visualFilters={(widget, chart) => [
              ...(definition.filters ?? []).filter(item => shownOn(item, page.page_id) && item.field?.dataset_id === chart.dataset_id)
                .map(item => `${item.title} · ${describeFilterValue(filterValues[item.filter_id])}`),
              ...crossFilters.filter(cross => cross.source_widget_id !== widget.widget_id && cross.field.dataset_id === chart.dataset_id)
                .map(cross => `Selected · ${cross.label}`),
            ]}
            filterSummary={(definition.filters ?? []).filter(item => filterValues[item.filter_id]).map(item => `${item.title} ${describeFilterValue(filterValues[item.filter_id])}`).join(' · ')} />
          </>}
          {/* M11: on a phone the pages are 44 px underlined tabs above the filters. */}
          <div className='flex h-[34px] shrink-0 items-center gap-2 border-t border-border px-2.5 @max-md/editor:-order-1 @max-md/editor:h-11 @max-md/editor:border-t-0 @max-md/editor:border-b @max-md/editor:px-4'>
          <nav aria-label='Dashboard pages' className='flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto no-scrollbar'>
            {/* Tooltip pages open from Parameters and tooltips (D18); a reader never pages to one. */}
            {definition.pages.filter(item => (item.kind ?? 'report') === 'report' || (editing && item.page_id === page.page_id)).map(item => {
              const current = item.page_id === page.page_id
              return <button key={item.page_id} type='button' aria-current={current ? 'page' : undefined}
                onClick={() => { setPageId(item.page_id); clearSelection() }}
                className={cn('h-[26px] shrink-0 rounded-sm border px-2.5 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring',
                  '@max-md/editor:h-11 @max-md/editor:rounded-none @max-md/editor:border-0 @max-md/editor:border-b-2 @max-md/editor:bg-transparent @max-md/editor:px-2',
                  current ? 'border-border bg-surface type-body-medium text-foreground @max-md/editor:border-foreground' : 'border-transparent type-body text-ink-secondary hover:bg-subtle hover:text-foreground @max-md/editor:border-transparent @max-md/editor:text-muted-foreground')}>
                {item.title}
              </button>
            })}
            {canEdit && definition.pages.length < 15 && <button type='button' onClick={addPage}
              className='inline-flex h-[26px] shrink-0 items-center gap-1 rounded-sm px-2 type-caption text-muted-foreground outline-none hover:bg-subtle hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring'>
              <Plus aria-hidden className='size-[13px]' />Add page
            </button>}
          </nav>
          {editing && !phoneLayout && page && <PageSizeButton page={page} disabled={status === 'saving'} run={run} />}
          {/* A phone reads its phone layout, which has no zoom (M11). */}
          {/* M15: a reflowed tablet page has no zoom; it is laid out to the screen. */}
          {!(mediumScreen && !editing) && !phoneLayout && <span className='contents @max-md/editor:hidden'><ZoomControl zoom={zoom} fit={fitScale} onChange={setZoom} /></span>}
          </div>
        </div>
        {/* A side column only when the canvas keeps room for a multi-column layout; otherwise the
            inspector floats over the canvas instead of squeezing it. A wide editor also shows the
            Data pane beside the Build pane (D4: 298 + 222). */}
        {inspector && <SidePane slot={sideInspector ? rightSlot : null} classes={sideInspector ? (fieldsPane ? 'w-[520px]' : 'w-[298px]') : 'w-[min(20rem,100%)]'}>
          <ChartInspector key={inspector.mode === 'edit' ? `${inspector.chart.chart_id}:${inspector.visual ?? ''}` : `new-${inspector.visual}`}
            fieldsPane={fieldsPane} datasets={sources} chart={inspector.mode === 'edit' ? inspector.chart : null} initialVisual={inspector.visual}
            saving={savingChart} error={inspectorError} onSave={chart => void saveChart(chart)}
            onCommit={inspector.mode === 'edit' ? (widgetId => (chart: ChartDefinition) => commitChart(chart, widgetId))(inspector.widget.widget_id) : undefined}
            onClose={() => { setInspector(null); setInspectorError(undefined) }}
            calculated={{ fields: definition.calculations ?? [], onNew: setCalcFor }} />
        </SidePane>}
        {!inspector && editing && page && selectedOne?.kind === 'button' && <SidePane slot={sideInspector ? rightSlot : null} classes={sideInspector ? 'w-[288px]' : 'w-[min(18rem,100%)]'}>
          <ButtonPanel key={selectedOne.element_id} page={page} element={selectedOne} definition={definition} run={run}
            disabled={status === 'saving'} onClose={() => setSelection([])} />
        </SidePane>}
        {!inspector && editing && page && paneItem && <SidePane slot={sideInspector ? rightSlot : null} classes={sideInspector ? shapePane ? 'w-[300px]' : 'w-[288px]' : 'w-[min(19rem,100%)]'}>
          {shapePane && <ShapePanel key={shapePane.element_id} page={page} shape={shapePane} run={run} nameOf={nameOf} disabled={status === 'saving'} onClose={() => setPaneClosedFor(shapePane.element_id)} />}
          {connectorPane && <ConnectorPanel key={connectorPane.element_id} page={page} connector={connectorPane} run={run} nameOf={nameOf} disabled={status === 'saving'}
            onClose={() => setPaneClosedFor(connectorPane.element_id)} onSelect={setSelection} />}
        </SidePane>}
        {editing && page && <ImageDialog open={imageOpen} onOpenChange={setImageOpen} upload={upload}
          onAdd={(image, alt) => run(addImageCommand(page, image, alt, crypto.randomUUID()))} />}
        {editing && page && stageOpen && <StagePictureDialog open onOpenChange={setStageOpen} stages={stageChoices}
          initialStage={stageChoices.some(item => item.id === lastStage) ? lastStage ?? undefined : undefined}
          add={(stageId, path) => addStagePicture(dashboardId, stageId, path, epoch)}
          onAdd={(image, alt, stageId) => { setLastStage(stageId); run(addImageCommand(page, image, alt, crypto.randomUUID())) }} />}
        {editing && page && <ShapeContextMenu page={page} selection={selection} at={menuAt} run={run} onClose={() => setMenuAt(null)}
          onPageSettings={() => setPageSettingsOpen(true)} onPageBackground={() => { setSelection([]); setPaneClosedFor(null); setPanelOpen(true) }} />}
        {editing && page && pageSettingsOpen && <PageSettings page={page} open onOpenChange={setPageSettingsOpen} run={run} />}
        {!inspector && formatOpen && editing && page && selectedOne?.kind !== 'button' && <SidePane slot={sideInspector ? rightSlot : null} classes={sideInspector ? 'w-[288px]' : 'w-[min(18rem,100%)]'}>
          {/* D3: the panel's swatches show the colours the themed page draws. */}
          <ReportThemeContext.Provider value={definition?.theme ?? null}>
          <ItemPanel page={page} selection={selection} onSelect={setSelection} run={run} upload={upload} disabled={status === 'saving'} onClose={() => { setPanelOpen(false); setPaneClosedFor(selectionKey) }}
            charts={{ contextFor: (elementId, chart) => { const widget = gridWidgets(page).find(item => item.widget_id === elementId); return widget ? contextFor(widget, chart) : undefined },
              onChange: (elementId, chart) => commitChart(chart, elementId) }}
            tooltipPages={(definition?.pages ?? []).filter(item => item.kind === 'tooltip').map(item => ({ page_id: item.page_id, title: item.title }))} />
          </ReportThemeContext.Provider>
        </SidePane>}
        {/* M13: on a phone the Filters pane is a sheet from the bottom. */}
        {docked === 'filters' && phoneWidth && page && definition && <PhoneFilterSheet definition={definition} page={page} values={filterValues} draft={editing}
          onValue={(id, value) => setFilterValues(current => {
            const next = { ...current }
            if (value) next[id] = value; else delete next[id]
            return next
          })}
          canEdit={canEdit} editing={editing} saving={status === 'saving'} chartOf={chartOf}
          apply={changes => void apply(changes)} onClose={() => setDock(null)} />}
        {docked && page && !(docked === 'filters' && phoneWidth) && <SidePane slot={sideInspector ? rightSlot : null} classes={sideInspector ? 'w-[300px]' : 'w-[min(300px,100%)]'}>
          {docked === 'filters' ? <FilterPane definition={definition} page={page} values={filterValues} draft={editing}
            onValue={(id, value) => setFilterValues(current => {
              const next = { ...current }
              if (value) next[id] = value; else delete next[id]
              return next
            })}
            readOnly={!canInteract && !editing} canEdit={canEdit} editing={editing} saving={status === 'saving'} chartOf={chartOf}
            selected={editing ? selected : crossFilters[crossFilters.length - 1]?.source_widget_id ?? null}
            apply={changes => void apply(changes)} onClose={() => setDock(null)} />
            : <ParametersPane definition={definition} page={page} chartOf={chartOf} saving={status === 'saving'} apply={changes => void apply(changes)}
              onOpenPage={id => { setPageId(id); clearSelection() }} onClose={() => setDock(null)} />}
        </SidePane>}
      </div>}
    {calcFor && calcDataset && <CalculatedFieldDialog open onOpenChange={open => { if (!open) setCalcFor(null) }}
      context={{ dashboard_id: dashboardId, revision, draft: true }}
      dataset={{ id: calcFor.id, revision: calcFor.revision, title: calcDataset.title ?? 'this dataset' }}
      existing={definition.calculations ?? []} editing={null} saving={savingCalc}
      onSave={field => {
        setSavingCalc(true)
        void apply([{ op: 'calculations.replace', calculations: [...(definition.calculations ?? []), field] }])
          .then(ok => { if (ok) { setCalcFor(null); toast.success(`${field.name} added. Find it under Calculated in the Data pane.`) } })
          .finally(() => setSavingCalc(false))
      }} />}

    {filtersOpen && <FilterBuilder open onOpenChange={closeFilters} definition={definition} datasets={sources} saving={status === 'saving'}
      onApply={(filters: FilterDefinition[]) => void apply([{ op: 'filters.replace', filters }]).then(ok => { if (ok) closeFilters(false) })} />}
    {publishOpen && <PublishDialog open onOpenChange={setPublishOpen} version={revision} previous={publicationId ? publishedRevision : undefined}
      changes={publishList} dashboardId={dashboardId} epoch={epoch}
      onManageSharing={canManage ? () => { setPublishOpen(false); setShareOpen(true) } : undefined} onPublish={async () => {
      try {
        await documents.publish('dashboards', dashboardId, { operation_id: crypto.randomUUID(), expected_revision: revision, release_notes: releaseNotes(publishList) })
        toast.success('Dashboard published. Viewers now see this version.')
        setPublishOpen(false)
        await reload()
        await published.refetch()
      } catch (error) { toast.error(message(error)) }
    }} />}
    {commentsOpen && page && <CommentsPanel open onOpenChange={setCommentsOpen} dashboardId={dashboardId} definition={definition}
      pageId={page.page_id} selectedWidgetId={selected} canComment={canComment} canManage={canManage} />}
    {scheduleOpen && page && <ScheduleDialog open onOpenChange={setScheduleOpen} dashboardId={dashboardId}
      pages={definition.pages} pageId={page.page_id} />}
    {shareOpen && <ShareDialog open onOpenChange={setShareOpen} dashboardId={dashboardId} workspaceId={workspaceId} definition={definition} />}
    <DeleteDashboardDialog dashboard={deleteOpen ? { id: dashboardId, title: definition.title, revision } : null}
      onClose={() => setDeleteOpen(false)} onDeleted={() => { setDeleteOpen(false); onBack() }} />
    {linking && <LinkDialog open onOpenChange={value => { if (!value) setLinking(null) }} dashboardId={dashboardId}
      widgetId={linking.widget.widget_id} chart={linking.chart} saving={savingLink}
      existing={linksFor(linking.widget)[0]} onSave={link => void saveLink(link)} />}
    <VersionHistory open={historyOpen} onOpenChange={setHistoryOpen} dashboardId={dashboardId} epoch={epoch}
      current={revision} published={publicationId ? publishedRevision : undefined} title={definition.title} canRestore={canEdit}
      draftChanges={publishList.map(change => change.text)} titleOf={elementTitle}
      onRestore={async item => {
        if (!item.publication_id) return
        try {
          await documents.restore('dashboards', dashboardId, { operation_id: crypto.randomUUID(), expected_revision: revision, publication_id: item.publication_id })
          toast.success(`Version ${item.revision} restored into the draft. Publish to show it to viewers.`)
          await reload()
        } catch (error) { toast.error(message(error)) }
      }} />
    <TextDialog open={textOpen} onOpenChange={open => { setTextOpen(open); if (!open) setTextAt(null) }} onAdd={addText} />
  </div>
  {/* D4, D14, D15, D18: a right pane runs the full height of the surface, beside the header, toolbar and page. */}
  <div ref={setRightSlot} className='flex min-h-0 shrink-0 empty:hidden' />
  </div>
  </CalculationScopeProvider>
}

/**
 * A right pane. With a slot it docks beside the editor column at the surface's full height
 * (D4, D14, D15, D18); without one it floats over the canvas on a narrow editor.
 */
function SidePane({ slot, classes, children }: { slot: HTMLDivElement | null; classes: string; children: React.ReactNode }) {
  return slot
    ? createPortal(<div className={cn('flex min-h-0 shrink-0 border-l border-border bg-surface', classes)}>{children}</div>, slot)
    : <div className={cn('absolute inset-y-0 right-0 z-20 flex min-h-0 border-l border-border bg-surface shadow-xl', classes)}>{children}</div>
}

function TextDialog({ open, onOpenChange, onAdd }: { open: boolean; onOpenChange: (open: boolean) => void; onAdd: (text: string, style: 'title' | 'body') => void }) {
  const [text, setText] = useState('')
  const [style, setStyle] = useState<'title' | 'body'>('body')
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent>
      <DialogHeader><DialogTitle>Add text</DialogTitle><DialogDescription>Text is shown exactly as written; formatting markup is not interpreted.</DialogDescription></DialogHeader>
      <div className='flex gap-2'>
        <Button variant={style === 'title' ? 'secondary' : 'outline'} size='sm' onClick={() => setStyle('title')}>Heading</Button>
        <Button variant={style === 'body' ? 'secondary' : 'outline'} size='sm' onClick={() => setStyle('body')}>Paragraph</Button>
      </div>
      <Textarea aria-label='Text' value={text} maxLength={8000} rows={4} onChange={event => setText(event.target.value)} />
      <DialogFooter>
        <Button variant='outline' onClick={() => onOpenChange(false)}>Cancel</Button>
        <Button disabled={!text.trim()} onClick={() => { onAdd(text.trim(), style); setText(''); onOpenChange(false) }}>Add text</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
