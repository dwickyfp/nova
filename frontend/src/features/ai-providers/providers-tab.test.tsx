import { afterEach, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { render } from 'vitest-browser-react'
import { api } from '@/lib/api-client'
import { AIProviders } from './index'
import '@/styles/index.css'

afterEach(() => vi.restoreAllMocks())

it.each([1280, 320])('registers and edits an LLM provider at %ipx', async (width) => {
  await page.viewport(width, 900)
  const endpoint = 'https://api.example.com/v1'
  let providers: Record<string, unknown>[] = []
  vi.spyOn(api, 'get').mockImplementation(async (path) =>
    path === '/ai/providers'
      ? { providers, count: providers.length }
      : { models: [], count: 0 }
  )
  const post = vi.spyOn(api, 'post').mockImplementation(async (_path, body) => {
    providers = [
      { id: 'p1', is_active: true, has_api_key: false, ...(body as object) },
    ]
    return providers[0]
  })
  const put = vi.spyOn(api, 'put').mockImplementation(async (_path, body) => {
    providers = [{ ...providers[0], ...(body as object) }]
    return providers[0]
  })

  const screen = await render(<AIProviders />)
  await screen.getByRole('button', { name: 'Add provider' }).click()
  await screen.getByLabelText('Name', { exact: true }).fill('Gateway')
  await screen.getByRole('combobox', { name: 'Type', exact: true }).click()
  await expect
    .element(screen.getByRole('option', { name: 'Decision', exact: true }))
    .not.toBeInTheDocument()
  await screen
    .getByRole('option', { name: 'OpenAI compatible', exact: true })
    .click()
  await screen.getByLabelText('Endpoint', { exact: true }).fill(endpoint)
  const dialog = document.querySelector('[role="dialog"]')!
  expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth)
  await page.screenshot()
  await expect
    .element(screen.getByRole('button', { name: 'Test connection' }))
    .toBeInTheDocument()
  await screen.getByRole('button', { name: 'Create provider' }).click()
  expect(post).toHaveBeenCalledWith(
    '/ai/providers',
    expect.objectContaining({ type: 'openai_compatible', endpoint })
  )

  // Each provider is a list row with its own overflow menu.
  await expect
    .element(screen.getByRole('listitem').filter({ hasText: 'Gateway' }))
    .toHaveTextContent('OpenAI compatible · no key needed')
  const actions = screen.getByRole('button', { name: /^Actions for .*gateway$/i })
  await actions.click()
  await screen.getByRole('menuitem', { name: 'Edit provider' }).click()
  await expect
    .element(screen.getByLabelText('Endpoint', { exact: true }))
    .toHaveValue(endpoint)
  await screen.getByLabelText('Name', { exact: true }).fill('Renamed gateway')
  await screen.getByRole('button', { name: 'Save changes' }).click()
  expect(put).toHaveBeenCalledWith(
    '/ai/providers/p1',
    expect.objectContaining({
      type: 'openai_compatible',
      endpoint,
      name: 'Renamed gateway',
    })
  )

  await actions.click()
  await screen.getByRole('menuitem', { name: 'Add model' }).click()
  await expect
    .element(screen.getByRole('combobox', { name: 'Type', exact: true }))
    .toHaveTextContent('LLM')
  await expect.element(screen.getByLabelText('Max tokens')).toBeInTheDocument()
  await screen.getByRole('combobox', { name: 'Type', exact: true }).click()
  await expect
    .element(screen.getByRole('option', { name: 'Decision', exact: true }))
    .not.toBeInTheDocument()
})
