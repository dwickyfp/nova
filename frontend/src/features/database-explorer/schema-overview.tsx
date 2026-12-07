import { useQuery } from '@tanstack/react-query'
import { ChevronRight, Eye, Folder, HardDrive, Info, MessageSquare, Pencil, Plus, Radio, Shapes, Table, Table2, Trash2, UserCog, Waypoints, type LucideIcon } from 'lucide-react'
import { api } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import { useAssistant } from '@/features/assistant'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { formatRelativeTime } from '@/features/dashboard/home-data'
import { StateBadge } from '@/components/ui/status-badge'
import { statusTone } from '@/components/ui/status-tone'
import { resolveSecurable } from './catalog-metadata-api'
import { formatBytes, getNodeIcon, OBJECT_GROUP_DEFS } from './helpers'
import { ObjectBody, ObjectHeader } from './object-header'
import { AccessTab, InsightCard, Quiet, RankedBars, shortDate } from './table-insights'
import type { DatabaseObjectsResponse, DatabaseUsageResponse, ExplorerNode, TableAccessResponse } from './types'

const USAGE_DAYS = 30

/** The header's Ask Astro button; it opens the assistant with a question about this schema. */
export function AskAstroButton({ prompt }: { prompt: string }) {
  const { askAstro } = useAssistant()
  return (
    <Button variant='outline' size='sm' onClick={() => void askAstro(prompt)}>
      <MessageSquare />
      Ask Astro
    </Button>
  )
}

export function useDatabaseUsage(database: string, enabled = true) {
  const epoch = useAuthStore((state) => state.securityEpoch)
  return useQuery<DatabaseUsageResponse>({
    // The same key as the table header's standing, so both share one read.
    queryKey: ['explorer', 'database-usage', epoch, database],
    queryFn: () => api.get<DatabaseUsageResponse>(`/explorer/databases/${encodeURIComponent(database)}/usage?days=${USAGE_DAYS}`),
    enabled,
    staleTime: 60_000,
    retry: false,
  })
}

/** The database's owner from the LakeSpace Catalog, when it records one. */
export function useDatabaseOwner(catalog: string, database: string, enabled = true) {
  const epoch = useAuthStore((state) => state.securityEpoch)
  const securable = useQuery({
    queryKey: ['explorer', 'securable', epoch, catalog, database, null],
    queryFn: () => resolveSecurable(catalog, database),
    enabled,
    staleTime: 60_000,
    retry: false,
  })
  return securable.data?.owner_name ?? null
}

/** Header facts for frame 04h: objects, total size and the newest write. */
export function schemaTotals(objects: DatabaseObjectsResponse, groups: string[], external: boolean, database: string) {
  let count = 0
  for (const group of groups) {
    count += objects.summary[group] ?? OBJECT_GROUP_DEFS[group]?.items(objects, database, external).length ?? 0
  }
  let size = 0
  let lastWrite: string | null = null
  for (const table of objects.tables) {
    size += table.data_size ?? 0
    if (table.update_time && (!lastWrite || new Date(table.update_time) > new Date(lastWrite))) lastWrite = table.update_time
  }
  return { count, size, lastWrite }
}

type HealthItem = { key: string; icon: LucideIcon; name: string; state: string; note: string }

/** Objects that run on their own, worst first: refreshes, pipes, loads and streams. */
function healthItems(objects: DatabaseObjectsResponse): HealthItem[] {
  const items: HealthItem[] = [
    ...objects.materialized_views
      .filter((mv) => mv.last_refresh_state)
      .map((mv) => ({
        key: `mv:${mv.name}`,
        icon: Table2,
        name: mv.name,
        state: mv.last_refresh_state as string,
        note: `Last refresh ${(mv.last_refresh_state as string).toLowerCase()}`,
      })),
    ...objects.pipes
      .filter((pipe) => pipe.state)
      .map((pipe) => ({
        key: `pipe:${pipe.name}`,
        icon: Waypoints,
        name: pipe.name,
        state: pipe.state as string,
        note: pipe.last_error ? 'Last load failed' : pipe.target_table ? `Into ${pipe.target_table}` : 'Pipe',
      })),
    ...(objects.routine_loads ?? []).map((load) => ({
      key: `load:${load.name}`,
      icon: Radio,
      name: load.name,
      state: load.state,
      note: `From ${load.topic}`,
    })),
    ...(objects.streams ?? []).map((stream) => ({
      key: `stream:${stream.name}`,
      icon: getNodeIcon('stream'),
      name: stream.name,
      state: stream.status,
      note: `On ${stream.source}`,
    })),
  ]
  const rank: Record<string, number> = { danger: 0, warning: 1, info: 2, primary: 2, neutral: 3, success: 4 }
  return items.sort((a, b) => rank[statusTone(a.state)] - rank[statusTone(b.state)]).slice(0, 4)
}

const CHANGE_ICONS: Array<[RegExp, LucideIcon]> = [
  [/^Created/, Plus],
  [/^Dropped/, Trash2],
]
const changeIcon = (text: string) => CHANGE_ICONS.find(([pattern]) => pattern.test(text))?.[1] ?? Pencil

/**
 * Frame 04h Overview: one tile per object kind, then insights for the schema
 * (largest and most queried tables, health of what runs on its own, recent
 * changes) from what the caller's role can see.
 */
export function SchemaOverview({
  database,
  objects,
  groups,
  external,
  onOpenGroup,
}: {
  database: string
  objects: DatabaseObjectsResponse
  groups: string[]
  external: boolean
  onOpenGroup: (group: string) => void
}) {
  const usage = useDatabaseUsage(database, !external)
  const largest = [...objects.tables]
    .filter((table) => (table.data_size ?? 0) > 0)
    .sort((a, b) => (b.data_size ?? 0) - (a.data_size ?? 0))
    .slice(0, 5)
    .map((table) => ({ label: table.name, count: table.data_size ?? 0, display: formatBytes(table.data_size ?? 0) }))
  const queried = [...(usage.data?.tables ?? [])]
    .filter((row) => row.queries > 0)
    .sort((a, b) => b.queries - a.queries)
    .slice(0, 5)
    .map((row) => ({ label: row.name, count: row.queries, icon: Table }))
  const health = healthItems(objects)
  const changes = usage.data?.changes ?? []
  const note = usage.data?.scope === 'own' ? 'Your own queries only' : 'Usage can be up to 15 minutes behind'

  return (
    <ObjectBody>
      <ul aria-label='Objects by type' className='grid grid-cols-2 gap-2 lg:grid-cols-4'>
        {groups.map((group) => {
          const def = OBJECT_GROUP_DEFS[group]
          const GroupIcon = getNodeIcon(def?.type ?? 'group')
          const count = objects.summary[group] ?? def?.items(objects, database, external).length ?? 0
          return (
            <li key={group}>
              <button
                type='button'
                onClick={() => onOpenGroup(group)}
                className='flex h-12 w-full min-w-0 items-center gap-2.5 rounded-[10px] border border-border bg-surface px-3 text-left transition-colors hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
              >
                <GroupIcon aria-hidden='true' className={cn('size-4 shrink-0', count ? 'text-ink-secondary' : 'text-disabled')} />
                <span className='flex min-w-0 flex-1 flex-col'>
                  <span className='truncate type-caption text-muted-foreground'>{def?.label ?? group}</span>
                  <span className={cn('type-figure-small tabular-nums', count ? 'text-foreground' : 'text-disabled')}>{count}</span>
                </span>
                <ChevronRight aria-hidden='true' className='size-3 shrink-0 text-muted-foreground' />
              </button>
            </li>
          )
        })}
      </ul>
      {external ? null : (
        <>
          <div className='flex min-h-[22px] flex-wrap items-center gap-2'>
            <h2 className='type-title-section text-foreground'>Insights</h2>
            <span className='me-auto type-caption text-muted-foreground'>{`Last ${USAGE_DAYS} days`}</span>
            <span className='inline-flex items-center gap-2 type-caption text-muted-foreground'>
              <Info aria-hidden='true' className='size-[13px]' />
              {note}
            </span>
          </div>
          <div className='grid items-start gap-3 xl:grid-cols-2'>
            <InsightCard title='Largest tables' link={{ label: 'View all tables', onClick: () => onOpenGroup('tables') }}>
              {largest.length ? <RankedBars items={largest} mono /> : <Quiet>No table holds data yet.</Quiet>}
            </InsightCard>
            <InsightCard title='Most queried' link={{ label: 'View in Queries', to: '/monitoring/queries', search: { tab: 'history' } }}>
              {usage.isLoading ? (
                <Quiet>Loading…</Quiet>
              ) : queried.length ? (
                <RankedBars items={queried} mono />
              ) : (
                <Quiet>{usage.isError ? 'Usage could not be read for your role.' : `No queries in the last ${USAGE_DAYS} days.`}</Quiet>
              )}
            </InsightCard>
            <InsightCard title='Health'>
              {health.length ? (
                health.map((item) => (
                  <div key={item.key} className='flex h-[22px] items-center gap-2'>
                    <item.icon
                      aria-hidden='true'
                      className={cn('size-[13px] shrink-0', statusTone(item.state) === 'danger' ? 'text-status-danger' : 'text-muted-foreground')}
                    />
                    <span className='min-w-0 flex-1 truncate type-mono text-foreground'>{item.name}</span>
                    <StateBadge status={item.state} />
                    <span className='type-caption text-muted-foreground'>{item.note}</span>
                  </div>
                ))
              ) : (
                <Quiet>Nothing in this schema runs on its own.</Quiet>
              )}
            </InsightCard>
            <InsightCard title='Recent changes' link={{ label: 'View all', to: '/monitoring/audit' }}>
              {changes.length ? (
                changes.slice(0, 4).map((change) => {
                  const Icon = changeIcon(change.text)
                  return (
                    <div key={`${change.event_time}:${change.text}`} className='flex h-[22px] items-center gap-2'>
                      <Icon aria-hidden='true' className='size-[13px] shrink-0 text-muted-foreground' />
                      <span className='min-w-0 flex-1 truncate type-body text-foreground'>{change.text}</span>
                      <span className='type-caption text-ink-secondary'>{change.user_name}</span>
                      <span className='w-10 text-right type-caption text-muted-foreground'>{shortDate(change.event_time)}</span>
                    </div>
                  )
                })
              ) : (
                <Quiet>{usage.isLoading ? 'Loading…' : `No objects created, changed or dropped in the last ${USAGE_DAYS} days.`}</Quiet>
              )}
            </InsightCard>
          </div>
        </>
      )}
    </ObjectBody>
  )
}

/** The Create menu on a schema: each opens a CREATE statement to finish in an editor. */
const CREATE_TEMPLATES: Array<[string, LucideIcon, (database: string) => string]> = [
  ['Table', Table, (db) => `CREATE TABLE ${db}.new_table (\n  id BIGINT NOT NULL\n)\nDUPLICATE KEY(id);`],
  ['View', Eye, (db) => `CREATE VIEW ${db}.new_view AS\nSELECT *\nFROM ${db}.;`],
  ['Materialized view', Table2, (db) => `CREATE MATERIALIZED VIEW ${db}.new_mv\nREFRESH ASYNC EVERY (INTERVAL 1 HOUR) AS\nSELECT *\nFROM ${db}.;`],
]

/** Frame 04h header: the schema's facts, Ask Astro and Create. */
export function SchemaHeader({
  node,
  catalog,
  database,
  totals,
  external,
  onQuery,
}: {
  node: ExplorerNode
  catalog: string
  database: string
  totals: ReturnType<typeof schemaTotals> | null
  external: boolean
  onQuery?: (sql: string) => void
}) {
  const owner = useDatabaseOwner(catalog, database, !external)
  return (
    <ObjectHeader
      node={node}
      icon={Folder}
      tone='slate'
      parents={[catalog]}
      name={database}
      facts={[
        { icon: Folder, label: 'Database (schema)' },
        ...(owner ? [{ icon: UserCog, label: `Owner ${owner}` }] : []),
        ...(totals ? [{ icon: Shapes, label: `${totals.count} objects` }] : []),
        ...(totals?.size ? [{ icon: HardDrive, label: formatBytes(totals.size) }] : []),
        ...(totals?.lastWrite ? [{ dot: 'success' as const, label: `Last write ${formatRelativeTime(totals.lastWrite)}` }] : []),
      ]}
      actions={
        <>
          <AskAstroButton prompt={`Give me an overview of ${catalog}.${database}: what it holds and what is used most.`} />
          {onQuery && !external ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size='sm'>
                  <Plus />
                  Create
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align='end' className='w-48'>
                {CREATE_TEMPLATES.map(([label, Icon, sql]) => (
                  <DropdownMenuItem key={label} onSelect={() => onQuery(sql(database))}>
                    <Icon />
                    {label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </>
      }
    />
  )
}

/** Frame 04h Access: the grants that reach this schema, from Data Access rules. */
export function SchemaAccessTab({ catalog, database }: { catalog: string; database: string }) {
  const epoch = useAuthStore((state) => state.securityEpoch)
  const access = useQuery({
    queryKey: ['explorer', 'database-access', epoch, catalog, database],
    queryFn: () =>
      api.get<TableAccessResponse>(
        `/explorer/databases/${encodeURIComponent(database)}/access?catalog=${encodeURIComponent(catalog)}`,
      ),
    staleTime: 60_000,
    retry: false,
  })
  return <AccessTab detail={{ database: catalog, name: database }} access={access} noun='schema' rules={false} />
}

/** Frame 04h Changes: objects created, changed or dropped in this schema. */
export function SchemaChangesTab({ database }: { database: string }) {
  const usage = useDatabaseUsage(database)
  const changes = usage.data?.changes ?? []
  return (
    <ObjectBody tab>
      <div className='flex flex-col gap-0.5'>
        <h2 className='type-title-section text-foreground'>Changes</h2>
        <p className='type-caption text-muted-foreground'>{`Objects created, changed or dropped in the last ${USAGE_DAYS} days.`}</p>
      </div>
      {usage.isLoading ? (
        <Quiet>Loading changes…</Quiet>
      ) : changes.length ? (
        <ul aria-label='Changes' className='flex flex-col rounded-xl border border-border bg-surface px-4 py-1'>
          {changes.map((change) => {
            const Icon = changeIcon(change.text)
            return (
              <li key={`${change.event_time}:${change.text}`} className='flex min-h-[34px] items-center gap-2 border-b border-divider last:border-b-0'>
                <Icon aria-hidden='true' className='size-[13px] shrink-0 text-muted-foreground' />
                <span className='min-w-0 flex-1 truncate type-body text-foreground'>{change.text}</span>
                <span className='type-caption text-ink-secondary'>{change.user_name}</span>
                <span className='w-12 text-right type-caption text-muted-foreground'>{shortDate(change.event_time)}</span>
              </li>
            )
          })}
        </ul>
      ) : (
        <Quiet>{`No objects created, changed or dropped in the last ${USAGE_DAYS} days.`}</Quiet>
      )}
    </ObjectBody>
  )
}
