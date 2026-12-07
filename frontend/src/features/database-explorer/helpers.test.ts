import { describe, expect, it } from 'vitest'
import {
  EMPTY_LABEL,
  LOADING_LABEL,
  NATIVE_OBJECT_GROUPS,
  buildCatalogTree,
  buildDatabaseChildren,
  catalogObjectGroups,
  catalogSourceLabel,
  collectMatchingAncestorIds,
  compactCount,
  formatModel,
} from './helpers'
import type { CatalogInfo, DatabaseObjectsResponse, ExplorerNode } from './types'

const catalog = (name: string, databases: string[]): CatalogInfo => ({
  name,
  type: name === 'default_catalog' ? 'Internal' : 'Iceberg',
  comment: null,
  databases,
})

describe('buildCatalogTree', () => {
  it('tags database nodes with their catalog', () => {
    const tree = buildCatalogTree(catalog('iceberg_lake', ['sales']))
    const db = tree.children?.[0]
    expect(db?.catalog).toBe('iceberg_lake')
    expect(db?.database).toBe('sales')
  })

  it('does not collide when two catalogs expose the same database name', () => {
    const internal = buildCatalogTree(catalog('default_catalog', ['sales']))
    const external = buildCatalogTree(catalog('iceberg_lake', ['sales']))
    expect(internal.children?.[0].id).not.toBe(external.children?.[0].id)
  })

  it('labels the internal catalog by its name', () => {
    const tree = buildCatalogTree(catalog('default_catalog', []))
    expect(tree.label).toBe('default_catalog')
  })
})

describe('tree labels', () => {
  it('sorts declared groups into tree order and names the internal source LakeSpace', () => {
    expect(catalogObjectGroups({ ...catalog('default_catalog', []), object_groups: ['tasks', 'tables', 'functions'] }))
      .toEqual(['tables', 'tasks', 'functions'])
    expect(catalogSourceLabel(catalog('default_catalog', []))).toBe('LakeSpace')
    expect(compactCount(48_210_904)).toBe('48M')
    expect(compactCount(1_204_330)).toBe('1.2M')
    expect(compactCount(48_210_904, true)).toBe('48.2M')
    expect(compactCount(148_210_904, true)).toBe('148M')
    expect(compactCount(6)).toBe('6')
  })

  it('names a table model in sentence case', () => {
    expect(formatModel('DUPLICATE_KEYS')).toBe('Duplicate key')
    expect(formatModel('DUP_KEYS')).toBe('Duplicate key')
    expect(formatModel('PRIMARY_KEYS')).toBe('Primary key')
    expect(formatModel('SOME_OTHER_MODEL')).toBe('Some other model')
    expect(formatModel(null)).toBe('Unknown')
  })
})

describe('collectMatchingAncestorIds', () => {
  const leaf = (
    id: string,
    label: string,
    type: ExplorerNode['type'] = 'table',
  ): ExplorerNode => ({ id, label, type, path: [label], metadata: [] })

  const group = (id: string, label: string, children: ExplorerNode[]): ExplorerNode => ({
    id,
    label,
    type: 'group',
    path: [label],
    metadata: [],
    children,
  })

  const tree: ExplorerNode[] = [
    {
      id: 'catalog-default_catalog',
      label: 'LakeSpace Catalog',
      type: 'catalog',
      path: ['LakeSpace Catalog'],
      metadata: [],
      children: [
        {
          id: 'db-default_catalog-analytics',
          label: 'analytics',
          type: 'database',
          path: ['LakeSpace Catalog', 'analytics'],
          metadata: [],
          children: [
            group('analytics-tables', 'Tables', [
              leaf('analytics-table-monthly_revenue', 'monthly_revenue'),
              leaf('analytics-table-orders', 'orders'),
            ]),
            group('analytics-views', 'Views', []),
          ],
        },
      ],
    },
  ]

  it('returns every ancestor on the path to a matching leaf', () => {
    const ids = collectMatchingAncestorIds(tree, 'monthl')
    expect(ids.has('catalog-default_catalog')).toBe(true)
    expect(ids.has('db-default_catalog-analytics')).toBe(true)
    expect(ids.has('analytics-tables')).toBe(true)
    // The leaf itself needs no expand, and non-matching branches stay closed.
    expect(ids.has('analytics-table-monthly_revenue')).toBe(false)
    expect(ids.has('analytics-views')).toBe(false)
  })

  it('matches on the node label case-insensitively', () => {
    const ids = collectMatchingAncestorIds(tree, 'monthly')
    expect(ids.has('analytics-tables')).toBe(true)
  })

  it('keeps ancestors closed when nothing matches', () => {
    expect(collectMatchingAncestorIds(tree, 'nope').size).toBe(0)
  })

  it('ignores placeholder rows', () => {
    const placeholderTree: ExplorerNode[] = [
      {
        id: 'catalog-external',
        label: 'external',
        type: 'catalog',
        path: ['external'],
        metadata: [],
        children: [group('db-loading', LOADING_LABEL, [])],
      },
    ]
    expect(collectMatchingAncestorIds(placeholderTree, 'loading').size).toBe(0)
  })
})


const objects = (overrides: Partial<DatabaseObjectsResponse> = {}): DatabaseObjectsResponse =>
  ({
    database: 'public',
    tables: [{ name: 'orders', table_model: null, engine: 'Partitioned table', row_count: null,
      data_size: null, create_time: null }],
    views: [{ name: 'jakarta_orders', definer: null, is_updatable: null }],
    materialized_views: [{ name: 'city_totals', refresh_type: null, is_active: null,
      last_refresh_state: null, table_rows: null }],
    functions: [],
    pipes: [],
    stages: [],
    tasks: [],
    entities: [],
    semantic_views: [],
    feature_views: [],
    ...overrides,
  }) as DatabaseObjectsResponse

describe('buildDatabaseChildren', () => {
  it('shows a source catalog only its data groups, each node tagged with the catalog', () => {
    const groups = catalogObjectGroups({
      ...catalog('pg_shop', ['public']),
      object_groups: ['tables', 'views', 'materialized_views'],
    })
    const children = buildDatabaseChildren(objects(), 'pg_shop', groups)
    expect(children.map((g) => g.label)).toEqual(['Tables', 'Views', 'Materialized views'])
    const leaves = children.flatMap((g) => g.children ?? [])
    expect(leaves.map((n) => [n.type, n.label, n.catalog])).toEqual([
      ['table', 'orders', 'pg_shop'],
      ['view', 'jakarta_orders', 'pg_shop'],
      ['materialized_view', 'city_totals', 'pg_shop'],
    ])
    // A source table names its source's kind, not LakeSpace's table model.
    expect(leaves[0].metadata).toEqual([{ label: 'Kind', value: 'Partitioned table' }])
  })

  it('keeps every LakeSpace group, in tree order, for the internal catalog', () => {
    const children = buildDatabaseChildren(objects(), 'default_catalog', NATIVE_OBJECT_GROUPS)
    expect(children.map((g) => g.label)).toEqual([
      'Tables', 'Views', 'Materialized views', 'Streams', 'Pipes', 'Routine loads', 'Stages', 'Tasks',
      'Functions', 'Semantic views', 'Entities', 'Feature views',
    ])
    // An older backend sends no streams or routine loads: the groups show empty.
    expect(children.find((g) => g.label === 'Streams')?.children?.[0].label).toBe(EMPTY_LABEL)
    expect(children.find((g) => g.label === 'Pipes')?.children?.[0].label).toBe(EMPTY_LABEL)
  })

  it('falls back by catalog when the backend sends no groups', () => {
    expect(catalogObjectGroups(catalog('default_catalog', []))).toEqual(NATIVE_OBJECT_GROUPS)
    expect(catalogObjectGroups(catalog('legacy_lake', []))).toEqual([
      'tables', 'views', 'materialized_views',
    ])
  })
})

describe('function helpers (frames 04p and 07)', () => {
  it('prints usage counts compact from 10,000', async () => {
    const { usageCount } = await import('./helpers')
    expect([6410, 21000, 182000, 1_240_000].map(usageCount)).toEqual(['6,410', '21K', '182K', '1.24M'])
  })

  it('reads the language from the function properties', async () => {
    const { functionLanguage } = await import('./helpers')
    expect(functionLanguage({ properties: '{"type":"Python","file":"x.py"}' })).toBe('Python')
    expect(functionLanguage({ properties: '{"file":"udf.jar"}' })).toBe('Java')
    expect(functionLanguage({ properties: null })).toBe('SQL')
  })

  it('reads parameter names from CREATE FUNCTION, nested types included', async () => {
    const { parameterNames } = await import('./helpers')
    expect(parameterNames('CREATE FUNCTION db.f(amount DECIMAL(18, 2), d DATE)\nRETURNS DECIMAL')).toEqual(['amount', 'd'])
    expect(parameterNames(null)).toEqual([])
  })
})

describe('semanticViewIdOf (frame 04q)', () => {
  it('reads the Semantic View ID after the group marker', async () => {
    const { semanticViewIdOf } = await import('./helpers')
    const node = { id: 'db-default_catalog-sales_db-semantic_views-sv-1', label: 'sales_analytics', type: 'semantic_view', path: [], metadata: [] } as const
    expect(semanticViewIdOf({ ...node, metadata: [], path: [] })).toBe('sv-1')
  })
})
