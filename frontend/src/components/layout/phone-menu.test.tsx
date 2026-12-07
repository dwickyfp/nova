import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-react'
import { page } from 'vitest/browser'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '@/styles/index.css'
import { api } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { artifactSummary } from '@/features/studio/studio-more-page'
import { sidebarData } from './data/sidebar-data'
import { sectionSummary, signedInAgo } from './phone-menu'
import { PhoneRoleSheet } from './phone-role-sheet'

afterEach(async () => {
  await cleanup()
  vi.restoreAllMocks()
})

const section = (key: string) => sidebarData.sections.find((item) => item.key === key)!

it('summarises a section by its pages, as frame P12 does', () => {
  expect(sectionSummary(section('ai'))).toBe('Agents, Skills, Tools, AI Search')
  expect(sectionSummary(section('monitor'))).toBe('Queries, Data Loads, AI Monitoring and 2 more')
})

it('says when the session signed in', () => {
  const now = Date.parse('2026-12-05T10:00:00Z')
  expect(signedInAgo('2026-12-05T07:59:00Z', now)).toBe('signed in 2 h ago')
  expect(signedInAgo('2026-12-05T09:59:40Z', now)).toBe('signed in just now')
  expect(signedInAgo(null, now)).toBeNull()
})

it('names the artifact kinds a person has (frame M24)', () => {
  expect(artifactSummary(['sheet', 'doc', 'slides', 'sheet'])).toBe('4 sheets, slides and docs')
  expect(artifactSummary(['doc'])).toBe('1 docs')
  expect(artifactSummary([])).toBe('None yet')
})

it('lists six roles with their descriptions, counts the rest and switches on a tap (P12b)', async () => {
  await page.viewport(390, 764)
  const roles = ['ANALYST', 'FINANCE', 'SALES_READ', 'DATA_ENG', 'ML_ENG', 'OPS_ADMIN', ...Array.from({ length: 18 }, (_, i) => `R${i}`)]
  useAuthStore.setState((state) => ({ auth: { ...state.auth, user: { username: 'dwicky', roles, activeRole: 'ANALYST' } } }))
  vi.spyOn(api, 'get').mockImplementation(async (path: string) =>
    path === '/auth/roles'
      ? { roles: roles.map((name) => ({ name, description: name === 'ANALYST' ? 'sales and finance reads' : '' })) }
      : { default_role: 'ANALYST', signed_in_at: null }
  )
  const picked = vi.fn()
  const screen = await render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <PhoneRoleSheet open onOpenChange={() => {}} onSwitch={picked} />
    </QueryClientProvider>
  )
  const list = screen.getByRole('list', { name: 'Your roles' })
  await expect.element(screen.getByText('Default · sales and finance reads')).toBeVisible()
  expect(list.getByRole('button').elements()).toHaveLength(6)
  await expect.element(screen.getByText('18 more roles · search to find them')).toBeVisible()

  await screen.getByRole('searchbox', { name: 'Search roles' }).fill('R17')
  await expect.element(list.getByRole('button')).toHaveTextContent('R17')
  await list.getByRole('button', { name: 'R17' }).click()
  expect(picked).toHaveBeenCalledWith('R17')
})
