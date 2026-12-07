import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
import { useAuthStore } from '@/stores/auth-store'
import type { ChartDefinition, DashboardDefinition, DatasetQueryRequest, Page } from '../contracts'
import { PhoneFilterChips, PhoneFilterSheet } from './phone-filter-sheet'
import type { FilterValue } from './filter-model'
import '@/styles/index.css'

// M13: on a phone the Filters pane is a bottom sheet of touch rows; choices apply together.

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

async function mount(values: Record<string, FilterValue>, editing = false) {
  const onValue = vi.fn(), apply = vi.fn(), onClose = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const screen = await render(<QueryClientProvider client={client}>
    <PhoneFilterSheet definition={DEFINITION} page={DEFINITION.pages[0] as Page} values={values} onValue={onValue} draft={false}
      canEdit editing={editing} saving={false} apply={apply} onClose={onClose}
      chartOf={element => CHARTS.find(item => item.chart_id === element.chart_ref.chart_id)} />
  </QueryClientProvider>)
  return { screen, onValue, apply, onClose }
}

describe('Phone filters sheet (M13)', () => {
  it('lists each filter as a touch row with its value and what it narrows to', async () => {
    const { screen } = await mount({ [REGION]: JAVA })
    await expect.element(screen.getByRole('heading', { name: 'Filters (2)' })).toBeVisible()
    await expect.element(screen.getByRole('button', { name: /^Region\s*All Java$/ })).toBeVisible()
    await expect.element(screen.getByRole('button', { name: /^City\s*Narrows to the region\s*All cities$/ })).toBeVisible()
    await expect.element(screen.getByText('Overview, Stores and Refunds')).toBeVisible()
    // Where filters apply belongs to the dashboard: viewers see it, editors change it.
    await expect.element(screen.getByRole('switch')).toBeDisabled()
    await expect.element(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true')
    // Read-only, but not faded: it shows the dashboard's setting as the frame draws it.
    expect(getComputedStyle(screen.getByRole('switch').element()).opacity).toBe('1')
    const row = screen.getByRole('button', { name: /^Region/ }).element().getBoundingClientRect()
    expect(row.height).toBeGreaterThanOrEqual(44)
  })

  it('stages a choice in the filter\'s own view and applies it once with Show results', async () => {
    const { screen, onValue, onClose } = await mount({ [REGION]: JAVA })
    await screen.getByRole('button', { name: /^City/ }).click()
    await expect.element(screen.getByRole('heading', { name: 'City' })).toBeVisible()
    await screen.getByRole('checkbox', { name: /Surabaya/ }).click()
    expect(onValue).not.toHaveBeenCalled()
    await screen.getByRole('button', { name: 'All filters' }).click()
    await expect.element(screen.getByRole('button', { name: /^City.*Surabaya$/ })).toBeVisible()
    await expect.element(screen.getByRole('heading', { name: 'Filters (2)' })).toBeVisible()
    await screen.getByRole('button', { name: 'Show results' }).click()
    expect(onValue).toHaveBeenCalledTimes(1)
    expect(onValue.mock.calls[0][0]).toBe(CITY)
    expect(onClose).toHaveBeenCalled()
  })

  it('resets to the defaults without running anything, and editors can turn page sync off', async () => {
    const { screen, onValue, apply } = await mount({ [REGION]: JAVA }, true)
    await screen.getByRole('button', { name: 'Reset' }).click()
    await expect.element(screen.getByRole('button', { name: /^Region\s*All$/ })).toBeVisible()
    expect(onValue).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('switch'))
    expect(apply).toHaveBeenCalledTimes(1)
    const [[changes]] = apply.mock.calls
    expect(changes[0].op).toBe('filters.replace')
    expect(changes[0].filters.every((item: { pages: { page_id: string }[] }) => item.pages.length === 1 && item.pages[0].page_id === 'p1')).toBe(true)
  })
})

describe('PhoneFilterChips (M11)', () => {
  it('shows Filters (N) and each value as a chip; every chip opens the sheet, a selection clears on its own', async () => {
    const onOpen = vi.fn(), onClearCross = vi.fn()
    const screen = await render(<PhoneFilterChips definition={DEFINITION} pageId='p1' values={{ [REGION]: JAVA }}
      crossFilters={[{ label: 'Surabaya' }]} onOpen={onOpen} onClearCross={onClearCross} />)
    await expect.element(screen.getByRole('button', { name: 'Filters (2)' })).toBeVisible()
    await screen.getByRole('button', { name: 'Region: All Java' }).click()
    await screen.getByRole('button', { name: 'City: All cities' }).click()
    expect(onOpen).toHaveBeenCalledTimes(2)
    await screen.getByRole('button', { name: 'Clear selection Surabaya' }).click()
    expect(onClearCross).toHaveBeenCalledWith(0)
    const height = screen.getByRole('button', { name: 'Filters (2)' }).element().getBoundingClientRect().height
    expect(height).toBe(36)
  })

  it('draws nothing without filters or a selection', async () => {
    const screen = await render(<PhoneFilterChips definition={{ ...DEFINITION, filters: [] }} pageId='p1' values={{}}
      crossFilters={[]} onOpen={vi.fn()} onClearCross={vi.fn()} />)
    expect(screen.container.querySelector('[role=toolbar]')).toBeNull()
  })
})
