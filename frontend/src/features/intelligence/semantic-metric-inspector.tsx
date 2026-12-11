import { formatDuration } from '@/lib/format'
import { Fragment, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { FileCode, LayoutGrid, MessageSquare, Sigma, Table, Terminal, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { LoadingOverlay } from '@/components/ui/loading-overlay'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { StatusBadge } from '@/components/ui/status-badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import { IconTile } from './lake-kit'
import { definitionToYaml } from './semantic-yaml'
import {
  semanticViewsApi,
  type MetricPlace,
  type SemanticDefinition,
  type SemanticExpression,
  type SemanticVersion,
  type SemanticViewDetail,
} from './semantic-views-api'

export type Metric = NonNullable<SemanticDefinition['metrics']>[number]

export function expressionText(value: SemanticExpression | undefined): string {
  if (typeof value === 'string') return value
  return value?.dialects?.map((item) => item.expression).join('\n') ?? ''
}

const KEYWORDS = new Set(['SELECT', 'FROM', 'WHERE', 'GROUP', 'BY', 'ORDER', 'AS', 'AND', 'OR', 'NOT', 'JOIN', 'LEFT',
  'RIGHT', 'INNER', 'OUTER', 'ON', 'LIMIT', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'DISTINCT', 'HAVING', 'WITH', 'IN',
  'IS', 'NULL', 'SEMANTIC', 'DESC', 'ASC', 'BETWEEN', 'UNION', 'ALL'])

/** SQL with keywords and functions in lake and strings in green, as the frames draw it. */
export function SqlText({ sql }: { sql: string }) {
  const out: React.ReactNode[] = []
  let last = 0
  for (const match of sql.matchAll(/('(?:[^']|'')*')|([A-Za-z_][A-Za-z0-9_]*)(\s*\()?/g)) {
    const [text, string, word, call] = match
    const at = match.index ?? 0
    if (at > last) out.push(sql.slice(last, at))
    const upper = word?.toUpperCase()
    const lake = word !== undefined && word === upper && (Boolean(call) || KEYWORDS.has(upper))
    if (string) out.push(<span key={at} className='text-code-string'>{string}</span>)
    else if (lake) out.push(<span key={at} className='text-code-keyword'>{word}</span>, call ?? '')
    else out.push(text)
    last = at + text.length
  }
  out.push(sql.slice(last))
  return <>{out.map((part, index) => typeof part === 'string' ? <Fragment key={`t${index}`}>{part}</Fragment> : part)}</>
}

/** One expression per line at its top-level plus and minus, as frame 15 shows it. */
export function prettyExpression(expression: string): string {
  let depth = 0
  let out = ''
  for (let index = 0; index < expression.length; index += 1) {
    const char = expression[index]
    if (char === '(') depth += 1
    if (char === ')') depth -= 1
    if (depth === 0 && (char === '-' || char === '+') && expression[index - 1] === ' ' && expression[index + 1] === ' ') {
      out = `${out.trimEnd()}\n  ${char}`
      continue
    }
    out += char
  }
  return out
}

function CodeBlock({ children, className }: { children: React.ReactNode; className?: string }) {
  return <pre className={cn('overflow-x-auto rounded-xl border border-border bg-subtle px-3 py-2.5 font-mono text-xs leading-[18px] whitespace-pre-wrap break-words text-foreground', className)}>{children}</pre>
}

const FORMATS: Record<string, string> = { currency: 'Currency', percent: 'Percent', number: 'Number', integer: 'Number' }

export function formatWord(metric: Metric): string {
  if (metric.format) return FORMATS[metric.format.toLowerCase()] ?? metric.format.charAt(0).toUpperCase() + metric.format.slice(1)
  return metric.datatype || '—'
}

/** "$4.81M": every value in a list shares the largest value's unit. */
export function valueFormatter(metric: Metric, values: number[]) {
  const largest = Math.max(0, ...values.map(Math.abs))
  const [scale, suffix] = largest >= 1e9 ? [1e9, 'B'] : largest >= 1e6 ? [1e6, 'M'] : largest >= 1e4 ? [1e3, 'K'] : [1, '']
  const format = (metric.format ?? '').toLowerCase()
  return (value: number) => {
    if (format === 'percent') return `${(value * 100).toFixed(1)}%`
    const text = (value / scale).toLocaleString('en-US', scale === 1
      ? { maximumFractionDigits: 2 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    if (format === 'currency') {
      const symbol = new Intl.NumberFormat('en-US', { style: 'currency', currency: metric.currency || 'USD' })
        .formatToParts(0).find((part) => part.type === 'currency')?.value ?? ''
      return `${value < 0 ? '−' : ''}${symbol}${text.replace('-', '')}${suffix}`
    }
    return `${text}${suffix}`
  }
}

function Prop({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className='flex min-h-5 items-start gap-3'>
    <dt className='w-[88px] shrink-0 type-body text-muted-foreground'>{label}</dt>
    <dd className='min-w-0 flex-1 break-words type-body text-foreground'>{children}</dd>
  </div>
}

/** Details: the name people read and the description save as a new draft version. */
function Details({ view, version, metric }: { view: SemanticViewDetail; version: SemanticVersion; metric: Metric }) {
  const queryClient = useQueryClient()
  const [label, setLabel] = useState(metric.label ?? '')
  const [description, setDescription] = useState(metric.description ?? '')
  const dirty = label !== (metric.label ?? '') || description !== (metric.description ?? '')
  const save = useMutation({
    mutationFn: () => {
      const definition: SemanticDefinition = {
        ...version.definition,
        metrics: (version.definition.metrics ?? []).map((item) => item.name !== metric.name ? item
          : { ...item, label: label.trim() || undefined, description: description.trim() }),
      }
      return semanticViewsApi.addVersion(view.id, definitionToYaml(definition), `Described ${metric.name}`)
    },
    onSuccess: async (created) => {
      toast.success(`Saved as draft version ${created.version}. Check it and make it live in Versions.`)
      await queryClient.invalidateQueries({ queryKey: ['intelligence', 'semantic'] })
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const format = [formatWord(metric), metric.format?.toLowerCase() === 'currency' ? metric.currency || 'USD' : metric.unit]
    .filter((part) => part && part !== '—').join(' · ')
  return <div className='flex flex-col gap-3.5'>
    <label className='flex flex-col gap-1.5'>
      <span className='type-caption text-muted-foreground'>Display name</span>
      <Input value={label} placeholder={metric.name} onChange={(event) => setLabel(event.target.value)} maxLength={120} />
    </label>
    <label className='flex flex-col gap-1.5'>
      <span className='type-caption text-muted-foreground'>Description</span>
      <Input value={description} placeholder='What this number means' onChange={(event) => setDescription(event.target.value)} maxLength={500} />
    </label>
    {dirty ? <div className='flex items-center gap-2'>
      <Button size='sm' disabled={save.isPending} onClick={() => save.mutate()}>Save as draft</Button>
      <Button size='sm' variant='ghost' onClick={() => { setLabel(metric.label ?? ''); setDescription(metric.description ?? '') }}>Cancel</Button>
    </div> : null}
    <CodeBlock><SqlText sql={prettyExpression(expressionText(metric.expression)) || 'No expression'} /></CodeBlock>
    <dl className='flex flex-col gap-2 pt-[5px]'>
      <Prop label='Format'>{format || '—'}</Prop>
      <Prop label='Synonyms'>{metric.synonyms?.length ? metric.synonyms.join(', ') : '—'}</Prop>
      <Prop label='Certified'>{metric.certified ? <StatusBadge tone='success'>Yes</StatusBadge> : <StatusBadge tone='neutral'>No</StatusBadge>}</Prop>
    </dl>
  </div>
}

const RANGES: [string, string][] = [
  ['previous_quarter', 'Last quarter'],
  ['current_quarter', 'This quarter'],
  ['last_12_months', 'Last 12 months'],
  ['all', 'All time'],
]

/** Preview (frame 15e): the metric by one dimension over a period, as the active role. */
function Preview({ view, version, metric, dimensions }: {
  view: SemanticViewDetail; version: SemanticVersion; metric: Metric; dimensions: string[]
}) {
  const navigate = useNavigate()
  const role = useAuthStore((state) => state.auth.user?.activeRole) ?? 'your role'
  const live = ['ACTIVE', 'DEPRECATED'].includes(version.status)
  const [dimension, setDimension] = useState(dimensions.find((name) => /region/i.test(name)) ?? dimensions[0] ?? '')
  const timed = Boolean(metric.default_time_dimension)
  const [range, setRange] = useState(timed ? 'previous_quarter' : 'all')
  const result = useQuery({
    queryKey: ['intelligence', 'semantic', view.id, 'metric-preview', version.version, metric.name, dimension, range],
    queryFn: ({ signal }) => semanticViewsApi.previewMetric(view.id, {
      metric: metric.name, dimension: dimension || null, range: range === 'all' ? null : range, version: version.version,
    }, signal),
    enabled: live,
    retry: false,
  })
  const rows = useMemo(() => {
    const data = result.data
    if (!data) return []
    const valueAt = data.columns.indexOf(metric.name)
    const labelAt = dimension ? data.columns.indexOf(dimension) : -1
    return data.rows.map((row) => ({
      label: labelAt >= 0 ? String(row[labelAt] ?? '—') : metric.label || metric.name,
      value: Number(row[valueAt >= 0 ? valueAt : row.length - 1]) || 0,
    }))
  }, [result.data, dimension, metric])
  const format = valueFormatter(metric, rows.map((row) => row.value))
  const largest = Math.max(1e-9, ...rows.map((row) => Math.abs(row.value)))

  if (!live) {
    return <p className='type-caption text-muted-foreground'>Results come from a live version. Make this version live in Versions, or open the live version.</p>
  }
  return <div className='flex flex-col gap-3'>
    <div className='flex gap-1.5'>
      <Select value={dimension || 'none'} onValueChange={(value) => setDimension(value === 'none' ? '' : value)}>
        <SelectTrigger aria-label='Break down by' className='min-w-0 flex-1'><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value='none'>Total</SelectItem>
          {dimensions.map((name) => <SelectItem key={name} value={name}>by {name}</SelectItem>)}
        </SelectContent>
      </Select>
      <Select value={range} onValueChange={setRange} disabled={!timed}>
        <SelectTrigger aria-label='Period' className='w-[120px] shrink-0'><SelectValue /></SelectTrigger>
        <SelectContent>{RANGES.map(([value, text]) => <SelectItem key={value} value={value}>{text}</SelectItem>)}</SelectContent>
      </Select>
    </div>
    {result.isPending ? <LoadingOverlay label='Loading results' /> : result.isError ? <div role='alert' className='flex flex-col items-start gap-2'>
      <p className='type-caption text-status-danger'>Could not run this preview. {result.error instanceof Error ? result.error.message : ''}</p>
      <Button size='sm' variant='outline' onClick={() => void result.refetch()}>Retry</Button>
    </div> : <>
      <p className='type-caption text-muted-foreground'>
        As {role} · {rows.length} row{rows.length === 1 ? '' : 's'}{result.data?.truncated ? ' (first rows)' : ''}
        {typeof result.data?.elapsed_ms === 'number' ? ` · ${formatDuration(result.data.elapsed_ms)}` : ''}
      </p>
      {rows.length ? <ul className='flex flex-col gap-3' aria-label={`${metric.name} by ${dimension || 'total'}`}>
        {rows.map((row) => <li key={row.label} className='flex flex-col gap-1'>
          <div className='flex h-[18px] items-center justify-between gap-3 type-body'>
            <span className='truncate text-foreground'>{row.label}</span>
            <span className='shrink-0 text-foreground tabular-nums'>{format(row.value)}</span>
          </div>
          <div className='h-1.5 overflow-hidden rounded-full bg-muted' aria-hidden='true'>
            <div className='h-full rounded-full bg-lake' style={{ width: `${Math.max(1, (Math.abs(row.value) / largest) * 100)}%` }} />
          </div>
        </li>)}
      </ul> : <p className='type-body text-muted-foreground'>No rows for this period.</p>}
      {result.data?.sql ? <>
        <CodeBlock className='max-h-48 overflow-y-auto'><SqlText sql={result.data.sql} /></CodeBlock>
        <Button size='sm' variant='outline' className='self-start'
          onClick={() => void navigate({ to: '/workspaces', search: { q: `${result.data.sql.trim()};\n` } })}>
          <Terminal />Open in a SQL file
        </Button>
      </> : null}
    </>}
  </div>
}

const PLACE: Record<MetricPlace['kind'], { icon: typeof Table; word: string }> = {
  dashboard: { icon: LayoutGrid, word: 'Dashboard' },
  agent: { icon: MessageSquare, word: 'Agent' },
  sql_file: { icon: FileCode, word: 'SQL file' },
}

function LineageCard({ icon: Icon, title, caption, current }: {
  icon: typeof Table; title: string; caption: string; current?: boolean
}) {
  return <div className={cn('flex h-10 items-center gap-2 rounded-lg border px-2.5',
    current ? 'border-lake bg-selected' : 'border-border bg-surface')}>
    <Icon aria-hidden='true' className={cn('size-3.5 shrink-0', current ? 'text-lake' : 'text-ink-secondary')} />
    <div className='flex min-w-0 flex-col'>
      <span className='truncate font-mono text-[11px] leading-[14px] text-foreground'>{title}</span>
      <span className='truncate type-caption text-muted-foreground'>{caption}</span>
    </div>
  </div>
}

const Connector = () => <div aria-hidden='true' className='mx-auto h-2.5 w-px bg-input' />

/** The tables and columns a metric reads, from its expression and the view's tables. */
export function metricSources(metric: Metric, definition: SemanticDefinition): { table: string; columns: string[] }[] {
  const datasets = new Map((definition.datasets ?? []).map((dataset) => [dataset.name, dataset]))
  const found = new Map<string, string[]>()
  for (const [, table, column] of expressionText(metric.expression).matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    const dataset = datasets.get(table)
    if (!dataset) continue
    const name = (dataset.source ?? table).split('.').slice(-2).join('.')
    const columns = found.get(name) ?? []
    if (!columns.includes(column)) columns.push(column)
    found.set(name, columns)
  }
  if (!found.size && metric.base_dataset && datasets.has(metric.base_dataset)) {
    found.set((datasets.get(metric.base_dataset)?.source ?? metric.base_dataset).split('.').slice(-2).join('.'), [])
  }
  return [...found].map(([table, columns]) => ({ table, columns }))
}

/** Lineage (frame 15f): sources, the metric, and the places that use it. */
function Lineage({ view, version, metric }: { view: SemanticViewDetail; version: SemanticVersion; metric: Metric }) {
  const role = useAuthStore((state) => state.auth.user?.activeRole) ?? 'your role'
  const places = useQuery({
    queryKey: ['intelligence', 'semantic', view.id, 'metric-places', metric.name],
    queryFn: ({ signal }) => semanticViewsApi.metricPlaces(view.id, metric.name, signal),
  })
  const sources = metricSources(metric, version.definition)
  return <div className='flex flex-col gap-3'>
    <p className='type-caption text-muted-foreground'>Where {metric.name} comes from and where it is used.</p>
    <h3 className='type-caption text-ink-secondary'>Sources</h3>
    <div className='flex flex-col gap-3'>
      {sources.length ? sources.map((source) => <LineageCard key={source.table} icon={Table} title={source.table}
        caption={source.columns.join(', ') || 'Whole table'} />) : <p className='type-caption text-muted-foreground'>No table named in its expression.</p>}
    </div>
    <Connector />
    <LineageCard icon={Sigma} title={metric.name} caption={`Metric · version ${version.version}`} current />
    <Connector />
    <h3 className='type-caption text-ink-secondary'>Used by</h3>
    {places.isPending ? <LoadingOverlay label='Loading where it is used' /> : places.isError ? <div role='alert' className='flex flex-col items-start gap-2'>
      <p className='type-caption text-status-danger'>Could not load where this metric is used.</p>
      <Button size='sm' variant='outline' onClick={() => void places.refetch()}>Retry</Button>
    </div> : <>
      <div className='flex flex-col gap-3'>
        {places.data.places.map((place) => {
          const kind = PLACE[place.kind]
          const caption = place.kind === 'dashboard' && place.widgets ? `${kind.word} · ${place.widgets} widget${place.widgets === 1 ? '' : 's'}`
            : place.kind === 'sql_file' && place.owner ? `${kind.word} · ${place.owner}` : kind.word
          return <LineageCard key={`${place.kind}-${place.id}`} icon={kind.icon} title={place.name} caption={caption} />
        })}
      </div>
      <p className='type-caption text-muted-foreground'>
        {places.data.total === 0 ? 'Nothing uses this metric yet.'
          : `${places.data.total} place${places.data.total === 1 ? '' : 's'} in total. You see the ones ${role} can open.`}
      </p>
    </>}
  </div>
}

/** Frames 15, 15e and 15f: the selected metric's inspector. */
export function MetricInspector({ view, version, metric, dimensions, tab, onTabChange, onClose }: {
  view: SemanticViewDetail
  version: SemanticVersion
  metric: Metric
  dimensions: string[]
  tab: string
  onTabChange: (tab: string) => void
  onClose: () => void
}) {
  return <aside aria-label={`Metric ${metric.name}`}
    className='flex min-h-0 w-full shrink-0 flex-col border-border max-lg:border-t lg:w-[340px] lg:border-s'>
    <div className='flex min-h-[50px] shrink-0 items-center gap-2.5 ps-4 pe-3'>
      <IconTile icon={Sigma} tone='green' />
      <div className='flex min-w-0 flex-1 flex-col'>
        <span className='type-caption text-muted-foreground'>Metric</span>
        <span className='truncate type-body-medium text-foreground'>{metric.name}</span>
      </div>
      <Button variant='ghost' size='icon-sm' aria-label='Close details' onClick={onClose}><X /></Button>
    </div>
    <Tabs value={tab} onValueChange={onTabChange} className='flex min-h-0 flex-1 flex-col gap-0'>
      <TabsList className='w-full shrink-0 justify-start px-4'>
        <TabsTrigger value='details'>Details</TabsTrigger>
        <TabsTrigger value='preview'>Preview</TabsTrigger>
        <TabsTrigger value='lineage'>Lineage</TabsTrigger>
      </TabsList>
      <div className='min-h-0 flex-1 overflow-y-auto p-4'>
        <TabsContent value='details'><Details key={`${version.version}-${metric.name}`} view={view} version={version} metric={metric} /></TabsContent>
        <TabsContent value='preview'><Preview view={view} version={version} metric={metric} dimensions={dimensions} /></TabsContent>
        <TabsContent value='lineage'><Lineage view={view} version={version} metric={metric} /></TabsContent>
      </div>
    </Tabs>
  </aside>
}
