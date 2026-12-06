import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { cleanup, render } from 'vitest-browser-react'
import { useAuthStore } from '@/stores/auth-store'
import type { ChartDefinition, DatasetField } from '../contracts'
import { DrillDetail } from './drill-detail'
import '@/styles/index.css'

// M14: on a phone, drill to detail is a bottom sheet with tappable crumbs, the
// level's chart, the rows that fit 390 px, and Export CSV / Ask Astro.

const DATASET = 'aaaaaaaa-0000-4000-8000-0000000000d1'
const field = (field_id: string, logical_type = 'string', semantic_role = 'dimension') =>
  ({ field_id, name: field_id, source_column: field_id, logical_type, physical_type: 'VARCHAR(32)', semantic_role, nullable: true }) as unknown as DatasetField
const FIELDS = [field('city'), field('store_name'), field('order_id'), field('net_revenue', 'decimal', 'measure')]
const CHART = { schema_version: 2, chart_id: 'cccccccc-0000-4000-8000-0000000000d1', title: 'Revenue by city', dataset_id: DATASET, dataset_revision: 1,
  visual: 'bar', encoding: { kind: 'cartesian', dimensions: [{ field_id: 'city' }], measures: [{ field_id: 'net_revenue', aggregation: 'sum' }] } } as unknown as ChartDefinition

beforeEach(async () => {
  await page.viewport(390, 844)
  useAuthStore.getState().auth.setAccessToken('drill-token')
  useAuthStore.getState().auth.setUser({ username: 'alice', roles: ['ANALYST'], activeRole: 'ANALYST' })
  vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body ?? '{}')) as { dimensions?: { field_id: string }[]; measures?: unknown[] }
    const dims = request.dimensions ?? []
    return new Response(JSON.stringify({ dataset_id: DATASET, revision: 1, truncated: false,
      columns: [...dims.map((d, i) => ({ key: `d${i}`, name: d.field_id, logical_type: 'string', role: 'dimension', field_id: d.field_id })),
        { key: 'm0', name: 'net_revenue', logical_type: 'decimal', role: 'measure', field_id: 'net_revenue', aggregation: 'sum' }],
      rows: [['Surabaya', 'Tunjungan Plaza', 'SBY-881204', '412000'], ['Surabaya', 'Tunjungan Plaza', 'SBY-881197', '96000']]
        .map(values => [...dims.map((_, i) => ({ type: 'string', value: values[i] ?? 'x' })), { type: 'decimal', value: values[3] }]) }),
    { status: 200, headers: { 'Content-Type': 'application/json' } })
  }))
})
afterEach(async () => { await cleanup(); vi.unstubAllGlobals(); await page.viewport(1280, 800) })

async function mount(onAsk = vi.fn(), onClose = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const screen = await render(<QueryClientProvider client={client}>
    <DrillDetail chart={CHART} fields={FIELDS} draft={false} sourceTitle='Revenue by city' filterSummary='Last 30 days'
      dashboardId='dddddddd-0000-4000-8000-0000000000d1' canExport onAsk={onAsk} onClose={onClose}
      initial={[{ field_id: 'city', value: { type: 'string', value: 'Surabaya' }, label: 'Surabaya' }, { field_id: 'store_name' }]} />
  </QueryClientProvider>)
  return { screen, onAsk, onClose }
}

describe('Drill to detail on a phone (M14)', () => {
  it('is a bottom sheet with crumbs, rows that fit, and the two actions', async () => {
    const { screen, onAsk, onClose } = await mount()
    await expect.element(screen.getByRole('heading', { name: 'Surabaya' })).toBeVisible()
    const crumbs = screen.getByRole('navigation', { name: 'Drill path' })
    await expect.element(crumbs.getByRole('button', { name: 'Surabaya' })).toBeEnabled()
    await expect.element(crumbs.getByRole('button', { name: 'Store Name' })).toHaveAttribute('aria-current', 'location')
    const crumb = crumbs.getByRole('button', { name: 'Surabaya' }).element().getBoundingClientRect()
    expect(crumb.height).toBeGreaterThanOrEqual(44)
    await expect.element(screen.getByRole('region', { name: 'Rows' }).getByText('SBY-881204')).toBeVisible()
    // Three columns fit 390 px; nothing scrolls sideways.
    const table = screen.getByRole('region', { name: 'Rows' }).getByRole('table').element()
    expect(table.querySelectorAll('thead th')).toHaveLength(3)
    expect(table.getBoundingClientRect().right).toBeLessThanOrEqual(390)
    await expect.element(screen.getByRole('button', { name: 'Export CSV' })).toBeVisible()
    await screen.getByRole('button', { name: 'Ask Astro' }).click()
    expect(onAsk).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalled()
  })

  it('goes back up the path from a crumb', async () => {
    const { screen } = await mount()
    await screen.getByRole('navigation', { name: 'Drill path' }).getByRole('button', { name: 'Surabaya' }).click()
    await expect.element(screen.getByRole('navigation', { name: 'Drill path' }).getByRole('button', { name: 'Surabaya' })).toHaveAttribute('aria-current', 'location')
  })
})
