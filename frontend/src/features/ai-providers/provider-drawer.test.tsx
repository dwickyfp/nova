import { afterEach, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render } from 'vitest-browser-react'
import { toast } from 'sonner'
import { api } from '@/lib/api-client'
import { ProviderDrawer, type DrawerProvider } from './provider-drawer'

afterEach(() => vi.restoreAllMocks())

const provider: DrawerProvider = {
  id: 'p1',
  name: 'anthropic_main',
  type: 'anthropic',
  typeLabel: 'Anthropic',
  endpoint: 'https://api.anthropic.com/v1',
  has_api_key: true,
  is_active: true,
  agents_enabled: true,
  sql_functions_enabled: true,
  created_at: '2026-11-12T03:00:00Z',
  created_by: 'dwicky',
  models: [{ id: 'm1', name: 'claude-sonnet-5-5', type: 'llm', is_active: true }],
}

function mount(isDefaultProvider: boolean) {
  const onSaved = vi.fn()
  vi.spyOn(api, 'get').mockResolvedValue({
    summary: { activities: 8412, failed_activities: 8, p50_duration_ms: 1900, last_failed_at: null },
  })
  const put = vi.spyOn(api, 'put').mockResolvedValue({})
  const screen = render(
    <QueryClientProvider client={new QueryClient()}>
      <ProviderDrawer
        provider={provider}
        open
        onOpenChange={() => undefined}
        isDefaultProvider={isDefaultProvider}
        onSaved={onSaved}
        onEditAll={() => undefined}
        onDelete={() => undefined}
      />
    </QueryClientProvider>
  )
  return { screen, put, onSaved }
}

it('saves both usage switches and never reads back the stored key', async () => {
  const mounted = mount(false)
  const screen = await mounted.screen
  const put = mounted.put
  await expect.element(screen.getByText('Anthropic default')).toBeVisible()
  await expect.element(screen.getByText('8,412')).toBeVisible()
  await expect.element(screen.getByText('1.9 s')).toBeVisible()
  await expect.element(screen.getByText(/Added by dwicky on Nov 12/)).toBeVisible()
  await screen.getByRole('switch', { name: /Agents can use this provider/ }).click()
  await screen.getByRole('switch', { name: 'SQL AI functions can use this provider' }).click()
  await screen.getByRole('button', { name: 'Save', exact: true }).click()
  await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1))
  expect(put.mock.calls[0]).toEqual([
    '/ai/providers/p1',
    {
      name: 'anthropic_main',
      endpoint: 'https://api.anthropic.com/v1',
      agents_enabled: false,
      sql_functions_enabled: false,
    },
  ])
})

it('refuses to turn off the provider that serves the default model', async () => {
  const refused = vi.spyOn(toast, 'error')
  const mounted = mount(true)
  const screen = await mounted.screen
  await screen.getByRole('button', { name: 'Turn off' }).click()
  await vi.waitFor(() =>
    expect(refused).toHaveBeenCalledWith(
      'This provider serves the default assistant model. Choose another default model before turning it off.'
    )
  )
  expect(mounted.put).not.toHaveBeenCalled()
})

it('turns off a provider that does not serve the default', async () => {
  const mounted = mount(false)
  const screen = await mounted.screen
  await screen.getByRole('button', { name: 'Turn off' }).click()
  await vi.waitFor(() => expect(mounted.put).toHaveBeenCalledWith('/ai/providers/p1', { is_active: false }))
})
