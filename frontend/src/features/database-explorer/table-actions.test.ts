import { describe, expect, it } from 'vitest'
import { tableActionSql } from './helpers'

describe('tableActionSql', () => {
  it('quotes names so a table name cannot add a statement', () => {
    const table = { catalog: 'lake', database: 'sales_db' }
    expect(tableActionSql({ kind: 'drop', ...table, table: 'orders' })).toBe('DROP TABLE "lake"."sales_db"."orders"')
    expect(tableActionSql({ kind: 'truncate', ...table, table: 'a"b' })).toBe('TRUNCATE TABLE "lake"."sales_db"."a""b"')
    expect(tableActionSql({ kind: 'rename', ...table, table: 'orders' }, 'orders_old')).toBe(
      'ALTER TABLE "lake"."sales_db"."orders" RENAME TO "orders_old"',
    )
  })
})
