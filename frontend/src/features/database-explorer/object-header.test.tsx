import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Table } from 'lucide-react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { page } from 'vitest/browser'
import { api, ApiError } from '@/lib/api-client'
import '@/styles/index.css'
import { ObjectHeader } from './object-header'
import { ownerQueryOf } from './object-owner'
import type { ExplorerNode } from './types'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  Link: ({ children, to, params, className }: { children: React.ReactNode; to: string; params?: Record<string, string>; className?: string }) => (
    <a href={to.replace('$name', params?.name ?? '')} className={className}>
      {children}
    </a>
  ),
}))
const get = vi.spyOn(api, 'get')

const table: ExplorerNode = {
  id: 'table-lake-sales-orders',
  label: 'orders',
  type: 'table',
  path: ['lake', 'sales', 'orders'],
  metadata: [],
  catalog: 'lake',
  database: 'sales',
}

async function renderHeader(node: ExplorerNode) {
  const client = new QueryClient()
  await render(
    <QueryClientProvider client={client}>
      <ObjectHeader
        node={node}
        icon={Table}
        parents={['lake', 'sales']}
        name={node.label}
        facts={[{ icon: Table, label: 'Table' }, { label: '3 columns' }]}
      />
    </QueryClientProvider>,
  )
  return client
}

const facts = () => page.getByRole('list', { name: 'Facts' })

describe('ObjectHeader owner fact', () => {
  beforeEach(() => {
    get.mockReset()
  })

  it('names the owning role after the kind and links it to the role', async () => {
    get.mockResolvedValue({ owner: 'sales_eng', owner_type: 'role' })
    await renderHeader(table)

    const link = page.getByRole('link', { name: 'sales_eng' })
    await expect.element(link).toBeVisible()
    expect(link.element().getAttribute('href')).toBe('/roles/sales_eng')
    await expect.element(facts()).toHaveTextContent(/^Table\s*Owner\s*sales_eng\s*3 columns$/)
    expect(get).toHaveBeenCalledWith('/explorer/owner?kind=table&catalog=lake&database=sales&name=orders')
  })

  it('marks the role as a link at rest with the Lake link colour, unlike the plain facts', async () => {
    get.mockResolvedValue({ owner: 'sales_eng', owner_type: 'role' })
    await renderHeader(table)

    const link = page.getByRole('link', { name: 'sales_eng' })
    await expect.element(link).toBeVisible()
    const label = page.getByText('Owner', { exact: true }).element()
    const lake = getComputedStyle(document.documentElement).getPropertyValue('--accent-lake').trim()
    const probe = document.createElement('span')
    probe.style.color = lake
    document.body.append(probe)
    const expected = getComputedStyle(probe).color
    probe.remove()
    expect(lake).not.toBe('')
    expect(getComputedStyle(link.element()).color).toBe(expected)
    expect(getComputedStyle(link.element()).color).not.toBe(getComputedStyle(label).color)
  })

  it('shows a Semantic View owner that is a user as text, not a role link', async () => {
    get.mockResolvedValue({ owner: 'bob', owner_type: 'user' })
    await renderHeader({ ...table, type: 'semantic_view', label: 'revenue' })

    await expect.element(facts()).toHaveTextContent(/Owner\s*bob/)
    expect(page.getByRole('link').elements()).toHaveLength(0)
  })

  it('shows a dash when the owner is unknown', async () => {
    get.mockResolvedValue({ owner: null, owner_type: null })
    await renderHeader(table)

    await expect.element(page.getByLabelText('No owner recorded')).toHaveTextContent('—')
    expect(page.getByRole('link').elements()).toHaveLength(0)
  })

  it('shows a dash, never an error, when the owner cannot be read', async () => {
    get.mockRejectedValue(new ApiError(503, 'Service unavailable'))
    const client = await renderHeader(table)

    await expect.poll(() => client.getQueryCache().findAll({ queryKey: ['explorer', 'owner'] })[0]?.state.status).toBe('error')
    await expect.element(page.getByLabelText('No owner recorded')).toBeVisible()
    expect(document.body.textContent).not.toContain('Service unavailable')
  })

  it('names no owner on a group of objects', async () => {
    await renderHeader({ ...table, id: 'db-lake-sales-tables', type: 'group', kind: 'table', label: 'Tables' })

    await expect.element(facts()).toHaveTextContent(/^Table\s*3 columns$/)
    expect(get).not.toHaveBeenCalled()
  })
})

describe('ownerQueryOf', () => {
  it('reads a catalog, a schema and each object kind in its schema', () => {
    expect(ownerQueryOf({ ...table, id: 'catalog-lake', type: 'catalog', label: 'lake', catalog: undefined, database: undefined })).toEqual({
      kind: 'catalog', catalog: 'lake', name: 'lake',
    })
    expect(ownerQueryOf({ ...table, id: 'db-lake-sales', type: 'database', label: 'sales' })).toEqual({
      kind: 'database', catalog: 'lake', name: 'sales',
    })
    for (const type of ['table', 'view', 'function', 'pipe', 'stream', 'stage', 'task', 'entity', 'semantic_view', 'feature_view'] as const) {
      expect(ownerQueryOf({ ...table, type })).toEqual({ kind: type, catalog: 'lake', database: 'sales', name: 'orders' })
    }
    expect(ownerQueryOf({ ...table, type: 'group' })).toBeNull()
    expect(ownerQueryOf({ ...table, catalog: undefined })).toBeNull()
  })
})
