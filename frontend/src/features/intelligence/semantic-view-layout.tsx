import { useMemo, useState } from 'react'
import { useQueries, useQuery } from '@tanstack/react-query'
import { Columns3, Plus, Search, Sigma } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { StatusBadge } from '@/components/ui/status-badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import type { TableAccessResponse } from '@/features/database-explorer/types'
import { AppliedFilterChip, FilterChip } from '@/features/native-dataviz/lake-kit'
import { api } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import { Tag, TablePager } from './lake-kit'
import { MetricInspector, expressionText, formatWord } from './semantic-metric-inspector'
import { RelationshipsTab } from './semantic-relationships'
import { VersionsTab } from './semantic-versions-tab'
import { YamlTab } from './semantic-yaml-tab'
import {
  semanticViewsApi,
  type SemanticDefinition,
  type SemanticVersion,
  type SemanticViewDetail,
} from './semantic-views-api'

type Dataset = NonNullable<SemanticDefinition['datasets']>[number]
type FieldDef = NonNullable<Dataset['fields']>[number]

const TIME_TYPES = new Set(['date', 'time', 'datetime', 'datetimetz', 'timestamp'])

/** The server's rule (SemanticFieldIR): a dimension unless it is marked a fact. */
function isDimension(field: FieldDef): boolean {
  const kind = String(field.kind ?? '').toLowerCase()
  const time = Boolean(field.dimension?.is_time) || TIME_TYPES.has(String(field.datatype ?? '').toLowerCase())
  return kind === 'dimension' || (kind !== 'fact' && (field.dimension != null || time))
}

/** Text, Date, Number or True or false, from the declared type. */
function typeWord(field: FieldDef): string {
  const type = String(field.datatype ?? '').toLowerCase()
  if (field.dimension?.is_time || TIME_TYPES.has(type) || /date|time/.test(type)) return 'Date'
  if (/bool/.test(type)) return 'True or false'
  if (/int|decimal|float|double|number|numeric/.test(type)) return 'Number'
  return type ? 'Text' : '—'
}

/** `table.column` for a plain column, else the expression as written. */
function columnText(field: FieldDef, dataset: string): string {
  const expression = expressionText(field.expression) || field.name
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(expression) ? `${dataset}.${expression}` : expression
}

type Access = 'Everyone' | 'Masked' | 'Row filter'
const ACCESS_TONE = { Everyone: 'neutral', Masked: 'warning', 'Row filter': 'info' } as const

const TH = 'h-[30px] border-b border-border px-2.5 text-start type-caption font-normal whitespace-nowrap text-muted-foreground'
const TD = 'h-[34px] px-2.5 align-middle'

/** Frame 15 draws six metric rows: a longer list scrolls inside that height under a fixed header. */
const SCROLL_ROWS = 6
/** Frame 15a draws eight dimension rows above its pager. */
const DIMENSION_ROWS = 8
const STICKY = 'sticky top-0 z-[1] bg-surface shadow-[inset_0_-1px_0_var(--color-border)]'

function TableShell({ children, footer, rows, onScroll }: {
  children: React.ReactNode; footer?: React.ReactNode; rows?: number; onScroll?: (first: number) => void
}) {
  return <div className='overflow-hidden rounded-xl border border-border bg-surface'>
    <div className={rows ? 'overflow-auto overscroll-contain' : 'overflow-x-auto'}
      onScroll={onScroll ? (event) => onScroll(Math.floor(event.currentTarget.scrollTop / 34)) : undefined}
      style={rows ? { maxHeight: 30 + rows * 34 } : undefined}><table className='w-full min-w-[640px]'>{children}</table></div>
    {footer}
  </div>
}

function SearchField({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return <div className='relative w-full sm:w-[220px]'>
    <Search aria-hidden='true' className='pointer-events-none absolute start-2 top-1/2 size-[13px] -translate-y-1/2 text-muted-foreground' />
    <Input type='search' aria-label={label} placeholder={label} value={value}
      onChange={(event) => onChange(event.target.value)} className='h-[26px] w-full rounded-(--radius-nav) border-shell ps-[27px]' />
  </div>
}

/** An applied filter chip that opens its options, as frames 15 and 15a draw "Table Any ×". */
function ChoiceChip({ name, value, anyLabel, options, onChange }: {
  name: string; value: string | null; anyLabel: string; options: string[]; onChange: (value: string | null) => void
}) {
  const [open, setOpen] = useState(false)
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverAnchor asChild><span className='inline-flex'>
      <AppliedFilterChip name={name} value={value ?? anyLabel} onClick={() => setOpen(true)}
        onClear={() => onChange(null)} clearLabel={`Clear the ${name.toLowerCase()} filter`} />
    </span></PopoverAnchor>
    <PopoverContent align='start' className='w-[200px] p-1'>
      <ul role='listbox' aria-label={name}>
        {[null, ...options].map((option) => <li key={option ?? '*'} role='option' aria-selected={option === value}>
          <button type='button' onClick={() => { onChange(option); setOpen(false) }}
            className={cn('flex h-7 w-full items-center rounded-md px-2 text-start type-body hover:bg-subtle', option === value && 'bg-selected')}>
            {option ?? anyLabel}
          </button>
        </li>)}
      </ul>
    </PopoverContent>
  </Popover>
}

function OptionsChip({ label, options, onPick }: { label: string; options: string[]; onPick: (value: string) => void }) {
  const [open, setOpen] = useState(false)
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverAnchor asChild><span className='inline-flex'>
      <FilterChip label={label} aria-haspopup='listbox' aria-expanded={open} onClick={() => setOpen(true)} />
    </span></PopoverAnchor>
    <PopoverContent align='start' className='w-[180px] p-1'>
      <ul role='listbox' aria-label={label}>
        {options.map((option) => <li key={option} role='option' aria-selected={false}>
          <button type='button' onClick={() => { onPick(option); setOpen(false) }}
            className='flex h-7 w-full items-center rounded-md px-2 text-start type-body hover:bg-subtle'>{option}</button>
        </li>)}
      </ul>
    </PopoverContent>
  </Popover>
}

/** Each dimension's access for the caller's role, from the Data Access rules on its table. */
function useDimensionAccess(datasets: Dataset[], database: string | undefined) {
  const tables = datasets.map((dataset) => {
    const parts = String(dataset.source ?? '').split('.')
    return { name: dataset.name, database: parts.length >= 2 ? parts[parts.length - 2] : database, table: parts[parts.length - 1] || dataset.name }
  })
  const results = useQueries({
    queries: tables.map((item) => ({
      queryKey: ['explorer', 'access', item.database, item.table],
      queryFn: ({ signal }: { signal: AbortSignal }) => api.get<TableAccessResponse>(
        `/explorer/databases/${encodeURIComponent(item.database ?? '')}/tables/${encodeURIComponent(item.table)}/access`, signal),
      enabled: Boolean(item.database),
      retry: false,
      staleTime: 60_000,
    })),
  })
  return (dataset: string, field: FieldDef): Access | null => {
    const index = tables.findIndex((item) => item.name === dataset)
    const rules = results[index]?.data?.rules
    if (!Array.isArray(rules)) return null
    const column = /^[A-Za-z_][A-Za-z0-9_]*$/.test(expressionText(field.expression)) ? expressionText(field.expression) : field.name
    const mentions = (target: string) => new RegExp(`\\b${column}\\b`, 'i').test(target)
    if (rules.some((rule) => rule.kind === 'mask' && mentions(rule.target))) return 'Masked'
    if (rules.some((rule) => rule.kind === 'row_filter' && mentions(rule.target))) return 'Row filter'
    return 'Everyone'
  }
}

/**
 * Frames 15 to 15f: header, the tabs Metrics, Dimensions, Relationships, YAML
 * and Versions (then the product's Overview and Try and improve), and the
 * selected metric's inspector on Metrics.
 */
export function SemanticViewLayout({
  header,
  view,
  version,
  overview,
  tryPanel,
  status,
  tab,
  onTabChange,
  inspectorTab,
  onInspectorTabChange,
  editing,
  onEditingChange,
  onSelectVersion,
}: {
  header: React.ReactNode
  view: SemanticViewDetail | undefined
  version: SemanticVersion | undefined
  overview: React.ReactNode
  tryPanel: React.ReactNode
  status: React.ReactNode
  tab: string
  onTabChange: (tab: string) => void
  inspectorTab: string
  onInspectorTabChange: (tab: string) => void
  editing: boolean
  onEditingChange: (editing: boolean) => void
  onSelectVersion: (version: number) => void
}) {
  const definition = version?.definition
  const metrics = useMemo(() => Array.isArray(definition?.metrics) ? definition.metrics : [], [definition])
  const datasets = useMemo(() => Array.isArray(definition?.datasets) ? definition.datasets : [], [definition])
  const dimensions = useMemo(() => {
    const all = datasets.flatMap((dataset) =>
      (Array.isArray(dataset.fields) ? dataset.fields : []).map((field) => ({ field, dataset: dataset.name })))
    return all.filter(({ field }) => isDimension(field))
  }, [datasets])
  const relationships = Array.isArray(definition?.relationships) ? definition.relationships : []
  const usage = useQuery({
    queryKey: ['intelligence', 'semantic', view?.id, 'metric-usage'],
    queryFn: ({ signal }) => semanticViewsApi.metricUsage(view?.id ?? '', signal),
    enabled: Boolean(view?.id),
  })
  const access = useDimensionAccess(datasets, view?.database_name)

  const [search, setSearch] = useState('')
  const [table, setTable] = useState<string | null>(null)
  const [type, setType] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [closed, setClosed] = useState(false)
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState(50)
  const [scrolled, setScrolled] = useState({ key: '', first: 0 })

  const q = search.trim().toLowerCase()
  const shownMetrics = metrics.filter((metric) =>
    (!table || metric.base_dataset === table || expressionText(metric.expression).includes(`${table}.`)) &&
    (!q || [metric.name, metric.label ?? '', metric.description ?? '', expressionText(metric.expression), ...(metric.synonyms ?? [])]
      .some((value) => value.toLowerCase().includes(q))))
  const shownDimensions = dimensions.filter(({ field, dataset }) =>
    (!table || dataset === table) && (!type || typeWord(field) === type) &&
    (!q || [field.name, field.description ?? '', expressionText(field.expression), ...(field.synonyms ?? [])]
      .some((value) => value.toLowerCase().includes(q))))
  const pages = Math.max(1, Math.ceil(shownDimensions.length / pageSize))
  const pageIndex = Math.min(page, pages - 1)
  const pageRows = shownDimensions.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize)
  // "Showing" names the rows in view in the scrolling body; a new page or filter starts at its top.
  const shellKey = `${pageIndex}:${pageSize}:${q}:${table}:${type}`
  const firstRow = scrolled.key === shellKey ? scrolled.first : 0
  const inView = Math.min(firstRow, Math.max(0, pageRows.length - DIMENSION_ROWS))
  const shownFrom = pageIndex * pageSize + inView + 1
  const shownTo = pageIndex * pageSize + Math.min(pageRows.length, inView + DIMENSION_ROWS)

  const metric = closed || tab !== 'metrics' ? null : shownMetrics.find((item) => item.name === selected) ?? shownMetrics[0] ?? null
  const tables = datasets.map((dataset) => dataset.name)
  const edit = () => { onEditingChange(true); onTabChange('yaml') }

  const pageTabs: [string, string, number | undefined][] = [
    ['metrics', 'Metrics', metrics.length],
    ['dimensions', 'Dimensions', dimensions.length],
    ['relationships', 'Relationships', relationships.length],
    ['yaml', 'YAML', undefined],
    ['versions', 'Versions', undefined],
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
      </div>
      <div className={cn('min-h-0 flex-1', tab === 'yaml' ? 'flex flex-col' : 'overflow-y-auto overscroll-contain px-6 py-4')}>
        {status}
        {view && version ? <>
          <TabsContent value='metrics' className='flex flex-col gap-4'>
            <div className='flex flex-wrap items-center gap-2'>
              <SearchField label='Search metrics' value={search} onChange={setSearch} />
              <ChoiceChip name='Table' value={table} anyLabel='Any' options={tables} onChange={setTable} />
            </div>
            {shownMetrics.length === 0 ? <EmptyState icon={Sigma} title={metrics.length ? 'No metrics match' : 'No metrics defined'}
              description={metrics.length ? 'Clear the search or the table filter.' : 'Add metrics to the definition to let agents answer with them.'} /> :
              <TableShell rows={SCROLL_ROWS}>
                <thead><tr>
                  <th className={cn(TH, STICKY, 'w-[200px]')}>Metric</th><th className={cn(TH, STICKY)}>Definition</th>
                  <th className={cn(TH, STICKY, 'w-[110px]')}>Format</th><th className={cn(TH, STICKY, 'w-[100px] text-end')}>Used in</th>
                </tr></thead>
                <tbody>{shownMetrics.map((item) => {
                  const active = metric?.name === item.name
                  const count = usage.data?.[item.name]
                  return <tr key={item.name} aria-selected={active} aria-label={item.name} tabIndex={0}
                    onClick={() => { setSelected(item.name); setClosed(false) }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelected(item.name); setClosed(false) }
                    }}
                    className={cn('cursor-pointer border-b border-divider outline-none last:border-0 focus-visible:bg-subtle',
                      active ? 'bg-selected' : 'hover:bg-subtle')}>
                    <td className={cn(TD, 'type-body-medium text-foreground')}>{item.name}</td>
                    <td className={cn(TD, 'max-w-0 truncate font-mono text-[11px] text-ink-secondary')}>{expressionText(item.expression) || '—'}</td>
                    <td className={cn(TD, 'type-body text-foreground')}>{formatWord(item)}</td>
                    <td className={cn(TD, 'text-end type-body text-foreground tabular-nums')}>{count === undefined ? '—' : count}</td>
                  </tr>
                })}</tbody>
              </TableShell>}
          </TabsContent>

          <TabsContent value='dimensions' className='flex flex-col gap-4'>
            <div className='flex flex-wrap items-center gap-2'>
              <SearchField label='Search dimensions' value={search} onChange={(value) => { setSearch(value); setPage(0) }} />
              <ChoiceChip name='Table' value={table} anyLabel='Any' options={tables} onChange={(value) => { setTable(value); setPage(0) }} />
              {type ? <AppliedFilterChip name='Type' value={type} onClear={() => setType(null)} clearLabel='Clear the type filter' />
                : <OptionsChip label='Type' options={[...new Set(dimensions.map(({ field }) => typeWord(field)))].sort()}
                  onPick={(value) => { setType(value); setPage(0) }} />}
              <span className='flex-1' />
              <Button variant='outline' size='sm' onClick={edit}><Plus />Add dimension</Button>
            </div>
            {shownDimensions.length === 0 ? <EmptyState icon={Columns3} title={dimensions.length ? 'No dimensions match' : 'No dimensions defined'}
              description={dimensions.length ? 'Clear the search or the filters.' : 'Add fields to a table to let people break numbers down.'} /> :
              <TableShell key={shellKey} rows={DIMENSION_ROWS} onScroll={(first) => setScrolled({ key: shellKey, first })}
                footer={<TablePager showPage={false} pageIndex={pageIndex} pageCount={pages} pageSize={pageSize}
                pageSizes={[25, 50, 100]} onPageSize={(size) => { setPageSize(size); setPage(0) }}
                onPrevious={() => setPage(pageIndex - 1)} onNext={() => setPage(pageIndex + 1)}
                summary={`Showing ${shownFrom}–${shownTo} of ${shownDimensions.length}`} />}>
                <thead><tr>
                  <th className={cn(TH, STICKY, 'w-[180px]')}>Dimension</th><th className={cn(TH, STICKY, 'w-[280px]')}>Column</th>
                  <th className={cn(TH, STICKY, 'w-[80px]')}>Type</th><th className={cn(TH, STICKY)}>Synonyms</th><th className={cn(TH, STICKY, 'w-[110px]')}>Access</th>
                </tr></thead>
                <tbody>{pageRows.map(({ field, dataset }) => {
                  const rule = access(dataset, field)
                  return <tr key={`${dataset}.${field.name}`} className='border-b border-divider last:border-0'>
                    <td className={cn(TD, 'type-body-medium text-foreground')}>{field.name}</td>
                    <td className={cn(TD, 'max-w-0 truncate font-mono text-[11px] text-ink-secondary')}>{columnText(field, dataset)}</td>
                    <td className={cn(TD, 'type-body text-foreground')}>{typeWord(field)}</td>
                    <td className={TD}>{field.synonyms?.length
                      ? <span className='flex flex-wrap gap-1.5'>{field.synonyms.map((word) => <Tag key={word}>{word}</Tag>)}</span>
                      : <span className='type-body text-muted-foreground'>—</span>}</td>
                    <td className={TD}>{rule ? <StatusBadge tone={ACCESS_TONE[rule]}>{rule}</StatusBadge>
                      : <span className='type-body text-muted-foreground'>—</span>}</td>
                  </tr>
                })}</tbody>
              </TableShell>}
          </TabsContent>

          <TabsContent value='relationships'><RelationshipsTab definition={version.definition} onEdit={edit} /></TabsContent>
          <TabsContent value='yaml' className='flex min-h-0 flex-1 flex-col'>
            <YamlTab key={`${version.version}-${editing}`} view={view} version={version} metric={selected ?? metrics[0]?.name ?? null}
              editing={editing} onEditingChange={onEditingChange} onSaved={onSelectVersion} />
          </TabsContent>
          <TabsContent value='overview'>{overview}</TabsContent>
          <TabsContent value='try'>{tryPanel}</TabsContent>
        </> : null}
        {view ? <TabsContent value='versions'><VersionsTab view={view} selected={version?.version ?? null} onSelect={onSelectVersion} /></TabsContent> : null}
      </div>
    </section>
    {view && version && metric ? <MetricInspector key={`${version.version}-${metric.name}`} view={view} version={version} metric={metric}
      dimensions={dimensions.map(({ field }) => field.name)} tab={inspectorTab} onTabChange={onInspectorTabChange}
      onClose={() => setClosed(true)} /> : null}
  </Tabs>
}
