import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page as browser } from 'vitest/browser'
import { cleanup, render } from 'vitest-browser-react'
import { useAuthStore } from '@/stores/auth-store'
import { StagePictureDialog } from './stage-picture-dialog'
import '@/styles/index.css'

// D12 "From a stage": pick a picture on a stage the role may read, describe it, add it.

const asked: string[] = []
beforeEach(() => {
  asked.length = 0
  useAuthStore.getState().auth.setAccessToken('d12-token')
  useAuthStore.getState().auth.setUser({ username: 'alice', roles: ['ANALYST'], activeRole: 'ANALYST' })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    asked.push(url)
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
    if (url.includes('/viz/stages/denied/')) return reply({ detail: 'Stage access denied' }, 403)
    if (url.includes('prefix=logos')) return reply({ stage_id: 's1', stage_name: 'brand_assets', prefix: 'logos', folders: [], pictures: [{ path: 'logos/nusa.png', name: 'nusa.png', size: 2048 }] })
    return reply({ stage_id: 's1', stage_name: 'brand_assets', prefix: '', folders: ['logos'], pictures: [{ path: 'hero.jpg', name: 'hero.jpg', size: 4096 }] })
  }))
})
afterEach(async () => { await cleanup(); vi.unstubAllGlobals() })

function mount(add = vi.fn(async () => ({ asset_id: crypto.randomUUID(), media_type: 'image/png' as const, size_bytes: 2048, width: 10, height: 10 })), onAdd = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return { add, onAdd, screen: render(<QueryClientProvider client={client}>
    <StagePictureDialog open onOpenChange={vi.fn()} stages={[{ id: 's1', name: 'brand_assets' }, { id: 'denied', name: 'finance_private' }]} add={add} onAdd={onAdd} />
  </QueryClientProvider>) }
}

describe('From a stage (D12)', () => {
  it('browses into a folder, needs a description, and adds the picked picture', async () => {
    const { add, onAdd } = mount()
    const list = browser.getByRole('listbox', { name: 'Pictures on the stage' })
    await list.getByRole('option', { name: 'logos' }).click()
    await expect.element(list.getByRole('option', { name: /nusa\.png/ })).toBeVisible()
    expect(asked[asked.length - 1]).toContain('/viz/stages/s1/pictures?prefix=logos')
    await list.getByRole('option', { name: /nusa\.png/ }).click()
    await expect.element(browser.getByRole('button', { name: 'Add image' })).toBeDisabled()
    await browser.getByRole('textbox', { name: 'Description for screen readers' }).fill('Nusa Retail logo')
    await browser.getByRole('button', { name: 'Add image' }).click()
    expect(add).toHaveBeenCalledWith('s1', 'logos/nusa.png')
    await expect.poll(() => onAdd.mock.calls.length).toBe(1)
    expect(onAdd.mock.calls[0].slice(1)).toEqual(['Nusa Retail logo', 's1'])
  })

  it('says so when the role cannot read the stage', async () => {
    mount()
    await browser.getByRole('combobox', { name: 'Stage' }).click()
    await browser.getByRole('option', { name: '@finance_private' }).click()
    await expect.element(browser.getByRole('alert')).toHaveTextContent(/denied|could not/i)
  })
})
