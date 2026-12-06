import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { page, userEvent } from 'vitest/browser'
import { FunctionsGroup } from './functions-group'
import type { DatabaseObjectsResponse, ExplorerNode } from './types'

vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-client')>()),
  api: {
    get: vi.fn(async () => ({
      days: 30,
      scope: 'own',
      functions: [
        { name: 'net_revenue', queries: 182000 },
        { name: 'churn_score', queries: 1204 },
      ],
    })),
  },
}))

const child = (name: string): ExplorerNode => ({
  id: `fn-${name}`,
  label: name,
  type: 'function',
  path: ['default_catalog', 'sales_db', 'Functions', name],
  database: 'sales_db',
  metadata: [],
})
const node: ExplorerNode = {
  id: 'db-default_catalog-sales_db-functions',
  label: 'Functions',
  type: 'group',
  kind: 'function',
  path: ['default_catalog', 'sales_db', 'Functions'],
  database: 'sales_db',
  metadata: [],
  children: [child('net_revenue'), child('churn_score')],
}
const objects = {
  functions: [
    { name: 'net_revenue', routine_type: 'FUNCTION', definer: 'FINANCE', created: null, signature: 'net_revenue(DECIMAL)', return_type: 'DECIMAL', language: 'SQL' },
    { name: 'churn_score', routine_type: 'FUNCTION', definer: 'ML_ENG', created: null, signature: 'churn_score(BIGINT)', return_type: 'DOUBLE', language: 'Python' },
  ],
} as unknown as DatabaseObjectsResponse

describe('FunctionsGroup (frame 07)', () => {
  it('lists each function with its language and the statements that called it', async () => {
    const onOpenNode = vi.fn()
    await render(
      <QueryClientProvider client={new QueryClient()}>
        <FunctionsGroup node={node} objects={objects} onOpenNode={onOpenNode} />
      </QueryClientProvider>,
    )
    await expect.element(page.getByText('183K queries in 30 days')).toBeVisible()
    await expect.element(page.getByText('1 SQL · 1 Python')).toBeVisible()
    // The caller sees only their own statements, and the column says so.
    await expect.element(page.getByText('Your own queries over the last 30 days')).toBeVisible()
    await expect.element(page.getByRole('row', { name: /net_revenue/ })).toHaveTextContent(/net_revenue\(DECIMAL\)\s*SQL\s*DECIMAL\s*182K\s*FINANCE/)

    await userEvent.click(page.getByRole('tab', { name: /Python/ }))
    await expect.element(page.getByRole('row', { name: /net_revenue/ })).not.toBeInTheDocument()
    await userEvent.click(page.getByRole('row', { name: /churn_score/ }))
    expect(onOpenNode).toHaveBeenCalledWith('fn-churn_score', [node.id])
  })
})

describe('FunctionsGroup with evaluations', () => {
  it('shows Calls when the engine reports every function, and AI functions get their tab', async () => {
    const { api } = await import('@/lib/api-client')
    vi.mocked(api.get).mockResolvedValueOnce({
      days: 30,
      scope: 'all',
      functions: [
        { name: 'net_revenue', queries: 120, calls: 182000 },
        { name: 'churn_score', queries: 12, calls: 1204 },
      ],
    })
    const ai = {
      functions: [
        { ...objects.functions[0] },
        { ...objects.functions[1], language: 'AI' },
      ],
    } as unknown as DatabaseObjectsResponse
    await render(
      <QueryClientProvider client={new QueryClient()}>
        <FunctionsGroup node={node} objects={ai} />
      </QueryClientProvider>,
    )
    await expect.element(page.getByText('183K calls in 30 days')).toBeVisible()
    await expect.element(page.getByText('Calls · 30 d')).toBeVisible()
    await expect.element(page.getByRole('tab', { name: /AI/ })).toBeVisible()
    await expect.element(page.getByText('1 SQL · 1 AI')).toBeVisible()
  })
})
