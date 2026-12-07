import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-react'
import { useAuthStore } from '@/stores/auth-store'
import type { ChartDefinition, DashboardDefinition, DatasetQueryRequest, Page } from '../contracts'
import { FilterPane } from './filter-pane'
import type { FilterValue } from './filter-model'
import '@/styles/index.css'

// D15 Filters, sync and cross-filter, docked in view: a checklist with each value's total,
// the pages a filter syncs to, and what a selection on a chart does to the others.

const DATASET = 'aaaaaaaa-0000-4000-8000-0000000000f5'
const REGION = 'aaaaaaaa-0000-4000-8000-0000000000a1'
const CITY = 'aaaaaaaa-0000-4000-8000-0000000000a2'
const IDR = { kind: 'currency', currency: 'IDR', decimals: 0, locale: 'en-US' }
const field = (field_id: string) => ({ dataset_id: DATASET, dataset_revision: 1, field_id })
const chart = (n: number, title: string, visual: string, encoding: unknown) => ({ schema_version: 2, chart_id: `cccccccc-0000-4000-8000-00000000000${n}`,
  title, dataset_id: DATASET, dataset_revision: 1, visual, encoding }) as unknown as ChartDefinition
const CHARTS = [
  chart(1, 'Net revenue', 'kpi', { kind: 'single_measure', measure: { field_id: 'net_revenue', aggregation: 'sum', format: IDR } }),
  chart(2, 'Revenue by city', 'bar', { kind: 'cartesian', dimensions: [{ field_id: 'city' }], measures: [{ field_id: 'net_revenue', aggregation: 'sum' }] }),
  chart(3, 'Top stores', 'table', { kind: 'table', dimensions: [{ field_id: 'store' }], measures: [{ field_id: 'net_revenue', aggregation: 'sum' }] }),
  chart(4, 'Orders', 'kpi', { kind: 'single_measure', measure: { field_id: 'orders', aggregation: 'sum' } }),
]
const visual = (n: number) => ({ kind: 'visual', element_id: `ffffffff-0000-4000-8000-00000000000${n}`, name: '', title: '', locked: false, hidden: false, decorative: false,
  style: {}, geometry: { x: 0, y: n * 100, w: 300, h: 90, rotation: 0 }, chart_ref: { chart_id: CHARTS[n - 1].chart_id, revision: 1 }, overrides: {}, filters: null })
const pageOf = (page_id: string, title: string, elements: unknown[] = []) => ({ page_id, title, elements, tab_order: [], mobile: { order: [], hidden: [] }, legacy_spacers: [] })
const DEFINITION = {
  schema_version: 3, dashboard_id: 'dddddddd-0000-4000-8000-0000000000f5', title: 'Retail', description: '', datasets: [{ dataset_id: DATASET, revision: 1 }], actions: [],
  filters: [
    { filter_id: REGION, title: 'Region', kind: 'single_value', field: field('region'), scope: { kind: 'global' }, depends_on: [] },
    { filter_id: CITY, title: 'City', kind: 'multi_value', field: field('city'), scope: { kind: 'global' }, depends_on: [REGION] },
  ],
  pages: [pageOf('p1', 'Overview', [visual(1), visual(2), visual(3), visual(4)]), pageOf('p2', 'Stores'), pageOf('p3', 'Refunds')],
} as unknown as DashboardDefinition
const JAVA = { kind: 'members', values: [{ type: 'string', value: 'Java' }] } as FilterValue
const CITIES: [string, string][] = [['Jakarta', '15200000000'], ['Surabaya', '9800000000'], ['Bandung', '6100000000'], ['Malang', '2600000000'], ['Semarang', '4400000000']]

const asked: DatasetQueryRequest[] = []
beforeEach(() => {
  asked.length = 0
  useAuthStore.getState().auth.setAccessToken('filter-pane-token')
  useAuthStore.getState().auth.setUser({ username: 'alice', roles: ['ANALYST'], activeRole: 'ANALYST' })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
    if (url.includes(`/viz/datasets/${DATASET}?`)) return reply({ resource_id: DATASET, revision: 1, metadata_revision: 1, grants_revision: 1, publication_id: null, definition: {
      dataset_id: DATASET, title: 'sales', source: { kind: 'table', catalog: 'default_catalog', database: 'sales', object_name: 'orders', physical_id: '1' },
      fields: ['region', 'city'].map(name => ({ field_id: name, name, source_column: name, logical_type: 'string', physical_type: 'VARCHAR(32)', semantic_role: 'dimension', nullable: true })),
      schema_fingerprint: 'a'.repeat(64) } })
    const request = JSON.parse(String(init?.body ?? '{}')) as DatasetQueryRequest
    asked.push(request)
    const city = request.dimensions?.[0]?.field_id === 'city'
    return reply({ dataset_id: DATASET, revision: 1, truncated: false,
      columns: [{ key: 'd0', name: 'x', logical_type: 'string', role: 'dimension', field_id: 'x' },
        ...(request.measures?.length ? [{ key: 'm0', name: 'net_revenue', logical_type: 'decimal', role: 'measure', field_id: 'net_revenue', aggregation: 'sum' }] : [])],
      rows: (city ? CITIES : [['Java', '0'], ['Sumatra', '0']] as [string, string][])
        .map(([name, total]) => [{ type: 'string', value: name }, ...(request.measures?.length ? [{ type: 'decimal', value: total }] : [])]) })
  }))
})
afterEach(async () => { await cleanup(); vi.unstubAllGlobals() })

async function mount(values: Record<string, FilterValue>, onValue = vi.fn(), editing = false, apply = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const screen = await render(<QueryClientProvider client={client}>
    <div style={{ width: 300, height: 900, display: 'flex' }}>
      <FilterPane definition={DEFINITION} page={DEFINITION.pages[0] as Page} values={values} onValue={onValue} draft={false} readOnly={false}
        canEdit editing={editing} saving={false} selected={visual(2).element_id} apply={apply} onClose={vi.fn()}
        chartOf={element => CHARTS.find(item => item.chart_id === element.chart_ref.chart_id)} />
    </div>
  </QueryClientProvider>)
  return { screen, onValue, apply }
}

describe('Filters pane in view (D15)', () => {
  it('lists a dependent filter as a checklist with each value\'s total, chosen values first', async () => {
    const surabaya = { kind: 'members', values: [{ type: 'string', value: 'Surabaya' }, { type: 'string', value: 'Malang' }] } as FilterValue
    const { screen, onValue } = await mount({ [REGION]: JAVA, [CITY]: surabaya })
    await expect.element(screen.getByText('Depends on Region')).toBeVisible()
    const list = screen.getByRole('list', { name: 'City values' })
    await expect.poll(() => [...list.element().querySelectorAll('li')].map(item => item.textContent?.replace(/\s/g, ' ')))
      .toEqual(['SurabayaRp 9.8B', 'MalangRp 2.6B', 'JakartaRp 15.2B', 'BandungRp 6.1B', 'SemarangRp 4.4B'])
    await expect.element(screen.getByText('5 cities in Java · 2 selected')).toBeVisible()
    // The totals come from the same governed query, narrowed by the region.
    const totals = asked.find(request => request.dimensions?.[0]?.field_id === 'city' && request.measures?.length)
    expect(totals).toMatchObject({ dimensions: [{ field_id: 'city' }], measures: [{ field_id: 'net_revenue', aggregation: 'sum' }], limit: 200,
      filters: { expression: { type: 'predicate', field: { field_id: 'region' }, op: 'eq', values: [{ type: 'string', value: 'Java' }] } } })
    // The single-choice parent is a full-width pill with its value.
    await expect.element(screen.getByRole('button', { name: 'Region filter' })).toHaveTextContent('Java')
    await screen.getByRole('checkbox', { name: /Jakarta/ }).click()
    expect(onValue).toHaveBeenLastCalledWith(CITY, { kind: 'members', values: [...(surabaya as { values: unknown[] }).values, { type: 'string', value: 'Jakarta' }] })
    // Nothing to edit from here: the pencil is gone.
    expect(screen.getByRole('button', { name: 'Edit filters' }).query()).toBeNull()
  })

  it('shows sync and interactions as set, without changing them outside edit mode', async () => {
    const { screen } = await mount({})
    await expect.element(screen.getByRole('table', { name: /Pages where Region applies/ })).toBeVisible()
    const sync = screen.getByRole('checkbox', { name: 'Sync Region on Stores' })
    await expect.element(sync).toBeChecked()
    await expect.element(sync).toBeDisabled()
    await expect.element(screen.getByText('Region and City keep their values when you change page.')).toBeVisible()
    await expect.element(screen.getByRole('heading', { name: 'When you select on Revenue by city' })).toBeVisible()
    const group = screen.getByRole('radiogroup', { name: 'Top stores when you select' })
    await expect.element(group.getByRole('radio', { name: 'Filter' })).toHaveAttribute('aria-checked', 'true')
    await expect.element(group.getByRole('radio', { name: 'Highlight' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('sets what a selection does to every KPI card at once in edit mode', async () => {
    const apply = vi.fn()
    const { screen } = await mount({}, vi.fn(), true, apply)
    expect(screen.getByRole('radiogroup', { name: 'Net revenue when you select' }).query()).toBeNull()
    const kpis = screen.getByRole('radiogroup', { name: 'KPI cards when you select' })
    await kpis.getByRole('radio', { name: 'Highlight' }).click()
    expect(apply).toHaveBeenCalledTimes(1)
    const [[change]] = apply.mock.calls[0] as [[{ op: string; actions: { kind: string; target_widget_ids: string[] }[] }]]
    expect(change.op).toBe('actions.replace')
    expect(change.actions.find(item => item.kind === 'highlight')?.target_widget_ids).toEqual([visual(1).element_id, visual(4).element_id])
    expect(change.actions.find(item => item.kind === 'filter')?.target_widget_ids).toEqual([visual(3).element_id])
  })
})
