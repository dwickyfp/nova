import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page as browser, userEvent } from 'vitest/browser'
import { cleanup, render } from 'vitest-browser-react'
import { useAuthStore } from '@/stores/auth-store'
import type { ChartDefinition, DashboardDefinition, DatasetQueryRequest, FieldParameter, FilterTree, Page } from '../contracts'
import { fieldParameterFor, withField } from './field-parameters'
import { ItemPanel } from './item-panel'
import { ParametersPane } from './parameters-pane'
import { TooltipPageCard } from './tooltip-page'
import '@/styles/index.css'

// D18: a tooltip page drawn for the hovered value, and field parameters that switch a chart's split.

const DATASET = 'aaaaaaaa-0000-4000-8000-0000000000e8'
const CHART = 'cccccccc-0000-4000-8000-0000000000e8'
const COMBO = 'ffffffff-0000-4000-8000-0000000000e8'
const combo = { schema_version: 2, chart_id: CHART, title: 'Weekly revenue', dataset_id: DATASET, dataset_revision: 1, visual: 'bar',
  encoding: { kind: 'cartesian', dimensions: [{ field_id: 'city' }], measures: [{ field_id: 'net_revenue', aggregation: 'sum' }] },
  sort: [{ field_id: 'city', direction: 'asc' }] } as unknown as ChartDefinition
const visual = { kind: 'visual', element_id: COMBO, name: '', title: '', locked: false, hidden: false, decorative: false, style: {},
  geometry: { x: 0, y: 0, w: 400, h: 200, rotation: 0 }, chart_ref: { chart_id: CHART, revision: 1 }, overrides: {}, filters: null }
const breakdown = { kind: 'fields', parameter_id: 'breakdown', title: 'Breakdown', dataset_id: DATASET, default_field_id: 'city',
  options: [{ field_id: 'city', label: 'City' }, { field_id: 'channel', label: 'Channel' }], targets: [COMBO] } as FieldParameter
const pageOf = (elements: unknown[], extra: Record<string, unknown> = {}) =>
  ({ page_id: 'p1', title: 'Overview', elements, tab_order: [], mobile: { order: [], hidden: [] }, legacy_spacers: [], ...extra }) as unknown as Page

const asked: DatasetQueryRequest[] = []
beforeEach(() => {
  asked.length = 0
  useAuthStore.getState().auth.setAccessToken('d18-token')
  useAuthStore.getState().auth.setUser({ username: 'alice', roles: ['ANALYST'], activeRole: 'ANALYST' })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
    const snapshot = (resource_id: string, definition: unknown) => ({ resource_id, revision: 1, metadata_revision: 1, grants_revision: 1, publication_id: null, definition })
    if (url.includes(`/viz/charts/${CHART}`)) return reply(snapshot(CHART, combo))
    if (url.includes(`/viz/datasets/${DATASET}?`)) return reply(snapshot(DATASET, {
      dataset_id: DATASET, title: 'sales', source: { kind: 'table', catalog: 'default_catalog', database: 'sales', object_name: 'orders', physical_id: '1' },
      fields: [['city', 'string', 'dimension'], ['channel', 'string', 'dimension'], ['store_name', 'string', 'dimension'], ['net_revenue', 'decimal', 'measure']]
        .map(([name, logical_type, semantic_role]) => ({ field_id: name, name, source_column: name, logical_type, physical_type: 'VARCHAR(32)', semantic_role, nullable: true })),
      schema_fingerprint: 'a'.repeat(64) }))
    asked.push(JSON.parse(String(init?.body ?? '{}')))
    return reply({ dataset_id: DATASET, revision: 1, truncated: false,
      columns: [{ key: 'd0', name: 'city', logical_type: 'string', role: 'dimension', field_id: 'city' },
        { key: 'm0', name: 'net_revenue', logical_type: 'decimal', role: 'measure', field_id: 'net_revenue', aggregation: 'sum' }],
      rows: [[{ type: 'string', value: 'Surabaya' }, { type: 'decimal', value: '9800' }]] })
  }))
})
afterEach(async () => { await cleanup(); vi.unstubAllGlobals() })

describe('field parameters', () => {
  it('finds the parameter that drives a chart and switches its first dimension, dropping a sort on the old field', () => {
    const definition = { parameters: [breakdown] } as unknown as DashboardDefinition
    expect(fieldParameterFor(definition, COMBO)).toBe(breakdown)
    expect(fieldParameterFor(definition, 'another')).toBeUndefined()
    const switched = withField(combo, 'channel')
    expect(switched.encoding).toMatchObject({ dimensions: [{ field_id: 'channel' }], measures: [{ field_id: 'net_revenue' }] })
    expect(switched.sort).toEqual([])
    expect(withField(combo, 'city')).toBe(combo)
    const pie = { ...combo, visual: 'pie', encoding: { kind: 'category', category: { field_id: 'city' }, measure: { field_id: 'net_revenue', aggregation: 'sum' } } } as unknown as ChartDefinition
    expect(withField(pie, 'channel').encoding).toMatchObject({ category: { field_id: 'channel' } })
  })

  it('adds a field parameter for a chart on the page, with the field it is split by now first', async () => {
    const apply = vi.fn()
    const definition = { schema_version: 3, dashboard_id: 'd', title: 'D', description: '', datasets: [], filters: [], actions: [], parameters: [], calculations: [],
      pages: [pageOf([visual])] } as unknown as DashboardDefinition
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const screen = await render(<QueryClientProvider client={client}><div style={{ width: 300, height: 900, display: 'flex' }}>
      <ParametersPane definition={definition} page={definition.pages[0] as Page} chartOf={() => combo} saving={false} apply={apply} onOpenPage={vi.fn()} onClose={vi.fn()} />
    </div></QueryClientProvider>)
    await screen.getByRole('button', { name: 'New field parameter' }).click()
    const fields = screen.getByRole('list', { name: 'Fields viewers can choose' })
    await expect.element(fields.getByRole('checkbox', { name: /city/ })).toBeChecked()
    await expect.element(fields.getByRole('checkbox', { name: /city/ })).toBeDisabled()
    // Numbers are not offered: a chart is split by a category.
    expect(fields.getByText('net_revenue').query()).toBeNull()
    await expect.element(screen.getByRole('button', { name: 'Add', exact: true }).last()).toBeDisabled()
    await fields.getByRole('checkbox', { name: /channel/ }).click()
    await screen.getByRole('button', { name: 'Add', exact: true }).last().click()
    expect(apply).toHaveBeenCalledWith([{ op: 'parameters.replace', parameters: [{ kind: 'fields', parameter_id: 'breakdown', title: 'Breakdown',
      dataset_id: DATASET, default_field_id: 'city', options: [{ field_id: 'city', label: 'City' }, { field_id: 'channel', label: 'Channel' }], targets: [COMBO] }] }])
  })
})

describe('parameter actions (D18)', () => {
  it('keeps the pane to the frame: no "New …" groups once a parameter exists, and the group menu opens one', async () => {
    const apply = vi.fn()
    const cut = { kind: 'what_if', parameter_id: 'refund_cut', title: 'refund cut', unit: 'percent', control: 'slider',
      minimum: { type: 'decimal', value: '0' }, maximum: { type: 'decimal', value: '50' }, step: { type: 'decimal', value: '5' }, default: { type: 'decimal', value: '0' } }
    const definition = { schema_version: 3, dashboard_id: 'd', title: 'D', description: '', datasets: [], filters: [], actions: [], parameters: [cut],
      calculations: [{ name: 'projected', dataset_id: DATASET, formula: 'SUM([net_revenue]) * [refund_cut]' }], pages: [pageOf([visual])] } as unknown as DashboardDefinition
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const screen = await render(<QueryClientProvider client={client}><div style={{ width: 300, height: 900, display: 'flex' }}>
      <ParametersPane definition={definition} page={definition.pages[0] as Page} chartOf={() => combo} saving={false} apply={apply} onOpenPage={vi.fn()} onClose={vi.fn()} />
    </div></QueryClientProvider>)
    await expect.element(screen.getByText('SUM(net_revenue) * refund_cut', { exact: true })).toBeVisible()
    expect(screen.getByRole('region', { name: 'New what-if parameter' }).query()).toBeNull()
    expect(screen.getByRole('region', { name: 'New field parameter' }).query()).toBeNull()
    await screen.getByRole('button', { name: 'refund_cut actions' }).click()
    await browser.getByRole('menuitem', { name: 'New field parameter' }).click()
    await expect.element(screen.getByRole('list', { name: 'Fields viewers can choose' })).toBeVisible()
    await screen.getByRole('button', { name: 'refund_cut actions' }).click()
    await browser.getByRole('menuitem', { name: 'Add a what-if card' }).click()
    expect(apply).toHaveBeenLastCalledWith([expect.objectContaining({ op: 'elements.add' })])
  })

  it('draws the heading bare until hover or focus, yet keeps the menu in the tab order and named', async () => {
    const cut = { kind: 'what_if', parameter_id: 'refund_cut', title: 'refund cut', unit: 'percent', control: 'slider',
      minimum: { type: 'decimal', value: '0' }, maximum: { type: 'decimal', value: '50' }, step: { type: 'decimal', value: '5' }, default: { type: 'decimal', value: '0' } }
    const definition = { schema_version: 3, dashboard_id: 'd', title: 'D', description: '', datasets: [], filters: [], actions: [], parameters: [cut],
      calculations: [], pages: [pageOf([visual])] } as unknown as DashboardDefinition
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const screen = await render(<QueryClientProvider client={client}><div style={{ width: 300, height: 900, display: 'flex' }}>
      <ParametersPane definition={definition} page={definition.pages[0] as Page} chartOf={() => combo} saving={false} apply={vi.fn()} onOpenPage={vi.fn()} onClose={vi.fn()} />
    </div><div data-testid='outside' style={{ height: 40 }} /></QueryClientProvider>)
    const menu = screen.getByRole('button', { name: 'refund_cut actions' })
    await expect.element(menu).toBeInTheDocument()
    const opacity = () => Number(getComputedStyle(menu.element()).opacity)
    // The pointer is wherever the last test left it; move it off the pane.
    await userEvent.hover(screen.getByTestId('outside'))
    await expect.poll(opacity).toBe(0)
    expect(menu.element().getAttribute('aria-hidden')).toBeNull()
    // Keyboard: Tab from the group heading reaches the menu, which then shows.
    ;(screen.getByRole('button', { name: /What-if · refund_cut/ }).element() as HTMLElement).focus()
    await userEvent.keyboard('{Tab}')
    expect(document.activeElement).toBe(menu.element())
    await expect.poll(opacity).toBe(1)
    await userEvent.keyboard('{Enter}')
    await expect.element(browser.getByRole('menuitem', { name: 'Remove refund_cut' })).toBeVisible()
  })
})

describe('tooltip page', () => {
  const tooltip = pageOf([
    { kind: 'text', element_id: 't1', name: '', locked: false, hidden: false, decorative: false, style: {}, role: 'heading',
      geometry: { x: 14, y: 12, w: 240, h: 20, rotation: 0 }, text: { runs: [{ kind: 'text', text: 'Week detail' }] } },
    { ...visual, element_id: 'v1', geometry: { x: 14, y: 40, w: 240, h: 110, rotation: 0 } },
  ], { page_id: 'tp', title: 'Week detail', kind: 'tooltip', canvas: { size: 'custom', width: 270, height: 160, fit: 'page' } })
  const context = { expression: { type: 'predicate', field: { dataset_id: DATASET, dataset_revision: 1, field_id: 'city' }, op: 'eq',
    values: [{ type: 'string', value: 'Surabaya' }], source: 'global', stage: 'row' } } as unknown as FilterTree

  it('draws the page beside the pointer for the hovered value, and a pinned one closes on Escape', async () => {
    const onClose = vi.fn()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const mount = (pinned: boolean) => <QueryClientProvider client={client}>
      <TooltipPageCard page={tooltip} at={{ x: 100, y: 80 }} pinned={pinned} draft={false} dataset={DATASET} context={context} onClose={onClose} />
    </QueryClientProvider>
    const screen = await render(mount(false))
    const card = browser.getByRole('tooltip', { name: 'Tooltip page Week detail' })
    await expect.element(card).toBeVisible()
    await expect.element(card.getByText('Week detail', { exact: true })).toBeVisible()
    await expect.element(card.getByText('Tooltip page “Week detail” · hold Ctrl to pin it')).toBeVisible()
    const box = card.element().getBoundingClientRect()
    expect([box.left, box.top, box.width]).toEqual([114, 94, 270])
    // Its chart runs the governed query narrowed to the hovered value.
    await expect.poll(() => asked.length).toBeGreaterThan(0)
    expect(asked[0]).toMatchObject({ filters: { expression: { op: 'eq', values: [{ type: 'string', value: 'Surabaya' }] } } })
    await screen.rerender(mount(true))
    await expect.element(browser.getByRole('dialog', { name: 'Tooltip page Week detail' })).toBeVisible()
    await userEvent.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('choosing a tooltip page for a chart', () => {
  it('sets and clears the page a chart shows on hover', async () => {
    const run = vi.fn()
    const screen = await render(<div style={{ width: 288, height: 900, display: 'flex' }}>
      <ItemPanel page={pageOf([visual])} selection={[COMBO]} onSelect={vi.fn()} run={run} upload={vi.fn()} disabled={false} onClose={vi.fn()}
        tooltipPages={[{ page_id: 'tp', title: 'Week detail' }]} />
    </div>)
    await screen.getByLabelText('On hover, show').click()
    await browser.getByRole('option', { name: 'Tooltip page “Week detail”' }).click()
    expect(run).toHaveBeenLastCalledWith({ message: 'The chart shows the tooltip page Week detail on hover',
      changes: [{ op: 'elements.update', page_id: 'p1', updates: [{ element_id: COMBO, set: { tooltip_page_id: 'tp' } }] }] })
  })
})
