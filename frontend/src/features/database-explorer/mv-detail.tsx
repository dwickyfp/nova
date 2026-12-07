import { useState } from 'react'
import { toast } from 'sonner'
import { Info, RefreshCw, Rows3, Table2, Terminal, UserCog } from 'lucide-react'
import { api } from '@/lib/api-client'
import { formatRelativeTime } from '@/features/dashboard/home-data'
import { Button } from '@/components/ui/button'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { StateBadge } from '@/components/ui/status-badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { CatalogMetadataSection } from './catalog-metadata-section'
import { compactCount } from './helpers'
import { ObjectBody, ObjectHeader, PropertyList, type Fact } from './object-header'
import { SqlCodeBlock } from './sql-code-block'
import { AccessTab, InsightCard, LineageTab, Quiet, RankedBars, useLineage, useSecurable, useTableUsage } from './table-insights'
import { seconds } from './view-detail'
import type { ExplorerNode, MVDetailResponse } from './types'

type MvTab = 'insights' | 'definition' | 'lineage' | 'access' | 'details'

function when(value: string | null): string {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
}

/**
 * Frame 04k: a materialized view's refresh state, what it is built from, who
 * reads it and its last failure. Refresh now runs REFRESH as the caller.
 */
export function MvDetail({
  node,
  detail,
  onQuery,
  onRefreshed,
}: {
  node: ExplorerNode
  detail: MVDetailResponse
  onQuery?: (sql: string) => void
  onRefreshed?: () => void
}) {
  const [tab, setTab] = useState<MvTab>('insights')
  const [refreshing, setRefreshing] = useState(false)
  const catalog = node.catalog ?? 'default_catalog'
  const qualified = `${detail.database}.${detail.name}`
  const native = catalog === 'default_catalog'
  const securable = useSecurable(catalog, detail.database, detail.name)
  const lineage = useLineage(securable.data?.id)
  const usage = useTableUsage(detail.database, detail.name, native)
  const owner = securable.data?.owner_name ?? detail.creator
  const active = detail.is_active === 'true'
  const base = (lineage.data?.upstream ?? []).filter((item) => item.status === 'live').map((item) => item.full_name.split('.').pop())
  const ddl = detail.definition ? `CREATE MATERIALIZED VIEW ${qualified}\nREFRESH ${detail.refresh_type ?? 'ASYNC'} AS\n${detail.definition};` : null

  const refresh = async () => {
    setRefreshing(true)
    try {
      await api.post('/query/execute', { sql: `REFRESH MATERIALIZED VIEW ${qualified};`, database: detail.database })
      toast.success(`Refresh of ${detail.name} started`)
      onRefreshed?.()
    } catch (caught) {
      toast.error('Could not start the refresh', { description: caught instanceof Error ? caught.message : undefined })
    } finally {
      setRefreshing(false)
    }
  }

  const facts: Fact[] = [
    { icon: RefreshCw, label: detail.refresh_type ? `${detail.refresh_type.charAt(0)}${detail.refresh_type.slice(1).toLowerCase()} refresh` : 'Materialized view' },
    ...(owner ? [{ icon: UserCog, label: `Owner ${owner}` }] : []),
    ...(detail.table_rows != null ? [{ icon: Rows3, label: `${detail.table_rows.toLocaleString('en-US')} rows` }] : []),
    ...(detail.last_refresh_finished_time
      ? [{ dot: (detail.last_refresh_state === 'FAILED' ? 'danger' : 'success') as 'danger' | 'success', label: `Refreshed ${formatRelativeTime(detail.last_refresh_finished_time)}` }]
      : []),
  ]

  return (
    <div className='flex flex-col'>
      <ObjectHeader
        node={node}
        icon={Table2}
        tone='teal'
        parents={[catalog, detail.database]}
        name={detail.name}
        badge={detail.is_active ? <StateBadge status={active ? 'active' : 'inactive'} tone={active ? undefined : 'warning'} /> : null}
        facts={facts}
        menuItems={
          <DropdownMenuItem onSelect={() => setTab('details')}>
            <Info />
            Details and properties
          </DropdownMenuItem>
        }
        actions={
          <>
            {native ? (
              <Button variant='outline' size='sm' disabled={refreshing} onClick={() => void refresh()}>
                <RefreshCw className={refreshing ? 'animate-spin' : undefined} />
                Refresh now
              </Button>
            ) : null}
            {onQuery ? (
              <Button size='sm' onClick={() => onQuery(`SELECT *\nFROM ${qualified}\nLIMIT 100;`)}>
                <Terminal />
                Query
              </Button>
            ) : null}
          </>
        }
      />
      <Tabs value={tab} onValueChange={(value) => setTab(value as MvTab)} className='gap-0'>
        <TabsList aria-label='Materialized view views' className='w-full px-5'>
          <TabsTrigger value='insights'>Insights</TabsTrigger>
          <TabsTrigger value='definition'>Definition</TabsTrigger>
          <TabsTrigger value='lineage'>Lineage</TabsTrigger>
          {native ? <TabsTrigger value='access'>Access</TabsTrigger> : null}
        </TabsList>
        <TabsContent value='insights'>
          <ObjectBody>
            <div className='flex min-h-[22px] flex-wrap items-center gap-2'>
              <h2 className='type-title-section text-foreground'>Insights</h2>
              <span className='me-auto type-caption text-muted-foreground'>Last 30 days</span>
              <span className='inline-flex items-center gap-2 type-caption text-muted-foreground'>
                <Info aria-hidden='true' className='size-[13px]' />
                {usage.data?.scope === 'own' ? 'Your own queries only' : 'Usage can be up to 15 minutes behind'}
              </span>
            </div>
            <div className='grid items-start gap-3 xl:grid-cols-2'>
              <InsightCard title='Freshness'>
                <PropertyList
                  className='md:grid-cols-1'
                  items={[
                    ['Base tables', base.length ? base.join(', ') : '—'],
                    [
                      'Last refresh',
                      detail.last_refresh_finished_time
                        ? `${when(detail.last_refresh_finished_time)}${detail.last_refresh_duration != null ? ` · ${seconds(detail.last_refresh_duration * 1000)}` : ''}`
                        : '—',
                    ],
                    ['State', detail.last_refresh_state ? <StateBadge status={detail.last_refresh_state} /> : '—'],
                    ['Query rewrite', detail.query_rewrite_status ?? '—'],
                  ]}
                />
              </InsightCard>
              <InsightCard title='Who reads it'>
                {usage.isLoading ? (
                  <Quiet>Loading…</Quiet>
                ) : usage.data?.top_roles.length ? (
                  <RankedBars items={usage.data.top_roles} mono />
                ) : (
                  <Quiet>No reads in the last 30 days.</Quiet>
                )}
              </InsightCard>
              <InsightCard title='Last failure'>
                {detail.last_refresh_state === 'FAILED' || detail.last_refresh_error_message ? (
                  <div className='flex flex-col gap-0.5 rounded-lg bg-status-danger-bg px-2.5 py-2'>
                    <span className='type-body-medium text-status-danger'>
                      {`${when(detail.last_refresh_start_time)} · ${detail.last_refresh_error_message || 'Refresh failed'}`}
                    </span>
                    <span className='type-caption text-ink-secondary'>
                      {active ? 'The view keeps its last good data until a refresh succeeds.' : detail.inactive_reason || 'The view is inactive and no longer refreshes.'}
                    </span>
                  </div>
                ) : (
                  <Quiet>The last refresh succeeded.</Quiet>
                )}
              </InsightCard>
            </div>
          </ObjectBody>
        </TabsContent>
        <TabsContent value='definition'>
          <ObjectBody tab>{ddl ? <SqlCodeBlock source={ddl} label='Materialized view definition' /> : <Quiet>The engine returned no definition.</Quiet>}</ObjectBody>
        </TabsContent>
        <TabsContent value='lineage'>
          <LineageTab catalog={catalog} detail={{ database: detail.database, name: detail.name, row_count: detail.table_rows }} kind='Materialized view' />
        </TabsContent>
        {native ? (
          <TabsContent value='access'>
            <AccessTab detail={detail} />
          </TabsContent>
        ) : null}
        <TabsContent value='details'>
          <ObjectBody tab>
            <CatalogMetadataSection catalog={catalog} database={detail.database} object={detail.name} />
            <PropertyList
              items={[
                ['Refresh type', detail.refresh_type || '—'],
                ['Task', detail.task_name || '—'],
                ['Rows', detail.table_rows != null ? compactCount(detail.table_rows) : '—'],
                ['Creator', detail.creator || '—'],
              ]}
            />
          </ObjectBody>
        </TabsContent>
      </Tabs>
    </div>
  )
}
