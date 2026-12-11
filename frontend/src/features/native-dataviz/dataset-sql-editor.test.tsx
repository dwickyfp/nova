import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { cleanup, render } from 'vitest-browser-react'
import { ThemeProvider } from '@/context/theme-provider'
import { useAuthStore } from '@/stores/auth-store'
import { DatasetSqlEditor } from './dataset-sql-editor'
import { explorerCatalogsForAccountAdmin } from './explorer-catalogs.fixture'
import '@/styles/index.css'

const fetchMock = vi.fn()
const changed = vi.fn()
const clients: QueryClient[] = []
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json' },
})

async function mount() {
  const client = new QueryClient()
  clients.push(client)
  return render(<ThemeProvider defaultTheme='light' storageKey='dataset-sql-editor-test-theme'>
    <QueryClientProvider client={client}>
      <DatasetSqlEditor source={{ kind: 'sql', database: '', sql: 'SELECT 1' }} onChange={changed} />
    </QueryClientProvider>
  </ThemeProvider>)
}
beforeEach(() => {
  useAuthStore.getState().auth.setAccessToken('sql-editor-test-token')
  useAuthStore.getState().auth.setUser({ username: 'admin', roles: ['ACCOUNTADMIN'], activeRole: 'ACCOUNTADMIN' })
  fetchMock.mockReset()
  changed.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(async () => {
  await cleanup()
  for (const client of clients.splice(0)) client.clear()
  useAuthStore.getState().auth.reset()
  vi.unstubAllGlobals()
})

describe('dataset SQL database picker', () => {
  // UI QA 2026-12-11 D3: an older build looked only in `default_catalog`, which
  // the LakeSpace engine does not have, so ACCOUNTADMIN saw no database.
  it('lists every catalog database the explorer returns for ACCOUNTADMIN', async () => {
    fetchMock.mockResolvedValue(json(explorerCatalogsForAccountAdmin))
    const screen = await mount()
    await expect.element(screen.getByRole('button', { name: 'SQL database' })).toBeEnabled()
    expect(screen.container.textContent).not.toContain('No databases are available')
    await screen.getByRole('button', { name: 'SQL database' }).click()
    for (const name of ['lake.sales', 'recheck_1210.copy', 'recheck_1210.demo']) {
      await expect.element(page.getByRole('button', { name, exact: true })).toBeVisible()
    }
    await page.getByRole('button', { name: 'recheck_1210.demo', exact: true }).click()
    expect(changed).toHaveBeenLastCalledWith({ kind: 'sql', database: 'recheck_1210.demo', sql: 'SELECT 1' })
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/v1/explorer/catalogs'])
  })

  it('says no database is available only when the role sees none', async () => {
    fetchMock.mockResolvedValue(json({ catalogs: [{ ...explorerCatalogsForAccountAdmin.catalogs[0], databases: [] }] }))
    const screen = await mount()
    await expect.element(screen.getByRole('status')).toHaveTextContent('No databases are available with your current role.')
  })
})
