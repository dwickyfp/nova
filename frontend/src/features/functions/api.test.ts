import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dropFunctionSql, fetchBuiltinFunctions, fetchCreatableDatabases, fetchUDFs } from './api'

const fetchMock = vi.fn()

function jsonResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
  }
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockResolvedValue(jsonResponse({}))
})

afterEach(() => {
  fetchMock.mockReset()
  vi.unstubAllGlobals()
})

function requestedUrl(index = 0) {
  return fetchMock.mock.calls[index][0] as string
}

// The client owns the /api/v1 prefix. These assertions pin the URLs the
// functions page actually sends, so a caller that repeats the prefix or keeps
// the removed /functions/builtin path fails here instead of 404ing at runtime.
describe('functions API calls', () => {
  it('lists built-in functions from the module root', async () => {
    await fetchBuiltinFunctions()

    expect(requestedUrl()).toBe('/api/v1/functions')
  })

  it('does not call the removed /functions/builtin path', async () => {
    await fetchBuiltinFunctions()

    expect(requestedUrl()).not.toContain('/builtin')
  })

  it('lists user-defined functions', async () => {
    await fetchUDFs()

    expect(requestedUrl()).toBe('/api/v1/functions/udf')
  })

  it('sends no create or delete request: those run as SQL in a worksheet', async () => {
    dropFunctionSql({ database: 'db', name: 'f', args: 'INT' })

    expect(fetchMock).not.toHaveBeenCalled()
  })

})

describe('functions response shapes', () => {
  it('keeps the category count the backend sends', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        functions: [
          {
            name: 'ABS',
            category: 'Math',
            signature: 'ABS(x)',
            return_type: 'DOUBLE',
            description: 'absolute value',
          },
        ],
        categories: [{ name: 'Math', count: 12 }],
        count: 1,
      })
    )

    const res = await fetchBuiltinFunctions()

    expect(res.categories).toEqual([{ name: 'Math', count: 12 }])
    expect(res.functions[0].category).toBe('Math')
  })

  it('reads the databases field the backend returns for the UDF filter', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        functions: [
          {
            name: 'f',
            database: 'analytics',
            function_type: 'SQL',
            scope: 'database',
            args: 'x INTEGER',
            return_type: 'VARCHAR',
            body: null,
          },
        ],
        databases: ['analytics'],
        count: 1,
      })
    )

    const res = await fetchUDFs()

    expect(res.databases).toEqual(['analytics'])
  })

  it('degrades to an empty database list when the field is absent', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ functions: [], count: 0 })
    )

    const res = await fetchUDFs()

    expect(res.databases).toEqual([])
  })
})

describe('databases for a new function', () => {
  it('offers every database the active role can use, not only those holding a function', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ roles: [], databases: ['sales', 'empty_db'], schemas: [] }))

    const databases = await fetchCreatableDatabases()

    expect(requestedUrl()).toBe('/api/v1/query/context')
    expect(databases).toEqual(['sales', 'empty_db'])
  })

  it('returns no choices when the context has none', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ roles: [] }))

    expect(await fetchCreatableDatabases()).toEqual([])
  })
})

describe('dropping a function', () => {
  it('names the overload by its argument types', () => {
    expect(dropFunctionSql({ database: 'sales', name: 'fiscal_week', args: 'DATE, VARCHAR(65533)' })).toBe(
      'DROP FUNCTION sales.fiscal_week(DATE, VARCHAR(65533));'
    )
  })

  it('drops a function without arguments', () => {
    expect(dropFunctionSql({ database: 'sales', name: 'now_utc', args: '' })).toBe('DROP FUNCTION sales.now_utc();')
  })

  it('quotes names that are not plain identifiers', () => {
    expect(dropFunctionSql({ database: 'my-db', name: 'odd`name', args: 'INT' })).toBe(
      'DROP FUNCTION `my-db`.`odd``name`(INT);'
    )
  })

  it('names a LakeSpace function by its schema, without argument types', () => {
    expect(dropFunctionSql({ database: 'sales', schema_name: 'fiscal', name: 'net_price', args: 'p DECIMAL(10,2)' })).toBe(
      'DROP FUNCTION sales.fiscal.net_price;'
    )
  })

  it('double-quotes a LakeSpace name that is not lowercase', () => {
    expect(dropFunctionSql({ database: 'Sales', schema_name: 'public', name: 'say "hi"', args: '' })).toBe(
      'DROP FUNCTION "Sales".public."say ""hi""";'
    )
  })
})
