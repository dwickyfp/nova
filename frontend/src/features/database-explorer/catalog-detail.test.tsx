import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { page, userEvent } from 'vitest/browser'
import { ExplorerDetail } from './explorer-detail'
import type { CatalogsResponse, ExplorerNode } from './types'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
}))

// The external catalog page reads stored objects per schema and the sync runs.
const runs = [
  {
    id: 'r1',
    catalog_name: 'iceberg_managed',
    trigger: 'manual',
    status: 'ok',
    started_at: '2026-11-05T10:00:00Z',
    finished_at: '2026-11-05T10:00:09Z',
    counts: { added: 2 },
    changes: [
      { change: 'added', database: 'lake', object: 'refunds' },
      { change: 'changed', database: 'lake', object: 'accounts', columns_added: 1, columns_removed: 0 },
    ],
    error: null,
  },
]
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-client')>()),
  api: {
    get: vi.fn(async (path: string) =>
      path.endsWith('/sync-runs?limit=20')
        ? { runs: path.includes('/iceberg_managed/') ? runs : [] }
        : path.endsWith('/insights?days=30')
          ? {
            days: 30,
            scope: 'own',
            most_queried: [{ label: 'lake.orders', count: 42 }],
            // The role owns this catalog or holds REFRESH on it.
            can_refresh: path.includes('/catalogs/owned_by_analyst/'),
          }
          : [
            { object_name: 'orders', object_type: 'table', data_size: 2048, last_seen_at: null },
            { object_name: 'v_orders', object_type: 'view', data_size: null, last_seen_at: null },
          ],
    ),
  },
}))

const catalogsData: CatalogsResponse = {
  catalogs: [
    {
      name: 'default_catalog',
      type: 'Internal',
      comment: null,
      databases: ['sales'],
      source: 'engine',
    },
    { name: 'iceberg_managed', type: 'Iceberg', comment: null, databases: ['lake'], source_type: 'iceberg' },
    {
      name: 'owned_by_analyst',
      type: 'Jdbc',
      comment: null,
      databases: ['ANALYTICS'],
      source_type: 'snowflake',
      source_label: 'Snowflake',
      sign_in_method: 'access token',
    },
    {
      name: 'engine_only',
      type: 'Hive',
      comment: null,
      databases: ['raw'],
      managed: false,
      source: 'engine',
      sync_status: 'error',
      last_sync_at: '2026-11-05T10:00:00',
    },
  ],
}

const catalogNode = (label: string): ExplorerNode => ({
  id: `catalog-${label}`,
  label,
  type: 'catalog',
  path: [label],
  metadata: [],
})

async function renderCatalog(
  label: string,
  onRefreshMetadata?: (name: string) => void,
  canRefreshMetadata = false,
) {
  const { container } = await render(
    <QueryClientProvider client={new QueryClient()}>
      <ExplorerDetail
        node={catalogNode(label)}
        catalogsData={catalogsData}
        managedCatalogNames={new Set(['iceberg_managed'])}
        onCreateCatalog={() => {}}
        onDropCatalog={() => {}}
        onRefreshMetadata={onRefreshMetadata}
        canRefreshMetadata={canRefreshMetadata}
      />
    </QueryClientProvider>
  )

  const text = (container as HTMLElement).textContent ?? ''
  const badges = Array.from(
    (container as HTMLElement).querySelectorAll('[data-slot="badge"], [data-slot="status-badge"]')
  ).map((badge) => badge.textContent)
  const buttons = Array.from(
    (container as HTMLElement).querySelectorAll('button')
  ).map((button) => button.textContent?.trim())

  return { text, badges, buttons }
}

describe('catalog detail view', () => {
  // default_catalog sits at index 0 of GET /explorer/catalogs, so a
  // default-first match resolved every catalog node to it (NOVA-138 QA).
  it('shows the selected catalog type and databases, not the default catalog', async () => {
    const candidate = await renderCatalog('iceberg_managed')

    expect(candidate.text).toContain('lake')
    expect(candidate.text).not.toContain('sales')
    expect(candidate.text).toContain('Iceberg')
  })

  // Frame 04i: per-schema counts from the store and the last sync's figures.
  it('counts each schema from the store and shows the last sync', async () => {
    await renderCatalog('iceberg_managed')
    const row = page.getByRole('table', { name: 'Schemas' }).getByRole('row', { name: /lake/ })
    await expect.element(row).toHaveTextContent(/lake\s*1\s*1\s*0\s*2 KB/)
    await expect.element(page.getByText('9 s')).toBeVisible()
    await expect.element(page.getByText('+2')).toBeVisible()
  })

  // Drop catalog sits in the object's ⋯ menu (frame 04i).
  it('offers Drop only for a LakeSpace-managed catalog', async () => {
    await renderCatalog('iceberg_managed')
    await userEvent.click(page.getByRole('button', { name: 'More actions for iceberg_managed' }))
    await expect.element(page.getByRole('menuitem', { name: 'Drop catalog' })).toBeVisible()
    await userEvent.keyboard('{Escape}')

    await renderCatalog('engine_only')
    await userEvent.click(page.getByRole('button', { name: 'More actions for engine_only' }))
    await expect.element(page.getByRole('menuitem', { name: 'Copy name' })).toBeVisible()
    expect(document.body.textContent).not.toContain('Drop catalog')
    await userEvent.keyboard('{Escape}')
  })

  it('shows when metadata was last synced and where the catalog came from', async () => {
    const synced = await renderCatalog('engine_only')
    const unsynced = await renderCatalog('owned_by_analyst')
    // QA D11: a sync that finished counts even before the catalog row records its time.
    const ran = await renderCatalog('iceberg_managed')

    expect(synced.text).toContain('Last sync failed')
    expect(synced.badges).toContain('Sync failed')
    expect(synced.text).toContain('Created outside LakeSpace')
    expect(unsynced.text).toContain('Metadata not synced yet')
    expect(ran.text).not.toContain('Metadata not synced yet')
    expect(ran.text).toContain('Synced')
  })

  // RULES 10a: the ⋯ menu, then at most two actions, so Refresh metadata is a menu item.
  const menuItems = async (label: string) => {
    await userEvent.click(page.getByRole('button', { name: `More actions for ${label}` }).last())
    const items = Array.from(document.querySelectorAll('[role="menuitem"]')).map((item) => item.textContent?.trim())
    await userEvent.keyboard('{Escape}')
    return items
  }

  it('offers Refresh metadata only when the role may refresh', async () => {
    const onRefresh = vi.fn()
    const analyst = await renderCatalog('engine_only', onRefresh)
    expect(analyst.buttons).not.toContain('Refresh metadata')
    expect(await menuItems('engine_only')).not.toContain('Refresh metadata')

    const admin = await renderCatalog('engine_only', onRefresh, true)
    expect(admin.buttons).not.toContain('Refresh metadata')
    expect(await menuItems('engine_only')).toContain('Refresh metadata')
  })

  it('offers Refresh metadata to a role that owns the catalog or holds REFRESH on it', async () => {
    await renderCatalog('owned_by_analyst', vi.fn())

    expect(await menuItems('owned_by_analyst')).toContain('Refresh metadata')
    // The connection's sign-in method, by name only.
    await expect.element(page.getByText('Snowflake · access token')).toBeVisible()
  })

  it('resolves the renamed default catalog through the explicit fallback', async () => {
    const renamingNode = catalogNode('LakeSpace Catalog')
    const { container } = await render(
      <QueryClientProvider client={new QueryClient()}>
        <ExplorerDetail
          node={renamingNode}
          catalogsData={catalogsData}
          managedCatalogNames={new Set(['iceberg_managed'])}
          onCreateCatalog={() => {}}
          onDropCatalog={() => {}}
        />
      </QueryClientProvider>
    )
    const text = (container as HTMLElement).textContent ?? ''

    expect(text).toContain('sales')
    expect(text).not.toContain('lake')
    // The engine's own catalog is never described as made outside LakeSpace.
    expect(text).not.toContain('created outside LakeSpace')
  })

  it('lists the most queried tables and what the last syncs changed (04i)', async () => {
    const { text } = await renderCatalog('iceberg_managed')
    await expect.poll(() => document.body.textContent).toContain('Most queried tables')
    await expect.poll(() => document.body.textContent).toContain('lake.orders')
    await expect.poll(() => document.body.textContent).toContain('lake.refunds added')
    expect(document.body.textContent).toContain('lake.accounts · 1 column added')
    expect(text).toContain('Access')
  })
})
