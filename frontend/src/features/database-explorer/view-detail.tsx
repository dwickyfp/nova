import { useState } from 'react'
import { Eye, Info, LayoutDashboard, MessageSquare, Table, Terminal, UserCog, Workflow, type LucideIcon } from 'lucide-react'
import { useAssistant } from '@/features/assistant'
import { Button } from '@/components/ui/button'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { CatalogMetadataSection } from './catalog-metadata-section'
import { ObjectBody, ObjectHeader, PropertyList, type Fact } from './object-header'
import { SqlCodeBlock } from './sql-code-block'
import {
  AccessTab,
  Figure,
  InsightCard,
  LineageTab,
  Quiet,
  RankedBars,
  lineageCaption,
  lineageIcon,
  useLineage,
  useSecurable,
  useTableUsage,
} from './table-insights'
import type { ExplorerNode, ViewDetailResponse } from './types'

type ViewTab = 'insights' | 'definition' | 'lineage' | 'access' | 'details'

const USED_BY_ICONS: Array<[RegExp, LucideIcon]> = [
  [/dashboard|chart/i, LayoutDashboard],
  [/agent/i, MessageSquare],
  [/task/i, Workflow],
]
const usedByIcon = (kind: string) => USED_BY_ICONS.find(([pattern]) => pattern.test(kind))?.[1] ?? Table
const kindLabel = (ownerType: string) => ownerType.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())

/** "0.4 s" from milliseconds; one decimal under a minute. */
export function seconds(ms: number): string {
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)} s`
  return ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`
}

/** The statement without its CREATE … AS prefix is what the card shows when the engine gives no DDL. */
function definitionOf(detail: ViewDetailResponse): string | null {
  return detail.create_ddl ?? (detail.definition ? `CREATE VIEW ${detail.database}.${detail.name} AS\n${detail.definition};` : null)
}

/**
 * Frame 04j: a view's definition, what it reads, what uses it, who queries it
 * and how long its queries take, from the audit log the caller may read.
 */
export function ViewDetail({
  node,
  detail,
  onQuery,
}: {
  node: ExplorerNode
  detail: ViewDetailResponse
  onQuery?: (sql: string) => void
}) {
  const [tab, setTab] = useState<ViewTab>('insights')
  const { askAstro } = useAssistant()
  const catalog = node.catalog ?? 'default_catalog'
  const qualified = `${detail.database}.${detail.name}`
  const native = catalog === 'default_catalog'
  const securable = useSecurable(catalog, detail.database, detail.name)
  const lineage = useLineage(securable.data?.id)
  const usage = useTableUsage(detail.database, detail.name, native)
  const ddl = definitionOf(detail)
  const upstream = (lineage.data?.upstream ?? []).filter((item) => item.status === 'live')
  const usedBy = [
    ...(securable.data?.used_by ?? []).map((item) => ({ key: `${item.owner_type}:${item.owner_id}`, label: item.label, kind: kindLabel(item.owner_type), icon: usedByIcon(item.owner_type) })),
    ...(lineage.data?.downstream ?? [])
      .filter((item) => item.status === 'live')
      .map((item) => ({ key: item.id, label: item.full_name, kind: lineageCaption(item), icon: lineageIcon(item.statement_kind) })),
  ].filter((item, index, all) => all.findIndex((other) => other.label === item.label) === index)
  const owner = securable.data?.owner_name ?? null
  const columns = securable.data?.columns.length ?? 0
  const data = usage.data

  const facts: Fact[] = [
    { icon: Eye, label: detail.security_type ? `View · ${detail.security_type.toLowerCase()} security` : 'View' },
    ...(owner ? [{ icon: UserCog, label: `Owner ${owner}` }] : detail.definer ? [{ icon: UserCog, label: `Definer ${detail.definer}` }] : []),
    ...(columns ? [{ icon: Table, label: `${columns} columns` }] : []),
    ...(lineage.data ? [{ icon: Table, label: `Reads ${upstream.length} ${upstream.length === 1 ? 'table' : 'tables'}` }] : []),
  ]
  const slow = data?.slowest_ms != null && data.slowest_ms >= 5_000

  return (
    <div className='flex flex-col'>
      <ObjectHeader
        node={node}
        icon={Eye}
        tone='teal'
        parents={[catalog, detail.database]}
        name={detail.name}
        facts={facts}
        menuItems={
          <DropdownMenuItem onSelect={() => setTab('details')}>
            <Info />
            Details and properties
          </DropdownMenuItem>
        }
        actions={
          <>
            <Button variant='outline' size='sm' onClick={() => void askAstro(`Explain what ${qualified} returns and how to query it.`)}>
              <MessageSquare />
              Ask Astro
            </Button>
            {onQuery ? (
              <Button size='sm' onClick={() => onQuery(`SELECT *\nFROM ${qualified}\nLIMIT 100;`)}>
                <Terminal />
                Query
              </Button>
            ) : null}
          </>
        }
      />
      <Tabs value={tab} onValueChange={(value) => setTab(value as ViewTab)} className='gap-0'>
        <TabsList aria-label='View views' className='w-full px-5'>
          <TabsTrigger value='insights'>Insights</TabsTrigger>
          <TabsTrigger value='definition'>Definition</TabsTrigger>
          <TabsTrigger value='lineage'>Lineage</TabsTrigger>
          {native ? <TabsTrigger value='access'>Access</TabsTrigger> : null}
        </TabsList>
        <TabsContent value='insights'>
          <ObjectBody>
            {ddl ? (
              <SqlCodeBlock inset source={ddl} label='View definition' />
            ) : null}
            <div className='flex min-h-[22px] flex-wrap items-center gap-2'>
              <h2 className='type-title-section text-foreground'>Insights</h2>
              <span className='me-auto type-caption text-muted-foreground'>Last 30 days</span>
              <span className='inline-flex items-center gap-2 type-caption text-muted-foreground'>
                <Info aria-hidden='true' className='size-[13px]' />
                {data?.scope === 'own' ? 'Your own queries only' : 'Usage can be up to 15 minutes behind'}
              </span>
            </div>
            <div className='grid items-start gap-3 xl:grid-cols-2'>
              <InsightCard title='Reads from' link={{ label: 'View lineage', onClick: () => setTab('lineage') }}>
                {upstream.length ? (
                  upstream.map((item) => {
                    const Icon = lineageIcon(item.statement_kind)
                    return (
                      <div key={item.id} className='flex h-[22px] items-center gap-2'>
                        <Icon aria-hidden='true' className='size-[13px] shrink-0 text-muted-foreground' />
                        <span className='min-w-0 flex-1 truncate type-mono text-foreground'>{item.full_name}</span>
                      </div>
                    )
                  })
                ) : (
                  <Quiet>{lineage.isLoading ? 'Loading…' : 'No tables recorded yet.'}</Quiet>
                )}
                {upstream.length && detail.security_type?.toUpperCase() !== 'INVOKER' ? (
                  <Quiet>Data Access rules on these tables still apply to everyone who reads this view.</Quiet>
                ) : null}
              </InsightCard>
              <InsightCard title='Used by'>
                {usedBy.length ? (
                  usedBy.map((item) => (
                    <div key={item.key} className='flex h-[22px] items-center gap-2'>
                      <item.icon aria-hidden='true' className='size-[13px] shrink-0 text-muted-foreground' />
                      <span className='min-w-0 flex-1 truncate type-body text-foreground'>{item.label}</span>
                      <span className='type-caption text-muted-foreground'>{item.kind}</span>
                    </div>
                  ))
                ) : (
                  <Quiet>Nothing you can see uses this view.</Quiet>
                )}
              </InsightCard>
              <InsightCard title='Top roles'>
                {usage.isLoading ? <Quiet>Loading…</Quiet> : data?.top_roles.length ? <RankedBars items={data.top_roles} mono /> : <Quiet>No reads in the last 30 days.</Quiet>}
              </InsightCard>
              <InsightCard title='Query time'>
                <div className='flex gap-4'>
                  <Figure label='Queries' value={data ? data.total_queries.toLocaleString('en-US') : '—'} />
                  <Figure label='Median' value={data?.median_ms != null ? seconds(data.median_ms) : '—'} />
                  <Figure
                    label='Slowest'
                    value={data?.slowest_ms != null ? seconds(data.slowest_ms) : '—'}
                    tone={slow ? 'text-status-warning' : undefined}
                  />
                </div>
              </InsightCard>
            </div>
          </ObjectBody>
        </TabsContent>
        <TabsContent value='definition'>
          <ObjectBody tab>
            {ddl ? <SqlCodeBlock source={ddl} label='View DDL' /> : <Quiet>The engine returned no definition.</Quiet>}
          </ObjectBody>
        </TabsContent>
        <TabsContent value='lineage'>
          <LineageTab catalog={catalog} detail={detail} kind='View' />
        </TabsContent>
        <TabsContent value='details'>
          <ObjectBody tab>
            <CatalogMetadataSection catalog={catalog} database={detail.database} object={detail.name} />
            <PropertyList
              items={[
                ['Definer', detail.definer || '—'],
                ['Security type', detail.security_type || '—'],
                ['Updatable', detail.is_updatable || '—'],
              ]}
            />
          </ObjectBody>
        </TabsContent>
        {native ? (
          <TabsContent value='access'>
            <AccessTab detail={detail} />
          </TabsContent>
        ) : null}
      </Tabs>
    </div>
  )
}
