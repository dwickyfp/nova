import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { ExternalLink, GitBranch, LayoutDashboard, Layers, MessageSquare, Shapes, Sigma, Sparkles, Table, Terminal, UserCog, type LucideIcon } from 'lucide-react'
import { useAssistant } from '@/features/assistant'
import { api } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { Button } from '@/components/ui/button'
import { StateBadge, StatusBadge } from '@/components/ui/status-badge'
import { Table as DataTable, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { semanticViewIdOf } from './helpers'
import { ObjectBody, ObjectHeader, type Fact } from './object-header'
import { InsightsHeading } from './object-insights'
import { InsightCard, PopularityBars, Quiet, RankedBars } from './table-insights'
import type { ExplorerNode, SemanticViewInsightsResponse } from './types'

/** Kit icons of "Asked through": an agent's chat, a dashboard, SEMANTIC_VIEW SQL, Astro. */
const CHANNEL_ICONS: Record<string, LucideIcon | undefined> = {
  chat: MessageSquare,
  dashboard: LayoutDashboard,
  sql: Terminal,
  astro: Sparkles,
}

type SemanticTab = 'insights' | 'metrics' | 'dimensions' | 'yaml'

function FieldTable({ label, rows }: { label: string; rows: SemanticViewInsightsResponse['metrics'] }) {
  if (!rows.length) return <Quiet>{`This version defines no ${label.toLowerCase()}.`}</Quiet>
  return (
    <DataTable aria-label={label}>
      <TableHeader>
        <TableRow>
          <TableHead className='w-[220px]'>Name</TableHead>
          <TableHead>Description</TableHead>
          <TableHead className='w-[320px]'>Expression</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={row.name}>
            <TableCell className='type-mono'>{row.name}</TableCell>
            <TableCell className='text-ink-secondary'>{row.description || '—'}</TableCell>
            <TableCell className='truncate type-mono text-ink-secondary'>{row.expression || '—'}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </DataTable>
  )
}

/**
 * Frame 04q: a Semantic View read from the Explorer. Authoring stays in
 * Semantic Views; this page shows what the caller may describe and which
 * metrics they ask for most.
 */
export function SemanticViewObject({ node }: { node: ExplorerNode }) {
  const [tab, setTab] = useState<SemanticTab>('insights')
  const { askAstro } = useAssistant()
  const epoch = useAuthStore((state) => state.securityEpoch)
  const viewId = semanticViewIdOf(node)
  const catalog = node.catalog ?? ''
  const database = node.database ?? node.path[1] ?? ''
  const insights = useQuery<SemanticViewInsightsResponse>({
    queryKey: ['explorer', 'semantic-view', epoch, database, viewId],
    queryFn: () =>
      api.get<SemanticViewInsightsResponse>(
        `/explorer/databases/${encodeURIComponent(database)}/semantic-views/${encodeURIComponent(viewId)}/insights?days=30${catalog ? `&catalog=${encodeURIComponent(catalog)}` : ''}`,
      ),
    staleTime: 60_000,
    retry: false,
  })
  const data = insights.data
  const published = data?.status === 'ACTIVE'
  const plural = (n: number, one: string) => `${n.toLocaleString('en-US')} ${one}${n === 1 ? '' : 's'}`

  const facts: Fact[] = data
    ? [
        { icon: Sigma, label: plural(data.metrics.length, 'metric') },
        { icon: Shapes, label: plural(data.dimensions.length, 'dimension') },
        { icon: Table, label: plural(data.table_count, 'table') },
        ...(data.owner ? [{ icon: UserCog, label: `Owner ${data.owner}` }] : []),
        ...(data.version != null ? [{ icon: GitBranch, label: `Version ${data.version}` }] : []),
        ...(data.popularity > 0 ? [{ label: 'Popularity', after: <PopularityBars level={data.popularity} /> }] : []),
      ]
    : []

  return (
    <div className='flex flex-col'>
      <ObjectHeader
        node={node}
        icon={Layers}
        tone='lake'
        parents={[catalog, database]}
        name={node.label}
        badge={data ? (published ? <StatusBadge tone='success'>Published</StatusBadge> : <StateBadge status={data.status.toLowerCase()} />) : null}
        facts={facts}
        actions={
          <>
            <Button variant='outline' size='sm' onClick={() => void askAstro(`Using the ${node.label} semantic view, what can I ask?`)}>
              <Terminal />
              Query
            </Button>
            <Button size='sm' asChild>
              <Link to='/semantic-views/$viewId' params={{ viewId }}>
                <ExternalLink />
                Open in Semantic Views
              </Link>
            </Button>
          </>
        }
      />
      <Tabs value={tab} onValueChange={(value) => setTab(value as SemanticTab)} className='gap-0'>
        <TabsList aria-label='Semantic view views' className='w-full px-5'>
          <TabsTrigger value='insights'>Insights</TabsTrigger>
          <TabsTrigger value='metrics'>Metrics</TabsTrigger>
          <TabsTrigger value='dimensions'>Dimensions</TabsTrigger>
          <TabsTrigger value='yaml'>YAML</TabsTrigger>
        </TabsList>
        <TabsContent value='insights'>
          <ObjectBody>
            <InsightsHeading period='Last 30 days' />
            <div className='grid items-start gap-3 xl:grid-cols-2'>
              <InsightCard title='Most used metrics'>
                {insights.isLoading ? (
                  <Quiet>Loading…</Quiet>
                ) : data?.most_used_metrics.length ? (
                  <RankedBars items={data.most_used_metrics} mono />
                ) : (
                  <Quiet>No questions in the last 30 days.</Quiet>
                )}
              </InsightCard>
              <InsightCard title='Asked through'>
                {data?.asked_through.length ? (
                  <RankedBars items={data.asked_through.map((item) => ({ ...item, icon: CHANNEL_ICONS[item.channel ?? ''] }))} />
                ) : (
                  <Quiet>No questions through Astro, an agent or a dashboard in the last 30 days.</Quiet>
                )}
              </InsightCard>
            </div>
          </ObjectBody>
        </TabsContent>
        <TabsContent value='metrics'>
          <ObjectBody tab>{data ? <FieldTable label='Metrics' rows={data.metrics} /> : <Quiet>Loading…</Quiet>}</ObjectBody>
        </TabsContent>
        <TabsContent value='dimensions'>
          <ObjectBody tab>{data ? <FieldTable label='Dimensions' rows={data.dimensions} /> : <Quiet>Loading…</Quiet>}</ObjectBody>
        </TabsContent>
        <TabsContent value='yaml'>
          <ObjectBody tab>
            {data?.yaml ? (
              <pre aria-label='Semantic view YAML' className='overflow-x-auto rounded-xl border border-border bg-subtle px-3 py-2.5 type-mono leading-[18px] text-foreground'>
                {data.yaml}
              </pre>
            ) : (
              <Quiet>{insights.isLoading ? 'Loading…' : 'No definition to show.'}</Quiet>
            )}
          </ObjectBody>
        </TabsContent>
      </Tabs>
    </div>
  )
}
