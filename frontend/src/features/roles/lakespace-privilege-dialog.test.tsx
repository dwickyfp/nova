import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-react'
import { page, userEvent } from 'vitest/browser'
import { api } from '@/lib/api-client'
import { LakeSpacePrivilegeDialog } from './lakespace-privilege-dialog'
import { grantStatement, lakespaceKindLabel, lakespaceObjectPath, type LakeSpaceGrant } from './lakespace-privileges'
import '@/styles/index.css'

vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-client')>()),
  api: { get: vi.fn(), post: vi.fn() },
}))

const grant = (change: Partial<LakeSpaceGrant>): LakeSpaceGrant => ({
  privilege: 'SELECT', scope: 'TABLE', selector_mode: 'specific', catalog: 'sales', database: 'public',
  object_name: null, with_grant_option: false, ...change,
})

describe('LakeSpace grant statements', () => {
  // Each expected text is what users/lakespace_roles.py privilege_statement writes for the same request.
  it('names one object by database, schema and name, folding a plain name to lowercase', () => {
    expect(grantStatement('Analyst', grant({ object_name: 'Orders' })))
      .toBe('GRANT SELECT ON TABLE "sales"."public"."orders" TO ROLE "analyst";')
    expect(grantStatement('analyst', grant({ privilege: 'MONITOR', scope: 'DYNAMIC TABLE', object_name: 'daily' })))
      .toBe('GRANT MONITOR ON DYNAMIC TABLE "sales"."public"."daily" TO ROLE "analyst";')
  })

  it('writes ALL and FUTURE scopes in a database or a schema', () => {
    expect(grantStatement('analyst', grant({ privilege: 'READ', scope: 'ALL STAGE', database: null })))
      .toBe('GRANT READ ON ALL STAGES IN DATABASE "sales" TO ROLE "analyst";')
    expect(grantStatement('analyst', grant({ privilege: 'OPERATE', scope: 'FUTURE TASK', database: 'etl', with_grant_option: true })))
      .toBe('GRANT OPERATE ON FUTURE TASKS IN SCHEMA "sales"."etl" TO ROLE "analyst" WITH GRANT OPTION;')
  })

  it('names one model by what it has, with or without a schema', () => {
    expect(grantStatement('analyst', grant({ privilege: 'USAGE', scope: 'MODEL', database: null, object_name: 'churn' })))
      .toBe('GRANT USAGE ON MODEL "sales"."churn" TO ROLE "analyst";')
    expect(grantStatement('analyst', grant({ privilege: 'USAGE', scope: 'MODEL', object_name: 'churn' })))
      .toBe('GRANT USAGE ON MODEL "sales"."public"."churn" TO ROLE "analyst";')
    expect(grantStatement('analyst', grant({ privilege: 'USAGE', scope: 'FUTURE MODEL', database: null })))
      .toBe('GRANT USAGE ON FUTURE MODELS IN DATABASE "sales" TO ROLE "analyst";')
  })

  it('writes a database or a schema, quoting a name that is not plain', () => {
    expect(grantStatement('analyst', grant({ privilege: 'CREATE SCHEMA', scope: 'CATALOG', database: null })))
      .toBe('GRANT CREATE SCHEMA ON DATABASE "sales" TO ROLE "analyst";')
    expect(grantStatement('analyst', grant({ privilege: 'USAGE', scope: 'DATABASE', database: 'my schema' })))
      .toBe('GRANT USAGE ON SCHEMA "sales"."my schema" TO ROLE "analyst";')
  })
})

describe('listed LakeSpace privileges', () => {
  it('names the kind in words', () => {
    expect(['ALL TABLE', 'FUTURE STAGE', 'DYNAMIC TABLE', 'DATABASE', 'CATALOG', 'SYSTEM', 'MODEL', 'ALL MODEL'].map(lakespaceKindLabel))
      .toEqual(['All tables', 'Future stages', 'Dynamic table', 'Schema', 'Database', 'Account', 'Model', 'All models'])
  })

  it('shows the whole path, with .* for a scope', () => {
    expect(lakespaceObjectPath({ OBJECT_CATALOG: 'sales', OBJECT_DATABASE: 'public', OBJECT_NAME: 'orders', OBJECT_TYPE: 'TABLE' }))
      .toBe('sales.public.orders')
    expect(lakespaceObjectPath({ OBJECT_CATALOG: 'sales', OBJECT_DATABASE: '', OBJECT_NAME: '', OBJECT_TYPE: 'ALL STAGE' }))
      .toBe('sales.*')
    expect(lakespaceObjectPath({ OBJECT_CATALOG: '', OBJECT_DATABASE: '', OBJECT_NAME: '', OBJECT_TYPE: 'SYSTEM' }))
      .toBe('Account')
  })
})

describe('Add privilege on LakeSpace', () => {
  afterEach(async () => {
    await cleanup()
    vi.mocked(api.get).mockReset()
    vi.mocked(api.post).mockReset()
  })

  function show() {
    vi.mocked(api.get).mockImplementation(async (url: string) => {
      if (url === '/explorer/catalogs') return { catalogs: [{ name: 'sales', databases: ['public', 'etl'] }] } as never
      if (url.startsWith('/explorer/databases/public')) return { tables: [{ name: 'orders' }], views: [], materialized_views: [] } as never
      throw new Error(`unexpected ${url}`)
    })
    vi.mocked(api.post).mockResolvedValue({} as never)
    const onDone = vi.fn()
    render(
      <QueryClientProvider client={new QueryClient()}>
        <LakeSpacePrivilegeDialog role='analyst' open onOpenChange={() => {}} onDone={onDone} />
      </QueryClientProvider>,
    )
    return onDone
  }

  async function pick(label: string, option: string) {
    await userEvent.click(page.getByRole('combobox', { name: label }))
    await userEvent.click(page.getByRole('option', { name: option }))
  }

  it('grants future stages in a whole database, one GRANT per privilege', async () => {
    const onDone = show()
    await userEvent.click(page.getByRole('button', { name: 'Stage', exact: true }))
    await userEvent.click(page.getByRole('button', { name: 'Future stages' }))
    await pick('Database', 'sales')
    await pick('Schema', 'Every schema in the database')
    await userEvent.click(page.getByRole('checkbox', { name: 'WRITE' }))
    await expect.element(page.getByText('GRANT READ ON FUTURE STAGES IN DATABASE "sales" TO ROLE "analyst";')).toBeVisible()
    await expect.element(page.getByText('GRANT WRITE ON FUTURE STAGES IN DATABASE "sales" TO ROLE "analyst";')).toBeVisible()
    await userEvent.click(page.getByRole('button', { name: 'Add 2 privileges' }))
    await expect.poll(() => onDone.mock.calls.length).toBe(1)
    expect(vi.mocked(api.post).mock.calls).toEqual(['READ', 'WRITE'].map((privilege) => [
      '/users/roles/analyst/privileges',
      { privilege, scope: 'FUTURE STAGE', selector_mode: 'specific', catalog: 'sales', database: null,
        object_name: null, with_grant_option: false },
    ]))
  })

  it('grants on one table picked from the schema, with grant option', async () => {
    show()
    await pick('Database', 'sales')
    await pick('Schema', 'public')
    await pick('Table', 'orders')
    await userEvent.click(page.getByRole('switch', { name: 'Members can grant this to others' }))
    await expect.element(page.getByText('GRANT SELECT ON TABLE "sales"."public"."orders" TO ROLE "analyst" WITH GRANT OPTION;')).toBeVisible()
    await userEvent.click(page.getByRole('button', { name: 'Add privilege' }))
    await expect.poll(() => vi.mocked(api.post).mock.calls.length).toBe(1)
    expect(vi.mocked(api.post).mock.calls[0][1]).toEqual({ privilege: 'SELECT', scope: 'TABLE', selector_mode: 'specific',
      catalog: 'sales', database: 'public', object_name: 'orders', with_grant_option: true })
  })

  it('grants USAGE on one model named in the database, with no schema needed', async () => {
    show()
    await userEvent.click(page.getByRole('button', { name: 'Model', exact: true }))
    await pick('Database', 'sales')
    await userEvent.fill(page.getByRole('textbox', { name: 'Model' }), 'churn')
    await expect.element(page.getByText('GRANT USAGE ON MODEL "sales"."churn" TO ROLE "analyst";')).toBeVisible()
    await userEvent.click(page.getByRole('button', { name: 'Add privilege' }))
    await expect.poll(() => vi.mocked(api.post).mock.calls.length).toBe(1)
    expect(vi.mocked(api.post).mock.calls[0][1]).toEqual({ privilege: 'USAGE', scope: 'MODEL', selector_mode: 'specific',
      catalog: 'sales', database: null, object_name: 'churn', with_grant_option: false })
  })

  it('names a task by typing, and offers no ALL or FUTURE scope for a dynamic table', async () => {
    show()
    await userEvent.click(page.getByRole('button', { name: 'Dynamic table' }))
    await expect.element(page.getByRole('button', { name: 'All dynamic tables' })).not.toBeInTheDocument()
    await userEvent.click(page.getByRole('button', { name: 'Task', exact: true }))
    await pick('Database', 'sales')
    await pick('Schema', 'etl')
    await userEvent.fill(page.getByRole('textbox', { name: 'Task' }), 'nightly_load')
    await expect.element(page.getByText('GRANT OPERATE ON TASK "sales"."etl"."nightly_load" TO ROLE "analyst";')).toBeVisible()
    // Add stays off until every part of the target is named.
    await userEvent.clear(page.getByRole('textbox', { name: 'Task' }))
    await expect.element(page.getByRole('button', { name: 'Add privilege' })).toBeDisabled()
  })
})
