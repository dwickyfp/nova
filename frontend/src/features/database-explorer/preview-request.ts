export const PREVIEW_LIMIT = 10

function quoteIdentifier(identifier: string) {
  return `\`${identifier.replace(/`/g, '``')}\``
}

/**
 * The preview statement. A relation in another catalog is named in full,
 * `catalog.schema.relation`, and runs without a database context: LakeSpace's
 * session database lives in its own catalog.
 */
/** A preview filter: a date column within the last N days, or a column equal to a value. */
export type PreviewFilter =
  | { column: string; kind: 'last_days'; days: number }
  | { column: string; kind: 'equals'; value: string }

const quoteString = (value: string) => `'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`

function condition(filter: PreviewFilter): string {
  const column = quoteIdentifier(filter.column)
  if (filter.kind === 'last_days') {
    const days = Math.max(1, Math.min(3650, Math.trunc(filter.days)))
    return `${column} >= DATE_SUB(CURRENT_DATE(), INTERVAL ${days} DAY)`
  }
  return `${column} = ${quoteString(filter.value)}`
}

export function previewRequest(
  catalog: string,
  database: string,
  table: string,
  options: { limit?: number; filters?: readonly PreviewFilter[] } = {},
) {
  const limit = Math.max(1, Math.min(1000, Math.trunc(options.limit ?? PREVIEW_LIMIT)))
  const filters = options.filters ?? []
  const where = filters.length ? ` WHERE ${filters.map(condition).join(' AND ')}` : ''
  const relation = `${quoteIdentifier(database)}.${quoteIdentifier(table)}`
  if (catalog && catalog !== 'default_catalog') {
    return {
      sql: `SELECT * FROM ${quoteIdentifier(catalog)}.${relation}${where} LIMIT ${limit}`,
      max_rows: limit,
    }
  }
  return {
    sql: `SELECT * FROM ${relation}${where} LIMIT ${limit}`,
    database,
    max_rows: limit,
  }
}

/** A query duration people read at a glance: `420 ms`, `5.2 s`, `2 min 42 s`. */
export function formatElapsed(ms: number) {
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return seconds ? `${minutes} min ${seconds} s` : `${minutes} min`
}
