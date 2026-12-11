import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { ChevronRight, Eye, EyeOff, ExternalLink, Filter, HardDrive, Info, Layers, Table, Table2, UserCog, type LucideIcon } from 'lucide-react'
import { api, ApiError } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Segmented } from '@/features/monitoring/components/lake-kit'
import { formatRelativeTime } from '@/features/dashboard/home-data'
import { StatusBadge } from '@/components/ui/status-badge'
import { useAuthStore } from '@/stores/auth-store'
import {
  Table as DataTable,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { getLineage, resolveSecurable, type LineageNode } from './catalog-metadata-api'
import { compactCount, formatBytes } from './helpers'
import { ObjectBody } from './object-header'
import { growthLabel, rowsGrowth, useTableHistory } from './table-history'
import type { TableAccessResponse, TableDetailResponse, TableUsageResponse } from './types'

const USAGE_DAYS = 30

function tablePath(database: string, table: string): string {
  return `/explorer/databases/${encodeURIComponent(database)}/tables/${encodeURIComponent(table)}`
}

export function useTableUsage(database: string, table: string, enabled = true) {
  const epoch = useAuthStore((state) => state.securityEpoch)
  return useQuery<TableUsageResponse>({
    queryKey: ['explorer', 'table-usage', epoch, database, table],
    queryFn: () => api.get<TableUsageResponse>(`${tablePath(database, table)}/usage?days=${USAGE_DAYS}`),
    enabled,
    staleTime: 60_000,
    retry: false,
  })
}

export function useTableAccess(database: string, table: string, enabled = true) {
  const epoch = useAuthStore((state) => state.securityEpoch)
  return useQuery<TableAccessResponse>({
    queryKey: ['explorer', 'table-access', epoch, database, table],
    queryFn: () => api.get<TableAccessResponse>(`${tablePath(database, table)}/access`),
    enabled,
    staleTime: 60_000,
    retry: false,
  })
}

export function useSecurable(catalog: string, database: string, table: string) {
  const epoch = useAuthStore((state) => state.securityEpoch)
  return useQuery({
    queryKey: ['explorer', 'securable', epoch, catalog, database, table],
    queryFn: () => resolveSecurable(catalog, database, table),
    staleTime: 60_000,
    retry: false,
  })
}

/**
 * Lineage of one relation. The name lets the server answer for an object the
 * catalog has no record of yet (a table made in the engine), which an id alone
 * cannot find.
 */
export function useLineage(id: string | undefined, catalog: string, database: string, object: string) {
  const epoch = useAuthStore((state) => state.securityEpoch)
  return useQuery({
    queryKey: ['catalog-lineage', epoch, id, catalog, database, object],
    queryFn: () => getLineage(id as string, catalog, database, object),
    enabled: Boolean(id),
    staleTime: 60_000,
    retry: false,
  })
}

/** Four rising bars, the first `level` in lake (design header "Popularity"). */
export function PopularityBars({ level }: { level: number }) {
  return (
    <span role='img' aria-label={`${level} of 4`} className='flex h-3 w-[22px] items-end gap-0.5'>
      {[4, 7, 10, 12].map((height, index) => (
        <span
          key={height}
          className={cn('w-[3px] rounded-[1px]', index < level ? 'bg-lake' : 'bg-input')}
          style={{ height }}
        />
      ))}
    </span>
  )
}

export function shortDate(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

/** "06:10", 24-hour, as the design's Last classified note. */
function clock(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
}

/** The newest of several timestamps, ignoring missing ones. */
export function latest(values: readonly (string | null | undefined)[]): string | undefined {
  let best: string | undefined
  for (const value of values) {
    if (value && (!best || new Date(value).getTime() > new Date(best).getTime())) best = value
  }
  return best
}

/** Insight card (design `ic`): r12, 1 px border, padding 12 14, gap 10, a 20 px title row with an optional "View …" link. */
export function InsightCard({
  title,
  link,
  className,
  children,
}: {
  title: string
  link?: { label: string; onClick?: () => void; to?: string; search?: Record<string, string>; params?: Record<string, string> }
  className?: string
  children: React.ReactNode
}) {
  const linkClass =
    'inline-flex h-5 items-center gap-0.5 rounded-xs type-caption text-ink-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
  const chevron = <ChevronRight aria-hidden='true' className='size-3 text-muted-foreground' />
  return (
    <section
      aria-label={title}
      className={cn('flex min-w-0 flex-col gap-2.5 rounded-xl border border-border bg-surface px-3.5 py-3', className)}
    >
      <div className='flex min-h-5 items-center gap-1.5'>
        <h3 className='me-auto type-title-section text-foreground'>{title}</h3>
        {link?.to ? (
          <Link to={link.to} search={link.search} params={link.params} className={linkClass}>
            {link.label}
            {chevron}
          </Link>
        ) : link ? (
          <button type='button' onClick={link.onClick} className={linkClass}>
            {link.label}
            {chevron}
          </button>
        ) : null}
      </div>
      {children}
    </section>
  )
}

export function Quiet({ children }: { children: React.ReactNode }) {
  return <p className='type-caption text-muted-foreground'>{children}</p>
}

// Spec "Avatar" tones for people; service principals use Slate.
const avatarTones = [
  'bg-avatar-lake-bg text-avatar-lake',
  'bg-avatar-green-bg text-avatar-green',
  'bg-avatar-amber-bg text-avatar-amber',
  'bg-avatar-rose-bg text-avatar-rose',
]

function initials(name: string): string {
  const parts = name.split(/[\s._-]+/).filter(Boolean)
  if (parts.length === 0) return '?'
  return (parts.length === 1 ? parts[0].slice(0, 2) : parts[0][0] + parts[1][0]).toUpperCase()
}

function avatarTone(name: string, self?: string): string {
  if (/\.svc$|^svc[._-]/i.test(name)) return 'bg-emphasis text-ink-secondary'
  // The kit draws the signed-in person in lake, like their own avatar in the shell.
  if (self && name.toLowerCase() === self.toLowerCase()) return avatarTones[0]
  let hash = 0
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return avatarTones[hash % avatarTones.length]
}

/** A ranked list with proportional bars (design `barList`): rows 22, gap 8, a 110 × 6 bar and a 44 px count. */
export function RankedBars({
  items,
  mono,
  avatars,
}: {
  /** `display` replaces the count text ("41.0 GB"); `icon` leads the row. */
  items: { label: string; count: number; service?: boolean; display?: string; icon?: LucideIcon }[]
  mono?: boolean
  avatars?: boolean
}) {
  const self = useAuthStore((state) => state.auth.user?.username)
  const max = Math.max(1, ...items.map((item) => item.count))
  return (
    <ul className='flex flex-col gap-2.5'>
      {items.map((item) => (
        <li key={item.label} className='flex h-[22px] items-center gap-2'>
          {avatars ? (
            <span
              aria-hidden='true'
              className={cn('flex size-5 shrink-0 items-center justify-center rounded-full type-caption-medium', avatarTone(item.label, self))}
            >
              {initials(item.label)}
            </span>
          ) : item.icon ? (
            <item.icon aria-hidden='true' className='size-[13px] shrink-0 text-muted-foreground' />
          ) : null}
          <span className={cn('min-w-0 flex-1 truncate text-foreground', mono ? 'type-mono' : 'type-body')}>
            {item.label}
          </span>
          <span className='h-1.5 w-[110px] shrink-0 overflow-hidden rounded-[3px] bg-muted'>
            <span
              // Kit colour rule: a service role's bar is teal (SALES_ETL, chart/4); people
              // and agents stay lake, a service user marked by its slate avatar instead.
              className={cn('block h-full rounded-[3px]', item.service && !avatars ? 'bg-chart-4' : 'bg-lake')}
              style={{ width: Math.max(3, Math.round((item.count / max) * 110)) }}
            />
          </span>
          <span className='min-w-11 shrink-0 text-right type-caption whitespace-nowrap text-ink-secondary tabular-nums'>
            {item.display ?? item.count.toLocaleString('en-US')}
          </span>
        </li>
      ))}
    </ul>
  )
}

/**
 * Frame 04 Insights: who reads the table and how, from the audit log the
 * caller may read, plus classification, lineage and storage from the catalog.
 */
export function InsightsTab({
  catalog,
  detail,
  onTab,
}: {
  catalog: string
  detail: TableDetailResponse
  onTab: (tab: 'columns' | 'lineage' | 'access' | 'history') => void
}) {
  const usage = useTableUsage(detail.database, detail.name)
  const access = useTableAccess(detail.database, detail.name)
  const securable = useSecurable(catalog, detail.database, detail.name)
  const lineage = useLineage(securable.data?.id, catalog, detail.database, detail.name)
  const history = useTableHistory(catalog, detail.database, detail.name)
  const growth = growthLabel(history.data?.available ? rowsGrowth(history.data.snapshots, new Date()) : null)
  const lastClassified = latest((securable.data?.columns ?? []).map((column) => column.classified_at))
  const data = usage.data
  const sensitive = (securable.data?.columns ?? []).filter((column) =>
    ['CONFIDENTIAL', 'RESTRICTED'].includes(column.classification ?? ''),
  )
  const categories = [
    ...new Set((securable.data?.columns ?? []).flatMap((column) => column.tags.map((tag) => tag.value ?? tag.key))),
  ]
  const masks = (access.data?.rules ?? []).filter((rule) => rule.kind === 'mask')
  const writes = data?.writes_per_day ?? []
  const maxWrite = Math.max(1, ...writes.map((day) => day.value))
  const usageNote = data?.scope === 'own' ? 'Your own queries only' : 'Usage can be up to 15 minutes behind'

  return (
    <ObjectBody>
      <div className='flex min-h-[22px] flex-wrap items-center gap-2'>
        <h2 className='type-title-section text-foreground'>Insights</h2>
        <span className='me-auto type-caption text-muted-foreground'>{`Last ${USAGE_DAYS} days`}</span>
        <span className='inline-flex items-center gap-2 type-caption text-muted-foreground'>
          <Info aria-hidden='true' className='size-[13px]' />
          {usageNote}
        </span>
      </div>
      {usage.isError ? <Quiet>Usage could not be read for your role.</Quiet> : null}
      <div className='grid items-start gap-3 xl:grid-cols-2'>
        <InsightCard title='Classification' link={{ label: 'View columns', onClick: () => onTab('columns') }}>
          <div className='flex gap-4'>
            <Figure label='Sensitive columns' value={String(sensitive.length)} note={`of ${detail.columns.length}`} />
            {lastClassified ? (
              <Figure label='Last classified' value={shortDate(lastClassified)} note={clock(lastClassified)} />
            ) : null}
          </div>
          {categories.length > 0 ? (
            <>
              <span className='type-caption text-muted-foreground'>Categories found</span>
              <div className='flex flex-wrap gap-1.5'>
                {categories.map((category) => (
                  <span
                    key={category}
                    className='inline-flex h-[18px] items-center rounded-sm bg-muted px-1.5 type-caption text-ink-secondary'
                  >
                    {category}
                  </span>
                ))}
              </div>
            </>
          ) : null}
          {masks.map((rule) => (
            <p key={rule.name} className='flex min-h-[22px] items-center gap-2 type-body text-foreground'>
              <EyeOff aria-hidden='true' className='size-[13px] shrink-0 text-status-warning' />
              <span className='min-w-0 truncate'>
                {`${rule.target} is masked${rule.roles.length ? ` for ${rule.roles.join(' and ')}` : ''}`}
              </span>
            </p>
          ))}
        </InsightCard>
        <InsightCard
          title='Top queries'
          link={
            data?.total_queries
              ? {
                  label: `View all ${data.total_queries.toLocaleString('en-US')}`,
                  to: '/monitoring/queries',
                  search: { tab: 'history', table: `${detail.database}.${detail.name}` },
                }
              : undefined
          }
        >
          {usage.isLoading ? <Quiet>Loading…</Quiet> : data?.top_queries.length ? <RankedBars items={data.top_queries} mono /> : <Quiet>No queries in the last {USAGE_DAYS} days.</Quiet>}
        </InsightCard>
        <InsightCard title='Top roles reading this table' link={{ label: 'View access', onClick: () => onTab('access') }}>
          {usage.isLoading ? <Quiet>Loading…</Quiet> : data?.top_roles.length ? <RankedBars items={data.top_roles} mono /> : <Quiet>No reads in the last {USAGE_DAYS} days.</Quiet>}
        </InsightCard>
        <InsightCard title='Top people and agents' link={{ label: 'View in Audit', to: '/monitoring/audit' }}>
          {usage.isLoading ? <Quiet>Loading…</Quiet> : data?.top_people.length ? <RankedBars items={data.top_people} avatars /> : <Quiet>No reads in the last {USAGE_DAYS} days.</Quiet>}
        </InsightCard>
      </div>
      <div className='grid items-start gap-3 xl:grid-cols-3'>
        <InsightCard title='Lineage' link={{ label: 'View lineage', onClick: () => onTab('lineage') }}>
          <div className='flex gap-4'>
            <Figure label='Filled from' value={lineage.data ? String(lineage.data.upstream.length) : '—'} />
            <Figure label='Feeds' value={lineage.data ? String(lineage.data.downstream.length) : '—'} />
          </div>
          {lineageSample(lineage.data?.upstream ?? [], lineage.data?.downstream ?? []).map((node) => (
            <div key={node.id} className='flex h-[22px] items-center gap-2'>
              <LineageIcon node={node} />
              <span className={cn('min-w-0 flex-1 truncate text-foreground', node.full_name.startsWith('@') ? 'type-mono' : 'type-body')}>
                {node.full_name}
              </span>
              <span className='shrink-0 type-caption text-muted-foreground'>{statementLabel(node)}</span>
            </div>
          ))}
        </InsightCard>
        <InsightCard title='Storage and writes' link={{ label: 'View load history', onClick: () => onTab('history') }}>
          {detail.row_count == null && detail.data_size == null ? (
            // Not reported is not empty: say so instead of two dashes (QA D11).
            <Quiet>Row count and size are not reported yet.</Quiet>
          ) : (
            <div className='flex gap-4'>
              <Figure
                label='Rows'
                value={detail.row_count != null ? compactCount(detail.row_count, true) : '—'}
                note={growth}
                tone={growth?.startsWith('+') ? 'text-status-success' : growth?.startsWith('−') ? 'text-status-danger' : undefined}
              />
              <Figure label='Size' value={detail.data_size ? formatBytes(detail.data_size) : '—'} />
            </div>
          )}
          {writes.some((day) => day.value > 0) ? (
            <>
              <span className='type-caption text-muted-foreground'>Rows written per day</span>
              <div role='img' aria-label='Rows written per day' className='flex h-[34px] w-full max-w-[240px] items-end gap-0.5'>
                {writes.map((day) => (
                  <span
                    key={day.day}
                    title={`${day.day}: ${day.value.toLocaleString('en-US')}`}
                    className='min-w-0 flex-1 rounded-[1.5px] bg-lake'
                    style={{ height: Math.max(2, Math.round((day.value / maxWrite) * 34)) }}
                  />
                ))}
              </div>
            </>
          ) : (
            // A row of 2 px stubs read as a dashed rule, not as "no writes" (owner audit 2026-12-12).
            <Quiet>{usage.isLoading ? 'Loading…' : `No rows written in the last ${USAGE_DAYS} days.`}</Quiet>
          )}
        </InsightCard>
        <InsightCard title='Changes' link={{ label: 'View history', to: '/monitoring/audit' }}>
          {data?.changes.length ? (
            data.changes.slice(0, 4).map((change) => (
              <div key={`${change.event_time}:${change.text}`} className='flex h-[22px] items-center gap-2'>
                <span className='min-w-0 flex-1 truncate type-body text-foreground'>{change.text}</span>
                <span className='type-caption text-ink-secondary'>{change.user_name}</span>
                <span className='w-10 text-right type-caption text-muted-foreground'>{shortDate(change.event_time)}</span>
              </div>
            ))
          ) : (
            <Quiet>{usage.isLoading ? 'Loading…' : 'No changes recorded.'}</Quiet>
          )}
        </InsightCard>
      </div>
    </ObjectBody>
  )
}

/** A key figure (design `figs`): Caption label, then Figure/Large with an optional Caption note on the baseline. */
export function Figure({ label, value, note, tone }: { label: string; value: string; note?: string; tone?: string }) {
  return (
    <div className='flex min-w-0 flex-1 flex-col gap-px'>
      <span className='type-caption text-muted-foreground'>{label}</span>
      <span className='flex items-baseline gap-[5px]'>
        {/* Kit `figs`: a tone colours the value and its note together. */}
        <span className={cn('type-figure-large', tone ?? 'text-foreground')}>{value}</span>
        {note ? <span className={cn('type-caption', tone ?? 'text-muted-foreground')}>{note}</span> : null}
      </span>
    </div>
  )
}

const lineageIcons: Record<string, LucideIcon> = { PIPE: HardDrive, SEMANTIC_VIEW: Layers, MATERIALIZED_VIEW: Table2, VIEW: Eye }

export function LineageIcon({ node }: { node: LineageNode }) {
  const Icon = lineageIcons[node.statement_kind] ?? Table
  return <Icon aria-hidden='true' className='size-[13px] shrink-0 text-muted-foreground' />
}

/** Three neighbours for the card: the first source, then what it feeds, topped up from either side. */
export function lineageSample(upstream: LineageNode[], downstream: LineageNode[]): LineageNode[] {
  const picked = [...upstream.slice(0, 1), ...downstream.slice(0, 2)]
  const rest = [...upstream.slice(1), ...downstream.slice(2)]
  return [...picked, ...rest].slice(0, 3)
}

/** How a lineage neighbour is linked, in sentence case: "Insert", "Materialized view". */
export function statementLabel(node: LineageNode): string {
  if (node.status === 'dropped') return 'Dropped'
  const words = (node.statement_kind || 'query').replace(/_/g, ' ').toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

const LINEAGE_KIND: Record<string, { label: string; icon: LucideIcon; tile: string }> = {
  PIPE: { label: 'Pipe', icon: HardDrive, tile: 'bg-tile-slate-bg text-tile-slate' },
  SEMANTIC_VIEW: { label: 'Semantic view', icon: Layers, tile: 'bg-tile-green-bg text-tile-green' },
  MATERIALIZED_VIEW: { label: 'Materialized view', icon: Table2, tile: 'bg-tile-teal-bg text-tile-teal' },
  VIEW: { label: 'View', icon: Eye, tile: 'bg-tile-teal-bg text-tile-teal' },
}
/** The icon a lineage node's kind shows, as on the Lineage tab. */
export const lineageIcon = (kind: string): LucideIcon => (LINEAGE_KIND[kind] ?? LINEAGE_TABLE).icon
const LINEAGE_TABLE = { label: 'Table', icon: Table, tile: 'bg-tile-lake-bg text-tile-lake' }

/** Kit `lnode`: 220 × 48, r10, padding 0 12, gap 10, a 24 icon tile, Body/Medium and a Caption. */
function LineageCard({ node, current }: { node: { full_name: string; caption: string; kind?: string }; current?: boolean }) {
  const kind = LINEAGE_KIND[node.kind ?? ''] ?? LINEAGE_TABLE
  return (
    <div
      className={cn(
        'flex h-12 w-[220px] shrink-0 items-center gap-2.5 rounded-[10px] bg-surface px-3',
        current ? 'border-[1.5px] border-primary' : 'border border-border',
      )}
    >
      <span aria-hidden='true' className={cn('flex size-6 shrink-0 items-center justify-center rounded-sm', kind.tile)}>
        <kind.icon className='size-3.5' />
      </span>
      <span className='flex min-w-0 flex-col'>
        <span className='truncate type-body-medium text-foreground'>{node.full_name}</span>
        <span className='truncate type-caption text-muted-foreground'>{node.caption}</span>
      </span>
    </div>
  )
}

export function lineageCaption(node: LineageNode): string {
  if (node.status === 'dropped') return 'Dropped'
  const kind = LINEAGE_KIND[node.statement_kind]
  if (kind) return kind.label
  const statement = node.statement_kind ? node.statement_kind.replace(/_/g, ' ').toLowerCase() : 'query'
  return `Table · through ${statement}`
}

/** Column height: a 16 px caption, a 12 gap, then 48 px nodes 12 apart. */
const columnHeight = (count: number) => 16 + 60 * Math.max(1, count)
const nodeCenter = (count: number, height: number, index: number) => (height - columnHeight(count)) / 2 + 52 + 60 * index

/**
 * Kit 04c links: 28 px stubs from each node into a vertical join, then one
 * stub on to the other side. `fanIn` joins many nodes into one.
 */
function LineageLinks({ from, to, height }: { from: number; to: number; height: number }) {
  if (from === 0 || to === 0) return <div aria-hidden='true' className='w-14 shrink-0' />
  const left = Array.from({ length: from }, (_, i) => nodeCenter(from, height, i))
  const right = Array.from({ length: to }, (_, i) => nodeCenter(to, height, i))
  const ys = [...left, ...right]
  const top = Math.min(...ys)
  const bottom = Math.max(...ys)
  return (
    <svg aria-hidden='true' width={56} height={height} className='shrink-0'>
      {left.map((y) => <line key={`l${y}`} x1={0} x2={28} y1={y + 0.5} y2={y + 0.5} stroke='var(--border-strong)' />)}
      <line x1={28.5} x2={28.5} y1={top} y2={bottom + 1} stroke='var(--border-strong)' />
      {right.map((y) => <line key={`r${y}`} x1={28} x2={56} y1={y + 0.5} y2={y + 0.5} stroke='var(--border-strong)' />)}
    </svg>
  )
}

/**
 * Why the Lineage tab has nothing to draw. A 404 means the catalog has no
 * record of the table yet (lineage hangs off that record), which says nothing
 * about the caller's role; any other refusal carries the server's own reason.
 */
export function lineageFailure(error: unknown): string {
  if (error instanceof ApiError && error.status === 404) {
    return 'The catalog has no record of this table yet, so its lineage cannot be shown. It appears once the catalog lists the table.'
  }
  if (error instanceof ApiError && error.status < 500 && error.message) return `Lineage could not be read: ${error.message}`
  return 'Lineage could not be read right now. Try again in a moment.'
}

/** Frame 04c: one hop up and down, from query history the catalog recorded. */
/** The relation a Lineage or Access tab describes; views and materialized views pass only what they have. */
export type RelationRef = Pick<TableDetailResponse, 'database' | 'name'> &
  Partial<Pick<TableDetailResponse, 'row_count' | 'update_time'>>

export function LineageTab({ catalog, detail, kind = 'Table' }: { catalog: string; detail: RelationRef; kind?: string }) {
  const [level, setLevel] = useState<'table' | 'column'>('table')
  const securable = useSecurable(catalog, detail.database, detail.name)
  const lineage = useLineage(securable.data?.id, catalog, detail.database, detail.name)
  const upstream = lineage.data?.upstream ?? []
  const downstream = lineage.data?.downstream ?? []
  const updated = detail.update_time ? formatRelativeTime(detail.update_time) : null
  const caption = [detail.row_count != null ? `${compactCount(detail.row_count, true)} rows` : kind, updated].filter(Boolean).join(' · ')
  const height = Math.max(columnHeight(upstream.length), columnHeight(downstream.length), columnHeight(1))

  return (
    <ObjectBody tab className='min-h-[calc(100svh-168px)]'>
      <div className='flex min-h-[26px] flex-wrap items-center gap-2'>
        <Segmented
          label='Lineage level'
          value={level}
          onChange={setLevel}
          items={[{ value: 'table', label: 'Table level' }, { value: 'column', label: 'Column level' }]}
        />
        <span className='ms-auto type-caption text-muted-foreground'>From query history</span>
      </div>
      <div className='flex min-h-[420px] flex-1 items-center justify-center overflow-auto rounded-xl border border-border bg-subtle p-6'>
        {level === 'column' ? (
          <Quiet>LakeSpace records lineage per table, from the statements that read and write it. Columns are not traced yet.</Quiet>
        ) : securable.isLoading || lineage.isLoading ? (
          <Quiet>Loading lineage…</Quiet>
        ) : securable.isError || lineage.isError ? (
          <Quiet>{lineageFailure(securable.error ?? lineage.error)}</Quiet>
        ) : upstream.length === 0 && downstream.length === 0 ? (
          <Quiet>No statement has read from or written to this table yet.</Quiet>
        ) : (
          <div className='flex items-center'>
            <LineageColumn title='Upstream' nodes={upstream} empty='Nothing writes to this table that you can see.' />
            <LineageLinks from={upstream.length} to={1} height={height} />
            <div className='flex w-[220px] flex-col gap-3'>
              <span className='type-caption text-muted-foreground'>This table</span>
              <LineageCard current node={{ full_name: `${detail.database}.${detail.name}`, caption, kind: kind.toUpperCase().replace(/ /g, '_') }} />
            </div>
            <LineageLinks from={1} to={downstream.length} height={height} />
            <LineageColumn title='Downstream' nodes={downstream} empty='Nothing reads from this table into another object.' />
          </div>
        )}
      </div>
    </ObjectBody>
  )
}

function LineageColumn({ title, nodes, empty }: { title: string; nodes: LineageNode[]; empty: string }) {
  return (
    <div className='flex w-[220px] flex-col gap-3'>
      <span className='type-caption text-muted-foreground'>{title}</span>
      {nodes.length === 0 ? (
        <Quiet>{empty}</Quiet>
      ) : (
        nodes.map((node) => (
          <LineageCard key={node.id} node={{ full_name: node.full_name, caption: lineageCaption(node), kind: node.statement_kind }} />
        ))
      )}
    </div>
  )
}

function PrivilegeChip({ children }: { children: React.ReactNode }) {
  return (
    <span className='inline-flex h-[18px] items-center rounded-sm bg-muted px-1.5 type-caption text-ink-secondary'>
      {children}
    </span>
  )
}

/** Frame 04d: role grants and Data Access rules that touch this table. */
export function AccessTab({
  detail,
  access: given,
  noun = 'table',
  rules: showRules = true,
}: {
  detail: RelationRef
  /** Another object's access (a function's); the table's own when absent. */
  access?: { data?: TableAccessResponse; isLoading: boolean; isError?: boolean }
  noun?: string
  /** Masks and row filters apply to relations only; a catalog shows its grants. */
  rules?: boolean
}) {
  const own = useTableAccess(detail.database, detail.name, !given)
  const access = given ?? own
  const data = access.data

  return (
    <ObjectBody tab>
      <div className='flex flex-wrap items-center gap-2'>
        <div className='me-auto flex flex-col gap-0.5'>
          <h2 className='type-title-section text-foreground'>{`Who can use this ${noun}`}</h2>
          <p className='type-caption text-muted-foreground'>
            {data?.scope === 'own'
              ? 'What applies to your active role. Security admins see every role.'
              : 'Privileges come from role grants and Data Access rules. Change them in Access.'}
          </p>
        </div>
        {/* Kit 04d: Check access as… (Secondary) opens Data Access, whose Check access
            tab answers it; Open in Data Access (Ghost). */}
        <Button variant='outline' size='sm' asChild>
          <Link to='/access-control'>
            <UserCog />
            Check access as…
          </Link>
        </Button>
        <Button variant='ghost' size='sm' asChild>
          <Link to='/access-control'>
            <ExternalLink />
            Open in Data Access
          </Link>
        </Button>
      </div>
      {access.isLoading ? (
        <Quiet>Loading access…</Quiet>
      ) : access.isError ? (
        <Quiet>Access could not be read right now. Try again in a moment.</Quiet>
      ) : (
        <>
          <div className='overflow-hidden rounded-xl border border-border'>
            <DataTable>
              <TableHeader>
                <TableRow className='hover:bg-transparent'>
                  <TableHead className='w-[170px]'>Role</TableHead>
                  <TableHead>Privileges</TableHead>
                  <TableHead className='w-[150px]'>How</TableHead>
                  <TableHead className='w-[84px] text-right'>Members</TableHead>
                  <TableHead className='w-[120px]'>Granted by</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data?.grants.length ? (
                  data.grants.map((grant) => (
                    <TableRow key={`${grant.role}:${grant.how}`}>
                      <TableCell className='h-[34px] type-body-medium'>{grant.role}</TableCell>
                      <TableCell>
                        <span className='flex flex-wrap gap-1.5'>
                          {grant.privileges.map((privilege) => (
                            <PrivilegeChip key={privilege}>{privilege}</PrivilegeChip>
                          ))}
                        </span>
                      </TableCell>
                      <TableCell>{grant.how}</TableCell>
                      <TableCell className='text-right tabular-nums'>{grant.members ?? '—'}</TableCell>
                      <TableCell>{grant.granted_by ?? '—'}</TableCell>
                    </TableRow>
                  ))
                ) : (
                  <TableRow className='hover:bg-transparent'>
                    <TableCell colSpan={5} className='h-[34px] text-muted-foreground'>
                      {`No role you can see has a grant on this ${noun}.`}
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </DataTable>
          </div>
          {showRules ? (
          <>
          <div className='flex items-center gap-2'>
            <h2 className='type-title-section text-foreground'>Rules on this table</h2>
            <span className='inline-flex h-[18px] items-center rounded-sm bg-muted px-1.5 type-caption text-ink-secondary tabular-nums'>
              {data?.rules.length ?? 0}
            </span>
          </div>
          <div className='overflow-hidden rounded-xl border border-border'>
            <DataTable>
              <TableHeader>
                <TableRow className='hover:bg-transparent'>
                  <TableHead className='w-[220px]'>Rule</TableHead>
                  <TableHead className='w-[110px]'>Kind</TableHead>
                  <TableHead>Applies to</TableHead>
                  <TableHead className='w-[160px]'>Except</TableHead>
                  <TableHead className='w-[90px]'>Edited</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data?.rules.length ? (
                  data.rules.map((rule) => {
                    const mask = rule.kind === 'mask'
                    const Icon = mask ? EyeOff : Filter
                    return (
                      <TableRow key={rule.name}>
                        <TableCell className='h-[34px]'>
                          <span className='flex items-center gap-2'>
                            <Icon aria-hidden='true' className='size-3.5 text-muted-foreground' />
                            <span className='type-body-medium'>{rule.name}</span>
                          </span>
                        </TableCell>
                        <TableCell>
                          <StatusBadge tone={mask ? 'warning' : 'info'}>{mask ? 'Mask' : 'Row filter'}</StatusBadge>
                        </TableCell>
                        <TableCell className='max-w-0 truncate'>
                          {rule.target}
                          {rule.roles.length ? ` · ${rule.roles.join(', ')}` : ''}
                        </TableCell>
                        <TableCell>{rule.except_roles.join(', ') || '—'}</TableCell>
                        <TableCell>{rule.edited ? shortDate(rule.edited) : '—'}</TableCell>
                      </TableRow>
                    )
                  })
                ) : (
                  <TableRow className='hover:bg-transparent'>
                    <TableCell colSpan={5} className='h-[34px] text-muted-foreground'>
                      No mask or row filter applies to this table.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </DataTable>
          </div>
          </>
          ) : null}
        </>
      )}
    </ObjectBody>
  )
}
