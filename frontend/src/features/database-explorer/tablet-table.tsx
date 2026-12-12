import { Sparkles, Table, Terminal } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useAssistant } from '@/features/assistant/assistant-provider'
import { compactCount, formatBytes } from './helpers'
import type { TableTab } from './table-detail'
import {
  latest,
  LineageIcon,
  lineageSample,
  Quiet,
  shortDate,
  statementLabel,
  useLineage,
  useSecurable,
  useTableUsage,
} from './table-insights'
import type { TableDetailResponse } from './types'

/** mkit `tapBtn`: 44 high, padding 0 16, radius 10, gap 8, an 18 px icon and 14/20 Medium; hugs its label. */
const tapButton =
  'flex h-11 shrink-0 items-center justify-center gap-2 rounded-[10px] px-4 text-[14px] leading-5 font-medium focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:outline-none [&>svg]:size-[18px] [&>svg]:shrink-0'

/** mob_space `tcard`: r12, 1 px border, padding 12 14 14 14, gap 8; Title/Section with an optional Caption. */
function TabletCard({ title, description, children }: { title: string; description?: string; children: React.ReactNode }) {
  return (
    <section aria-label={title} className='flex min-w-0 flex-1 flex-col gap-2 overflow-hidden rounded-xl border border-border bg-surface px-3.5 pt-3 pb-3.5'>
      <div className='flex flex-col gap-0.5'>
        <h3 className='type-title-section text-foreground'>{title}</h3>
        {description ? <p className='type-caption text-muted-foreground'>{description}</p> : null}
      </div>
      {children}
    </section>
  )
}

/** mob_space `trow`: a 48 (or 40) px row, padding 0 6, gap 10; an optional 16 px icon, the title and a muted value. */
function TabletRow({
  icon,
  title,
  value,
  mono,
  height = 48,
}: {
  icon?: React.ReactNode
  title: string
  value?: string
  mono?: boolean
  height?: 40 | 48
}) {
  return (
    <div className={cn('flex items-center gap-2.5 px-1.5', height === 40 ? 'h-10' : 'h-12')}>
      {icon}
      <span className={cn('min-w-0 flex-1 truncate text-foreground', mono ? 'type-mono' : 'type-body-medium')}>{title}</span>
      {value ? <span className='shrink-0 type-caption text-muted-foreground tabular-nums'>{value}</span> : null}
    </div>
  )
}

/** A Caption label over a Figure/Small value, 2 apart. */
function SmallFigure({ label, value }: { label: string; value: string }) {
  return (
    <div className='flex shrink-0 flex-col gap-0.5 whitespace-nowrap'>
      <span className='type-caption text-muted-foreground'>{label}</span>
      <span className='type-figure-small text-foreground'>{value}</span>
    </div>
  )
}

/**
 * Kit `barChart` at T2's size (170 × 40, bars 8 wide, radius 4, chart/1) with
 * its four grid lines: the base in border/default, the rest in border/subtle.
 */
function WritesChart({ values }: { values: number[] }) {
  const width = 170
  const height = 40
  const max = Math.max(1, ...values) * 1.15
  const slot = width / Math.max(1, values.length)
  const bar = Math.min(8, slot * 0.56)
  return (
    <svg role='img' aria-label='Rows written per day' width={width} height={height + 20} className='block shrink-0'>
      {[0, 1, 2, 3].map((i) => (
        <rect key={i} x={0} y={Math.round(height - (height * i) / 3)} width={width} height={1} className={i === 0 ? 'fill-border' : 'fill-divider'} />
      ))}
      {values.map((value, index) => {
        const h = Math.max(2, (value / max) * height)
        return <rect key={index} x={index * slot + (slot - bar) / 2} y={height - h} width={bar} height={h} rx={4} className='fill-chart-1' />
      })}
    </svg>
  )
}

/** T2 Insights: Classification and Storage side by side, then Top queries and Lineage. */
function TabletInsights({ catalog, detail }: { catalog: string; detail: TableDetailResponse }) {
  const usage = useTableUsage(detail.database, detail.name)
  const securable = useSecurable(catalog, detail.database, detail.name)
  const lineage = useLineage(securable.data?.id, catalog, detail.database, detail.name)
  const columns = securable.data?.columns ?? []
  const sensitive = columns.filter((column) => ['CONFIDENTIAL', 'RESTRICTED'].includes(column.classification ?? ''))
  const categories = [...new Set(columns.flatMap((column) => column.tags.map((tag) => tag.value ?? tag.key)))]
  const lastClassified = latest(columns.map((column) => column.classified_at))
  const writes = (usage.data?.writes_per_day ?? []).slice(-14).map((day) => day.value)
  const sample = lineageSample(lineage.data?.upstream ?? [], lineage.data?.downstream ?? [])
  return (
    <div className='flex flex-col gap-3'>
      <div className='flex items-start gap-3'>
        <TabletCard title='Classification'>
          <div className='flex gap-4'>
            <SmallFigure label='Sensitive columns' value={`${sensitive.length} of ${detail.columns.length}`} />
            {lastClassified ? <SmallFigure label='Last classified' value={shortDate(lastClassified)} /> : null}
          </div>
          {categories.length ? (
            <div className='flex gap-1.5'>
              {categories.map((category) => (
                <span key={category} className='inline-flex h-[18px] shrink-0 items-center rounded-sm bg-muted px-1.5 type-caption text-ink-secondary'>
                  {category}
                </span>
              ))}
            </div>
          ) : null}
        </TabletCard>
        <TabletCard title='Storage and writes'>
          {detail.row_count == null && detail.data_size == null ? (
            <Quiet>Row count and size are not reported yet.</Quiet>
          ) : (
            <div className='flex gap-4'>
              <SmallFigure label='Rows' value={detail.row_count != null ? compactCount(detail.row_count, true) : '—'} />
              <SmallFigure label='Size' value={detail.data_size ? formatBytes(detail.data_size) : '—'} />
            </div>
          )}
          {writes.length ? <WritesChart values={writes} /> : null}
        </TabletCard>
      </div>
      <TabletCard title='Top queries' description='Last 30 days'>
        {usage.isLoading ? (
          <Quiet>Loading…</Quiet>
        ) : usage.data?.top_queries.length ? (
          <div className='flex flex-col gap-2'>
            {usage.data.top_queries.slice(0, 4).map((query) => (
              <TabletRow key={query.label} title={query.label} value={query.count.toLocaleString('en-US')} mono height={40} />
            ))}
          </div>
        ) : (
          <Quiet>No queries in the last 30 days.</Quiet>
        )}
      </TabletCard>
      <TabletCard title='Lineage'>
        {sample.length ? (
          <div className='flex flex-col gap-2'>
            {sample.map((node) => (
              <TabletRow
                key={node.id}
                icon={<LineageIcon node={node} />}
                title={node.full_name}
                value={statementLabel(node)}
                mono={node.full_name.startsWith('@')}
              />
            ))}
          </div>
        ) : (
          <Quiet>{lineage.isLoading ? 'Loading…' : 'No lineage recorded yet.'}</Quiet>
        )}
      </TabletCard>
    </div>
  )
}

/**
 * T2 (Medium) detail pane for a table: padding 16 18, gap 12; a 32 px tile with
 * the name in Title/Page over one Caption line of facts, the 44 px Query and Ask
 * Astro buttons, the 44 px tab strip, then the tab. Insights uses the tablet
 * cards; the other tabs are the desktop ones, which already fit the pane.
 */
export function TabletTablePage({
  catalog,
  detail,
  owner,
  kind,
  qualified,
  tabs,
  tab,
  onTabChange,
  onQuery,
  children,
}: {
  catalog: string
  detail: TableDetailResponse
  owner: string | null
  kind: string
  qualified: string
  tabs: Array<[TableTab, string, number?]>
  tab: TableTab
  onTabChange: (tab: TableTab) => void
  onQuery?: (sql: string) => void
  /** The desktop panel for a tab other than Insights. */
  children: React.ReactNode
}) {
  const { askAstro } = useAssistant()
  const facts = [
    kind,
    ...(owner ? [`Owner ${owner}`] : []),
    ...(detail.row_count != null ? [`${compactCount(detail.row_count, true)} rows`] : []),
    ...(detail.data_size ? [formatBytes(detail.data_size)] : []),
  ]
  return (
    <div className='flex flex-col gap-3 px-[18px] py-4'>
      <div className='flex items-center gap-2'>
        <span aria-hidden='true' className='flex size-8 shrink-0 items-center justify-center rounded-md bg-tile-lake-bg text-tile-lake [&>svg]:size-[18px]'>
          <Table />
        </span>
        <div className='flex min-w-0 flex-col gap-0.5'>
          <h1 className='truncate type-title-page text-foreground'>{detail.name}</h1>
          <p className='truncate type-caption text-muted-foreground'>{facts.join(' · ')}</p>
        </div>
      </div>
      <div className='flex gap-2'>
        {onQuery ? (
          <button type='button' className={cn(tapButton, 'bg-primary text-primary-foreground hover:bg-primary-hover')} onClick={() => onQuery(`SELECT *\nFROM ${qualified}\nLIMIT 100;`)}>
            <Terminal aria-hidden='true' />
            Query
          </button>
        ) : null}
        <button
          type='button'
          className={cn(tapButton, 'border border-input bg-surface text-foreground hover:bg-subtle')}
          onClick={() => void askAstro(`Explain what ${qualified} holds and how to query it.`)}
        >
          <Sparkles aria-hidden='true' />
          Ask Astro
        </button>
      </div>
      <div role='tablist' aria-label='Table views' className='no-scrollbar flex h-11 shrink-0 overflow-x-auto shadow-[inset_0_-1px_0_var(--border-subtle)]'>
        {tabs.map(([value, label, count]) => {
          const on = value === tab
          return (
            <button
              key={value}
              type='button'
              role='tab'
              aria-selected={on}
              onClick={() => onTabChange(value)}
              className={cn(
                'flex h-11 shrink-0 items-center gap-1 border-b-2 px-3 type-body whitespace-nowrap focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset',
                on ? 'border-lake type-body-medium text-foreground' : 'border-transparent text-ink-secondary',
              )}
            >
              {label}
              {/* T2 writes the count into the label: "Columns 9" in the same Body style. */}
              {count !== undefined ? <span className='tabular-nums'>{count}</span> : null}
            </button>
          )
        })}
      </div>
      <div role='tabpanel' aria-label={tabs.find(([value]) => value === tab)?.[1]}>
        {tab === 'insights' ? <TabletInsights catalog={catalog} detail={detail} /> : <div className='-mx-[18px] -mt-3.5'>{children}</div>}
      </div>
    </div>
  )
}
