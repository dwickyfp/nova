import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { cleanup, render } from 'vitest-browser-react'
import type { ChartDefinition, DatasetQueryRequest, DatasetQueryResult } from '../contracts'
import { NativeChart, type ValueSelection } from './native-chart'
import { LegendSlot } from './legend-slot'
import '@/styles/index.css'

// LakeSpace D2 widgets: the KPI card, the bar list, the table's change column and the card legend.

const DATASET = 'aaaaaaaa-0000-4000-8000-0000000000e1'
type Column = DatasetQueryResult['columns'][number]
type Row = DatasetQueryResult['rows'][number]
const dim = (key: string, field_id: string) => ({ key, name: field_id, logical_type: 'string', role: 'dimension', field_id }) as Column
const meas = (key: string, field_id: string) => ({ key, name: field_id, logical_type: 'decimal', role: 'measure', field_id, aggregation: 'sum' }) as Column
const s = (value: string) => ({ type: 'string' as const, value })
const d = (value: string) => ({ type: 'decimal' as const, value })
const chart = (visual: ChartDefinition['visual'], encoding: unknown, style: Record<string, unknown> = {}, title = 'Net revenue') =>
  ({ schema_version: 2, chart_id: 'cccccccc-0000-4000-8000-0000000000e1', title, dataset_id: DATASET, dataset_revision: 1, visual, encoding, style } as ChartDefinition)
const IDR = { kind: 'currency', currency: 'IDR', decimals: 0, locale: 'en-US' }
const PCT = { kind: 'percent', decimals: 1, locale: 'en-US' }

let reply: (request: DatasetQueryRequest) => { columns: Column[]; rows: Row[] }
const sent: DatasetQueryRequest[] = []
function respond(handler: typeof reply) {
  reply = handler
  sent.length = 0
  vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body ?? '{}')) as DatasetQueryRequest
    sent.push(request)
    return new Response(JSON.stringify({ dataset_id: DATASET, revision: 1, truncated: false, ...reply(request) }),
      { status: 200, headers: { 'Content-Type': 'application/json' } })
  }))
}

async function show(definition: ChartDefinition, props: { kpiLabel?: string; onSelectValue?: (selection: ValueSelection) => void; selectedLabel?: string } = {}, slot?: HTMLElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}>
    <LegendSlot.Provider value={slot ?? null}>
      <div style={{ width: 360, height: 240, display: 'flex' }}><NativeChart chart={definition} draft={false} {...props} /></div>
    </LegendSlot.Provider>
  </QueryClientProvider>)
}

afterEach(async () => {
  await cleanup()
  vi.unstubAllGlobals()
})

describe('KPI card', () => {
  const kpi = (extra: Record<string, unknown>, format: unknown = IDR, icon = 'wallet') => chart('kpi', {
    kind: 'single_measure', measure: { field_id: 'net_revenue', aggregation: 'sum', format },
    comparison: { field_id: 'net_revenue_lw', aggregation: 'sum', format }, comparison_label: 'vs last week', ...extra }, { icon })
  const weeks = ['W45', 'W46', 'W47', 'W48']

  it('shows the icon tile, compact value, change with its words and a sparkline from the trend query', async () => {
    respond(request => request.dimensions?.length
      ? { columns: [dim('d0', 'order_week'), meas('m0', 'net_revenue')], rows: weeks.map((week, i) => [s(week), d(String(44e9 + i * 1e9))]) }
      : { columns: [meas('m0', 'net_revenue'), meas('m1', 'net_revenue_lw')], rows: [[d('48200000000'), d('45300000000')]] })
    const screen = await show(kpi({ trend: { field_id: 'order_week' } }), { kpiLabel: 'Net revenue' })
    await expect.poll(() => screen.getByTestId('kpi-value').element().querySelector('[aria-hidden]')?.textContent).toBe('Rp 48.2B')
    await expect.element(screen.getByText('Net revenue', { exact: true })).toBeVisible()
    await expect.element(screen.getByText('+6.4%')).toBeVisible()
    await expect.element(screen.getByText('vs last week')).toBeVisible()
    expect(screen.getByTestId('kpi-change').element().className).toContain('text-success-strong')
    expect(screen.getByTestId('kpi-icon').element()).toBeTruthy()
    await expect.poll(() => screen.container.querySelector('[data-testid="kpi-sparkline"] path')?.getAttribute('d')?.split(/[ML]/).length).toBe(5)
    // The sparkline asks for the same measure by the trend field, oldest first.
    const trend = sent.find(request => request.dimensions?.length)!
    expect(trend.dimensions).toMatchObject([{ field_id: 'order_week' }])
    expect(trend.measures).toEqual([{ field_id: 'net_revenue', aggregation: 'sum' }])
    expect(trend.sort).toEqual([{ column: 'd0', direction: 'asc' }])
  })

  it('states a share in percentage points and colours a rise red where lower is better', async () => {
    respond(() => ({ columns: [meas('m0', 'refund_rate'), meas('m1', 'refund_rate_lw')], rows: [[d('0.041'), d('0.033')]] }))
    const screen = await show(kpi({ polarity: 'lower_is_better' }, PCT, 'rotate-ccw'), { kpiLabel: 'Refund rate' })
    await expect.element(screen.getByTestId('kpi-value')).toHaveTextContent('4.1%')
    await expect.element(screen.getByText('+0.8 pt')).toBeVisible()
    expect(screen.getByTestId('kpi-change').element().className).toContain('text-status-danger')
    // No trend field, no second query and no sparkline.
    expect(sent).toHaveLength(1)
    expect(screen.container.querySelector('[data-testid="kpi-sparkline"]')).toBeNull()
  })
})

describe('Bar list', () => {
  const list = chart('bar_list', { kind: 'category', category: { field_id: 'reason' },
    measure: { field_id: 'share', aggregation: 'sum', format: PCT }, max_categories: 4 }, {}, 'Refund reasons')
  const rows = [['Damaged in delivery', '0.38'], ['Wrong size', '0.24'], ['Late delivery', '0.19'], ['Changed mind', '0.12']]

  it('ranks each category on a track scaled to the largest and filters by a clicked row', async () => {
    respond(() => ({ columns: [dim('d0', 'reason'), meas('m0', 'share')], rows: rows.map(([name, value]) => [s(name), d(value)]) }))
    const picked: ValueSelection[] = []
    const screen = await show(list, { onSelectValue: selection => picked.push(selection) })
    await expect.element(screen.getByText('Damaged in delivery')).toBeVisible()
    await expect.element(screen.getByText('38%')).toBeVisible()
    const bars = [...screen.container.querySelectorAll<HTMLElement>('li [aria-hidden] > span')]
    expect(bars.map(bar => Math.round(parseFloat(bar.style.width)))).toEqual([100, 63, 50, 32])
    // The categories come largest first, from the engine's sort.
    expect(sent[0].sort).toEqual([{ column: 'm0', direction: 'desc' }])
    await userEvent.click(screen.getByRole('button', { name: /Wrong size/ }))
    expect(picked[0]).toMatchObject({ field_id: 'reason', label: 'Wrong size' })
  })

  it('mutes the rows a selection leaves out', async () => {
    respond(() => ({ columns: [dim('d0', 'reason'), meas('m0', 'share')], rows: rows.map(([name, value]) => [s(name), d(value)]) }))
    const screen = await show(list, { onSelectValue: () => undefined, selectedLabel: 'Wrong size' })
    await expect.element(screen.getByRole('button', { name: /Wrong size/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('Late delivery').element().className).toContain('text-disabled')
  })
})

describe('Table change column', () => {
  it('signs a value-coloured change column and colours it green up and red down', async () => {
    respond(() => ({ columns: [dim('d0', 'store'), meas('m0', 'vs_lw')],
      rows: [[s('Tunjungan Plaza'), d('0.092')], [s('Paris Van Java'), d('-0.013')]] }))
    const table = chart('table', { kind: 'table', dimensions: [{ field_id: 'store' }], measures: [{ field_id: 'vs_lw', aggregation: 'sum', format: PCT }] }, {
      conditional_formats: [
        { field_id: 'vs_lw', kind: 'rule', operator: 'gt', value: { type: 'decimal', value: '0' }, tone: 'positive', effect: 'value' },
        { field_id: 'vs_lw', kind: 'rule', operator: 'lt', value: { type: 'decimal', value: '0' }, tone: 'negative', effect: 'value' },
      ] }, 'Top stores')
    const screen = await show(table)
    await expect.element(screen.getByText('+9.2%')).toBeVisible()
    await expect.element(screen.getByText('−1.3%')).toBeVisible()
    const up = screen.getByText('+9.2%').element().closest('td')!
    expect(up.style.color).toContain('--success')
    expect(up.style.backgroundColor).toBe('')
  })
})

describe('Card legend', () => {
  it('moves a series legend into the card title row as square swatches', async () => {
    respond(() => ({ columns: [dim('d0', 'week'), meas('m0', 'net_revenue'), meas('m1', 'refund_rate')],
      rows: [[s('W47'), d('13'), d('0.039')], [s('W48'), d('14'), d('0.041')]] }))
    const slot = document.createElement('div')
    document.body.append(slot)
    const combo = chart('combo', { kind: 'cartesian', dimensions: [{ field_id: 'week' }], measures: [
      { field_id: 'net_revenue', aggregation: 'sum', series: 'bar' },
      { field_id: 'refund_rate', aggregation: 'sum', series: 'line', axis: 'right', format: PCT }] }, { palette: 'categorical' })
    await show(combo, {}, slot)
    await expect.poll(() => slot.querySelectorAll('li').length).toBe(2)
    expect(slot.textContent).toContain('Sum of net revenue')
    slot.remove()
  })
})
