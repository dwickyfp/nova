import { useMemo, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { Columns3, Layers, Search, Sigma, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { LoadingOverlay } from '@/components/ui/loading-overlay'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'
import { IconTile } from './lake-kit'
import { SemanticResultTable } from './semantic-view-glance'
import {
  semanticViewsApi,
  type SemanticDefinition,
  type SemanticExpression,
  type SemanticVersion,
  type SemanticViewDetail,
} from './semantic-views-api'

type Metric = NonNullable<SemanticDefinition['metrics']>[number]
type Dataset = NonNullable<SemanticDefinition['datasets']>[number]
type FieldDef = NonNullable<Dataset['fields']>[number]
type Selection = { kind: 'metric'; metric: Metric } | { kind: 'field'; field: FieldDef; dataset: string }

function expressionText(value: SemanticExpression | undefined): string {
  if (typeof value === 'string') return value
  return value?.dialects?.map((item) => `${item.dialect}: ${item.expression}`).join('\n') ?? ''
}

function contextText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value == null) return ''
  return JSON.stringify(value)
}

function formatWord(metric: Metric): string {
  const format = metric.format ? metric.format.charAt(0).toUpperCase() + metric.format.slice(1) : ''
  return format || metric.datatype || '—'
}

const TH = 'h-[30px] border-b border-border px-2.5 text-start type-caption font-normal whitespace-nowrap text-muted-foreground'
const TD = 'h-[34px] px-2.5 align-middle'

function TableShell({ children }: { children: React.ReactNode }) {
  return <div className='overflow-x-auto rounded-xl border border-border bg-surface'><table className='w-full'>{children}</table></div>
}

function SelectableRow({ selected, onSelect, label, children }: {
  selected: boolean
  onSelect: () => void
  label: string
  children: React.ReactNode
}) {
  return <tr
    aria-selected={selected}
    aria-label={label}
    tabIndex={0}
    onClick={onSelect}
    onKeyDown={(event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        onSelect()
      }
    }}
    className={cn('cursor-pointer border-b border-divider outline-none last:border-0 focus-visible:bg-subtle',
      selected ? 'bg-selected' : 'hover:bg-subtle')}
  >{children}</tr>
}

/** Kit `props`: Caption-coloured keys in a fixed column, Body values. */
function Props({ items }: { items: [string, React.ReactNode][] }) {
  const shown = items.filter(([, value]) => value !== null && value !== undefined && value !== '')
  if (!shown.length) return null
  return <dl className='grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-2.5'>
    {shown.map(([label, value]) => <div key={label} className='contents'>
      <dt className='type-body text-muted-foreground'>{label}</dt>
      <dd className='min-w-0 break-words type-body text-foreground'>{value}</dd>
    </div>)}
  </dl>
}

function Code({ children }: { children: string }) {
  return <pre className='overflow-x-auto rounded-xl border border-border bg-subtle px-3 py-2.5 font-mono text-xs leading-[18px] whitespace-pre-wrap break-words text-foreground'>{children}</pre>
}

/** 15 inspector: the selected metric or dimension, with Details, Preview and Lineage. */
function Inspector({ selection, view, version, onClose }: {
  selection: Selection
  view: SemanticViewDetail
  version: SemanticVersion
  onClose: () => void
}) {
  const live = ['ACTIVE', 'DEPRECATED'].includes(version.status)
  const name = selection.kind === 'metric' ? selection.metric.name : selection.field.name
  const preview = useMutation({
    mutationFn: () => semanticViewsApi.query(view.id, selection.kind === 'metric'
      ? { metrics: [name], dimensions: [], named_filters: [], version: version.version }
      : { metrics: [], dimensions: [name], named_filters: [], version: version.version }),
    onError: (error: Error) => toast.error(error.message),
  })

  const details = selection.kind === 'metric' ? (() => {
    const metric = selection.metric
    return <>
      {metric.description ? <p className='type-body text-foreground'>{metric.description}</p> : null}
      <Code>{expressionText(metric.expression) || 'No expression'}</Code>
      <Props items={[
        ['Format', [formatWord(metric), metric.currency, metric.unit].filter((v) => v && v !== '—').join(' · ')],
        ['Synonyms', metric.synonyms?.join(', ')],
        ['Default date', metric.default_time_dimension],
        ['Additivity', metric.additivity ? String(metric.additivity) : ''],
        ['Not additive over', metric.non_additive_dimensions?.join(', ')],
        ['Filters', metric.filters?.map(contextText).join('; ')],
        ['Visibility', metric.visibility],
        ['Governance', [metric.owner_domain, metric.authority, ...(metric.supporting_domains ?? [])].filter(Boolean).join(' · ')],
        ['Context', metric.ai_context ? contextText(metric.ai_context) : ''],
      ]} />
    </>
  })() : (() => {
    const field = selection.field
    return <>
      {field.description ? <p className='type-body text-foreground'>{field.description}</p> : null}
      <Code>{expressionText(field.expression) || field.name}</Code>
      <Props items={[
        ['Table', selection.dataset],
        ['Type', field.datatype || 'Unspecified'],
        ['Date', field.dimension?.is_time ? 'Yes' : ''],
        ['Synonyms', field.synonyms?.join(', ')],
        ['Examples', field.sample_values?.map(contextText).join(', ')],
        ['Context', field.ai_context ? contextText(field.ai_context) : ''],
      ]} />
    </>
  })()

  const lineage = selection.kind === 'metric' ? <Props items={[
    ['Table', selection.metric.base_dataset],
    ['Built from', Array.isArray(selection.metric.dependencies) ? selection.metric.dependencies.join(', ') : ''],
    ['Join path', selection.metric.preferred_relationship_path?.join(' → ')],
    ['Breakdowns', selection.metric.allowed_dimensions?.join(', ')],
    ['Grain', selection.metric.grain && Object.keys(selection.metric.grain).length ? contextText(selection.metric.grain) : ''],
  ]} /> : <Props items={[['Table', selection.dataset], ['Expression', expressionText(selection.field.expression) || selection.field.name]]} />

  return <aside aria-label={`${selection.kind === 'metric' ? 'Metric' : 'Dimension'} ${name}`}
    className='flex min-h-0 w-full shrink-0 flex-col border-border max-lg:border-t lg:w-[340px] lg:border-s'>
    <div className='flex min-h-[50px] shrink-0 items-center gap-2.5 ps-4 pe-3'>
      <IconTile icon={selection.kind === 'metric' ? Sigma : Columns3} tone={selection.kind === 'metric' ? 'green' : 'lake'} />
      <div className='flex min-w-0 flex-1 flex-col'>
        <span className='type-caption text-muted-foreground'>{selection.kind === 'metric' ? 'Metric' : 'Dimension'}</span>
        <span className='truncate type-body-medium text-foreground'>{name}</span>
      </div>
      <Button variant='ghost' size='icon-sm' aria-label='Close details' onClick={onClose}><X /></Button>
    </div>
    <Tabs defaultValue='details' className='flex min-h-0 flex-1 flex-col gap-0'>
      <TabsList className='w-full shrink-0 justify-start px-4'>
        <TabsTrigger value='details'>Details</TabsTrigger>
        <TabsTrigger value='preview'>Preview</TabsTrigger>
        <TabsTrigger value='lineage'>Lineage</TabsTrigger>
      </TabsList>
      <div className='min-h-0 flex-1 overflow-y-auto p-4'>
        <TabsContent value='details' className='flex flex-col gap-3.5'>{details}</TabsContent>
        <TabsContent value='preview' className='flex flex-col gap-3.5'>
          <p className='type-caption text-muted-foreground'>
            {live ? `Results from v${version.version} under your role.` : 'Results come from a live version. Make this version live, or choose the live version.'}
          </p>
          <Button variant='outline' className='self-start' disabled={!live || preview.isPending} onClick={() => preview.mutate()}>Show results</Button>
          {preview.isPending ? <LoadingOverlay label='Loading results' /> : null}
          {preview.data !== undefined ? <SemanticResultTable result={preview.data} /> : null}
        </TabsContent>
        <TabsContent value='lineage' className='flex flex-col gap-3.5'>{lineage}</TabsContent>
      </div>
    </Tabs>
  </aside>
}

/**
 * Frame 15: header, page tabs (Metrics, Dimensions, Relationships, Definition,
 * Versions, then the product's Overview and Try and improve), a metric table
 * and an inspector for the selected row.
 */
export function SemanticViewLayout({
  header,
  view,
  version,
  versionSelect,
  overview,
  tryPanel,
  definitionPanel,
  versionsPanel,
  status,
  tab,
  onTabChange,
}: {
  header: React.ReactNode
  view: SemanticViewDetail | undefined
  version: SemanticVersion | undefined
  versionSelect: React.ReactNode
  overview: React.ReactNode
  tryPanel: React.ReactNode
  definitionPanel: React.ReactNode
  versionsPanel: React.ReactNode
  status: React.ReactNode
  tab: string
  onTabChange: (tab: string) => void
}) {
  const definition = version?.definition
  const metrics = useMemo(() => Array.isArray(definition?.metrics) ? definition.metrics : [], [definition])
  const datasets = useMemo(() => Array.isArray(definition?.datasets) ? definition.datasets : [], [definition])
  const fields = useMemo(() => datasets.flatMap((dataset) =>
    (Array.isArray(dataset.fields) ? dataset.fields : []).map((field) => ({ field, dataset: dataset.name }))), [datasets])
  const relationships = Array.isArray(definition?.relationships) ? definition.relationships : []

  const [search, setSearch] = useState('')
  const [table, setTable] = useState('any')
  const [selected, setSelected] = useState<string | null>(null)
  const [closed, setClosed] = useState(false)

  const q = search.trim().toLowerCase()
  const shownMetrics = metrics.filter((metric) =>
    (table === 'any' || metric.base_dataset === table) &&
    (!q || [metric.name, metric.description ?? '', expressionText(metric.expression), ...(metric.synonyms ?? [])]
      .some((value) => value.toLowerCase().includes(q))))
  const shownFields = fields.filter(({ field, dataset }) =>
    (table === 'any' || dataset === table) &&
    (!q || [field.name, field.description ?? '', expressionText(field.expression), ...(field.synonyms ?? [])]
      .some((value) => value.toLowerCase().includes(q))))

  const selection: Selection | null = closed ? null : tab === 'metrics'
    ? (() => {
      const metric = shownMetrics.find((m) => m.name === selected) ?? shownMetrics[0]
      return metric ? { kind: 'metric', metric } : null
    })()
    : tab === 'dimensions'
      ? (() => {
        const hit = shownFields.find(({ field, dataset }) => `${dataset}.${field.name}` === selected) ?? shownFields[0]
        return hit ? { kind: 'field', field: hit.field, dataset: hit.dataset } : null
      })()
      : null

  const select = (key: string) => {
    setSelected(key)
    setClosed(false)
  }

  const toolbar = (placeholder: string) => <div className='flex flex-wrap items-center gap-2'>
    {/* Frame 15: the search field leads with a search icon. */}
    <div className='relative w-full sm:w-[220px]'>
      <Search aria-hidden='true' className='pointer-events-none absolute start-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground' />
      <Input type='search' aria-label={placeholder} placeholder={placeholder} value={search}
        onChange={(event) => setSearch(event.target.value)} className='h-[26px] w-full ps-7' />
    </div>
    {datasets.length > 1 ? <Select value={table} onValueChange={setTable}>
      <SelectTrigger size='sm' aria-label='Table' className='w-auto gap-1.5'>
        <span className='text-muted-foreground'>Table</span><SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value='any'>Any</SelectItem>
        {datasets.map((dataset) => <SelectItem key={dataset.name} value={dataset.name}>{dataset.name}</SelectItem>)}
      </SelectContent>
    </Select> : null}
  </div>

  const pageTabs: [string, string, number | undefined][] = [
    ['metrics', 'Metrics', metrics.length],
    ['dimensions', 'Dimensions', fields.length],
    ['relationships', 'Relationships', relationships.length],
    ['definition', 'Definition', undefined],
    ['versions', 'Versions', view?.versions.length],
    ['overview', 'Overview', undefined],
    ['try', 'Try and improve', undefined],
  ]

  return <Tabs value={tab} onValueChange={onTabChange} className='flex min-h-0 min-w-0 flex-1 flex-col gap-0 lg:flex-row'>
    <section aria-label='Semantic View details' className='flex min-h-0 min-w-0 flex-1 flex-col'>
      <div className='shrink-0 px-5 pt-4 pb-2.5'>{header}</div>
      <div className='flex shrink-0 items-center gap-2 border-b border-border px-5'>
        <TabsList className='min-w-0 flex-1 justify-start overflow-x-auto border-0 [scrollbar-width:none] [&>[role=tab]]:flex-none'>
          {pageTabs.map(([value, label, count]) => <TabsTrigger key={value} value={value}>
            {label}{count !== undefined ? <span className='type-caption font-normal text-muted-foreground tabular-nums'>{count}</span> : null}
          </TabsTrigger>)}
        </TabsList>
        {versionSelect}
      </div>
      <div className='min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-4'>
        {status}
        {view && version ? <>
          <TabsContent value='metrics' className='flex flex-col gap-4'>
            {toolbar('Search metrics')}
            {shownMetrics.length === 0 ? <EmptyState icon={Sigma} title={metrics.length ? 'No metrics match' : 'No metrics defined'}
              description={metrics.length ? 'Clear the search or choose Any table.' : 'Add metrics to the definition to let agents answer with them.'} /> :
              <TableShell>
                <thead><tr><th className={cn(TH, 'w-[200px]')}>Metric</th><th className={TH}>Definition</th><th className={cn(TH, 'w-[100px]')}>Format</th><th className={cn(TH, 'w-[120px]')}>Table</th></tr></thead>
                <tbody>{shownMetrics.map((metric) => <SelectableRow key={metric.name} label={metric.name}
                  selected={selection?.kind === 'metric' && selection.metric.name === metric.name} onSelect={() => select(metric.name)}>
                  <td className={cn(TD, 'type-body-medium text-foreground')}>{metric.name}</td>
                  <td className={cn(TD, 'max-w-0 truncate font-mono text-xs text-ink-secondary')}>{expressionText(metric.expression) || '—'}</td>
                  <td className={cn(TD, 'type-body text-foreground')}>{formatWord(metric)}</td>
                  <td className={cn(TD, 'type-body text-ink-secondary')}>{metric.base_dataset ?? '—'}</td>
                </SelectableRow>)}</tbody>
              </TableShell>}
          </TabsContent>

          <TabsContent value='dimensions' className='flex flex-col gap-4'>
            {toolbar('Search dimensions')}
            {shownFields.length === 0 ? <EmptyState icon={Columns3} title={fields.length ? 'No dimensions match' : 'No dimensions defined'}
              description={fields.length ? 'Clear the search or choose Any table.' : 'Add fields to a dataset to let people break numbers down.'} /> :
              <TableShell>
                <thead><tr><th className={cn(TH, 'w-[200px]')}>Dimension</th><th className={TH}>Expression</th><th className={cn(TH, 'w-[100px]')}>Type</th><th className={cn(TH, 'w-[120px]')}>Table</th></tr></thead>
                <tbody>{shownFields.map(({ field, dataset }) => {
                  const key = `${dataset}.${field.name}`
                  return <SelectableRow key={key} label={field.name}
                    selected={selection?.kind === 'field' && selection.dataset === dataset && selection.field.name === field.name} onSelect={() => select(key)}>
                    <td className={cn(TD, 'type-body-medium text-foreground')}>{field.name}{field.dimension?.is_time ? <span className='ms-1.5 type-caption text-muted-foreground'>date</span> : null}</td>
                    <td className={cn(TD, 'max-w-0 truncate font-mono text-xs text-ink-secondary')}>{expressionText(field.expression) || field.name}</td>
                    <td className={cn(TD, 'type-body text-foreground')}>{field.datatype || '—'}</td>
                    <td className={cn(TD, 'type-body text-ink-secondary')}>{dataset}</td>
                  </SelectableRow>
                })}</tbody>
              </TableShell>}
          </TabsContent>

          <TabsContent value='relationships' className='flex flex-col gap-4'>
            {relationships.length === 0 ? <EmptyState icon={Layers} title='No relationships defined' description='Relationships tell agents how to join the tables in this view.' /> :
              <TableShell>
                <thead><tr><th className={TH}>Relationship</th><th className={TH}>Join</th><th className={TH}>Cardinality</th><th className={TH}>Preferred</th></tr></thead>
                <tbody>{relationships.map((relationship) => <tr key={relationship.name} className='border-b border-divider last:border-0'>
                  <td className={cn(TD, 'type-body-medium text-foreground')}>{relationship.name}</td>
                  <td className={cn(TD, 'font-mono text-xs text-ink-secondary')}>{relationship.from}.{(relationship.from_columns ?? []).join(', ')} = {relationship.to}.{(relationship.to_columns ?? []).join(', ')}</td>
                  <td className={cn(TD, 'type-body text-foreground')}>{relationship.cardinality ? String(relationship.cardinality).replace(/_/g, ' ') : '—'}</td>
                  <td className={cn(TD, 'type-body text-ink-secondary')}>{relationship.preferred ? 'Yes' : '—'}</td>
                </tr>)}</tbody>
              </TableShell>}
          </TabsContent>

          <TabsContent value='definition'>{definitionPanel}</TabsContent>
          <TabsContent value='versions'>{versionsPanel}</TabsContent>
          <TabsContent value='overview'>{overview}</TabsContent>
          <TabsContent value='try'>{tryPanel}</TabsContent>
        </> : null}
      </div>
    </section>
    {view && version && selection ? <Inspector key={`${tab}-${selection.kind === 'metric' ? selection.metric.name : selection.field.name}`}
      selection={selection} view={view} version={version} onClose={() => setClosed(true)} /> : null}
  </Tabs>
}
