import { api } from '@/lib/api-client'

/**
 * Read-only metadata the Agent Studio builders need: the databases a user can
 * pick (`catalog.database`), and the tables and columns inside one. Reuses the Database Explorer
 * endpoints rather than a second metadata path, so RBAC and caching are shared.
 */

export type CatalogInfo = {
  name: string
  type: string
  comment: string | null
  databases: string[]
}

/** The system database is LakeSpace's own; it is never a valid agent/semantic target. */
export const EXCLUDED_DATABASES = ['LAKESPACE_SYSTEM', 'information_schema', '_statistics_']

export type TableSummary = {
  name: string
  table_model: string | null
  engine: string | null
  row_count: number | null
  data_size: number | null
  create_time: string | null
}

export type DatabaseObjects = {
  database: string
  tables: TableSummary[]
  views: { name: string }[]
}

export type ColumnInfo = {
  name: string
  ordinal_position: number
  data_type: string
  column_type: string | null
  is_nullable: string | null
  column_key: string | null
  column_default: string | null
}

export type TableDetail = {
  database: string
  table: string
  columns: ColumnInfo[]
}

/**
 * A picker's database: an engine catalog and one of its databases, written
 * `catalog.database` (`lake.sales`). Neither part holds a dot, so the first
 * dot splits them.
 */
export function splitDatabase(qualified: string): { catalog: string; database: string } {
  const dot = qualified.indexOf('.')
  return dot < 0
    ? { catalog: '', database: qualified }
    : { catalog: qualified.slice(0, dot), database: qualified.slice(dot + 1) }
}

function catalogQuery(catalog: string): string {
  return catalog ? `?catalog=${encodeURIComponent(catalog)}` : ''
}

export const metadataApi = {
  /**
   * Every database the active role can see, in every catalog it can see,
   * as `catalog.database`, without LakeSpace's own and the engine's
   * information schemas. Sorted, so the dropdown order is stable.
   */
  async listDatabases(includeSystem = false, signal?: AbortSignal): Promise<string[]> {
    const response = await api.get<{ catalogs: CatalogInfo[] }>('/explorer/catalogs', signal)
    return response.catalogs
      .flatMap((catalog) => (catalog.databases ?? [])
        .filter((db) => includeSystem
          ? !['information_schema', '_statistics_'].includes(db)
          : !EXCLUDED_DATABASES.includes(db))
        .map((db) => `${catalog.name}.${db}`))
      .sort((a, b) => a.localeCompare(b))
  },

  /** The tables and views of a `catalog.database`; `database` comes back as given. */
  async listTables(qualified: string, signal?: AbortSignal): Promise<DatabaseObjects> {
    const { catalog, database } = splitDatabase(qualified)
    const objects = await api.get<DatabaseObjects>(
      `/explorer/databases/${encodeURIComponent(database)}${catalogQuery(catalog)}`, signal,
    )
    return { ...objects, database: qualified }
  },

  /** The columns of one table of a `catalog.database`. */
  getTableDetail(qualified: string, table: string): Promise<TableDetail> {
    const { catalog, database } = splitDatabase(qualified)
    return api.get<TableDetail>(
      `/explorer/databases/${encodeURIComponent(database)}/tables/${encodeURIComponent(table)}`
        + catalogQuery(catalog),
    )
  },
}
