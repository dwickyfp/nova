import { describe, expect, it } from 'vitest'
import { draftToOssieYaml } from '@/features/agents/semantic-draft'
import type { ColumnInfo } from '@/features/agents/metadata-api'
import { buildDraft, keyColumns, rowsCaption, suggestDimensions, suggestMetrics, suggestRelationships, type PickedTable } from './semantic-suggest'

const col = (name: string, data_type: string, column_key: string | null = null): ColumnInfo =>
  ({ name, data_type, column_key, ordinal_position: 1, column_type: data_type, is_nullable: 'NO', column_default: null })

const orders: PickedTable = { name: 'orders', columns: [col('order_id', 'bigint', 'PRI'), col('customer_id', 'bigint'), col('order_date', 'date'), col('amount', 'decimal(12,2)')] }
const customers: PickedTable = { name: 'customers', columns: [col('customer_id', 'bigint', 'PRI'), col('plan', 'varchar')] }
const items: PickedTable = { name: 'order_items', columns: [col('order_id', 'bigint', 'PRI'), col('line_no', 'int', 'PRI'), col('quantity', 'int')] }

describe('semantic suggestions (frame 14a)', () => {
  it('captions rows the way the frame does', () => {
    expect([48_200_000, 1_100_000, 131_000_000, 18_204, 6].map(rowsCaption))
      .toEqual(['48.2M rows', '1.1M rows', '131M rows', '18,204 rows', '6 rows'])
    expect(rowsCaption(null)).toBeNull()
  })

  it('reads keys and suggests a join only where a table holds another single key', () => {
    expect(keyColumns(items.columns)).toEqual(['order_id', 'line_no'])
    expect(suggestRelationships([orders, customers, items]).map((item) => item.label))
      .toEqual(['order_items.order_id → orders.order_id', 'orders.customer_id → customers.customer_id'])
  })

  it('suggests counts, sums and dimensions, never on keys', () => {
    expect(suggestMetrics([orders]).map((item) => [item.label, item.detail])).toEqual([
      ['orders_count', 'COUNT(DISTINCT orders.order_id)'],
      ['orders_total_amount', 'SUM(orders.amount)'],
    ])
    expect(suggestDimensions([orders, customers]).map((item) => item.label)).toEqual(['orders.order_date', 'customers.plan'])
  })

  it('builds a draft whose YAML carries the kept choices', () => {
    const draft = buildDraft({
      name: 'returns_analysis', database: 'sales_db', tables: [orders, customers],
      relationships: suggestRelationships([orders, customers]).map((item) => item.value),
      metrics: suggestMetrics([orders]).map((item) => item.value),
      dimensions: new Set(['orders.order_date']),
    })
    const yaml = draftToOssieYaml(draft)
    expect(yaml).toContain('source: sales_db.orders')
    expect(yaml).toContain('primary_key: [order_id]')
    expect(yaml).toContain("expression: 'SUM(orders.amount)'")
    expect(yaml).toContain('from_columns: [customer_id]')
    expect(draft.datasets[0].fields.find((field) => field.name === 'order_date')?.isTimeDimension).toBe(true)
    expect(draft.datasets[1].fields.find((field) => field.name === 'plan')?.isDimension).toBe(false)
  })
})
