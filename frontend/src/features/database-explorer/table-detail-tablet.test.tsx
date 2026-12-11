import { useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { page, userEvent } from 'vitest/browser'
import { ExplorerLayoutContext } from './layout-context'
import { TableDetail, type TableTab } from './table-detail'
import type { ColumnInfo, ExplorerNode, TableDetailResponse } from './types'
import '@/styles/index.css'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
}))
vi.mock('@/features/assistant/assistant-provider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/assistant/assistant-provider')>()),
  useAssistant: () => ({ askAstro: vi.fn() }),
}))
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-client')>()),
  api: {
    get: vi.fn(async (path: string) => {
      if (path.includes('/usage')) return { days: 30, scope: 'all', tables: [], changes: [], total_queries: 0, readers: 0, top_queries: [], top_roles: [], top_people: [], writes_per_day: [] }
      if (path.includes('/access')) return { scope: 'all', grants: [], rules: [] }
      if (path.includes('/history')) return { available: false, snapshots: [] }
      if (path.includes('/lineage')) return { upstream: [], downstream: [] }
      if (path.includes('/preview')) return { columns: [], rows: [] }
      return {}
    }),
    post: vi.fn(async () => ({})),
  },
}))

const node: ExplorerNode = {
  id: 'table-lake-sales-orders',
  label: 'orders',
  type: 'table',
  path: ['lake', 'sales', 'orders'],
  metadata: [],
  catalog: 'lake',
  database: 'sales',
  native: true,
}

const column = (name: string, ordinal: number, type: string): ColumnInfo => ({
  name,
  ordinal_position: ordinal,
  data_type: type,
  column_type: type,
  is_nullable: 'YES',
  column_key: null,
  column_default: null,
  extra: null,
  column_comment: null,
  numeric_precision: null,
  numeric_scale: null,
  character_maximum_length: null,
})

const detail: TableDetailResponse = {
  name: 'orders',
  database: 'sales',
  catalog: 'lake',
  columns: [column('order_id', 1, 'INT'), column('customer', 2, 'VARCHAR'), column('amount', 3, 'DOUBLE')],
  properties: { primary_key: null, partition_key: null, properties: {}, create_ddl: null },
  // The engine reports no row count or size for a LakeSpace table.
  row_count: null,
  data_size: null,
}

function Harness() {
  const [tab, setTab] = useState<TableTab>('insights')
  return (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ExplorerLayoutContext.Provider value='tablet'>
        <TableDetail node={node} tableDetail={detail} isSourceRelation={false} tab={tab} onTabChange={setTab} />
      </ExplorerLayoutContext.Provider>
    </QueryClientProvider>
  )
}

const visibleStrips = () =>
  Array.from(document.querySelectorAll<HTMLElement>('[role="tablist"]')).filter((strip) => strip.offsetParent !== null)

describe('the table page at tablet width (QA D12)', () => {
  it('shows exactly one tab strip on every tab', async () => {
    await page.viewport(800, 900)
    await render(<Harness />)
    await expect.element(page.getByRole('tab', { name: 'Insights' })).toBeVisible()
    expect(visibleStrips()).toHaveLength(1)
    // D11: no row count or size is reported, and the card says so.
    await expect.element(page.getByText('Row count and size are not reported yet.')).toBeVisible()

    for (const name of [/^Columns/, /^Data preview$/, /^Lineage$/, /^Access$/, /^Load history$/]) {
      await userEvent.click(page.getByRole('tab', { name }))
      await expect.element(page.getByRole('tab', { name, selected: true })).toBeVisible()
      expect(visibleStrips()).toHaveLength(1)
      expect(document.querySelectorAll('[data-slot="object-header"]')).toHaveLength(0)
    }
  })
})
