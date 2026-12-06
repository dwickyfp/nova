import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { RoutineLoadDetail } from './routine-load-detail'
import type { ExplorerNode } from './types'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-client')>()),
  api: {
    get: vi.fn(async (url: string) => url.includes('/load-progress') ? progress : ({
      name: 'orders_from_kafka',
      database: 'sales_db',
      table_name: 'orders_cdc',
      connection_name: 'kafka_orders',
      topic: 'orders.v2',
      data_format: 'JSON',
      owner_role: 'DATA_ENG',
      state: 'RUNNING',
      engine_state: 'RUNNING',
      pause_reason: null,
      loaded_rows: 61_200_000,
      error_rows: 14,
      received_bytes: 1024,
      rows_per_second: 1840,
      partitions: [
        { partition: '0', lag: 120 },
        { partition: '1', lag: 1240 },
      ],
      error_urls: [],
      reason_of_state_changed: null,
      create_ddl: null,
      created_at: null,
    })),
    post: vi.fn(),
  },
}))

const progress = {
  database: 'sales_db',
  table: 'orders_cdc',
  pipes: ['orders_cdc_pipe'],
  hours: 24,
  bucket_seconds: 7200,
  rows_per_second: [1200, 1350, 1500, 1620, 1580, 1700, 1820, 1760, 1900, 1840, 1880, 1840],
  rows_today: 61_200_000,
  waiting_files: 3,
  waiting_since: new Date(2026, 11, 5, 9, 40).toISOString(),
  larger_than_usual: true,
}

const node: ExplorerNode = {
  id: 'rl',
  label: 'orders_from_kafka',
  type: 'routine_load',
  path: ['default_catalog', 'sales_db', 'orders_from_kafka'],
  metadata: [],
  database: 'sales_db',
  catalog: 'default_catalog',
}

describe('RoutineLoadDetail', () => {
  it('marks the load Behind and names the partition that lags', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const { container } = await render(
      <QueryClientProvider client={client}>
        <RoutineLoadDetail node={node} />
      </QueryClientProvider>,
    )
    await expect
      .poll(() => (container as HTMLElement).textContent)
      .toContain('Partition 1 is behind since 09:40. Messages there are larger than usual.')
    expect((container as HTMLElement).querySelector('figure[role="img"] path')).not.toBeNull()
    const text = (container as HTMLElement).textContent ?? ''
    expect(text).toContain('Behind')
    expect(text).toContain('1,840')
    expect(text).toContain('Rows today61.2M')
    expect(text).toContain('Into sales_db.orders_cdc')
    expect(text).toContain('kafka_orders · topic orders.v2')
  })
})
