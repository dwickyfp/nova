import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { page, userEvent } from 'vitest/browser'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '@/styles/index.css'
import { useAuthStore } from '@/stores/auth-store'
import { NewEntityDialog } from './new-entity-dialog'

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn() }))
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/api-client')>(), api: mocks,
}))

describe('NewEntityDialog (frame 18a)', () => {
  beforeEach(() => {
    mocks.post.mockReset().mockResolvedValue({ id: 'e1' })
    useAuthStore.getState().auth.setUser({ username: 'dwicky', roles: ['ML_ENG', 'ANALYST'], activeRole: 'ANALYST' })
  })

  it('creates an entity with typed keys and an owner role, without a source table', async () => {
    const onOpenChange = vi.fn()
    render(<QueryClientProvider client={new QueryClient()}><NewEntityDialog open onOpenChange={onOpenChange} /></QueryClientProvider>)
    const create = page.getByRole('button', { name: 'Create entity' })
    await expect.element(create).toBeDisabled()
    await userEvent.fill(page.getByRole('textbox', { name: 'Name' }), 'warehouse')
    await userEvent.fill(page.getByRole('textbox', { name: 'Description' }), 'A distribution centre that holds stock')
    await userEvent.fill(page.getByRole('textbox', { name: 'Key column 1' }), 'warehouse_id')
    await userEvent.click(page.getByRole('button', { name: 'Add key column' }))
    await userEvent.fill(page.getByRole('textbox', { name: 'Key column 2' }), 'day')
    await userEvent.click(page.getByRole('combobox', { name: 'Type of key column 2' }))
    await userEvent.click(page.getByRole('option', { name: 'DATE', exact: true }))
    await userEvent.click(page.getByRole('combobox', { name: 'Owner role' }))
    await userEvent.click(page.getByRole('option', { name: 'ML_ENG' }))
    await userEvent.click(create)
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/entities', {
      name: 'warehouse', description: 'A distribution centre that holds stock',
      key_columns: ['warehouse_id', 'day'], key_types: ['VARCHAR', 'DATE'], owner_role: 'ML_ENG',
    }))
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
  })

  it('refuses a repeated key column and keeps one key row', async () => {
    render(<QueryClientProvider client={new QueryClient()}><NewEntityDialog open onOpenChange={vi.fn()} /></QueryClientProvider>)
    await userEvent.fill(page.getByRole('textbox', { name: 'Name' }), 'store')
    await userEvent.fill(page.getByRole('textbox', { name: 'Key column 1' }), 'store_id')
    await userEvent.click(page.getByRole('button', { name: 'Add key column' }))
    await userEvent.fill(page.getByRole('textbox', { name: 'Key column 2' }), 'STORE_ID')
    await expect.element(page.getByRole('button', { name: 'Create entity' })).toBeDisabled()
    await userEvent.click(page.getByRole('button', { name: 'Remove key column 2' }))
    await userEvent.click(page.getByRole('button', { name: 'Remove key column 1' }))
    await expect.element(page.getByRole('textbox', { name: 'Key column 1' })).toHaveValue('')
    expect(mocks.post).not.toHaveBeenCalled()
  })
})
