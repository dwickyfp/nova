import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, type RenderResult } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { api } from '@/lib/api-client'
import { SearchProvider } from '@/context/search-provider'

const COMMAND_MENU_PLACEHOLDER = 'Search tables, files and pages'

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  setTheme: vi.fn(),
}))

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>()
  return {
    ...actual,
    useNavigate: () => mocks.navigate,
  }
})

vi.mock('@/context/theme-provider', () => ({
  useTheme: () => ({ setTheme: mocks.setTheme }),
}))

type ShortcutModifier = 'Control' | 'Meta'

async function renderWithSearchProvider() {
  return await render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <SearchProvider>{null}</SearchProvider>
    </QueryClientProvider>
  )
}

/**
 * Open the palette by shortcut, retrying while the keydown listener may not be mounted yet.
 * Waits between attempts so a successful toggle is not immediately undone by a second chord.
 */
async function openCommandPalette(
  screen: RenderResult,
  modifier: ShortcutModifier = 'Control'
) {
  await vi.waitFor(
    async () => {
      const isCommandPaletteOpen =
        document.querySelector(
          `[placeholder="${COMMAND_MENU_PLACEHOLDER}"]`
        ) !== null

      if (!isCommandPaletteOpen) {
        await userEvent.keyboard(`{${modifier}>}k{/${modifier}}`)
      }

      await expect
        .element(screen.getByPlaceholder(COMMAND_MENU_PLACEHOLDER))
        .toBeInTheDocument()
    },
    { interval: 50, timeout: 5000 }
  )
}

describe('SearchProvider and CommandMenu', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it('renders the command palette when the palette is open', async () => {
    const screen = await renderWithSearchProvider()
    const { getByPlaceholder, getByText } = screen

    await openCommandPalette(screen)

    await expect
      .element(getByPlaceholder(COMMAND_MENU_PLACEHOLDER))
      .toBeInTheDocument()
    await expect.element(getByText('Settings', { exact: true })).toBeInTheDocument()
    await expect.element(getByText('Light')).toBeInTheDocument()
    await expect.element(getByText('Dark')).toBeInTheDocument()
    await expect.element(getByText('System')).toBeInTheDocument()
    await expect.element(getByText('Home')).toBeInTheDocument()
  })

  it('does not show the dialog content when search is closed', async () => {
    const { getByPlaceholder } = await renderWithSearchProvider()

    await expect
      .element(getByPlaceholder(COMMAND_MENU_PLACEHOLDER))
      .not.toBeInTheDocument()
  })

  it.each([
    ['Ctrl', 'Control'],
    ['Cmd', 'Meta'],
  ] as const)(
    'opens the command menu when %s + K is pressed',
    async (_label, modifier) => {
      const screen = await renderWithSearchProvider()

      await expect
        .element(screen.getByPlaceholder(COMMAND_MENU_PLACEHOLDER))
        .not.toBeInTheDocument()

      await openCommandPalette(screen, modifier)

      await expect
        .element(screen.getByPlaceholder(COMMAND_MENU_PLACEHOLDER))
        .toBeInTheDocument()
    }
  )

  it('navigates to a top-level route and closes the palette when a nav item is selected', async () => {
    const screen = await renderWithSearchProvider()

    await openCommandPalette(screen)

    await userEvent.click(
      screen.getByRole('option', { name: 'Tasks', exact: true })
    )

    expect(mocks.navigate).toHaveBeenCalledWith({ href: '/tasks' })
    await expect
      .element(screen.getByPlaceholder(COMMAND_MENU_PLACEHOLDER))
      .not.toBeInTheDocument()
  })

  it('navigates for items inside a sidebar section', async () => {
    const screen = await renderWithSearchProvider()
    const { getByPlaceholder, getByRole } = screen

    await openCommandPalette(screen)

    // Audit lives at /monitoring/audit under the Governance section.
    await userEvent.click(getByRole('option', { name: 'Audit', exact: true }))

    expect(mocks.navigate).toHaveBeenCalledWith({ href: '/monitoring/audit' })
    await expect
      .element(getByPlaceholder(COMMAND_MENU_PLACEHOLDER))
      .not.toBeInTheDocument()
  })

  it('applies theme and closes the palette when a theme command is chosen', async () => {
    const screen = await renderWithSearchProvider()

    await openCommandPalette(screen)

    await userEvent.click(screen.getByText('Dark'))

    expect(mocks.setTheme).toHaveBeenCalledWith('dark')
    await expect
      .element(screen.getByPlaceholder(COMMAND_MENU_PLACEHOLDER))
      .not.toBeInTheDocument()
  })

  it('keeps only the Actions when nothing else matches', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({ query: '', tables: [], files: [] })
    const screen = await renderWithSearchProvider()

    await openCommandPalette(screen)

    await userEvent.fill(
      screen.getByPlaceholder(COMMAND_MENU_PLACEHOLDER),
      'zzzz-no-match-xxxx'
    )

    await expect
      .element(screen.getByText('Ask Astro about zzzz-no-match-xxxx'))
      .toBeInTheDocument()
    await expect.element(screen.getByRole('option', { name: 'Tasks', exact: true })).not.toBeInTheDocument()
    await expect.element(screen.getByText('Settings', { exact: true })).not.toBeInTheDocument()
    await expect.element(screen.getByText(/^New query on/)).not.toBeInTheDocument()
  })

  it('never offers a new query for a page result', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({ query: '', tables: [], files: [] })
    const screen = await renderWithSearchProvider()

    await openCommandPalette(screen)
    await userEvent.fill(screen.getByPlaceholder(COMMAND_MENU_PLACEHOLDER), 'Tasks')

    await expect.element(screen.getByRole('option', { name: 'Tasks', exact: true })).toBeVisible()
    await expect.element(screen.getByText('Ask Astro about Tasks')).toBeVisible()
    await expect.element(screen.getByText(/^New query on/)).not.toBeInTheDocument()
  })

  it('lists only what the governed search returns and opens a table in the explorer', async () => {
    // The server filters tables and files by the caller's role; the menu shows exactly that.
    const get = vi.spyOn(api, 'get').mockResolvedValue({
      query: 'orders',
      tables: [{ catalog: 'default_catalog', database: 'sales', name: 'orders', kind: 'TABLE', label: 'sales.orders' }],
      files: [{ id: 'f1', name: 'orders_by_city.sql', path: 'orders_by_city.sql' }],
    })
    const screen = await renderWithSearchProvider()
    await openCommandPalette(screen)
    await userEvent.fill(screen.getByPlaceholder(COMMAND_MENU_PLACEHOLDER), 'orders')

    await expect.element(screen.getByRole('option', { name: 'sales.orders', exact: true })).toBeVisible()
    await expect.element(screen.getByRole('option', { name: /orders_by_city\.sql/ })).toBeVisible()
    await expect.element(screen.getByText('Ask Astro about orders')).toBeVisible()
    await expect.element(screen.getByText('New query on sales.orders')).toBeVisible()
    expect(get).toHaveBeenCalledWith('/search?q=orders', expect.anything())

    await userEvent.click(screen.getByRole('option', { name: 'sales.orders', exact: true }))
    expect(mocks.navigate).toHaveBeenCalledWith({
      href: '/database-explorer?catalog=default_catalog&database=sales&object=orders',
    })
  })
})
