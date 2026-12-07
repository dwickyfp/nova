import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { page, userEvent } from 'vitest/browser'
import '@/styles/index.css'
import type { ConnectionSummary } from './api'
import { ConnectionDrawer } from './connection-drawer'

const connection = (overrides: Partial<ConnectionSummary> = {}): ConnectionSummary => ({
  name: 'snowflake_prod',
  connector_type: 'snowflake',
  credential_source: 'managed',
  has_credentials: true,
  writable: true,
  owner: 'jon',
  comment: null,
  catalogs: ['sf_analytics', 'sf_finance'],
  created_at: '2026-03-03T09:00:00Z',
  updated_at: '2026-10-02T09:00:00Z',
  ...overrides,
})

function actions() {
  return {
    onCreateCatalog: vi.fn(),
    onCredentials: vi.fn(),
    onWrites: vi.fn(),
    onRoles: vi.fn(),
    onRemove: vi.fn(),
  }
}

describe('ConnectionDrawer (05d)', () => {
  it('shows the summary in a 460 px drawer and never an endpoint or secret', async () => {
    const handlers = actions()
    await render(<ConnectionDrawer connection={connection()} onOpenChange={() => {}} {...handlers} />)
    const drawer = page.getByRole('dialog', { name: 'snowflake_prod' })
    await expect.element(drawer).toBeVisible()
    expect(drawer.element().getBoundingClientRect().width).toBeLessThanOrEqual(460)
    await expect.element(drawer.getByText('Snowflake connection')).toBeVisible()
    await expect.element(drawer.getByText('Ready', { exact: true })).toBeVisible()
    await expect.element(drawer.getByText('sf_finance')).toBeVisible()
    await expect.element(drawer.getByText('Stored in LakeSpace')).toBeVisible()
    await expect.element(drawer.getByRole('tab', { name: /Catalogs 2/ })).toBeVisible()

    await drawer.getByRole('button', { name: 'Create catalog' }).click()
    expect(handlers.onCreateCatalog).toHaveBeenCalledOnce()
    await drawer.getByRole('button', { name: 'Enter credentials' }).click()
    expect(handlers.onCredentials).toHaveBeenCalledOnce()

    await userEvent.click(drawer.getByRole('button', { name: 'More actions for snowflake_prod' }))
    await page.getByRole('menuitem', { name: 'Remove connection…' }).click()
    expect(handlers.onRemove).toHaveBeenCalledOnce()
  })

  it('blocks Create catalog until credentials are set', async () => {
    await render(
      <ConnectionDrawer
        connection={connection({ has_credentials: false, catalogs: [] })}
        onOpenChange={() => {}}
        {...actions()}
      />
    )
    const drawer = page.getByRole('dialog', { name: 'snowflake_prod' })
    await expect.element(drawer.getByText('Missing credentials').first()).toBeVisible()
    await expect.element(drawer.getByRole('button', { name: 'Create catalog' })).toBeDisabled()
    await drawer.getByRole('tab', { name: /Catalogs/ }).click()
    await expect.element(drawer.getByText('No catalogs yet')).toBeVisible()
  })

  it('shows the loading roles of a Kafka source', async () => {
    const handlers = actions()
    await render(
      <ConnectionDrawer
        connection={connection({ connector_type: 'kafka', catalogs: [], roles: ['ETL_LOADER'], writable: false })}
        onOpenChange={() => {}}
        {...handlers}
      />
    )
    const drawer = page.getByRole('dialog', { name: 'snowflake_prod' })
    await expect.element(drawer.getByText('Who can load from it')).toBeVisible()
    await expect.element(drawer.getByText('ETL_LOADER')).toBeVisible()
    await drawer.getByRole('button', { name: 'Roles that can load' }).click()
    expect(handlers.onRoles).toHaveBeenCalledOnce()
  })
})
