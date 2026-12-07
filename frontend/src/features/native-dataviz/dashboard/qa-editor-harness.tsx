import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { getInstanceByDom } from 'echarts/core'
import { afterEach, beforeEach, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { cleanup, render } from 'vitest-browser-react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useAuthStore } from '@/stores/auth-store'
import type { ChartDefinition, DashboardDefinitionV2, DatasetField, Geometry } from '../contracts'
import { initialState, toChart } from '../charts/builder-model'
import { DashboardEditor } from './editor'
import type { LinkedSelection } from './events'
import { cellOf, upcastDashboard } from './layout'
import '@/styles/index.css'

/*
 * The fake server and helpers behind the dashboard editor's release-QA scenarios
 * (QA_MATRIX.csv), shared by qa-editor.test.tsx and the wall-clock scenarios in
 * qa-editor.perf.test.tsx. The server keeps one authoritative dashboard document,
 * applies committed operations with revision CAS and records every request.
 */

export const DASHBOARD = 'dddddddd-0000-4000-8000-000000000001'
export const DATASET = 'aaaaaaaa-0000-4000-8000-000000000001'
export const KPI_CHART = 'cccccccc-0000-4000-8000-000000000001'
export const REVENUE_CHART = 'cccccccc-0000-4000-8000-000000000002'
export const BAR_CHART = 'cccccccc-0000-4000-8000-000000000003'
export const PAGE = 'eeeeeeee-0000-4000-8000-000000000001'
export const KPI_WIDGET = 'ffffffff-0000-4000-8000-000000000001'
export const TEXT_WIDGET = 'ffffffff-0000-4000-8000-000000000002'
export const BAR_WIDGET = 'ffffffff-0000-4000-8000-000000000003'
export const REVENUE_WIDGET = 'ffffffff-0000-4000-8000-000000000004'

export type Json = Record<string, unknown>
export type Layout = { x: number; y: number; w: number; h: number }
export type WidgetJson = Json & { widget_id: string; layout: Layout }
export type PageJson = { page_id: string; title: string; widgets: WidgetJson[] }
export type Call = { url: string; method: string; body: Json | null }

export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
export const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T
export const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

export const field = (field_id: string, logical_type: DatasetField['logical_type'], semantic_role: DatasetField['semantic_role'] = 'dimension'): DatasetField =>
  ({ field_id, name: field_id, source_column: field_id, logical_type, physical_type: logical_type === 'decimal' ? 'DECIMAL(18,2)' : 'VARCHAR(32)', semantic_role, nullable: true })

export function kpiChart(chartId: string, title: string, measure: string): ChartDefinition {
  return {
    schema_version: 2, chart_id: chartId, title, dataset_id: DATASET, dataset_revision: 1, visual: 'kpi',
    encoding: { kind: 'single_measure', measure: { field_id: measure, aggregation: 'sum', format: { kind: 'number', decimals: 0, locale: 'en-US' }, axis: 'left', series: 'bar' } },
  } as ChartDefinition
}

export function barChart(chartId: string, title: string, measure = 'revenue'): ChartDefinition {
  const state = initialState({ chart_id: chartId, dataset_id: DATASET, dataset_revision: 1, fields: [field('region', 'string'), field(measure, 'decimal', 'measure')] })
  return toChart({ ...state, title })
}

export const chartWidget = (widget_id: string, chart_id: string, layout: Layout, title = ''): WidgetJson =>
  ({ kind: 'chart', widget_id, title, locked: false, layout, chart_ref: { chart_id, revision: 1 } })
export const textWidget = (widget_id: string, text: string, layout: Layout): WidgetJson =>
  ({ kind: 'text', widget_id, title: '', locked: false, layout, text, style: 'body' })

// ---- the fake server ----------------------------------------------------------------

export const fetchMock = vi.fn()
export const calls: Call[] = []
export const operations: Json[] = []
export const refused: Json[] = []
export const events: { sequence: number; operation_id: string }[] = []
export const clients: QueryClient[] = []
/** The fake server's state that a test may change; reset before each test. */
export const server = {
  permissionList: [] as string[],
  charts: {} as Record<string, ChartDefinition>,
  revision: 4,
  publicationId: null as string | null,
  /** Fault for the next save: committed with the reply lost, or lost before it committed. */
  replyLost: null as 'after-commit' | 'before-commit' | null,
  /** Whether receipt lookups answer, as after the database is back. */
  receiptsAvailable: true,
  /** Change notifications unreachable, as when the polling channel drops. */
  eventsDown: false,
  /** One events page to return instead of the server's, e.g. a repeat or a late page. */
  eventsOnce: null as Json | null,
  /** One head read to answer with an older snapshot, as a lagging read would. */
  staleHeadOnce: null as Json | null,
  definition: { pages: [], title: '' } as Json & { pages: PageJson[]; title: string },
  /** Answers a dataset query; the default derives the value from the request. */
  answer: (() => json({})) as (body: Json) => Promise<Response> | Response,
}
export const receipts: Record<string, Json> = {}
export const exported: Json[] = []

export const queries = () => calls.filter(call => call.url.endsWith(`/viz/datasets/${DATASET}/query`))
export const measureOf = (body: Json | null) => ((body?.measures as { field_id: string }[] | undefined) ?? [])[0]?.field_id

export function kpiResult(value: string, measure = 'units') {
  return json({ dataset_id: DATASET, revision: 1, columns: [{ key: 'm0', name: measure, logical_type: 'decimal', role: 'measure', field_id: measure, aggregation: 'sum' }],
    rows: [[{ type: 'decimal', value }]], truncated: false })
}

export function barResult(measure = 'revenue') {
  return json({ dataset_id: DATASET, revision: 1, columns: [
    { key: 'd0', name: 'region', logical_type: 'string', role: 'dimension', field_id: 'region' },
    { key: 'm0', name: measure, logical_type: 'decimal', role: 'measure', field_id: measure, aggregation: 'sum' },
  ], rows: [[{ type: 'string', value: 'East' }, { type: 'decimal', value: '10' }], [{ type: 'string', value: 'West' }, { type: 'decimal', value: '20' }]], truncated: false })
}

export function defaultAnswer(body: Json) {
  const measure = measureOf(body)!
  if ((body.dimensions as unknown[] | undefined)?.length) return barResult(measure)
  const filters = JSON.stringify(body.filters ?? null)
  if (measure === 'units') return kpiResult(filters.includes('East') ? '4000' : '15257')
  if (measure === 'revenue') return kpiResult('999', 'revenue')
  return kpiResult(measure.replace(/\D/g, '') || '1', measure)
}

export function snapshot() {
  return { resource_id: DASHBOARD, revision: server.revision, metadata_revision: server.revision, grants_revision: 1, publication_id: server.publicationId, definition: upcastDashboard(server.definition as unknown as DashboardDefinitionV2) }
}

/** Server-side application of committed changes, so a reload returns what was saved. */
export function commit(changes: Json[]) {
  for (const change of changes) {
    const target = server.definition.pages.find(item => item.page_id === change.page_id)
    if (change.op === 'layout.apply' && target) {
      for (const placement of change.placements as { widget_id: string; layout: Layout }[]) {
        const widget = target.widgets.find(item => item.widget_id === placement.widget_id)
        if (widget) widget.layout = { ...placement.layout }
      }
    }
    if (change.op === 'elements.arrange' && target) {
      for (const placement of change.placements as { element_id: string; geometry: Geometry }[]) {
        const widget = target.widgets.find(item => item.widget_id === placement.element_id)
        if (widget) widget.layout = cellOf(placement.geometry)
      }
    }
    if (change.op === 'widget.add' && target) target.widgets.push(clone(change.widget as WidgetJson))
    if (change.op === 'widget.remove' && target) target.widgets = target.widgets.filter(item => item.widget_id !== change.widget_id)
  }
}

/** Another person commits a change outside this browser. */
export function otherUserCommits(mutate: () => void) {
  mutate()
  server.revision += 1
  events.push({ sequence: server.revision, operation_id: crypto.randomUUID() })
}

export async function route(url: string, options: RequestInit = {}) {
  const method = (options.method ?? 'GET').toUpperCase()
  const body = options.body ? JSON.parse(String(options.body)) as Json : null
  calls.push({ url, method, body })
  if (url.endsWith(`/viz/dashboards/${DASHBOARD}/permissions`)) return json(server.permissionList)
  if (url.includes(`/viz/dashboards/${DASHBOARD}/events`)) {
    if (server.eventsDown) return json({ detail: 'Service unavailable' }, 503)
    if (server.eventsOnce) { const page = server.eventsOnce; server.eventsOnce = null; return json(page) }
    const after = Number(new URL(url, 'http://test').searchParams.get('after') ?? 0)
    const last = events[events.length - 1]?.sequence ?? server.revision
    return json({ events: events.filter(item => item.sequence > after).map(item => ({
      event_id: crypto.randomUUID(), operation_id: item.operation_id, sequence: item.sequence, event_kind: 'edit', created_at: '2026-11-16T00:00:00Z',
    })), through: last, next_sequence: last })
  }
  if (url.includes(`/viz/dashboards/${DASHBOARD}/datasets`)) return json({ dashboard_id: DASHBOARD, revision: server.revision, datasets: [{ dataset_id: DATASET, revision: 1, title: 'Orders' }] })
  if (url.endsWith(`/viz/dashboards/${DASHBOARD}/operations`)) {
    const headers = options.headers as Record<string, string>
    if (body!.expected_revision !== server.revision) {
      refused.push(body!)
      return json({ detail: 'The dashboard changed; reload it.' }, 409)
    }
    const fault = server.replyLost
    server.replyLost = null
    if (fault === 'before-commit') return json({ detail: 'Metadata outcome requires reconciliation before retry' }, 503)
    operations.push(body!)
    commit(body!.changes as Json[])
    const base = server.revision
    server.revision += 1
    events.push({ sequence: server.revision, operation_id: headers['Idempotency-Key'] })
    const receipt = { operation_id: headers['Idempotency-Key'], resource_id: DASHBOARD, base_revision: base, new_revision: server.revision, event_sequence: server.revision, committed_at: '2026-11-16T00:00:00Z' }
    receipts[headers['Idempotency-Key']] = receipt
    if (fault === 'after-commit') return json({ detail: 'Metadata outcome requires reconciliation before retry' }, 503)
    return json(receipt)
  }
  const lookup = /\/viz\/operations\/([0-9a-f-]+)$/.exec(url)
  if (lookup) {
    if (!server.receiptsAvailable) return json({ detail: 'Metadata service is unavailable' }, 503)
    return receipts[lookup[1]] ? json(receipts[lookup[1]]) : json({ detail: 'Not found' }, 404)
  }
  if (url.includes(`/viz/dashboards/${DASHBOARD}?`)) {
    if (server.staleHeadOnce) { const head = server.staleHeadOnce; server.staleHeadOnce = null; return json(head) }
    return json(snapshot())
  }
  const chart = /\/viz\/charts\/([0-9a-f-]+)\?/.exec(url)
  if (chart && server.charts[chart[1]]) return json({ resource_id: chart[1], revision: 1, metadata_revision: 1, grants_revision: 1, publication_id: null, definition: server.charts[chart[1]] })
  if (url.endsWith(`/viz/datasets/${DATASET}/query`)) return server.answer(body!)
  if (url.endsWith(`/viz/dashboards/${DASHBOARD}/exports`)) {
    exported.push(body!)
    return server.permissionList.includes('export') ? json({ allowed: true }) : json({ detail: 'Not allowed' }, 403)
  }
  // Dataset definitions, presence and comments are not part of these scenarios.
  return json({ detail: 'Not found' }, 404)
}

export async function mount(width = 1200, height = 720, open: { dashboardId?: string; initialSelections?: LinkedSelection[] } = {}) {
  const client = new QueryClient()
  clients.push(client)
  const screen = await render(<QueryClientProvider client={client}><TooltipProvider>
    <div data-testid='frame' style={{ height, width, display: 'flex' }}>
      <DashboardEditor dashboardId={open.dashboardId ?? DASHBOARD} workspaceId='personal' onBack={() => undefined}
        initialSelections={open.initialSelections} />
    </div>
  </TooltipProvider></QueryClientProvider>)
  return Object.assign(screen, { client })
}

export function setWidgets(widgets: WidgetJson[]) {
  server.definition.pages = [{ page_id: PAGE, title: 'Overview', widgets }]
}

export const item = (id: string, root: ParentNode = document) => root.querySelector<HTMLElement>(`[data-element-id="${id}"]`)!
/** The 12-column cell an item is drawn at, read back from its pixels on screen. */
export const geometry = (id: string, root: ParentNode = document) => {
  const element = item(id, root)
  const frameBox = element.closest('[data-canvas-frame]')!.getBoundingClientRect()
  const box = element.getBoundingClientRect()
  const scale = frameBox.width / 1200
  return cellOf({ x: (box.left - frameBox.left) / scale, y: (box.top - frameBox.top) / scale, w: box.width / scale, h: box.height / scale, rotation: 0 })
}
export const frame = (screen: Awaited<ReturnType<typeof mount>>) => screen.getByTestId('frame').element() as HTMLElement
export const canvasMode = (root: ParentNode = document) => root.querySelector<HTMLElement>('.lakespace-dataviz-canvas')?.dataset.mode

/** Presses, moves and releases a pointer on an item, the way a person drags it. */
export async function pointerDrag(target: HTMLElement, dx: number, dy: number) {
  const box = target.getBoundingClientRect()
  const x = box.left + box.width / 2
  const y = box.top + 12
  const init = (cx: number, cy: number, buttons: number): PointerEventInit => ({ bubbles: true, cancelable: true, clientX: cx, clientY: cy,
    button: 0, buttons, pointerId: 1, pointerType: 'mouse', isPrimary: true, view: window })
  target.dispatchEvent(new PointerEvent('pointerdown', init(x, y, 1)))
  for (let step = 1; step <= 12; step += 1) {
    document.dispatchEvent(new PointerEvent('pointermove', init(x + dx * step / 12, y + dy * step / 12, 1)))
    await wait(16)
  }
  document.dispatchEvent(new PointerEvent('pointerup', init(x + dx, y + dy, 0)))
  await wait(300)
}

export const visibleResizeHandles = (root: ParentNode = document) => [...root.querySelectorAll<HTMLElement>('[data-handle]')]
  .filter(handle => handle.getBoundingClientRect().width > 0 && getComputedStyle(handle).display !== 'none')

export type Instance = NonNullable<ReturnType<typeof getInstanceByDom>>
export async function echartsIn(widgetId: string): Promise<{ host: HTMLElement; chart: Instance }> {
  return vi.waitFor(() => {
    const host = item(widgetId).querySelector<HTMLElement>('[role="img"]')
    const chart = host && getInstanceByDom(host)
    const series = (chart?.getOption() as { series?: unknown[] } | undefined)?.series
    if (!host || !chart || !series?.length) throw new Error('chart not drawn yet')
    return { host, chart }
  }, { timeout: 5000 })
}

/** A real pointer click in the middle of one bar of a vertical bar chart. */
export async function clickBar(widgetId: string, index: number, value: number) {
  const { host, chart } = await echartsIn(widgetId)
  await wait(700) // let the entry animation settle so the bar is where its value says
  const [x, y] = chart.convertToPixel({ seriesIndex: 0 }, [index, value / 2]) as number[]
  await userEvent.click(page.elementLocator(host), { position: { x, y } })
}

export const barColor = (chart: Instance) =>
  ((chart.getOption() as { series: { data: ({ itemStyle?: { color?: string } } | number)[] }[] }).series[0].data)
    .map(datum => typeof datum === 'object' && datum ? datum.itemStyle?.color : undefined)
export const barOpacity = (chart: Instance) =>
  ((chart.getOption() as { series: { data: ({ itemStyle?: { opacity?: number } } | number)[] }[] }).series[0].data)
    .map(datum => typeof datum === 'object' && datum ? datum.itemStyle?.opacity ?? 1 : 1)

/** The fake server and a clean editor around every test of the file that calls it. */
export function installQaEditor() {
  beforeEach(() => {
    server.permissionList = ['view', 'interact', 'comment', 'edit', 'publish', 'manage']
    calls.length = 0
    operations.length = 0
    refused.length = 0
    events.length = 0
    server.revision = 4
    server.publicationId = null
    server.replyLost = null
    server.receiptsAvailable = true
    server.eventsDown = false
    server.eventsOnce = null
    server.staleHeadOnce = null
    for (const key of Object.keys(receipts)) delete receipts[key]
    server.answer = defaultAnswer
    exported.length = 0
    server.charts = {
      [KPI_CHART]: kpiChart(KPI_CHART, 'Units sold', 'units'),
      [REVENUE_CHART]: kpiChart(REVENUE_CHART, 'Revenue', 'revenue'),
      [BAR_CHART]: barChart(BAR_CHART, 'Revenue by region'),
    }
    server.definition = {
      schema_version: 2, dashboard_id: DASHBOARD, title: 'Sales overview', description: '', columns: 12,
      datasets: [{ dataset_id: DATASET, revision: 1 }], filters: [], actions: [], pages: [],
    }
    setWidgets([
      chartWidget(KPI_WIDGET, KPI_CHART, { x: 0, y: 0, w: 3, h: 2 }),
      textWidget(TEXT_WIDGET, 'Plain notes', { x: 3, y: 0, w: 9, h: 2 }),
    ])
    useAuthStore.getState().auth.setAccessToken('qa-editor-token')
    useAuthStore.getState().auth.setUser({ username: 'alice', roles: ['ANALYST'], activeRole: 'ANALYST' })
    fetchMock.mockReset().mockImplementation(route)
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(async () => {
    await cleanup()
    for (const client of clients.splice(0)) client.clear()
    useAuthStore.getState().auth.reset()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    await page.viewport(1280, 720)
  })
}
