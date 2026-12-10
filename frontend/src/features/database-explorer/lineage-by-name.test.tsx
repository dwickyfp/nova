import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import type { ReactNode } from 'react'
import type { LineageResponse, SecurableDetail } from './catalog-metadata-api'

const api = vi.hoisted(() => ({
  resolveSecurable: vi.fn(),
  getLineage: vi.fn(),
}))

vi.mock('./catalog-metadata-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./catalog-metadata-api')>()),
  ...api,
}))

const { LineageTab } = await import('./table-insights')

function wrap(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

const securable = {
  id: 'r'.repeat(64),
  securable_type: 'table',
  full_name: 'recheck.demo.orders',
  catalog_name: 'recheck',
  database_name: 'demo',
  object_name: 'orders',
  column_name: null,
  data_type: null,
  status: 'live',
  dropped_at: null,
  comment: null,
  engine_comment: null,
  owner_name: null,
  owner_type: null,
  classification: null,
  tags: [],
  first_seen_at: null,
  parent_id: null,
  can_edit: false,
  can_set_owner: false,
  columns: [],
  used_by: [],
} as unknown as SecurableDetail

const lineage: LineageResponse = {
  id: 'engine-orders',
  full_name: 'recheck.demo.orders',
  upstream: [],
  downstream: [
    {
      id: 'engine-orders-by-region',
      full_name: 'recheck.demo.orders_by_region',
      node_kind: 'engine',
      status: 'live',
      statement_kind: 'create_table_as_select',
      last_seen_at: '2026-12-10T13:59:14Z',
      mapping: null,
      catalog_identity: null,
      iceberg_uuid: null,
    },
  ],
} as unknown as LineageResponse

describe('Lineage tab', () => {
  beforeEach(() => {
    api.resolveSecurable.mockReset().mockResolvedValue(securable)
    api.getLineage.mockReset().mockResolvedValue(lineage)
  })

  it('asks for lineage by the relation name, so an engine table the catalog has not recorded still answers', async () => {
    const screen = await render(wrap(<LineageTab catalog='recheck' detail={{ database: 'demo', name: 'orders' }} />))

    await expect.poll(() => api.getLineage.mock.calls.length).toBeGreaterThan(0)
    expect(api.getLineage).toHaveBeenCalledWith('r'.repeat(64), 'recheck', 'demo', 'orders')
    await expect.element(screen.getByText(/orders_by_region/).first()).toBeVisible()
    expect(screen.container.textContent).not.toContain('has no record of this table')
  })
})
