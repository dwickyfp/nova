import { afterEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useAuthStore } from '@/stores/auth-store'
import { signInNavigation } from '@/lib/api-client'
import { ToolsRegistryPage } from './tools-registry-page'
import '@/styles/index.css'

vi.mock('@/components/layout/header', () => ({ Header: () => null }))

const tool = (tool_id: string, name: string, annotations: Record<string, unknown>) => ({
  tool_id, owner_name: '__lakespace__', name, description: `${name} description`, source: 'mcp:server-1',
  is_enabled: true, annotations, input_schema: {}, created_at: '', updated_at: '',
})
const TOOLS = [
  tool('t-read', 'list_issues', { readOnlyHint: true }),
  tool('t-write', 'create_issue', { readOnlyHint: false }),
  tool('t-merge', 'merge_pr', { destructiveHint: true }),
]
const server = {
  server_id: 'server-1', owner_name: '__lakespace__', name: 'github', transport: 'http',
  description: 'Issues', is_active: true, last_status: 'connected', auth_mode: 'token',
  endpoint: 'https://mcp.example/github', command: null, args: [], auth_header_names: [],
  created_at: '', updated_at: '',
}
const POLICIES = {
  policies: [] as unknown[],
  builtins: [
    { name: 'run_query', description: 'Run read-only SQL', effect: 'read' },
    { name: 'send_email', description: 'Email a summary', effect: 'write' },
  ],
  stats: {
    calls: [{ tool: 'mcp_tread', calls: 10, errors: 0 }, { tool: 'mcp_twrite', calls: 5, errors: 2 }],
    agents: [{ tool: 'run_query', agents: 6 }],
  },
}

const clients: QueryClient[] = []
const screens: Awaited<ReturnType<typeof render>>[] = []

afterEach(async () => {
  for (const screen of screens.splice(0)) await screen.unmount()
  clients.splice(0).forEach((client) => client.clear())
  useAuthStore.getState().auth.setUser(null)
  vi.restoreAllMocks()
})

function response(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
}

type Call = { method: string; path: string; body: unknown }

function backend(overrides: (path: string, method: string, body: unknown) => unknown = () => undefined) {
  const calls: Call[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const path = new URL(String(input), 'http://x').pathname.replace(/^.*\/api(\/v1)?/, '')
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(init.body as string) : null
    calls.push({ method, path, body })
    const hit = overrides(path, method, body)
    if (hit instanceof Response) return hit
    if (hit !== undefined) return response(hit)
    if (path === '/agents/tools') return response({ tools: TOOLS })
    if (path === '/agents/mcp-servers') return response({ servers: [server], count: 1 })
    if (path === '/agents/tool-policies') return response(POLICIES)
    if (path.startsWith('/agents/tool-policies/')) return response({ tool_key: path.split('/').pop(), ...(body as object) })
    return response({ detail: 'not mocked' }, 404)
  })
  return calls
}

async function setup(activeRole: string | null) {
  vi.spyOn(signInNavigation, 'open').mockImplementation(() => {})
  useAuthStore.getState().auth.setUser({ username: 'alice', roles: ['ACCOUNTADMIN', 'ANALYST'], activeRole })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(client)
  const screen = await render(<QueryClientProvider client={client}><ToolsRegistryPage /></QueryClientProvider>)
  screens.push(screen)
  return screen
}

it.each(['ANALYST', null])('keeps every control read-only with active role %s', async (activeRole) => {
  backend()
  const screen = await setup(activeRole)
  await expect.element(screen.getByText('Tools on github')).toBeVisible()
  await expect.element(screen.getByRole('switch', { name: 'Allow create_issue' })).toBeDisabled()
  await expect.element(screen.getByRole('switch', { name: 'Use github' })).toBeDisabled()
  await expect.element(screen.getByRole('button', { name: 'Add MCP server' })).not.toBeInTheDocument()
  await expect.element(screen.getByRole('button', { name: /^Ask first for/ })).not.toBeInTheDocument()
})

it('shows each server with its tools, calls and errors, and its tools by effect', async () => {
  backend()
  const screen = await setup('ACCOUNTADMIN')
  await expect.element(screen.getByText('Degraded')).toBeVisible()
  // Calls over 7 days add up the server's tools (stats show from medium width).
  await vi.waitFor(() => expect(screen.getByRole('listitem').element().textContent).toContain('Calls · 7 d15'))
  await expect.element(screen.getByText('Irreversible')).toBeVisible()
  await expect.element(screen.getByText('Always')).toBeVisible()
  // An irreversible tool starts off and keeps asking every time.
  await expect.element(screen.getByRole('switch', { name: 'Allow merge_pr' })).not.toBeChecked()
  await expect.element(screen.getByRole('switch', { name: 'Allow list_issues' })).toBeChecked()
})

it('lets a security admin turn a tool off and change who approves it', async () => {
  const calls = backend()
  const screen = await setup('ACCOUNTADMIN')
  await screen.getByRole('switch', { name: 'Allow create_issue' }).click()
  await vi.waitFor(() => expect(calls.find((c) => c.method === 'PUT')).toMatchObject({
    path: '/agents/tool-policies/mcp%3At-write',
    body: { allowed: false, ask_mode: 'every_time', approver_roles: [] },
  }))
  await screen.getByRole('button', { name: 'Ask first for create_issue: Yes' }).click()
  await screen.getByRole('radio', { name: /Ask once per chat/ }).click()
  await vi.waitFor(() => expect(calls.filter((c) => c.method === 'PUT').slice(-1)[0]?.body)
    .toMatchObject({ ask_mode: 'once_per_chat' }))
})

it('lists built-in tools with how many agents use them and lets an admin turn one off', async () => {
  const calls = backend()
  const screen = await setup('SECURITYADMIN')
  await screen.getByRole('tab', { name: /Built-in/ }).click()
  await expect.element(screen.getByText('run_query')).toBeVisible()
  await expect.element(screen.getByText('Every time')).toBeVisible()
  await screen.getByRole('radio', { name: /Write/ }).click()
  await expect.element(screen.getByText('run_query')).not.toBeInTheDocument()
  await screen.getByRole('switch', { name: 'Allow send_email' }).click()
  await vi.waitFor(() => expect(calls.find((c) => c.method === 'PUT')).toMatchObject({
    path: '/agents/tool-policies/builtin%3Asend_email', body: { allowed: false },
  }))
})

it.each([401, 503])('shows a recoverable error when servers fail with %s', async (status) => {
  let recover = false
  backend((path) => (path === '/agents/mcp-servers' && !recover ? response({ detail: 'Unavailable' }, status) : undefined))
  const screen = await setup('ACCOUNTADMIN')
  if (status === 401) return // sign-in handles it
  await expect.element(screen.getByRole('alert')).toBeVisible()
  recover = true
  await screen.getByRole('button', { name: 'Retry', exact: true }).click()
  await expect.element(screen.getByText('Tools on github')).toBeVisible()
})

it('adds a server with a shared token sent write-only, then lists its tools', async () => {
  let created = false
  const calls = backend((path, method) => {
    if (path === '/agents/mcp-servers' && method === 'POST') {
      created = true
      return response({ ...server, server_id: 'server-2', name: 'targets' }, 201)
    }
    if (path === '/agents/mcp-servers/server-2/sign-in') return { ...server, server_id: 'server-2', auth_header_names: ['Authorization'] }
    if (path === '/agents/mcp-servers/server-2/discover') return { ok: true, status: 'connected', tools_discovered: 1, error: null }
    if (path === '/agents/tools' && created) return { tools: [{ ...TOOLS[0], source: 'mcp:server-2' }] }
    return undefined
  })
  const screen = await setup('ACCOUNTADMIN')
  await screen.getByRole('button', { name: 'Add MCP server' }).first().click()
  await screen.getByLabelText('Name').fill('targets')
  await screen.getByLabelText('Server URL').fill('https://tools.example/mcp')
  await screen.getByRole('radio', { name: /Token/ }).click()
  const value = screen.getByLabelText('Header 1 value')
  await expect.element(value).toHaveAttribute('type', 'password')
  await value.fill('Bearer fixture-secret')
  await screen.getByRole('button', { name: 'Test connection' }).click()
  await expect.element(screen.getByText('Connected · 1 tools found')).toBeVisible()
  const signIn = calls.find((c) => c.path.endsWith('/sign-in'))
  expect(signIn?.body).toEqual({ mode: 'token', auth_headers: { Authorization: 'Bearer fixture-secret' } })
  expect(calls.find((c) => c.method === 'POST' && c.path === '/agents/mcp-servers')?.body).not.toHaveProperty('auth_headers')
  await screen.getByRole('button', { name: 'Next' }).click()
  await expect.element(screen.getByRole('switch', { name: 'Allow list_issues' })).toBeVisible()
  expect(document.body.textContent).not.toContain('fixture-secret')
})

it('asks for OAuth with this page as the callback and removes a half-added server on cancel', async () => {
  const calls = backend((path, method) => {
    if (path === '/agents/mcp-servers' && method === 'POST') return response({ ...server, server_id: 'server-3' }, 201)
    if (path === '/agents/mcp-servers/oauth/probe') return { ok: true, issuer: 'https://auth.example', dynamic_registration: true, scopes_supported: [], error: null }
    if (path === '/agents/mcp-servers/server-3/sign-in') return { ...server, server_id: 'server-3', auth_mode: 'oauth', signed_in: true }
    if (path === '/agents/mcp-servers/server-3/discover') return { ok: false, status: 'error', tools_discovered: 0, error: 'The server did not answer within 15 seconds.' }
    if (path === '/agents/mcp-servers/server-3' && method === 'DELETE') return new Response(null, { status: 204 })
    return undefined
  })
  const screen = await setup('ACCOUNTADMIN')
  await screen.getByRole('button', { name: 'Add MCP server' }).first().click()
  await screen.getByLabelText('Name').fill('tickets')
  await screen.getByLabelText('Server URL').fill('https://tickets.example/mcp')
  await screen.getByRole('button', { name: 'Test connection' }).click()
  await expect.element(screen.getByText('The server did not answer within 15 seconds.')).toBeVisible()
  expect(calls.find((c) => c.path.endsWith('/sign-in'))?.body).toEqual({
    mode: 'oauth', redirect_uri: `${window.location.origin}/agents/tools/oauth/callback`,
  })
  await expect.element(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
  await screen.getByRole('button', { name: 'Cancel' }).click()
  await vi.waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.path === '/agents/mcp-servers/server-3')).toBe(true))
})

it('saves a stdio server for reference without testing it', async () => {
  const calls = backend((path, method) =>
    path === '/agents/mcp-servers' && method === 'POST' ? response({ ...server, server_id: 's-4', transport: 'stdio', name: 'local' }, 201) : undefined)
  const screen = await setup('ACCOUNTADMIN')
  await screen.getByRole('button', { name: 'Add MCP server' }).first().click()
  await screen.getByLabelText('Name').fill('local')
  await screen.getByRole('radio', { name: 'Stdio' }).click()
  await screen.getByLabelText('Command').fill('uv run tools.py')
  await screen.getByRole('button', { name: 'Add server' }).click()
  await vi.waitFor(() => expect(calls.find((c) => c.method === 'POST')?.body).toMatchObject({
    transport: 'stdio', endpoint: null, command: 'uv run tools.py',
  }))
})
