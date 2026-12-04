import { describe, expect, it } from 'vitest'
import { tableActionSql } from './helpers'

describe('tableActionSql', () => {
  it('quotes names so a table name cannot add a statement', () => {
    expect(tableActionSql({ kind: 'drop', database: 'sales_db', table: 'orders' })).toBe('DROP TABLE `sales_db`.`orders`')
    expect(tableActionSql({ kind: 'truncate', database: 'sales_db', table: 'a`b' })).toBe('TRUNCATE TABLE `sales_db`.`a``b`')
    expect(tableActionSql({ kind: 'rename', database: 'sales_db', table: 'orders' }, 'orders_old')).toBe(
      'ALTER TABLE `sales_db`.`orders` RENAME `orders_old`',
    )
  })
})
