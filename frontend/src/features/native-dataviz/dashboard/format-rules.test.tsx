import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page as browser, userEvent } from 'vitest/browser'
import { cleanup, render } from 'vitest-browser-react'
import type { ChartDefinition, ConditionalFormat } from '../contracts'
import { FormatRules } from './format-rules'
import '@/styles/index.css'

// D14 Conditional formatting: rules on a KPI card's value, run top to bottom, the first match wins.

const DATASET = 'aaaaaaaa-0000-4000-8000-0000000000d4'
const PCT = { kind: 'percent', decimals: 1, locale: 'en-US' }
const rule = (operator: ConditionalFormat['operator'], value: string, extra: Partial<ConditionalFormat> = {}): ConditionalFormat =>
  ({ field_id: 'refund_rate', kind: 'rule', operator, value: { type: 'decimal', value }, ...extra }) as ConditionalFormat
const kpi = (formats: ConditionalFormat[]) => ({
  schema_version: 2, chart_id: 'cccccccc-0000-4000-8000-0000000000d4', title: 'Refund rate', dataset_id: DATASET, dataset_revision: 1, visual: 'kpi',
  encoding: { kind: 'single_measure', measure: { field_id: 'refund_rate', aggregation: 'avg', format: PCT } },
  style: { conditional_formats: formats },
}) as unknown as ChartDefinition
const RULES = [
  rule('gt', '0.04', { tone: 'negative', effect: 'border_and_value' }),
  rule('between', '0.03', { maximum: { type: 'decimal', value: '0.04' }, tone: 'warning', effect: 'value' }),
]

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    const body = url.includes(`/viz/datasets/${DATASET}?`)
      ? { resource_id: DATASET, revision: 1, metadata_revision: 1, grants_revision: 1, publication_id: null, definition: {
        dataset_id: DATASET, title: 'returns', source: { kind: 'table', catalog: 'default_catalog', database: 'sales', object_name: 'returns', physical_id: '1' },
        fields: [{ field_id: 'refund_rate', name: 'refund_rate', source_column: 'refund_rate', logical_type: 'decimal', physical_type: 'DECIMAL(9,4)', semantic_role: 'measure', nullable: true }],
        schema_fingerprint: 'a'.repeat(64) } }
      : { dataset_id: DATASET, revision: 1, truncated: false,
        columns: [{ key: 'm0', name: 'refund_rate', logical_type: 'decimal', role: 'measure', field_id: 'refund_rate', aggregation: 'avg' }],
        rows: [[{ type: 'decimal', value: '0.041' }]] }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }))
})
afterEach(async () => { await cleanup(); vi.unstubAllGlobals() })

async function mount(formats: ConditionalFormat[]) {
  const saved: ChartDefinition[] = []
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const screen = await render(<QueryClientProvider client={client}>
    <div style={{ width: 288 }}><FormatRules chart={kpi(formats)} onChange={chart => saved.push(chart)} /></div>
  </QueryClientProvider>)
  return { screen, saved }
}
const formatsOf = (chart: ChartDefinition) => chart.style?.conditional_formats ?? []

describe('KPI conditional formatting', () => {
  it('shows each rule as the frame does and marks the one the current value matches', async () => {
    const { screen } = await mount(RULES)
    await expect.element(screen.getByLabelText('Based on')).toHaveTextContent('refund_rate')
    await expect.element(screen.getByText('Rules run top to bottom. The first match wins.')).toBeVisible()
    const first = screen.getByRole('listitem', { name: 'Rule 1' })
    await expect.element(first).toHaveTextContent('> 4.0 %Border and value red')
    // 4.1% passes rule 1, so it matches and has no menu; rule 2 keeps its menu.
    await expect.element(first.getByText('Matches')).toBeVisible()
    await expect.element(screen.getByRole('listitem', { name: 'Rule 2' })).toHaveTextContent('3.0 % to 4.0 %Value amber')
    await expect.element(screen.getByRole('button', { name: 'Rule 2 actions' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Rule 1 actions' }).query()).toBeNull()
    await expect.element(screen.getByText('Otherwise')).toBeVisible()
    await expect.element(screen.getByText('Default style')).toBeVisible()
  })

  it('saves the new rule order once', async () => {
    const { screen, saved } = await mount(RULES)
    await screen.getByRole('button', { name: 'Rule 2 actions' }).click()
    await browser.getByRole('menuitem', { name: 'Move up' }).click()
    await expect.poll(() => saved.length).toBe(1)
    expect(formatsOf(saved[0]).map(item => item.operator)).toEqual(['between', 'gt'])
  })

  it('saves the limit on Enter and rejects an invalid number', async () => {
    const { screen, saved } = await mount(RULES)
    await screen.getByRole('listitem', { name: 'Rule 1' }).getByRole('button', { expanded: false }).click()
    await screen.getByLabelText('Limit').fill('0.05')
    expect(saved).toHaveLength(0)
    await userEvent.keyboard('{Enter}')
    await expect.poll(() => saved.length).toBe(1)
    expect(formatsOf(saved[0])[0]).toMatchObject({ operator: 'gt', value: { value: '0.05' }, tone: 'negative' })
    // A limit that is not a number is not saved.
    await screen.getByLabelText('Limit').fill('high')
    await userEvent.keyboard('{Enter}')
    expect(saved).toHaveLength(1)
  })

  it('changes the effect and saves the chart once', async () => {
    const { screen, saved } = await mount(RULES)
    await screen.getByRole('listitem', { name: 'Rule 1' }).getByRole('button', { expanded: false }).click()
    await screen.getByLabelText('Effect').click()
    await browser.getByRole('option', { name: 'Card fill' }).click()
    await expect.poll(() => saved.length).toBe(1)
    expect(formatsOf(saved[0])[0]).toMatchObject({ effect: 'fill' })
  })

  it('adds a default rule and removes an existing one', async () => {
    const { screen, saved } = await mount(RULES)
    await screen.getByRole('button', { name: 'Add rule' }).click()
    await expect.poll(() => saved.length).toBe(1)
    expect(formatsOf(saved[0])).toHaveLength(3)
    expect(formatsOf(saved[0])[2]).toMatchObject({ field_id: 'refund_rate', kind: 'rule', operator: 'gt', tone: 'negative', effect: 'border_and_value' })
    await screen.getByRole('button', { name: 'Rule 2 actions' }).click()
    await browser.getByRole('menuitem', { name: 'Remove' }).click()
    await expect.poll(() => saved.length).toBe(2)
    expect(formatsOf(saved[1])).toHaveLength(1)
  })
})
