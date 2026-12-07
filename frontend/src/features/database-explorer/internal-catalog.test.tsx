import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { page, userEvent } from 'vitest/browser'
import { ExplorerDetail } from './explorer-detail'
import { TreeNodeRow } from './tree-node-row'
import type { CatalogsResponse, ExplorerNode } from './types'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
}))
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-client')>()),
  api: {
    get: vi.fn(async (path: string) =>
      path.endsWith('/sync-runs?limit=20')
        ? { runs: [] }
        : path.endsWith('/insights?days=30')
          ? { days: 30, scope: 'own', most_queried: [] }
          : [],
    ),
  },
}))

// A LakeSpace (internal) catalog: catalog > database > table.
const catalogsData: CatalogsResponse = {
  catalogs: [
    { name: 'sales', type: 'Internal', comment: null, databases: ['analytics'], source_type: 'internal', source_label: 'LakeSpace' },
    { name: 'shop_pg', type: 'Jdbc', comment: null, databases: ['public'], source_type: 'postgres', source_label: 'PostgreSQL' },
  ],
}

const catalogNode = (label: string, databases: string[] = []): ExplorerNode => ({
  id: `catalog-${label}`,
  label,
  type: 'catalog',
  path: [label],
  metadata: [],
  children: databases.map((db) => ({
    id: `db-${label}-${db}`,
    label: db,
    type: 'database',
    path: [label, db],
    metadata: [],
    catalog: label,
    database: db,
  })),
})

async function renderDetail(label: string, onCreateDatabase = vi.fn()) {
  await render(
    <QueryClientProvider client={new QueryClient()}>
      <ExplorerDetail
        node={catalogNode(label)}
        catalogsData={catalogsData}
        databaseCatalogs={new Set(['sales'])}
        onCreateDatabase={onCreateDatabase}
        onCreateCatalog={() => {}}
      />
    </QueryClientProvider>,
  )
  return onCreateDatabase
}

describe('a LakeSpace (internal) catalog', () => {
  it('lists databases and offers Create database in its pane and its menu', async () => {
    const onCreateDatabase = await renderDetail('sales')
    await expect.element(page.getByRole('table', { name: 'Databases' })).toBeVisible()
    await expect.element(page.getByRole('tab', { name: /Databases/ })).toBeVisible()
    expect(document.body.textContent).not.toContain('External catalogs show tables')

    await userEvent.click(page.getByRole('button', { name: 'Create database' }))
    expect(onCreateDatabase).toHaveBeenCalledWith('sales')

    await userEvent.click(page.getByRole('button', { name: 'More actions for sales' }))
    await userEvent.click(page.getByRole('menuitem', { name: 'Create database…' }))
    expect(onCreateDatabase).toHaveBeenCalledTimes(2)
  })

  it('is the only kind of catalog that takes Create database', async () => {
    await renderDetail('shop_pg')
    await expect.element(page.getByRole('table', { name: 'Schemas' })).toBeVisible()
    await expect.element(page.getByRole('button', { name: 'Create database' })).not.toBeInTheDocument()
  })

  it('offers Create database when right-clicked in the tree, even while empty', async () => {
    for (const databases of [['analytics'], []]) {
      const onCreateDatabase = vi.fn()
      const screen = await render(
        <ul>
          <TreeNodeRow
            node={catalogNode('sales', databases)}
            expandedIds={new Set()}
            selectedId=''
            onToggle={() => {}}
            onSelect={() => {}}
            databaseCatalogs={new Set(['sales'])}
            onCreateDatabase={onCreateDatabase}
          />
        </ul>,
      )
      await userEvent.click(page.getByRole('button', { name: 'sales' }), { button: 'right' })
      await userEvent.click(page.getByRole('menuitem', { name: 'Create database…' }))
      expect(onCreateDatabase).toHaveBeenCalledWith('sales')
      await screen.unmount()
    }
  })

  it('has no tree menu for another catalog', async () => {
    await render(
      <ul>
        <TreeNodeRow
          node={catalogNode('shop_pg', ['public'])}
          expandedIds={new Set()}
          selectedId=''
          onToggle={() => {}}
          onSelect={() => {}}
          databaseCatalogs={new Set(['sales'])}
          onCreateDatabase={() => {}}
        />
      </ul>,
    )
    await userEvent.click(page.getByRole('button', { name: 'shop_pg' }), { button: 'right' })
    await expect.element(page.getByRole('menuitem', { name: 'Create database…' })).not.toBeInTheDocument()
  })
})
