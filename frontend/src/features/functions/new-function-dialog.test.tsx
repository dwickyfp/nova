import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { page } from 'vitest/browser'
import { api, ApiError } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { buildFunctionSql, functionProblem, NewFunctionDialog, sampleSql, type NewFunction } from './new-function-dialog'

vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-client')>()),
  api: { get: vi.fn(), post: vi.fn() },
}))

const fiscalWeek: NewFunction = {
  name: 'fiscal_week',
  database: 'finance_db',
  schema: 'public',
  args: [
    { name: 'd', type: 'DATE', sample: '2026-11-30' },
    { name: 'week_start', type: 'VARCHAR', sample: "MON'" },
  ],
  returns: 'VARCHAR',
  callers: ['ANALYST', 'FINANCE'],
  body: "CONCAT('FY', TO_VARCHAR(DATE_PART(YEAR, d)))",
}

describe('function statements', () => {
  it('writes CREATE FUNCTION in LakeSpace SQL and one GRANT USAGE per role', () => {
    expect(buildFunctionSql(fiscalWeek)).toBe(
      [
        "CREATE FUNCTION finance_db.public.fiscal_week(d DATE, week_start VARCHAR)\nRETURNS VARCHAR\nAS $$CONCAT('FY', TO_VARCHAR(DATE_PART(YEAR, d)))$$;",
        'GRANT USAGE ON FUNCTION finance_db.public.fiscal_week TO ROLE ANALYST;',
        'GRANT USAGE ON FUNCTION finance_db.public.fiscal_week TO ROLE FINANCE;',
      ].join('\n\n'),
    )
  })

  it('never writes the old RETURNS CAST or Python forms', () => {
    const sql = buildFunctionSql({ ...fiscalWeek, returns: 'DECIMAL', args: [{ name: 'at', type: 'TIMESTAMP', sample: '' }] })
    expect(sql).toContain('(at TIMESTAMP)\nRETURNS DECIMAL(38,9)\nAS $$')
    expect(sql).not.toMatch(/RETURNS CAST|PROPERTIES|DATETIME|VARCHAR\(65533\)/)
  })

  it('quotes a body that holds $$ as a string with its quotes doubled', () => {
    const sql = buildFunctionSql({ ...fiscalWeek, callers: [], body: "CONCAT('$$', d)" })
    expect(sql).toBe("CREATE FUNCTION finance_db.public.fiscal_week(d DATE, week_start VARCHAR)\nRETURNS VARCHAR\nAS 'CONCAT(''$$'', d)';")
  })

  it('refuses a schema name that is not an identifier', () => {
    expect(functionProblem({ ...fiscalWeek, schema: 'a b' })).toBe('Name the schema with letters, numbers and underscores.')
    expect(functionProblem(fiscalWeek)).toBeNull()
  })

  it('tests the body on the sample values with quotes escaped', () => {
    expect(sampleSql(fiscalWeek)).toBe(
      "SELECT CAST((CONCAT('FY', TO_VARCHAR(DATE_PART(YEAR, d)))) AS VARCHAR) AS result\nFROM (SELECT CAST('2026-11-30' AS DATE) AS d, CAST('MON''' AS VARCHAR) AS week_start) AS sample",
    )
  })
})

function show(roles: () => Promise<unknown>) {
  vi.mocked(api.get).mockImplementation(async (url: string) => (url === '/access-control/roles' ? roles() : { databases: ['finance_db', 'sales_db'] }) as never)
  const onOpenSql = vi.fn()
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NewFunctionDialog open onOpenChange={() => {}} database='sales_db' onOpenSql={onOpenSql} />
    </QueryClientProvider>,
  )
  return onOpenSql
}

describe('NewFunctionDialog', () => {
  it('offers every role but ACCOUNTADMIN to a security admin and opens the statements', async () => {
    useAuthStore.setState((state) => ({ auth: { ...state.auth, user: { ...state.auth.user!, activeRole: 'SECURITYADMIN' } } }))
    const onOpenSql = show(async () => ({ roles: [{ name: 'ACCOUNTADMIN' }, { name: 'ANALYST' }, { name: 'FINANCE' }] }))
    await page.getByLabelText('Name', { exact: true }).fill('net_value')
    await page.getByLabelText('Body').fill('value')
    await page.getByRole('button', { name: 'Who can call it' }).click()
    await expect.element(page.getByRole('menuitemcheckbox', { name: 'ANALYST' })).toBeVisible()
    await expect.element(page.getByRole('menuitemcheckbox', { name: 'ACCOUNTADMIN' })).not.toBeInTheDocument()
    await page.getByRole('menuitemcheckbox', { name: 'FINANCE' }).click()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))

    vi.mocked(api.post).mockResolvedValue([{ success: true, rows: [['text']], columns: ['result'] }] as never)
    await page.getByRole('button', { name: 'Test with sample values' }).click()
    await expect.element(page.getByText("'text'")).toBeVisible()

    await page.getByRole('button', { name: 'Create function' }).click()
    expect(onOpenSql.mock.calls[0][0]).toBe(
      'CREATE FUNCTION sales_db.public.net_value(value VARCHAR)\nRETURNS VARCHAR\nAS $$value$$;\n\nGRANT USAGE ON FUNCTION sales_db.public.net_value TO ROLE FINANCE;',
    )
  })

  it('offers no roles when the active role cannot grant', async () => {
    show(async () => {
      throw new ApiError(403, 'forbidden', {})
    })
    await expect.element(page.getByText('Granting needs a security administrator role.')).toBeVisible()
    await expect.element(page.getByRole('button', { name: 'Who can call it' })).toBeDisabled()
  })
})
