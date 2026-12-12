import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-react'
import { page } from 'vitest/browser'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '@/styles/index.css'
import { useAuthStore } from '@/stores/auth-store'
import { NotificationsBell, notificationsApi, type Notification } from './notifications-bell'

const navigate = vi.fn()
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigate,
  Link: ({ children, onClick, to: _to, ...rest }: { children: React.ReactNode; onClick?: () => void; to: string }) => (
    <a href='/settings' onClick={(event) => { event.preventDefault(); onClick?.() }} {...rest}>{children}</a>
  ),
}))

const now = new Date()
const at = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * 60_000).toISOString()
const yesterday = new Date(now)
yesterday.setDate(now.getDate() - 1)
yesterday.setHours(17, 31, 0, 0)
const ITEMS: Notification[] = [
  { id: 'task:r1', kind: 'task', title: 'daily_revenue_rollup failed at extract_orders', source: 'Task', at: at(1), detail: 'runs as FINANCE', read: false, target_id: 'g1' },
  { id: 'share:1', kind: 'share', title: 'Priya shared Sales analytics with you. You can edit.', source: 'Workspace', at: at(2), read: false },
  { id: 'astro:1', kind: 'astro', title: 'Astro finished the churn driver analysis', source: 'Studio', at: yesterday.toISOString(), read: true },
]

function mount(phone = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <div className='flex justify-end p-4'>
        <NotificationsBell phone={phone} />
      </div>
    </QueryClientProvider>
  )
}

afterEach(async () => {
  await cleanup()
  vi.restoreAllMocks()
  navigate.mockReset()
})

it('lists today and earlier, marks one or all read, and opens or retries a failed run', async () => {
  await page.viewport(1440, 900)
  vi.spyOn(notificationsApi, 'feed').mockResolvedValue({ items: ITEMS, unread: 2 })
  const read = vi.spyOn(notificationsApi, 'read').mockImplementation(async (body) => ({
    items: ITEMS.map((item) => ({ ...item, read: body.all || item.read || (body.ids ?? []).includes(item.id) })),
    unread: body.all ? 0 : 1,
  }))
  const retry = vi.spyOn(notificationsApi, 'retry').mockResolvedValue({})
  const screen = await mount()

  await screen.getByRole('button', { name: 'Notifications' }).click()
  const today = screen.getByRole('region', { name: 'Today' })
  await expect.element(today.getByText('daily_revenue_rollup failed at extract_orders')).toBeVisible()
  await expect.element(today.getByText(/^Task · \d\d:\d\d · runs as FINANCE$/)).toBeVisible()
  await expect.element(screen.getByRole('region', { name: 'Earlier' }).getByText('Yesterday · 17:31')).toBeVisible()
  await expect.element(screen.getByRole('radio', { name: 'Unread 2' })).toBeVisible()
  // 388 wide once the opening animation settles (S1).
  await expect
    .poll(() => document.querySelector('[data-slot="notifications"]')!.parentElement!.getBoundingClientRect().width)
    .toBe(388)

  await screen.getByRole('button', { name: /Priya shared/ }).click()
  await expect.poll(() => read.mock.calls[0]?.[0]).toEqual({ ids: ['share:1'] })
  await screen.getByRole('button', { name: 'Retry' }).click()
  await expect.poll(() => retry.mock.calls[0]?.[0]).toBe('g1')
  await screen.getByRole('button', { name: 'Mark all as read' }).click()
  await expect.poll(() => read.mock.lastCall?.[0]).toEqual({ all: true })
  await expect.element(screen.getByRole('button', { name: 'Mark all as read' })).toBeDisabled()

  await screen.getByRole('radio', { name: /Unread/ }).click()
  await expect.element(screen.getByText('You have read everything.')).toBeVisible()
  await screen.getByRole('radio', { name: 'All' }).click()
  await screen.getByRole('button', { name: 'View run' }).click()
  expect(navigate).toHaveBeenCalledWith({ to: '/tasks/$graphId', params: { graphId: 'g1' } })
})

it('says so when the feed cannot load', async () => {
  vi.spyOn(notificationsApi, 'feed').mockRejectedValue(new Error('down'))
  const screen = await mount()
  await screen.getByRole('button', { name: 'Notifications' }).click()
  await expect.element(screen.getByRole('alert')).toHaveTextContent('Notifications could not be loaded.')
})

it('opens the list in a sheet from a 44 px phone control', async () => {
  await page.viewport(390, 766)
  vi.spyOn(notificationsApi, 'feed').mockResolvedValue({ items: ITEMS, unread: 2 })
  const screen = await mount(true)
  const bell = screen.getByRole('button', { name: 'Notifications' })
  expect(bell.element().getBoundingClientRect().width).toBe(44)
  await bell.click()
  await expect.element(screen.getByRole('dialog', { name: 'Notifications' })).toBeVisible()
  await expect.element(screen.getByText('daily_revenue_rollup failed at extract_orders')).toBeVisible()
})

it('shows only mentions under Mentions, and says so when there are none', async () => {
  await page.viewport(1440, 900)
  const mention: Notification = { id: 'mention:c1', kind: 'mention', title: 'carol mentioned you on Weekly sales', source: 'Dashboard', at: at(3), read: false, target_id: 'd1' }
  const feed = vi.spyOn(notificationsApi, 'feed').mockResolvedValue({ items: [...ITEMS, mention], unread: 3 })
  const screen = await mount()
  await screen.getByRole('button', { name: 'Notifications' }).click()
  await screen.getByRole('radio', { name: 'Mentions' }).click()
  await expect.element(screen.getByText('carol mentioned you on Weekly sales')).toBeVisible()
  await expect.element(screen.getByText('daily_revenue_rollup failed at extract_orders')).not.toBeInTheDocument()
  await cleanup()

  feed.mockResolvedValue({ items: ITEMS, unread: 2 })
  const empty = await mount()
  await empty.getByRole('button', { name: 'Notifications' }).click()
  await empty.getByRole('radio', { name: 'Mentions' }).click()
  await expect.element(empty.getByText('No one has mentioned you yet.')).toBeVisible()
})

it('opens a suggestion an administrator sent, for a role that reads Autopilot', async () => {
  await page.viewport(1440, 900)
  const sent: Notification = {
    id: 'autopilot:h1', kind: 'autopilot', title: 'admin sent you a suggestion: Change the query that reads sales.orders',
    source: 'Autopilot', at: at(4), detail: 'it changes a query you run', read: false, target_id: 'cand-1',
  }
  vi.spyOn(notificationsApi, 'feed').mockResolvedValue({ items: [sent], unread: 1 })
  vi.spyOn(notificationsApi, 'read').mockResolvedValue({ items: [{ ...sent, read: true }], unread: 0 })
  useAuthStore.getState().auth.setUser({ username: 'priya', roles: ['OPS_ADMIN'], activeRole: 'OPS_ADMIN', securityContextVersion: 1 })
  const screen = await mount()
  await screen.getByRole('button', { name: 'Notifications' }).click()
  await expect.element(screen.getByText(sent.title)).toBeVisible()
  await expect.element(screen.getByText(/^Autopilot · \d\d:\d\d · it changes a query you run$/)).toBeVisible()
  await screen.getByRole('button', { name: 'View suggestion' }).click()
  expect(navigate).toHaveBeenCalledWith({ to: '/monitoring/queries', search: { tab: 'autopilot', suggestion: 'cand-1' } })
  await cleanup()

  // A role that cannot open Autopilot reads the item; nothing to open.
  useAuthStore.getState().auth.setUser({ username: 'priya', roles: ['ANALYST'], activeRole: 'ANALYST', securityContextVersion: 1 })
  const analyst = await mount()
  await analyst.getByRole('button', { name: 'Notifications' }).click()
  await expect.element(analyst.getByText(sent.title)).toBeVisible()
  expect(analyst.getByRole('button', { name: 'View suggestion' }).all()).toHaveLength(0)
})
