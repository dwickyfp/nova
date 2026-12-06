import { afterEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { api } from '@/lib/api-client'
import { MonitoringDataLoads } from './index'
import '@/styles/index.css'

vi.mock('@/lib/api-client', () => ({ api: { get: vi.fn() } }))

const partialLoad = {
  label: '7f0c2c4e-0000-4000-8000-000000000001',
  db_name: 'sales',
  table_name: 'orders',
  load_type: 'PIPE',
  state: 'PARTIALLY_LOADED',
  progress: 1,
  create_time: '2026-12-06T08:00:00Z',
  load_start_time: '2026-12-06T08:00:00Z',
  load_commit_time: '2026-12-06T08:00:02Z',
  load_finish_time: '2026-12-06T08:00:02Z',
  error_msg: null,
  sink_rows: 98,
  scan_rows: 100,
  rows_rejected: 2,
  first_rejected: {
    file: 'daily/orders-01.csv',
    row: 17,
    column: 'amount',
    reason: 'does not cast to DECIMAL(10,2)',
  },
  load_log: [
    {
      file: 'daily/orders-01.csv',
      status: 'PARTIALLY_LOADED',
      rows_loaded: 48,
      rows_rejected: 2,
      note: null,
    },
    {
      file: 'daily/orders-02.csv',
      status: 'LOADED',
      rows_loaded: 50,
      rows_rejected: 0,
      note: null,
    },
  ],
  pipe_name: 'orders_pipe',
  stage_name: 'raw.landing',
  user_name: 'alice',
  role_name: 'ANALYST',
}

afterEach(() => vi.resetAllMocks())

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  return render(
    <QueryClientProvider client={client}>
      <MonitoringDataLoads />
    </QueryClientProvider>
  )
}

it('shows rejected rows, where the first one is, and each file a load read', async () => {
  vi.mocked(api.get).mockResolvedValue({ items: [partialLoad], total: 1 })
  const view = await mount()

  await expect
    .element(view.getByRole('cell', { name: 'Partially loaded' }))
    .toBeVisible()
  await expect
    .element(view.getByRole('cell', { name: '2', exact: true }))
    .toBeVisible()

  await view
    .getByRole('button', { name: `Details for load ${partialLoad.label}` })
    .click()
  await expect.element(view.getByText('First Rejected Row')).toBeVisible()
  await expect.element(view.getByText('amount', { exact: true })).toBeVisible()
  await expect
    .element(view.getByText('does not cast to DECIMAL(10,2)'))
    .toBeVisible()
  await expect.element(view.getByText('Load Log')).toBeVisible()
  await expect
    .element(view.getByText('daily/orders-02.csv', { exact: true }))
    .toBeVisible()
  await expect.element(view.getByText('orders_pipe')).toBeVisible()
})

it('offers the states of the loads shown in the State filter', async () => {
  vi.mocked(api.get).mockResolvedValue({ items: [partialLoad], total: 1 })
  const view = await mount()
  await expect
    .element(view.getByRole('cell', { name: 'Partially loaded' }))
    .toBeVisible()
  await view.getByRole('button', { name: 'State' }).click()
  await expect
    .element(view.getByText('PARTIALLY_LOADED', { exact: true }))
    .toBeVisible()
  expect(document.body.textContent).not.toContain('CANCELLED')
})
