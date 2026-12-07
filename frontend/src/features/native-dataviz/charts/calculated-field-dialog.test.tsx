import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { cleanup, render } from 'vitest-browser-react'
import { useAuthStore } from '@/stores/auth-store'
import { CalculatedFieldDialog } from './calculated-field-dialog'
import '@/styles/index.css'

// D5 / D5b: the formula editor reads the dataset, checks and drafts through the governed services.
const DATASET = 'aaaaaaaa-0000-4000-8000-0000000000d5'
const DASHBOARD = 'dddddddd-0000-4000-8000-0000000000d5'
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
const field = (field_id: string, logical_type: string, semantic_role: string, currency?: string) => ({ field_id, name: field_id, source_column: field_id,
  logical_type, physical_type: logical_type === 'string' ? 'VARCHAR(32)' : 'DECIMAL(18,2)', semantic_role, nullable: true, ...(currency ? { currency } : {}) })
const queries: Record<string, unknown>[] = []
const checks: Record<string, unknown>[] = []
const drafts: Record<string, unknown>[] = []
const fetchMock = vi.fn()
const measureColumn = { key: 'm0', name: 'avg_basket', logical_type: 'decimal', role: 'measure' }
const decimal = (value: string) => [[{ type: 'decimal', value }]]

async function route(url: string, options: RequestInit = {}) {
  if (url.includes(`/viz/datasets/${DATASET}?`)) return json({ resource_id: DATASET, revision: 1, metadata_revision: 1, grants_revision: 1, publication_id: null, definition: {
    dataset_id: DATASET, title: 'sales_analytics', source: { kind: 'table', catalog: 'default_catalog', database: 'sales', object_name: 'orders', physical_id: '1' },
    fields: [field('city', 'string', 'dimension'), field('member_tier', 'string', 'dimension'), field('order_date', 'date', 'dimension'), field('net_revenue', 'decimal', 'measure', 'IDR')], schema_fingerprint: 'a'.repeat(64) } })
  if (url.endsWith(`/viz/datasets/${DATASET}/query`)) {
    queries.push(JSON.parse(String(options.body)))
    return json({ dataset_id: DATASET, revision: 1, truncated: false, columns: [{ key: 'd0', name: 'city', logical_type: 'string', role: 'dimension', field_id: 'city' }],
      rows: ['Bandung', 'Jakarta', 'Surabaya'].map(value => [{ type: 'string', value }]) })
  }
  if (url.endsWith('/viz/calculations/functions')) return json([['COUNTD', 'aggregate'], ['COUNT', 'aggregate'], ['COALESCE', 'row'], ['SUM', 'aggregate'], ['CONTAINS', 'row']]
    .map(([name, kind]) => ({ name, kind, category: 'General', syntax: `${name}(x)`, description: `${name} help.`, returns: 'Number' })))
  if (url.endsWith(`/viz/datasets/${DATASET}/calculations/check`)) {
    const body = JSON.parse(String(options.body))
    checks.push(body)
    return json(body.formula.includes('COUNTD(')
      ? { valid: true, returns: 'Number', level: 'aggregate', references: ['net_revenue'], total: { dataset_id: DATASET, revision: 1, truncated: false, columns: [measureColumn], rows: decimal('191280') } }
      : { valid: false, references: [], problem: { message: 'COUNTD needs an expression', start: 0, end: 0 } })
  }
  if (url.endsWith(`/viz/datasets/${DATASET}/calculations/draft`)) {
    const body = JSON.parse(String(options.body))
    drafts.push(body)
    // The server echoes the window it previewed over.
    return json({ formula: 'SUM([net_revenue]) / COUNTD([member_tier])', notes: ['Members only.'], scope: 'all members',
      check: { valid: true, returns: 'Number', level: 'aggregate', references: ['net_revenue', 'member_tier'], ...(body.preview_window ? { window: body.preview_window } : {}),
        total: { dataset_id: DATASET, revision: 1, truncated: false, columns: [measureColumn], rows: decimal('191280') } } })
  }
  throw new Error(`Unexpected request ${url}`)
}

function mount(onSave = vi.fn()) {
  const client = new QueryClient()
  render(<QueryClientProvider client={client}>
    <CalculatedFieldDialog open onOpenChange={() => undefined} context={{ dashboard_id: DASHBOARD, revision: 3 } as never}
      dataset={{ id: DATASET, revision: 1, title: 'sales_analytics' }} existing={[]} editing={null} saving={false} onSave={onSave} />
  </QueryClientProvider>)
  return onSave
}

beforeEach(() => {
  queries.length = 0
  checks.length = 0
  useAuthStore.getState().auth.setAccessToken('calc-test-token')
  useAuthStore.getState().auth.setUser({ username: 'alice', roles: ['ANALYST'], activeRole: 'ANALYST' })
  fetchMock.mockReset().mockImplementation(route)
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(async () => {
  await cleanup()
  useAuthStore.getState().auth.reset()
  vi.unstubAllGlobals()
})

describe('calculated field dialog', () => {
  it('previews the values it will be shown by, ranks close functions, and does not save an incomplete formula', async () => {
    const onSave = mount()
    const dialog = page.getByRole('dialog', { name: 'New calculated field' })
    // Three values of the first text dimension, read with no measure through the governed query.
    await expect.element(dialog.getByText('Jakarta')).toBeVisible()
    expect(queries[0]).toMatchObject({ revision: 1, dimensions: [{ field_id: 'city' }], limit: 3 })
    expect(queries[0].measures ?? []).toEqual([])
    await dialog.getByRole('textbox', { name: 'Name' }).fill('avg_basket_members')
    await dialog.getByRole('textbox', { name: 'Formula' }).click()
    await userEvent.keyboard('SUM([net_revenue]) / COUNTD')
    // The exact name first, then those sharing its first letters; unrelated ones are left out.
    await expect.poll(() => [...document.querySelectorAll('[role="dialog"] [role="option"]')].map(item => item.textContent?.match(/^([A-Z_]+?)\1\(/)?.[1]))
      .toEqual(['COUNTD', 'COUNT', 'COALESCE', 'CONTAINS'])
    await userEvent.keyboard('{Escape}')
    await expect.element(dialog.getByText(/Incomplete · COUNTD needs an expression/)).toBeVisible()
    // D5 draws Add field ready; while the formula is incomplete it focuses the formula instead of saving.
    const add = dialog.getByRole('button', { name: 'Add field' })
    await expect.element(add).toBeEnabled()
    await add.click()
    expect(onSave).not.toHaveBeenCalled()
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Formula')
  })

  it('captions Astro\'s valid formula with its total for the scope it names', async () => {
    mount()
    const dialog = page.getByRole('dialog', { name: 'New calculated field' })
    await dialog.getByRole('combobox', { name: 'Format' }).click()
    await page.getByRole('option', { name: 'Currency · Rp' }).click()
    await dialog.getByRole('radio', { name: 'Describe it' }).click()
    await dialog.getByRole('textbox', { name: 'Describe the field' }).fill('Average basket size for members only, in rupiah')
    await dialog.getByRole('button', { name: 'Write formula' }).click()
    await expect.element(dialog.getByText('Valid · returns Number')).toBeVisible()
    // D5b: the caption names the scope and the window the preview covers, as the frame writes it.
    await expect.element(dialog.getByText('Rp 191,280 for all members, last 30 days', { exact: true })).toBeVisible()
    expect(drafts[drafts.length - 1]).toMatchObject({ preview_by: 'city', preview_window: { field_id: 'order_date', relative: { unit: 'day', count: 30 } } })
  })
})
