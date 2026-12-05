import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { cleanup, render } from 'vitest-browser-react'
import { useAuthStore } from '@/stores/auth-store'
import type { ChartDefinition, DashboardDefinition, Page } from '../contracts'
import { mobileOrder } from './frame'
import { PhoneLayoutEditor } from './phone-layout-editor'
import '@/styles/index.css'

// M16: Edit › Phone lists the page's items with a tick for what a phone shows;
// + adds, the tick takes off, and Alt+arrow keys move an item in the phone order.

const box = (y: number, w = 280) => ({ x: 0, y, w, h: 90, rotation: 0 })
const flags = { name: '', locked: false, hidden: false, decorative: false, style: {} }
const visual = (n: number, y: number, title: string) => ({ ...flags, kind: 'visual', element_id: `ffffffff-0000-4000-8000-00000000000${n}`, title,
  geometry: box(y), chart_ref: { chart_id: `cccccccc-0000-4000-8000-00000000000${n}`, revision: 1 }, overrides: {}, filters: null })
const ARROW = { ...flags, kind: 'shape', element_id: 'ffffffff-0000-4000-8000-0000000000a1', shape: 'arrow-right', geometry: box(95, 40), text: { runs: [{ kind: 'text', text: '+6.4% vs LW' }] } }
const CALLOUT = { ...flags, kind: 'shape', element_id: 'ffffffff-0000-4000-8000-0000000000a2', shape: 'rounded-rect', geometry: box(400, 120), text: { runs: [{ kind: 'text', text: 'Promo week' }] } }
const PAGE = { page_id: 'eeeeeeee-0000-4000-8000-000000000001', title: 'Overview', tab_order: [], legacy_spacers: [],
  elements: [visual(1, 0, 'Net revenue'), ARROW, visual(2, 200, 'Orders'), visual(3, 300, 'Revenue by city'), CALLOUT],
  mobile: { order: [], hidden: [visual(3, 0, '').element_id, CALLOUT.element_id] } } as unknown as Page
const DEFINITION = { schema_version: 3, dashboard_id: 'dddddddd-0000-4000-8000-000000000016', title: 'Retail', description: '', datasets: [], filters: [],
  actions: [], pages: [PAGE] } as unknown as DashboardDefinition
const kpi = { visual: 'kpi', title: 'x' } as unknown as ChartDefinition

beforeEach(() => {
  useAuthStore.getState().auth.setAccessToken('phone-layout-token')
  useAuthStore.getState().auth.setUser({ username: 'alice', roles: ['ANALYST'], activeRole: 'ANALYST' })
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })))
})
afterEach(async () => { await cleanup(); vi.unstubAllGlobals() })

async function mount() {
  const apply = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const screen = await render(<QueryClientProvider client={client}><div style={{ width: 760, height: 900, display: 'flex' }}>
    <PhoneLayoutEditor definition={DEFINITION} page={PAGE} chartOf={element => element.chart_ref.chart_id.endsWith('1') ? kpi : undefined}
      contextFor={() => undefined} saving={false} apply={apply} />
  </div></QueryClientProvider>)
  return { screen, apply }
}

describe('Phone layout editor (M16)', () => {
  it('lists the page with what a phone shows, and names shapes by what they do there', async () => {
    const { screen } = await mount()
    const visuals = screen.getByRole('list', { name: 'Visuals' })
    await expect.element(visuals.getByText('KPI · Net revenue')).toBeVisible()
    await expect.element(visuals.getByRole('button', { name: /^Take KPI · Net revenue off the phone, 1 of 3/ })).toBeVisible()
    await expect.element(visuals.getByRole('button', { name: 'Add Revenue by city to the phone' })).toBeVisible()
    const shapes = screen.getByRole('list', { name: 'Shapes' })
    await expect.element(shapes.getByText('Turned to point down')).toBeVisible()
    await expect.element(shapes.getByText('Hidden on phone')).toBeVisible()
    await expect.element(screen.getByText('Phone · one column')).toBeVisible()
  })

  it('adds, takes off and moves items through one phone-layout change each', async () => {
    const { screen, apply } = await mount()
    await screen.getByRole('button', { name: 'Add Callout · Promo week to the phone' }).click()
    const [[added]] = apply.mock.calls
    expect(added[0]).toMatchObject({ op: 'page.mobile.set', page_id: PAGE.page_id })
    expect(added[0].mobile.order[added[0].mobile.order.length - 1]).toBe(CALLOUT.element_id)
    expect(added[0].mobile.hidden).not.toContain(CALLOUT.element_id)
    // The listed shape now shows on the phone too.
    expect(mobileOrder({ ...PAGE, mobile: added[0].mobile }).map(item => item.element_id)).toContain(CALLOUT.element_id)

    await screen.getByRole('button', { name: /^Take Orders off the phone/ }).click()
    expect(apply.mock.calls[1][0][0].mobile.hidden).toContain(visual(2, 0, '').element_id)

    ;(screen.getByRole('button', { name: /^Take KPI · Net revenue off the phone/ }).element() as HTMLElement).focus()
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}')
    expect(apply.mock.calls[2][0][0].mobile.order.slice(0, 2)).toEqual([ARROW.element_id, visual(1, 0, '').element_id])
    await expect.element(screen.getByRole('status')).toHaveTextContent('KPI · Net revenue, 2 of 3 on the phone')
  })
})
