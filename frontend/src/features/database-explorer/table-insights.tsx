import { Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { ChevronRight, EyeOff, ExternalLink, Filter, Info, Table } from 'lucide-react'
import { api } from '@/lib/api-client'
import { cn } from '@/lib/utils'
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
import type { TableAccessResponse, TableDetailResponse, TableUsageResponse } from './types'

const USAGE_DAYS = 30

function tablePath(database: string, table: string): string {
  return `/explorer/databases/${encodeURIComponent(database)}/tables/${encodeURIComponent(table)}`
}

function useTableUsage(database: string, table: string, enabled = true) {
  const epoch = useAuthStore((state) => state.securityEpoch)
  return useQuery<TableUsageResponse>({
    queryKey: ['explorer', 'table-usage', epoch, database, table],
    queryFn: () => api.get<TableUsageResponse>(`${tablePath(database, table)}/usage?days=${USAGE_DAYS}`),
    enabled,
    staleTime: 60_000,
    retry: false,
  })
}

function useTableAccess(database: string, table: string, enabled = true) {
  const epoch = useAuthStore((state) => state.securityEpoch)
  return useQuery<TableAccessResponse>({
    queryKey: ['explorer', 'table-access', epoch, database, table],
    queryFn: () => api.get<TableAccessResponse>(`${tablePath(database, table)}/access`),
    enabled,
    staleTime: 60_000,
    retry: false,
  })
}

function useSecurable(catalog: string, database: string, table: string) {
  const epoch = useAuthStore((state) => state.securityEpoch)
  return useQuery({
    queryKey: ['explorer', 'securable', epoch, catalog, database, table],
    queryFn: () => resolveSecurable(catalog, database, table),
    staleTime: 60_000,
    retry: false,
  })
}

function useLineage(id: string | undefined) {
  const epoch = useAuthStore((state) => state.securityEpoch)
  return useQuery({
    queryKey: ['catalog-lineage', epoch, id],
    queryFn: () => getLineage(id as string),
    enabled: Boolean(id),
    staleTime: 60_000,
    retry: false,
  })
}

function shortDate(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

/** SPEC "Insight card": r12, 1 px border, padding 14 16, title row 24. */
function InsightCard({
  title,
  link,
  className,
  children,
}: {
  title: string
  link?: { label: string; onClick: () => void }
  className?: string
  children: React.ReactNode
}) {
  return (
    <section
      aria-label={title}
      className={cn('flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-surface px-3.5 pt-3 pb-3.5', className)}
    >
      <div className='flex min-h-6 items-center gap-2'>
        <h3 className='me-auto type-title-section text-foreground'>{title}</h3>
        {link ? (
          <button
            type='button'
            onClick={link.onClick}
            className='inline-flex items-center gap-0.5 rounded-xs type-caption text-ink-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
          >
            {link.label}
            <ChevronRight aria-hidden='true' className='size-3' />
          </button>
        ) : null}
      </div>
      {children}
    </section>
  )
}

function Quiet({ children }: { children: React.ReactNode }) {
  return <p className='type-caption text-muted-foreground'>{children}</p>
}

/** A ranked list with proportional bars, as the frame's Top cards. */
function RankedBars({
  items,
  mono,
  tone = 'primary',
}: {
  items: { label: string; count: number }[]
  mono?: boolean
  tone?: 'primary'
}) {
  const max = Math.max(1, ...items.map((item) => item.count))
  return (
    <ul className='flex flex-col gap-3'>
      {items.map((item) => (
        <li key={item.label} className='grid grid-cols-[minmax(0,1fr)_110px_44px] items-center gap-3'>
          <span className={cn('truncate', mono ? 'type-mono text-foreground' : 'type-body text-foreground')}>
            {item.label}
          </span>
          <span className='h-1 overflow-hidden rounded-full bg-muted'>
            <span
              className={cn('block h-full rounded-full', tone === 'primary' && 'bg-primary')}
              style={{ width: `${Math.max(2, (item.count / max) * 100)}%` }}
            />
          </span>
          <span className='text-right type-caption text-ink-secondary tabular-nums'>{item.count.toLocaleString()}</span>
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
  onTab: (tab: 'columns' | 'lineage' | 'access') => void
}) {
  const usage = useTableUsage(detail.database, detail.name)
  const access = useTableAccess(detail.database, detail.name)
  const securable = useSecurable(catalog, detail.database, detail.name)
  const lineage = useLineage(securable.data?.id)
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
      <div className='flex flex-wrap items-center gap-2'>
        <h2 className='type-title-section text-foreground'>Insights</h2>
        <span className='me-auto type-caption text-muted-foreground'>Last {USAGE_DAYS} days</span>
        <span className='inline-flex items-center gap-1 type-caption text-muted-foreground'>
          <Info aria-hidden='true' className='size-3' />
          {usageNote}
        </span>
      </div>
      {usage.isError ? (
        <Quiet>Usage could not be read for your role.</Quiet>
      ) : null}
      <div className='grid gap-3 xl:grid-cols-2'>
        <InsightCard title='Classification' link={{ label: 'View columns', onClick: () => onTab('columns') }}>
          <div className='grid grid-cols-2 gap-3'>
            <div className='flex flex-col gap-0.5'>
              <span className='type-caption text-muted-foreground'>Sensitive columns</span>
              <span className='type-figure-large text-foreground'>
                {sensitive.length}
                <span className='ms-1 type-caption text-muted-foreground'>of {detail.columns.length}</span>
              </span>
            </div>
          </div>
          {categories.length > 0 ? (
            <div className='flex flex-col gap-1.5'>
              <span className='type-caption text-muted-foreground'>Categories found</span>
              <div className='flex flex-wrap gap-1.5'>
                {categories.map((category) => (
                  <span key={category} className='inline-flex h-[22px] items-center rounded-sm bg-muted px-1.5 type-mono text-ink-secondary'>
                    {category}
                  </span>
                ))}
              </div>
            </div>
          ) : null}
          {masks.map((rule) => (
            <p key={rule.name} className='inline-flex items-center gap-1.5 type-body text-foreground'>
              <EyeOff aria-hidden='true' className='size-3.5 text-status-warning' />
              {rule.target} is masked{rule.roles.length ? ` for ${rule.roles.join(' and ')}` : ''}
            </p>
          ))}
        </InsightCard>
        <InsightCard title='Top queries'>
          {usage.isLoading ? <Quiet>Loading…</Quiet> : data?.top_queries.length ? <RankedBars items={data.top_queries} mono /> : <Quiet>No queries in the last {USAGE_DAYS} days.</Quiet>}
        </InsightCard>
        <InsightCard title='Top roles reading this table' link={{ label: 'View access', onClick: () => onTab('access') }}>
          {usage.isLoading ? <Quiet>Loading…</Quiet> : data?.top_roles.length ? <RankedBars items={data.top_roles} mono /> : <Quiet>No reads in the last {USAGE_DAYS} days.</Quiet>}
        </InsightCard>
        <InsightCard title='Top people and agents'>
          {usage.isLoading ? <Quiet>Loading…</Quiet> : data?.top_people.length ? <RankedBars items={data.top_people} /> : <Quiet>No reads in the last {USAGE_DAYS} days.</Quiet>}
        </InsightCard>
      </div>
      <div className='grid gap-3 xl:grid-cols-3'>
        <InsightCard title='Lineage' link={{ label: 'View lineage', onClick: () => onTab('lineage') }}>
          <div className='grid grid-cols-2 gap-3'>
            <Figure label='Filled from' value={lineage.data ? String(lineage.data.upstream.length) : '—'} />
            <Figure label='Feeds' value={lineage.data ? String(lineage.data.downstream.length) : '—'} />
          </div>
          <ul className='flex flex-col gap-2'>
            {[...(lineage.data?.upstream ?? []), ...(lineage.data?.downstream ?? [])].slice(0, 3).map((node) => (
              <li key={node.id} className='flex items-center gap-2'>
                <Table aria-hidden='true' className='size-3.5 shrink-0 text-muted-foreground' />
                <span className='min-w-0 flex-1 truncate type-mono text-foreground'>{node.full_name}</span>
              </li>
            ))}
          </ul>
        </InsightCard>
        <InsightCard title='Storage and writes'>
          <div className='grid grid-cols-2 gap-3'>
            <Figure label='Rows' value={detail.row_count != null ? compactCount(detail.row_count) : '—'} />
            <Figure label='Size' value={detail.data_size ? formatBytes(detail.data_size) : '—'} />
          </div>
          <div className='flex flex-col gap-1.5'>
            <span className='type-caption text-muted-foreground'>Rows written per day</span>
            <div role='img' aria-label='Rows written per day' className='flex h-9 items-end gap-0.5'>
              {writes.map((day) => (
                <span
                  key={day.day}
                  title={`${day.day}: ${day.value.toLocaleString()}`}
                  className='min-w-0 flex-1 rounded-t-xs bg-primary'
                  style={{ height: `${Math.max(4, (day.value / maxWrite) * 100)}%` }}
                />
              ))}
            </div>
          </div>
        </InsightCard>
        <InsightCard title='Changes'>
          {data?.changes.length ? (
            <ul className='flex flex-col gap-3'>
              {data.changes.slice(0, 4).map((change) => (
                <li key={`${change.event_time}:${change.text}`} className='flex items-center gap-2'>
                  <span className='min-w-0 flex-1 truncate type-body text-foreground'>{change.text}</span>
                  <span className='type-caption text-ink-secondary'>{change.user_name}</span>
                  <span className='w-12 text-right type-caption text-ink-secondary'>{shortDate(change.event_time)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <Quiet>{usage.isLoading ? 'Loading…' : 'No changes recorded.'}</Quiet>
          )}
        </InsightCard>
      </div>
    </ObjectBody>
  )
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className='flex flex-col gap-0.5'>
      <span className='type-caption text-muted-foreground'>{label}</span>
      <span className='type-figure-large text-foreground'>{value}</span>
    </div>
  )
}

function LineageCard({ node, current }: { node: { full_name: string; caption: string }; current?: boolean }) {
  return (
    <div
      className={cn(
        'flex h-12 w-full max-w-[220px] items-center gap-2.5 rounded-lg border bg-surface px-3',
        current ? 'border-primary ring-1 ring-primary' : 'border-border',
      )}
    >
      <span aria-hidden='true' className='flex size-6 shrink-0 items-center justify-center rounded-sm bg-tile-lake-bg text-tile-lake'>
        <Table className='size-3.5' />
      </span>
      <span className='flex min-w-0 flex-col'>
        <span className='truncate type-body-medium text-foreground'>{node.full_name}</span>
        <span className='truncate type-caption text-muted-foreground'>{node.caption}</span>
      </span>
    </div>
  )
}

function lineageCaption(node: LineageNode): string {
  const kind = node.statement_kind ? node.statement_kind.replace(/_/g, ' ').toLowerCase() : 'query'
  return node.status === 'dropped' ? 'Dropped' : `Through ${kind}`
}

/** Frame 04c: one hop up and down, from query history the catalog recorded. */
export function LineageTab({ catalog, detail }: { catalog: string; detail: TableDetailResponse }) {
  const securable = useSecurable(catalog, detail.database, detail.name)
  const lineage = useLineage(securable.data?.id)
  const upstream = lineage.data?.upstream ?? []
  const downstream = lineage.data?.downstream ?? []
  const rows = detail.row_count != null ? `${compactCount(detail.row_count)} rows` : 'Table'

  return (
    <ObjectBody>
      <div className='flex flex-wrap items-center gap-2'>
        <span className='me-auto type-caption text-muted-foreground'>Table level</span>
        <span className='type-caption text-muted-foreground'>From query history</span>
      </div>
      <div className='flex min-h-[420px] items-center justify-center overflow-x-auto rounded-xl border border-border bg-subtle p-6'>
        {securable.isLoading || lineage.isLoading ? (
          <Quiet>Loading lineage…</Quiet>
        ) : securable.isError || lineage.isError ? (
          <Quiet>Lineage could not be read for your role.</Quiet>
        ) : (
          <div className='grid w-full max-w-[780px] grid-cols-[1fr_220px_1fr] items-center gap-8'>
            <LineageColumn title='Upstream' nodes={upstream} empty='Nothing writes to this table that you can see.' />
            <div className='flex flex-col gap-2'>
              <span className='type-caption text-muted-foreground'>This table</span>
              <LineageCard current node={{ full_name: `${detail.database}.${detail.name}`, caption: rows }} />
            </div>
            <LineageColumn title='Downstream' nodes={downstream} empty='Nothing reads from this table into another object.' />
          </div>
        )}
      </div>
    </ObjectBody>
  )
}

function LineageColumn({ title, nodes, empty }: { title: string; nodes: LineageNode[]; empty: string }) {
  return (
    <div className='flex min-w-0 flex-col gap-2'>
      <span className='type-caption text-muted-foreground'>{title}</span>
      {nodes.length === 0 ? (
        <Quiet>{empty}</Quiet>
      ) : (
        nodes.map((node) => <LineageCard key={node.id} node={{ full_name: node.full_name, caption: lineageCaption(node) }} />)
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
export function AccessTab({ detail }: { detail: TableDetailResponse }) {
  const access = useTableAccess(detail.database, detail.name)
  const data = access.data

  return (
    <ObjectBody>
      <div className='flex flex-wrap items-start gap-2'>
        <div className='me-auto flex flex-col gap-0.5'>
          <h2 className='type-title-section text-foreground'>Who can use this table</h2>
          <p className='type-caption text-muted-foreground'>
            {data?.scope === 'own'
              ? 'What applies to your active role. Security admins see every role.'
              : 'Privileges come from role grants and Data Access rules. Change them in Access.'}
          </p>
        </div>
        <Link
          to='/access-control'
          className='inline-flex h-7 items-center gap-1.5 rounded-md px-2 type-body text-ink-secondary hover:bg-subtle hover:text-foreground'
        >
          <ExternalLink aria-hidden='true' className='size-3.5' />
          Open in Data Access
        </Link>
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
                  <TableHead>Role</TableHead>
                  <TableHead>Privileges</TableHead>
                  <TableHead className='w-[170px]'>How</TableHead>
                  <TableHead className='w-[80px] text-right'>Members</TableHead>
                  <TableHead className='w-[110px]'>Granted by</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data?.grants.length ? (
                  data.grants.map((grant) => (
                    <TableRow key={`${grant.role}:${grant.how}`}>
                      <TableCell className='h-[34px] type-body-medium'>{grant.role}</TableCell>
                      <TableCell>
                        <span className='flex flex-wrap gap-1'>
                          {grant.privileges.map((privilege) => (
                            <PrivilegeChip key={privilege}>{privilege}</PrivilegeChip>
                          ))}
                        </span>
                      </TableCell>
                      <TableCell>{grant.how}</TableCell>
                      <TableCell className='text-right tabular-nums'>{grant.members ?? '—'}</TableCell>
                      <TableCell className='text-ink-secondary'>{grant.granted_by ?? '—'}</TableCell>
                    </TableRow>
                  ))
                ) : (
                  <TableRow className='hover:bg-transparent'>
                    <TableCell colSpan={5} className='h-[34px] text-muted-foreground'>
                      No role you can see has a grant on this table.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </DataTable>
          </div>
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
                  <TableHead className='w-[230px]'>Rule</TableHead>
                  <TableHead className='w-[110px]'>Kind</TableHead>
                  <TableHead>Applies to</TableHead>
                  <TableHead className='w-[160px]'>Except</TableHead>
                  <TableHead className='w-[80px]'>Edited</TableHead>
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
                          <span
                            className={cn(
                              'inline-flex h-5 items-center gap-1 rounded-full px-2 type-caption',
                              mask ? 'bg-status-warning-bg text-status-warning' : 'bg-status-info-bg text-status-info',
                            )}
                          >
                            {mask ? 'Mask' : 'Row filter'}
                          </span>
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
      )}
    </ObjectBody>
  )
}
