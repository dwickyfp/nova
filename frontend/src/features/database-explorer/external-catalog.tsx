import { useState } from 'react'
import { useQueries, useQuery } from '@tanstack/react-query'
import { Cloud, Database, Folder, FolderPlus, Loader2, Pencil, Plus, RefreshCw, Table, Terminal, Trash2, UserCog } from 'lucide-react'
import { api } from '@/lib/api-client'
import { formatDuration } from '@/lib/format'
import { useAuthStore } from '@/stores/auth-store'
import { Button } from '@/components/ui/button'
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu'
import { StatusBadge } from '@/components/ui/status-badge'
import { Table as DataTable, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { formatRelativeTime } from '@/features/dashboard/home-data'
import type { SyncRun } from '@/features/external-catalogs/api'
import { Callout } from '@/features/monitoring/components/lake-kit'
import { RowMenu } from '@/features/monitoring/components/lake-overlays'
import { catalogSourceLabel, formatBytes } from './helpers'
import { syncChangeText } from './insight-format'
import { ObjectBody, ObjectHeader, type Fact } from './object-header'
import { Figures, InsightsHeading, ItemRow } from './object-insights'
import { AccessTab, Figure, InsightCard, Quiet, RankedBars, shortDate } from './table-insights'
import type { CatalogInfo, ExplorerNode, TableAccessResponse } from './types'

type StoredObject = { object_name: string; object_type: string; data_size?: number | null; last_seen_at?: string | null }
type CatalogTab = 'overview' | 'schemas' | 'access' | 'history'
type CatalogInsights = {
  days: number
  scope: string
  most_queried: { label: string; count: number }[]
  /** The caller owns the catalog or holds REFRESH on it (or administers security). */
  can_refresh?: boolean
}


const BASE = '/catalog/catalogs'

/** "4 min" + "ago" for a Figure, from an ISO time. */
function agoParts(value: string): [string, string | undefined] {
  const text = formatRelativeTime(value)
  const match = /^(.*) ago$/.exec(text)
  return match ? [match[1], 'ago'] : [text, undefined]
}

function duration(run: SyncRun): string | null {
  if (!run.started_at || !run.finished_at) return null
  return formatDuration(Math.max(0, Date.parse(run.finished_at) - Date.parse(run.started_at)))
}

/**
 * Frame 04i: a catalog of the engine. An external one (PostgreSQL, Snowflake,
 * Iceberg) has schemas that only hold tables, views and materialized views,
 * counted from the Catalog store's last sync; the sync card and history read
 * its sync runs. A LakeSpace (internal) one has databases instead, and takes
 * Create database (`onCreateDatabase`).
 */
export function ExternalCatalog({
  node,
  catalog,
  managed,
  refreshing,
  onRefreshMetadata,
  canRefresh = false,
  onCreateCatalog,
  onCreateDatabase,
  onDropCatalog,
  onOpenNode,
  onQuery,
}: {
  node: ExplorerNode
  catalog: CatalogInfo | null
  managed: boolean
  refreshing: boolean
  onRefreshMetadata?: (name: string) => void
  /** A security administration role; otherwise the insights answer decides. */
  canRefresh?: boolean
  onCreateCatalog?: () => void
  /** Present for a LakeSpace (internal) catalog the page may create a database in. */
  onCreateDatabase?: () => void
  onDropCatalog?: (name: string) => void
  onOpenNode?: (id: string, expand: string[]) => void
  onQuery?: (sql: string) => void
}) {
  const [tab, setTab] = useState<CatalogTab>('overview')
  const epoch = useAuthStore((state) => state.securityEpoch)
  const name = catalog?.name ?? node.label
  const databases = catalog?.databases ?? []
  // Catalog > database > table in a LakeSpace (internal) catalog; an
  // external catalog keeps its own system's word, schema.
  const internal = catalog?.source_type === 'internal'
  const one = internal ? 'database' : 'schema'
  const many = internal ? 'databases' : 'schemas'
  const One = internal ? 'Database' : 'Schema'
  const objects = useQueries({
    queries: databases.map((database) => ({
      queryKey: ['explorer', 'catalog-objects', epoch, name, database, catalog?.last_sync_at ?? null],
      queryFn: () =>
        api.get<StoredObject[]>(`${BASE}/${encodeURIComponent(name)}/databases/${encodeURIComponent(database)}/objects`),
      staleTime: 60_000,
      retry: false,
    })),
  })
  const runs = useQuery({
    queryKey: ['explorer', 'catalog-sync-runs', epoch, name, catalog?.last_sync_at ?? null],
    queryFn: () => api.get<{ runs: SyncRun[] }>(`${BASE}/${encodeURIComponent(name)}/sync-runs?limit=20`),
    staleTime: 60_000,
    retry: false,
  })

  const insights = useQuery({
    queryKey: ['explorer', 'catalog-insights', epoch, name],
    queryFn: () => api.get<CatalogInsights>(`/explorer/catalogs/${encodeURIComponent(name)}/insights?days=30`),
    staleTime: 60_000,
    retry: false,
  })
  const access = useQuery({
    queryKey: ['explorer', 'catalog-access', epoch, name],
    queryFn: () => api.get<TableAccessResponse>(`/explorer/catalogs/${encodeURIComponent(name)}/access`),
    enabled: tab === 'access',
    staleTime: 60_000,
    retry: false,
  })

  const schemaRows = databases.map((database, index) => {
    const rows = objects[index]?.data
    const count = (type: string) => rows?.filter((row) => row.object_type === type).length ?? null
    const sizes = rows?.map((row) => row.data_size).filter((size): size is number => size != null) ?? []
    const seen = rows?.map((row) => row.last_seen_at).filter((value): value is string => !!value).sort().slice(-1)[0]
    return {
      database,
      tables: count('table'),
      views: count('view'),
      mvs: count('materialized_view'),
      size: sizes.length ? sizes.reduce((sum, size) => sum + size, 0) : null,
      seen: seen ?? null,
    }
  })
  const loaded = objects.length > 0 && objects.every((query) => query.data)
  const tableTotal = loaded ? schemaRows.reduce((sum, row) => sum + (row.tables ?? 0), 0) : null
  const lastOk = runs.data?.runs.find((run) => run.status === 'ok') ?? null
  const recentChanges = (runs.data?.runs ?? [])
    .flatMap((run) =>
      (run.changes ?? []).map((change) => ({ change, at: run.finished_at ?? run.started_at })),
    )
    .slice(0, 4)
  const failed = catalog?.sync_status === 'error'
  // A finished sync counts even when the catalog row has no time for it yet.
  const synced = catalog?.last_sync_at ?? lastOk?.finished_at ?? null

  const facts: Fact[] = [
    {
      icon: Cloud,
      label: catalog
        ? [catalogSourceLabel(catalog), catalog.sign_in_method].filter(Boolean).join(' · ')
        : 'External catalog',
    },
    { icon: Folder, label: `${databases.length} ${databases.length === 1 ? one : many}` },
    ...(tableTotal != null ? [{ icon: Table, label: `${tableTotal} ${tableTotal === 1 ? 'table' : 'tables'}` }] : []),
    // A LakeSpace catalog is read live, so "not synced" would mislead; it
    // shows a sync only once one has run.
    ...(internal && !synced && !failed
      ? []
      : [
          {
            dot: failed ? ('danger' as const) : synced ? ('success' as const) : ('neutral' as const),
            label: synced ? `${failed ? 'Last sync failed' : 'Synced'} ${formatRelativeTime(synced)}` : 'Metadata not synced yet',
          },
        ]),
    { icon: UserCog, label: 'Queries run as your role' },
    ...(catalog?.source === 'engine' ? [{ label: 'Created outside LakeSpace' }] : []),
  ]
  const openSchema = (database: string) => {
    const id = `db-${name}-${database}`
    onOpenNode?.(id, [`catalog-${name}`, id])
  }
  const firstTable = schemaRows.find((row) => (row.tables ?? 0) > 0)?.database ?? databases[0] ?? `<${one}>`

  const schemasTable = (
    <div className='overflow-hidden rounded-xl border border-border bg-surface'>
      <DataTable aria-label={internal ? 'Databases' : 'Schemas'}>
        <TableHeader>
          <TableRow className='hover:bg-transparent'>
            <TableHead>{One}</TableHead>
            <TableHead className='w-[90px] text-right'>Tables</TableHead>
            <TableHead className='w-[90px] text-right'>Views</TableHead>
            <TableHead className='w-[140px] text-right'>Materialized views</TableHead>
            <TableHead className='w-[110px] text-right'>Size</TableHead>
            <TableHead className='w-[130px]'>Last synced</TableHead>
            <TableHead className='w-12'>
              <span className='sr-only'>Actions</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {schemaRows.length === 0 ? (
            <TableRow className='hover:bg-transparent'>
              <TableCell colSpan={7} className='h-[34px] text-muted-foreground'>
                {internal
                  ? 'No databases yet. Create one to add tables.'
                  : 'No schemas recorded yet. Refresh metadata to read them.'}
              </TableCell>
            </TableRow>
          ) : (
            schemaRows.map((row) => (
              <TableRow
                key={row.database}
                tabIndex={0}
                className='cursor-pointer focus-visible:bg-subtle focus-visible:outline-none'
                onClick={() => openSchema(row.database)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') openSchema(row.database)
                }}
              >
                <TableCell className='h-[34px]'>
                  <span className='flex min-w-0 items-center gap-2'>
                    <Folder aria-hidden='true' className='size-3.5 shrink-0 text-muted-foreground' />
                    <span className='truncate type-body-medium'>{row.database}</span>
                  </span>
                </TableCell>
                <TableCell className='text-right tabular-nums'>{row.tables ?? '…'}</TableCell>
                <TableCell className='text-right tabular-nums'>{row.views ?? '…'}</TableCell>
                <TableCell className='text-right tabular-nums'>{row.mvs ?? '…'}</TableCell>
                <TableCell className='text-right tabular-nums'>{row.size ? formatBytes(row.size).replace(/\.0 /, ' ') : '—'}</TableCell>
                <TableCell>{row.seen ?? synced ? formatRelativeTime((row.seen ?? synced)!) : '—'}</TableCell>
                <TableCell className='text-right' onClick={(event) => event.stopPropagation()}>
                  <RowMenu label={`Actions for ${row.database}`}>
                    <DropdownMenuItem onSelect={() => openSchema(row.database)}>
                      <Folder />
                      Open {one}
                    </DropdownMenuItem>
                    {onQuery ? (
                      <DropdownMenuItem onSelect={() => onQuery(`SELECT *\nFROM ${name}.${row.database}.<table>\nLIMIT 100;`)}>
                        <Terminal />
                        Query
                      </DropdownMenuItem>
                    ) : null}
                  </RowMenu>
                </TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </DataTable>
    </div>
  )

  return (
    <div className='flex flex-col'>
      <ObjectHeader
        node={node}
        icon={catalog?.source_type === 'snowflake' ? Cloud : Database}
        tone='teal'
        parents={[]}
        name={node.label}
        badge={
          failed ? (
            <StatusBadge tone='danger'>Sync failed</StatusBadge>
          ) : synced ? (
            <StatusBadge tone='success'>Synced</StatusBadge>
          ) : null
        }
        facts={facts}
        menuItems={
          <>
            {/* RULES 10a: the menu, then at most two actions (Create database, Query). */}
            {onRefreshMetadata && (canRefresh || insights.data?.can_refresh) ? (
              <DropdownMenuItem disabled={refreshing} onSelect={() => onRefreshMetadata(name)}>
                {refreshing ? <Loader2 className='animate-spin' /> : <RefreshCw />}
                Refresh metadata
              </DropdownMenuItem>
            ) : null}
            {onCreateDatabase ? (
              <DropdownMenuItem onSelect={onCreateDatabase}>
                <FolderPlus />
                Create database…
              </DropdownMenuItem>
            ) : null}
            {onCreateCatalog ? (
              <DropdownMenuItem onSelect={onCreateCatalog}>
                <Plus />
                Add catalog
              </DropdownMenuItem>
            ) : null}
            {managed && onDropCatalog ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant='destructive' onSelect={() => onDropCatalog(name)}>
                  <Trash2 />
                  Drop catalog
                </DropdownMenuItem>
              </>
            ) : null}
          </>
        }
        actions={
          <>
            {onCreateDatabase ? (
              <Button variant='outline' size='sm' onClick={onCreateDatabase}>
                <FolderPlus />
                Create database
              </Button>
            ) : null}
            {onQuery ? (
              <Button size='sm' onClick={() => onQuery(`SELECT *\nFROM ${name}.${firstTable}.<table>\nLIMIT 100;`)}>
                <Terminal />
                Query
              </Button>
            ) : null}
          </>
        }
      />
      <Tabs value={tab} onValueChange={(value) => setTab(value as CatalogTab)} className='gap-0'>
        <TabsList aria-label='Catalog views' className='w-full px-5'>
          <TabsTrigger value='overview'>Overview</TabsTrigger>
          <TabsTrigger value='schemas'>
            {internal ? 'Databases' : 'Schemas'}
            <span className='type-caption text-muted-foreground tabular-nums'>{databases.length}</span>
          </TabsTrigger>
          <TabsTrigger value='access'>Access</TabsTrigger>
          <TabsTrigger value='history'>Sync history</TabsTrigger>
        </TabsList>
        <TabsContent value='overview'>
          <ObjectBody>
            {catalog?.comment ? <p className='type-body text-ink-secondary'>{catalog.comment}</p> : null}
            {internal ? null : (
              <Callout tone='info' className='items-center py-2'>
                External catalogs show tables, views and materialized views. Streams, pipes, stages and tasks live in LakeSpace schemas.
              </Callout>
            )}
            {schemasTable}
            <InsightsHeading period='Last 30 days' note='Counted from queries run through LakeSpace' />
            <div className='grid items-start gap-3 xl:grid-cols-2'>
              <InsightCard title='Most queried tables' link={{ label: 'View in Queries', to: '/monitoring/queries', search: { tab: 'history' } }}>
                {insights.isLoading ? (
                  <Quiet>Loading…</Quiet>
                ) : insights.isError ? (
                  <Quiet>Usage could not be read right now.</Quiet>
                ) : insights.data?.most_queried.length ? (
                  <RankedBars items={insights.data.most_queried} mono />
                ) : (
                  <Quiet>
                    {insights.data?.scope === 'own'
                      ? 'You have not queried a table of this catalog in the last 30 days.'
                      : 'No table of this catalog was queried in the last 30 days.'}
                  </Quiet>
                )}
              </InsightCard>
              <InsightCard title='Sync' link={{ label: 'View sync history', onClick: () => setTab('history') }}>
                {lastOk ? (
                  <Figures>
                    <Figure label='Last sync' value={agoParts(lastOk.finished_at ?? lastOk.started_at ?? '')[0]} note={agoParts(lastOk.finished_at ?? lastOk.started_at ?? '')[1]} />
                    <Figure label='Duration' value={duration(lastOk) ?? '—'} />
                    <Figure
                      label='Changes'
                      value={lastOk.counts.added != null ? `+${lastOk.counts.added}` : '—'}
                      note={lastOk.counts.added != null ? (lastOk.counts.added === 1 ? 'table' : 'tables') : undefined}
                    />
                  </Figures>
                ) : (
                  <Quiet>{runs.isLoading ? 'Loading…' : failed ? 'The last sync failed. Refresh metadata to try again.' : 'No sync has finished yet.'}</Quiet>
                )}
                {recentChanges.map(({ change, at }) => (
                  <ItemRow
                    key={`${change.change}:${change.database}.${change.object}:${at}`}
                    icon={change.change === 'added' ? Plus : Pencil}
                    name={syncChangeText(change)}
                    meta={at ? shortDate(at) : undefined}
                  />
                ))}
              </InsightCard>
            </div>
          </ObjectBody>
        </TabsContent>
        <TabsContent value='schemas'>
          <ObjectBody tab>{schemasTable}</ObjectBody>
        </TabsContent>
        <TabsContent value='access'>
          <AccessTab detail={{ database: '', name }} access={access} noun='catalog' rules={false} />
        </TabsContent>
        <TabsContent value='history'>
          <ObjectBody tab>
            {runs.data?.runs.length ? (
              <div className='overflow-hidden rounded-xl border border-border bg-surface'>
                <DataTable aria-label='Sync history'>
                  <TableHeader>
                    <TableRow className='hover:bg-transparent'>
                      <TableHead className='w-[160px]'>Started</TableHead>
                      <TableHead className='w-[110px]'>Trigger</TableHead>
                      <TableHead className='w-[110px]'>Status</TableHead>
                      <TableHead className='w-[100px] text-right'>Duration</TableHead>
                      <TableHead className='w-[100px] text-right'>Added</TableHead>
                      <TableHead>Error</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {runs.data.runs.map((run) => (
                      <TableRow key={run.id}>
                        <TableCell className='h-[34px]'>{run.started_at ? formatRelativeTime(run.started_at) : '—'}</TableCell>
                        <TableCell className='capitalize'>{run.trigger}</TableCell>
                        <TableCell>
                          <StatusBadge tone={run.status === 'ok' ? 'success' : run.status === 'error' ? 'danger' : 'info'}>
                            {run.status === 'ok' ? 'Succeeded' : run.status === 'error' ? 'Failed' : 'Running'}
                          </StatusBadge>
                        </TableCell>
                        <TableCell className='text-right tabular-nums'>{duration(run) ?? '—'}</TableCell>
                        <TableCell className='text-right tabular-nums'>{run.counts.added ?? '—'}</TableCell>
                        <TableCell className='max-w-0 truncate text-ink-secondary'>{run.error ?? ''}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </DataTable>
              </div>
            ) : (
              <Quiet>{runs.isLoading ? 'Loading…' : runs.isError ? 'Sync history could not be read right now.' : 'No syncs recorded yet.'}</Quiet>
            )}
          </ObjectBody>
        </TabsContent>
      </Tabs>
    </div>
  )
}
