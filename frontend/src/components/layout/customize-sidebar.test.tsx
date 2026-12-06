import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-react'
import { page } from 'vitest/browser'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '@/styles/index.css'
import { useAuthStore } from '@/stores/auth-store'
import { CustomizeSidebarDialog } from './customize-sidebar'
import { availableFor, DEFAULT_SIDEBAR, sidebarApi, visibleSections, type SidebarState } from './sidebar-layout'

const ANALYST: SidebarState = {
  layout: DEFAULT_SIDEBAR,
  available: ['develop', 'ai', 'semantics', 'ml', 'monitor'],
  role: 'ANALYST',
}

afterEach(async () => {
  await cleanup()
  vi.restoreAllMocks()
})

it('offers Governance and Admin only to administration roles (S4)', () => {
  expect(availableFor('ANALYST')).toEqual(['develop', 'ai', 'semantics', 'ml', 'monitor'])
  expect(availableFor('ACCOUNTADMIN')).toContain('admin')
  expect(availableFor('SECURITYADMIN')).toContain('governance')
  expect(availableFor('OPS_ADMIN')).toContain('admin')
  expect(availableFor(null)).not.toContain('governance')
  const titles = visibleSections(ANALYST).map((section) => section.title)
  expect(titles).toEqual(['Develop', 'AI', 'Semantics', 'Machine learning', 'Monitor'])
})

it('drops hidden sections and pages, and keeps the person’s order', () => {
  const sections = visibleSections({
    ...ANALYST,
    layout: { order: ['monitor', 'develop', 'ai', 'semantics', 'ml', 'governance', 'admin'], hidden: ['ml'], hidden_pages: ['/connections'] },
  })
  expect(sections.map((section) => section.key)).toEqual(['monitor', 'develop', 'ai', 'semantics'])
  expect(sections[1].items.map((item) => item.title)).toEqual(['Workspaces', 'Database Explorer', 'Tasks'])
})

it('saves a switched-off section and a hidden page, and locks what the role cannot use (S5)', async () => {
  await page.viewport(1440, 900)
  useAuthStore.setState((state) => ({ auth: { ...state.auth, user: { username: 'dwicky', roles: ['ANALYST'], activeRole: 'ANALYST' } } }))
  vi.spyOn(sidebarApi, 'read').mockResolvedValue(ANALYST)
  const save = vi.spyOn(sidebarApi, 'save').mockImplementation(async (layout) => ({ ...ANALYST, layout }))
  const closed = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const screen = await render(
    <QueryClientProvider client={client}>
      <CustomizeSidebarDialog open onOpenChange={closed} />
    </QueryClientProvider>
  )
  const dialog = screen.getByRole('dialog', { name: 'Customize sidebar' })
  await expect.element(dialog).toBeVisible()
  await expect.element(dialog.getByText('Not available to ANALYST').first()).toBeVisible()
  expect(dialog.getByRole('switch', { name: 'Show Governance' }).query()).toBeNull()
  const box = dialog.element().getBoundingClientRect()
  expect([Math.round(box.width), Math.round(box.left), Math.round(box.top)]).toEqual([520, 460, 90])

  await dialog.getByRole('switch', { name: 'Show Machine learning' }).click()
  await dialog.getByRole('button', { name: 'Show Connections' }).click()
  await expect.element(dialog.getByRole('button', { name: 'Show Connections' })).toHaveAttribute('aria-pressed', 'false')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect.poll(() => save.mock.calls[0]?.[0]).toEqual({
    order: DEFAULT_SIDEBAR.order,
    hidden: ['ml'],
    hidden_pages: ['/connections'],
  })
  await expect.poll(() => closed.mock.lastCall?.[0]).toBe(false)
})
