import { mapDatatype, newId, type DraftDataset, type DraftMetric, type DraftRelationship, type SemanticDraft } from '@/features/agents/semantic-draft'
import type { ColumnInfo } from '@/features/agents/metadata-api'

/**
 * What the New semantic view dialog (frame 14a) suggests from the tables a
 * person picks: joins where one table holds another's key, a count per keyed
 * table and a sum per numeric column, and the text and date columns as
 * dimensions. Every suggestion is shown for the person to keep or drop; the
 * result is an ordinary draft the server validates before it is published.
 */

export type PickedTable = { name: string; columns: ColumnInfo[] }

export type Suggestion<T> = { key: string; label: string; detail: string; value: T }

const NUMERIC = new Set(['Integer', 'Decimal', 'Float'])

/** The table's unique key columns, as the engine reports them. */
export function keyColumns(columns: ColumnInfo[]): string[] {
  return columns.filter((column) => ['PRI', 'UNI'].includes((column.column_key ?? '').toUpperCase()))
    .map((column) => column.name)
}

/** "48.2M rows", "18,204 rows", "6 rows". */
export function rowsCaption(rows: number | null | undefined): string | null {
  if (rows === null || rows === undefined) return null
  if (rows < 1_000_000) return `${rows.toLocaleString('en-US')} rows`
  return `${new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 }).format(rows)} rows`
}

const isKeyLike = (name: string) => /(^id$|_id$|_key$)/i.test(name)

/** Joins where one picked table holds another's single-column key under the same name. */
export function suggestRelationships(tables: PickedTable[]): Suggestion<DraftRelationship>[] {
  const out: Suggestion<DraftRelationship>[] = []
  for (const to of tables) {
    const keys = keyColumns(to.columns)
    if (keys.length !== 1) continue
    const [key] = keys
    for (const from of tables) {
      if (from.name === to.name || !from.columns.some((column) => column.name === key)) continue
      // A table whose own key is the same column is the same grain, not a lookup.
      if (keyColumns(from.columns).length === 1 && keyColumns(from.columns)[0] === key) continue
      out.push({
        key: `${from.name}.${key}>${to.name}`,
        label: `${from.name}.${key} → ${to.name}.${key}`,
        detail: 'Many to one',
        value: { id: newId('r'), name: `${from.name}_${to.name}`, from: from.name, to: to.name, fromColumns: key, toColumns: key },
      })
    }
  }
  return out
}

/** A count per keyed table and a sum per numeric, non-key column. */
export function suggestMetrics(tables: PickedTable[]): Suggestion<DraftMetric>[] {
  const out: Suggestion<DraftMetric>[] = []
  for (const table of tables) {
    const keys = keyColumns(table.columns)
    if (keys.length === 1) {
      const expression = `COUNT(DISTINCT ${table.name}.${keys[0]})`
      out.push({ key: `${table.name}:count`, label: `${table.name}_count`, detail: expression,
        value: { id: newId('m'), name: `${table.name}_count`, expression, datatype: 'Integer', description: '' } })
    }
    for (const column of table.columns) {
      const datatype = mapDatatype(column.data_type)
      if (!NUMERIC.has(datatype) || keys.includes(column.name) || isKeyLike(column.name)) continue
      const expression = `SUM(${table.name}.${column.name})`
      const name = `${table.name}_total_${column.name}`
      out.push({ key: `${table.name}:${column.name}`, label: name, detail: expression,
        value: { id: newId('m'), name, expression, datatype, description: '' } })
    }
  }
  return out
}

/** Text, date and true/false columns that are not keys, as dimensions. */
export function suggestDimensions(tables: PickedTable[]): Suggestion<{ table: string; column: string }>[] {
  const out: Suggestion<{ table: string; column: string }>[] = []
  for (const table of tables) {
    for (const column of table.columns) {
      const datatype = mapDatatype(column.data_type)
      if (NUMERIC.has(datatype) || isKeyLike(column.name)) continue
      out.push({ key: `${table.name}.${column.name}`, label: `${table.name}.${column.name}`, detail: datatype,
        value: { table: table.name, column: column.name } })
    }
  }
  return out
}

/** The draft the dialog saves: every column as a field, the kept dimensions marked. */
export function buildDraft({ name, database, tables, relationships, metrics, dimensions }: {
  name: string
  database: string
  tables: PickedTable[]
  relationships: DraftRelationship[]
  metrics: DraftMetric[]
  dimensions: Set<string>
}): SemanticDraft {
  const datasets: DraftDataset[] = tables.map((table) => ({
    id: newId('d'),
    name: table.name,
    source: `${database}.${table.name}`,
    primaryKey: keyColumns(table.columns).join(', '),
    description: '',
    fields: table.columns.map((column) => {
      const datatype = mapDatatype(column.data_type)
      const dimension = dimensions.has(`${table.name}.${column.name}`)
      return {
        id: newId('f'), name: column.name, expression: column.name, datatype,
        isDimension: dimension && !['Date', 'DateTime', 'Time'].includes(datatype),
        isTimeDimension: dimension && ['Date', 'DateTime', 'Time'].includes(datatype),
        description: '',
      }
    }),
  }))
  return { name, description: '', datasets, metrics, relationships }
}
