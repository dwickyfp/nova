import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-react'
import { ApiError } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import type { DashboardEntry } from './hooks'
import { DashboardHome } from './dashboard-home'
import '@/styles/index.css'

/* QA D7: a dashboard's owner deletes it from the card menu, after confirming. */

const mocks = vi.hoisted(() => ({
  remove: vi.fn(), receipt: vi.fn(), refetch: vi.fn(), entries: [] as unknown[],
  toast: { success: vi.fn(), error: vi.fn() },
}))
vi.mock('sonner', () => ({ toast: mocks.toast }))
vi.mock('../documents', () => ({ nativeDocuments: () => ({ remove: mocks.remove, receipt: mocks.receipt }) }))
vi.mock('./hooks', async (importOriginal) => ({
  canDeleteDashboard: (await importOriginal<typeof import('./hooks')>()).canDeleteDashboard,
  useDashboards: () => ({ entries: mocks.entries, spaces: [], pending: false, error: false, refetch: mocks.refetch }),
}))
vi.mock('./favorites', () => ({
  useFavorites: () => ({ ids: [], ready: true, has: () => false, toggle: vi.fn() }),
  FavoriteStar: () => null,
}))

const SPACE = { id: 'personal', name: 'Personal', kind: 'personal', owner: 'alice', permission: 'owner' } as const

function entry(id: string, title: string, owner: string, editable = true): DashboardEntry {
  return {
    resource_id: id, kind: 'dashboard', owner_name: owner, workspace_id: 'personal', title,
    updated_at: '2026-12-11T10:00:00Z', metadata_revision: 3, grants_revision: 1,
    current_publication_id: null, revision: 7, editable, space: SPACE,
  }
}

async function mount() {
  const screen = await render(<QueryClientProvider client={new QueryClient()}>
    <div style={{ height: 720, width: 1200, display: 'flex' }}><DashboardHome onOpen={() => undefined} /></div>
  </QueryClientProvider>)
  return screen
}

async function openDelete(screen: Awaited<ReturnType<typeof mount>>, title: string) {
  await screen.getByRole('button', { name: `More for ${title}` }).click()
  await screen.getByRole('menuitem', { name: 'Delete' }).click()
  await expect.element(screen.getByRole('dialog')).toBeVisible()
}

beforeEach(() => {
  useAuthStore.getState().auth.setUser({ username: 'alice', roles: ['ANALYST'], activeRole: 'ANALYST' })
  mocks.entries = [
    entry('aaaaaaaa-0000-4000-8000-000000000001', 'qa_ui_dashboard', 'alice'),
    entry('aaaaaaaa-0000-4000-8000-000000000002', 'Sales smoke', 'bob', false),
  ]
})

afterEach(async () => {
  await cleanup()
  vi.clearAllMocks()
  useAuthStore.getState().auth.setUser(null)
})

describe('Delete a dashboard', () => {
  it('offers Delete to the owner only', async () => {
    const screen = await mount()
    await screen.getByRole('button', { name: 'More for Sales smoke' }).click()
    await expect.element(screen.getByRole('menuitem', { name: 'Open' })).toBeVisible()
    await expect.element(screen.getByRole('menuitem', { name: 'Delete' })).not.toBeInTheDocument()
  })

  it('deletes the draft revision the owner sees once they confirm', async () => {
    mocks.remove.mockResolvedValue({})
    const screen = await mount()
    await openDelete(screen, 'qa_ui_dashboard')
    await expect.element(screen.getByRole('heading', { name: 'Delete qa_ui_dashboard' })).toBeVisible()
    await expect.element(screen.getByText(/This cannot be undone/)).toBeVisible()
    expect(mocks.remove).not.toHaveBeenCalled()
    await screen.getByRole('button', { name: 'Delete dashboard' }).click()
    await expect.element(screen.getByRole('dialog')).not.toBeInTheDocument()
    expect(mocks.remove).toHaveBeenCalledWith('dashboards', 'aaaaaaaa-0000-4000-8000-000000000001',
      { operation_id: expect.any(String), expected_revision: 7 })
    expect(mocks.refetch).toHaveBeenCalled()
    expect(mocks.toast.success).toHaveBeenCalledWith('Deleted qa_ui_dashboard')
  })

  it('keeps the dashboard and says why when someone changed it', async () => {
    mocks.remove.mockRejectedValue(new ApiError(409, 'Conflict'))
    const screen = await mount()
    await openDelete(screen, 'qa_ui_dashboard')
    await screen.getByRole('button', { name: 'Delete dashboard' }).click()
    await expect.poll(() => mocks.toast.error.mock.calls[0]?.[0])
      .toBe('This dashboard changed since you opened it. Reload it and try again.')
    // A refusal is final: no receipt lookup, and the dialog stays for another try or Cancel.
    expect(mocks.receipt).not.toHaveBeenCalled()
    await expect.element(screen.getByRole('dialog')).toBeVisible()
    await screen.getByRole('button', { name: 'Cancel' }).click()
    await expect.element(screen.getByRole('dialog')).not.toBeInTheDocument()
  })

  it('reads the receipt when the reply was lost, instead of deleting again', async () => {
    mocks.remove.mockRejectedValue(new TypeError('Failed to fetch'))
    mocks.receipt.mockResolvedValue({ operation_id: 'x' })
    const screen = await mount()
    await openDelete(screen, 'qa_ui_dashboard')
    await screen.getByRole('button', { name: 'Delete dashboard' }).click()
    await expect.element(screen.getByRole('dialog')).not.toBeInTheDocument()
    expect(mocks.remove).toHaveBeenCalledTimes(1)
    expect(mocks.receipt).toHaveBeenCalledWith(mocks.remove.mock.calls[0][2].operation_id)
  })
})
