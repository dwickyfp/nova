import type { SemanticDefinition, SemanticExpression } from './semantic-views-api'

/**
 * The YAML tab (frame 15c) and Download: a stored definition as Ossie YAML
 * that imports back unchanged. Stored expressions are plain text, so they are
 * written in the dialect form the parser requires. Empty values are left out,
 * as the parser fills them in; key order is the stored order, so the same
 * version always gives byte-identical text and a Compare is meaningful.
 */

const PLAIN = /^[A-Za-z0-9_][A-Za-z0-9_.\-/ ]*$/
const RESERVED = /^(true|false|null|yes|no|on|off|~)$/i
const NUMERIC = /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/

function scalar(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  const text = String(value)
  if (text !== '' && PLAIN.test(text) && !RESERVED.test(text) && !NUMERIC.test(text) && !text.endsWith(' ')) return text
  return `'${text.replace(/'/g, "''")}'`
}

const isEmpty = (value: unknown) => value === null || value === undefined || value === ''
  || (Array.isArray(value) && value.length === 0)
  || (typeof value === 'object' && !Array.isArray(value) && Object.keys(value as object).length === 0)

const isScalar = (value: unknown) => value === null || typeof value !== 'object'

function emit(value: unknown, indent: number, out: string[], key?: string, item = false): void {
  const lead = `${' '.repeat(indent)}${item ? '- ' : ''}`
  // The column this entry's own key sits in; its children go two further.
  const column = item ? indent + 2 : indent
  const label = key === undefined ? '' : `${key}: `
  if (isScalar(value)) {
    out.push(`${lead}${label}${scalar(value)}`)
    return
  }
  if (Array.isArray(value)) {
    if (value.every(isScalar)) {
      out.push(`${lead}${label}[${value.map(scalar).join(', ')}]`)
      return
    }
    if (key !== undefined) out.push(`${lead}${key}:`)
    for (const entry of value) emit(entry, key !== undefined ? column + 2 : column, out, undefined, true)
    return
  }
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => !isEmpty(v))
  if (key !== undefined) {
    out.push(`${lead}${key}:`)
    for (const [k, v] of entries) emit(v, column + 2, out, k)
    return
  }
  entries.forEach(([k, v], index) => {
    const first = index === 0 && item
    emit(v, first ? indent : column, out, k, first)
  })
}

function dialects(expression: SemanticExpression | undefined): SemanticExpression | undefined {
  return typeof expression === 'string'
    ? { dialects: [{ dialect: 'ANSI_SQL', expression }] }
    : expression
}

function list<T>(value: T[] | undefined): T[] | undefined {
  return Array.isArray(value) ? value : undefined
}

/** Any document as YAML: a legacy original keeps its own shape. */
export function documentToYaml(value: unknown): string {
  const out: string[] = []
  emit(value, 0, out)
  return `${out.join('\n')}\n`
}

/** Ossie YAML for a stored definition, ready to import or download. */
export function definitionToYaml(definition: SemanticDefinition): string {
  const document: SemanticDefinition = {
    ...definition,
    datasets: list(definition.datasets)?.map((dataset) => ({
      ...dataset,
      fields: list(dataset.fields)?.map((field) => ({ ...field, expression: dialects(field.expression) })),
    })) ?? definition.datasets,
    metrics: list(definition.metrics)?.map((metric) => ({ ...metric, expression: dialects(metric.expression) })) ?? definition.metrics,
    named_filters: list(definition.named_filters)?.map((filter) => ({ ...filter, expression: dialects(filter.expression) })) ?? definition.named_filters,
  }
  // Defaults the parser writes back are noise in a document people read.
  const lean = JSON.parse(JSON.stringify(document, (key, value) =>
    (key === 'additivity' && value === 'additive') || (key === 'visibility' && value === 'public')
      || (key === 'grain' && value && typeof value === 'object' && Object.keys(value).length === 0) ? undefined : value))
  return documentToYaml(lean)
}

export type DiffLine = { kind: 'same' | 'added' | 'removed'; text: string }

/** A line diff by longest common subsequence; for Compare (frame 15d). */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.split('\n')
  const b = after.split('\n')
  // Long documents fall back to a positional diff rather than an n² table.
  if (a.length * b.length > 4_000_000) {
    const out: DiffLine[] = []
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
      if (a[i] === b[i]) out.push({ kind: 'same', text: a[i] })
      else {
        if (a[i] !== undefined) out.push({ kind: 'removed', text: a[i] })
        if (b[i] !== undefined) out.push({ kind: 'added', text: b[i] })
      }
    }
    return out
  }
  const table = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1])
    }
  }
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push({ kind: 'same', text: a[i] }); i += 1; j += 1 }
    else if (table[i + 1][j] >= table[i][j + 1]) { out.push({ kind: 'removed', text: a[i] }); i += 1 }
    else { out.push({ kind: 'added', text: b[j] }); j += 1 }
  }
  while (i < a.length) out.push({ kind: 'removed', text: a[i++] })
  while (j < b.length) out.push({ kind: 'added', text: b[j++] })
  return out
}

type Named = { name: string }
const names = (items: Named[] | undefined) => new Map((Array.isArray(items) ? items : []).map((item) => [item.name, item]))
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

/** What a version changed against the one before it, in a few words (frame 15d). */
export function changeSummary(before: SemanticDefinition | undefined, after: SemanticDefinition): string {
  if (!before) return 'First version'
  const parts: string[] = []
  const compare = (label: string, a: Named[] | undefined, b: Named[] | undefined) => {
    const was = names(a)
    const now = names(b)
    const added = [...now.keys()].filter((name) => !was.has(name)).length
    const removed = [...was.keys()].filter((name) => !now.has(name)).length
    const changed = [...now.keys()].filter((name) => was.has(name)
      && JSON.stringify({ ...was.get(name), synonyms: undefined }) !== JSON.stringify({ ...now.get(name), synonyms: undefined })).length
    return { label, added, removed, changed }
  }
  const fields = (definition: SemanticDefinition | undefined, only?: Set<string>) =>
    (list(definition?.datasets) ?? []).filter((dataset) => !only || only.has(dataset.name))
      .flatMap((dataset) => (list(dataset.fields) ?? []).map((field) => ({ ...field, name: `${dataset.name}.${field.name}` })))
  // A table's own fields come and go with it, so they count only on tables in both versions.
  const shared = new Set((list(before.datasets) ?? []).map((dataset) => dataset.name)
    .filter((name) => (list(after.datasets) ?? []).some((dataset) => dataset.name === name)))
  const rows = [
    compare('table', list(before.datasets)?.map((d) => ({ ...d, fields: undefined })), list(after.datasets)?.map((d) => ({ ...d, fields: undefined }))),
    compare('relationship', before.relationships, after.relationships),
    compare('metric', before.metrics, after.metrics),
    compare('dimension', fields(before, shared), fields(after, shared)),
  ]
  const added = rows.filter((row) => row.added).map((row) => plural(row.added, row.label))
  if (added.length) parts.push(`Added ${added.join(' and ')}`)
  const removed = rows.filter((row) => row.removed).map((row) => plural(row.removed, row.label))
  if (removed.length) parts.push(`Removed ${removed.join(' and ')}`)
  const changed = rows.filter((row) => row.changed).map((row) => plural(row.changed, row.label))
  if (changed.length) parts.push(`Changed ${changed.join(' and ')}`)
  // Synonyms that arrive with a new table or metric are part of adding it.
  const bothMetrics = new Set((list(before.metrics) ?? []).map((metric) => metric.name)
    .filter((name) => (list(after.metrics) ?? []).some((metric) => metric.name === name)))
  const bothFields = new Set(fields(before, shared).map((field) => field.name))
  const synonyms = (definition: SemanticDefinition) =>
    [...(list(definition.metrics) ?? []).filter((metric) => bothMetrics.has(metric.name)),
      ...fields(definition, shared).filter((field) => bothFields.has(field.name))]
      .reduce((sum, item) => sum + (item.synonyms?.length ?? 0), 0)
  const delta = synonyms(after) - synonyms(before)
  if (delta) parts.push(`${delta > 0 ? '+' : '−'}${plural(Math.abs(delta), 'synonym')}`)
  return parts.join(' · ') || 'No changes to the definition'
}
