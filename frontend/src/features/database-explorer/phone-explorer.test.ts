import { describe, expect, it } from 'vitest'
import { buildCatalogTree, buildDatabaseChildren } from './helpers'
import { STREAMS_AND_PIPES, drillView, levelOf } from './phone-explorer'
import type { DatabaseObjectsResponse, ExplorerNode } from './types'

const NOW = Date.now()
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()

const data: DatabaseObjectsResponse = {
  database: 'sales_db',
  tables: [
    { name: 'customers', table_model: 'PRIMARY_KEYS', engine: 'OLAP', row_count: 1.2e6, data_size: 1, create_time: null, update_time: ago(60) },
    { name: 'orders', table_model: 'DUP_KEYS', engine: 'OLAP', row_count: 48.2e6, data_size: 1, create_time: null, update_time: ago(2) },
  ],
  views: [{ name: 'v1', definer: 'A', is_updatable: 'NO' }, { name: 'v2', definer: 'A', is_updatable: 'NO' }],
  materialized_views: [{ name: 'mv_weekly_revenue', refresh_type: 'ASYNC', is_active: true, last_refresh_state: 'SUCCESS', table_rows: 1, query_rewrite_status: 'VALID' }],
  functions: [],
  pipes: [{ name: 'orders_pipe', state: 'RUNNING', target_table: 'orders', load_status: null, last_error: null, created_time: null }],
  streams: [{ name: 'orders_changes', source: 'orders', mode: 'append_only', owner_role: 'X', status: 'READABLE', created_at: null }],
  routine_loads: [],
  stages: [{ name: 'raw_stage', storage_connection: 'c', base_prefix: '', created_at: null }, { name: 'chat_uploads', storage_connection: 'c', base_prefix: '', created_at: null }],
  tasks: [{ id: 't', name: 'rollup', schedule_kind: 'cron', schedule_expr: '0 6 * * *', timezone: 'UTC', overlap_policy: null, next_run_at: null }],
  entities: [],
  semantic_views: [],
  feature_views: [],
  summary: {},
} as unknown as DatabaseObjectsResponse

function tree(): ExplorerNode[] {
  const catalog = buildCatalogTree({ name: 'default_catalog', type: 'Internal', comment: null, databases: ['sales_db'] })
  catalog.children![0].children = buildDatabaseChildren(data)
  return [catalog]
}
const cache = new Map([['default_catalog/sales_db', data]])
const labels = new Map([['catalog-default_catalog', 'LakeSpace']])
const DB = 'db-default_catalog-sales_db'

describe('drillView', () => {
  it('lists catalogs at the root without a back target', () => {
    const view = drillView(tree(), '', cache, labels, '', true)
    expect(view.parent).toBeNull()
    expect(view.sections[0].rows.map((row) => [row.title, row.sub])).toEqual([['default_catalog', '1 database · LakeSpace']])
  })

  it('shows a database as Tables and Other objects in the phone order (P2)', () => {
    const view = drillView(tree(), DB, cache, labels, '', true)
    expect(view.title).toBe('sales_db')
    expect(view.subtitle).toBe('default_catalog · database')
    expect(view.trail.map(([label]) => label)).toEqual(['Catalogs', 'default_catalog', 'sales_db'])
    expect(view.parent).toBe('catalog-default_catalog')
    const [tables, other] = view.sections
    expect(tables.label).toBe('Tables')
    expect(tables.rows.map((row) => row.sub)).toEqual(['1.2M rows · updated 1 h ago', '48.2M rows · updated 2 min ago'])
    expect(other.rows.map((row) => [row.title, row.sub])).toEqual([
      ['Views', '2 views'],
      ['Materialized views', 'mv_weekly_revenue'],
      ['Streams and pipes', '1 stream · 1 pipe'],
      ['Tasks', '1 task'],
      ['Stages', '@raw_stage · @chat_uploads'],
    ])
  })

  it('drops the update time on the tablet list (T2)', () => {
    const view = drillView(tree(), DB, cache, labels, '', false)
    expect(view.sections[0].rows[1].sub).toBe('48.2M rows')
  })

  it('filters by the search text', () => {
    const view = drillView(tree(), DB, cache, labels, 'ord', true)
    expect(view.sections[0].rows.map((row) => row.title)).toEqual(['orders'])
    expect(view.sections[1].rows.map((row) => row.title)).toEqual(['Streams and pipes'])
  })

  it('opens streams and pipes as one level', () => {
    const view = drillView(tree(), `${DB}${STREAMS_AND_PIPES}`, cache, labels, '', true)
    expect(view.sections[0].rows.map((row) => row.title)).toEqual(['orders_changes', 'orders_pipe'])
    expect(view.parent).toBe(DB)
  })

  it("returns an object's database as its list level", () => {
    expect(levelOf(tree(), 'default_catalog-sales_db-table-orders')).toBe(DB)
    expect(levelOf(tree(), 'catalog-default_catalog')).toBe('catalog-default_catalog')
    expect(levelOf(tree(), 'missing')).toBe('')
  })
})
