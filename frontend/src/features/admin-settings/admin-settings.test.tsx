import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-react'
import { page } from 'vitest/browser'
import { useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '@/styles/index.css'
import type { SettingsTab } from './api'
import { AdminSettingsPage } from './index'

vi.mock('@/components/layout/header', () => ({
  Header: ({ children }: { children?: React.ReactNode }) => <header>{children}</header>,
}))
vi.mock('@/components/search', () => ({ Search: () => null }))

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-client')>()),
  api: mocks,
}))

const variables = (scope: string) =>
  Array.from({ length: 30 }, (_, index) => ({
    name: `${scope}_variable_${String(index).padStart(2, '0')}`,
    value: index === 3 ? '9' : '1',
    default: '1',
    scope,
  }))

function Page() {
  const [tab, setTab] = useState<SettingsTab>('session')
  return <AdminSettingsPage tab={tab} onTabChange={setTab} />
}

function mount() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page />
    </QueryClientProvider>
  )
}

beforeEach(() => {
  mocks.get.mockImplementation(async (path: string) => {
    const scope = new URLSearchParams(path.split('?')[1]).get('scope') ?? 'session'
    const all = variables(scope)
    return { variables: all, count: all.length, total: all.length, limit: 1000, offset: 0, scope }
  })
})

afterEach(async () => {
  await cleanup()
  vi.clearAllMocks()
})

describe('Admin Settings', () => {
  it('shows each scope as a plain tab and loads every list once', async () => {
    const screen = await mount()
    await expect.element(screen.getByRole('heading', { name: 'Admin Settings' })).toBeVisible()
    const tabs = ['Session', 'Global']
    for (const name of tabs) {
      await expect.element(screen.getByRole('tab', { name })).toBeVisible()
    }
    // The engine offers no password policy, so there is no tab for one.
    expect(screen.getByRole('tab').elements().map((tab) => tab.textContent)).toEqual(tabs)
    await expect.element(screen.getByText('session_variable_00')).toBeVisible()
    await expect.element(screen.getByRole('radio', { name: 'All 30' })).toBeChecked()
    await expect.element(screen.getByRole('radio', { name: 'Changed 1' })).toBeVisible()
    await expect.element(screen.getByText('Showing 1–30 of 30')).toBeVisible()

    await screen.getByRole('tab', { name: 'Global' }).click()
    await expect.element(screen.getByText('global_variable_00')).toBeVisible()
    await screen.getByRole('tab', { name: 'Session' }).click()
    await expect.element(screen.getByText('session_variable_00')).toBeVisible()

    // One request per list, whatever the tab switching: no reload on return.
    const listCalls = mocks.get.mock.calls.filter(([path]) => String(path).startsWith('/variables?'))
    expect(listCalls.map(([path]) => new URLSearchParams(String(path).split('?')[1]).get('scope')).sort())
      .toEqual(['global', 'session'])
  })

  it('searches and pages without asking the server again', async () => {
    const screen = await mount()
    await expect.element(screen.getByText('session_variable_00')).toBeVisible()
    const before = mocks.get.mock.calls.length
    await screen.getByRole('searchbox', { name: 'Search variables' }).fill('variable_2')
    await expect.element(screen.getByRole('radio', { name: 'All 10' })).toBeVisible()
    await expect.element(screen.getByText('session_variable_29')).toBeVisible()
    expect(screen.getByText('session_variable_00').query()).toBeNull()
    expect(mocks.get.mock.calls.length).toBe(before)
  })

  it('narrows the list to changed variables and offers a reset', async () => {
    await page.viewport(1280, 720)
    const screen = await mount()
    await expect.element(screen.getByText('session_variable_00')).toBeVisible()
    await screen.getByRole('radio', { name: 'Changed 1' }).click()
    await expect.element(screen.getByText('session_variable_03')).toBeVisible()
    expect(screen.getByText('session_variable_00').query()).toBeNull()
    await expect.element(screen.getByText('Changed', { exact: true })).toBeVisible()
    await screen.getByRole('button', { name: 'Actions for session_variable_03' }).click()
    await screen.getByRole('menuitem', { name: 'Reset to default' }).click()
    await expect.element(screen.getByRole('dialog', { name: 'Edit session_variable_03' })).toBeVisible()
    await expect.element(screen.getByLabelText('Value', { exact: true })).toHaveValue('')
    await expect.element(screen.getByRole('radio', { name: /^My session/ })).toBeChecked()
    await screen.getByRole('radio', { name: /^Everyone/ }).click()
    await expect.element(screen.getByRole('button', { name: 'Save for everyone' })).toBeVisible()
    await expect.element(screen.getByText('The change is recorded in', { exact: false })).toBeVisible()
  })

  it('shows why the Global tab is empty and saves only for the session when the engine cannot report the account', async () => {
    const note = 'The engine has no statement that reads the account parameter values on their own.'
    mocks.get.mockImplementation(async (path: string) => {
      const scope = new URLSearchParams(path.split('?')[1]).get('scope') ?? 'session'
      const all = scope === 'global' ? [] : variables('session')
      return {
        variables: all, count: all.length, total: all.length, limit: 1000, offset: 0, scope,
        note: scope === 'global' ? note : null,
      }
    })
    await page.viewport(1280, 720)
    const screen = await mount()
    await expect.element(screen.getByText('session_variable_00')).toBeVisible()
    await expect.element(screen.getByText('A value set here does not carry over to your later queries.')).toBeVisible()
    expect(screen.getByText('use Global for a lasting change', { exact: false }).query()).toBeNull()

    await screen.getByRole('button', { name: 'Actions for session_variable_00' }).click()
    await screen.getByRole('menuitem', { name: 'Edit value' }).click()
    await expect.element(screen.getByRole('dialog', { name: 'Edit session_variable_00' })).toBeVisible()
    expect(screen.getByRole('radio', { name: /^Everyone/ }).query()).toBeNull()
    await expect.element(screen.getByRole('button', { name: 'Save for my session' })).toBeVisible()
    await screen.getByRole('button', { name: 'Cancel' }).click()

    await screen.getByRole('tab', { name: 'Global' }).click()
    await expect.element(screen.getByText('No global values to show')).toBeVisible()
    await expect.element(screen.getByText(note)).toBeVisible()
    expect(screen.getByText('Could not load variables').query()).toBeNull()
  })

  it('fits a phone screen without sideways scrolling', async () => {
    await page.viewport(390, 844)
    const screen = await mount()
    await expect.element(screen.getByText('session_variable_00')).toBeVisible()
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390)
    await page.viewport(1280, 720)
  })
})
