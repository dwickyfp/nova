import { afterEach, expect, it, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { page } from 'vitest/browser'
import { render } from 'vitest-browser-react'
import { api } from '@/lib/api-client'
import { FunctionsTab } from './functions-tab'
import '@/styles/index.css'

afterEach(() => vi.restoreAllMocks())

const alias = (id: string, function_type: string, model_name: string | null, is_active = true) => ({
  id, alias_name: `default_${function_type}`, function_type, provider_id: 'p1', provider_name: 'anthropic_main',
  model_id: model_name ? `m-${id}` : null, model_name, system_prompt: null, default_params: null,
  is_default: true, is_active, created_at: null, updated_at: null, created_by: 'dwicky',
})

it('lists every SQL AI function with its model, calls and switch (60b)', async () => {
  await page.viewport(1280, 900)
  let aliases = [alias('a1', 'complete', 'claude-haiku-5-5'), alias('a2', 'classify', null, false)]
  vi.spyOn(api, 'get').mockImplementation(async (path: string) => {
    if (path === '/ai/aliases') return { aliases, count: aliases.length }
    if (path === '/ai/aliases/udf-status')
      return { functions: [{ function_name: 'AI_SENTIMENT', function_type: 'sentiment', alias_name: null, provider_name: null, model_name: null, registered: false, error: 'No alias' }], total: 1, registered: 0, failed: 1 }
    if (path.startsWith('/ai/aliases/usage')) return { days: 7, calls: { AI_COMPLETE: 4120 } }
    return { providers: [], count: 0 }
  })
  const put = vi.spyOn(api, 'put').mockImplementation(async (_path, body) => {
    aliases = aliases.map((a) => (a.id === 'a2' ? { ...a, ...(body as object) } : a))
    return aliases[1]
  })
  const screen = await render(<QueryClientProvider client={new QueryClient()}><FunctionsTab /></QueryClientProvider>)

  const complete = screen.getByRole('row', { name: /ai_complete/ })
  await expect.element(complete).toHaveTextContent(/Answers a prompt with text.*claude-haiku-5-5.*anthropic_main.*4,120/)
  await expect.element(screen.getByRole('row', { name: /ai_embed/ })).toHaveTextContent(/Not set.*—/)
  await expect.element(screen.getByRole('switch', { name: 'ai_embed enabled' })).toBeDisabled()
  await expect.element(screen.getByRole('row', { name: /ai_sentiment/ })).toHaveTextContent('Not registered')
  await expect.element(screen.getByRole('radio', { name: /^On/ })).toHaveTextContent('1')

  await screen.getByRole('switch', { name: 'ai_classify enabled' }).click()
  expect(put).toHaveBeenCalledWith('/ai/aliases/a2', { is_active: true })
  await expect.element(screen.getByRole('radio', { name: /^On/ })).toHaveTextContent('2')

  await screen.getByRole('radio', { name: /^Off/ }).click()
  expect(screen.getByRole('row', { name: /ai_complete/ }).query()).toBeNull()
})
