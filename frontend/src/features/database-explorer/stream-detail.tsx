import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { AlertCircle, History, MessageSquare, Table, Terminal, UserCog, Workflow } from 'lucide-react'
import { api } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { useAssistant } from '@/features/assistant'
import { formatRelativeTime } from '@/features/dashboard/home-data'
import { Button } from '@/components/ui/button'
import { StatusBadge } from '@/components/ui/status-badge'
import {
  Table as DataTable,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { compactCount } from './helpers'
import { DetailCard, ObjectBody, ObjectHeader, type Fact } from './object-header'
import { agoParts, browserZone, describeSchedule } from './object-format'
import { Figures, InsightsHeading, ItemRow, KitProps, Spark } from './object-insights'
import { SqlCodeBlock } from './sql-code-block'
import { Figure, InsightCard, Quiet, useTableAccess } from './table-insights'
import type { ExplorerNode } from './types'

type StreamStatus = {
  name: string
  source: string
  mode: string
  owner_role: string | null
  status: string
  reason?: string
  offset?: number
  head?: number
  pending_commits?: number
  has_data?: boolean
  stale_after?: string | null
  retention_days?: number
  show_initial_rows?: boolean
}

type StreamBacklog = {
  pending_commits: number
  pending_row_changes: number
  oldest_pending_commit_at: string | null
  stale_after: string | null
}

type StreamInsights = {
  inserted: number
  updated: number
  deleted: number
  changes_per_hour: { hour: string; changes: number }[]
  consumes_today: number
  rows_applied_today: number
}

type Consumption = {
  consume_id: string
  state: string
  offset_from: number
  offset_to: number
  target: string
  principal: string
  at: string
}

type StreamConsumer = {
  graph_id: string
  task: string
  schedule_kind: string | null
  schedule_expr: string | null
  on_data: boolean
  runs_today: number
  last_run: { started_at: string | null } | null
}

type StreamTab = 'insights' | 'changes' | 'consumers' | 'ddl'

export function Failure({ message }: { message: string }) {
  return (
    <div className='mx-5 mt-4 flex items-center gap-2 rounded-lg border border-border bg-surface p-3 type-body text-status-danger'>
      <AlertCircle aria-hidden='true' className='size-4' />
      {message}
    </div>
  )
}


function shortDay(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

/** The stream's statement, rebuilt from its definition (LakeSpace keeps no SQL text). */
function streamDdl(qualified: string, status: StreamStatus): string {
  const options = [
    status.mode.toUpperCase() === 'APPEND_ONLY' ? 'APPEND_ONLY = TRUE' : null,
    status.show_initial_rows ? 'SHOW_INITIAL_ROWS = TRUE' : null,
  ].filter(Boolean)
  return `CREATE STREAM ${qualified}\nON TABLE ${status.source}${options.length ? `\n${options.join('\n')}` : ''};`
}

/**
 * Frame 04l: what waits in a stream, who consumes it and its bookmark. Read
 * from the stream service as the caller: counts and offsets, never row images.
 */
export function StreamDetail({ node, onQuery }: { node: ExplorerNode; onQuery?: (sql: string) => void }) {
  const [tab, setTab] = useState<StreamTab>('insights')
  const { askAstro } = useAssistant()
  const epoch = useAuthStore((state) => state.securityEpoch)
  const database = node.database ?? ''
  const base = `/streams/${encodeURIComponent(database)}/${encodeURIComponent(node.label)}`
  const zone = browserZone()
  const status = useQuery<StreamStatus>({
    queryKey: ['explorer', 'stream', epoch, database, node.label],
    queryFn: () => api.get<StreamStatus>(base),
    retry: false,
  })
  const ready = status.data?.status === 'READY'
  const backlog = useQuery<StreamBacklog>({
    queryKey: ['explorer', 'stream-backlog', epoch, database, node.label],
    queryFn: () => api.get<StreamBacklog>(`${base}/backlog`),
    enabled: ready,
    retry: false,
  })
  const insights = useQuery<StreamInsights>({
    queryKey: ['explorer', 'stream-insights', epoch, database, node.label, zone],
    queryFn: () => api.get<StreamInsights>(`${base}/insights?tz=${encodeURIComponent(zone)}`),
    enabled: ready,
    retry: false,
  })
  const consumptions = useQuery<{ consumptions: Consumption[] }>({
    queryKey: ['explorer', 'stream-consumptions', epoch, database, node.label],
    queryFn: () => api.get<{ consumptions: Consumption[] }>(`${base}/consumptions?limit=20`),
    retry: false,
  })
  const consumers = useQuery<{ consumers: StreamConsumer[] }>({
    queryKey: ['explorer', 'stream-consumers', epoch, database, node.label, zone],
    queryFn: () =>
      api.get<{ consumers: StreamConsumer[] }>(
        `/task-orchestration/stream-consumers?database=${encodeURIComponent(database)}&name=${encodeURIComponent(node.label)}&tz=${encodeURIComponent(zone)}`,
      ),
    retry: false,
  })
  const [sourceDb, sourceTable] = (status.data?.source ?? '.').split('.', 2)
  const access = useTableAccess(sourceDb, sourceTable, !!status.data)

  if (status.isLoading) return <p className='px-5 py-8 type-body text-muted-foreground'>Loading stream…</p>
  if (status.isError || !status.data) return <Failure message='This stream could not be read for your role.' />
  const data = status.data
  const qualified = `${database}.${node.label}`
  const last = consumptions.data?.consumptions[0]
  const consumer = consumers.data?.consumers[0]
  const counts = insights.data
  const rules = access.data?.rules ?? []
  const filters = rules.filter((rule) => rule.kind !== 'mask').length
  const masks = rules.filter((rule) => rule.kind === 'mask').length
  const sourceRules = access.isError
    ? '—'
    : !access.data
      ? '…'
      : filters || masks
        ? [filters ? `${filters} ${filters === 1 ? 'filter' : 'filters'}` : null, masks ? `${masks} ${masks === 1 ? 'mask' : 'masks'}` : null]
            .filter(Boolean)
            .join(', ')
        : 'No filters or masks'
  const [lastRun, lastRunNote] = agoParts(consumer?.last_run?.started_at)
  const mode = data.mode.toLowerCase().replace(/_/g, ' ')

  const facts: Fact[] = [
    { icon: Table, label: `On ${data.source}` },
    { icon: History, label: `${mode.charAt(0).toUpperCase()}${mode.slice(1)} mode` },
    ...(data.owner_role ? [{ icon: UserCog, label: `Owner ${data.owner_role}` }] : []),
    ...(last ? [{ dot: 'success' as const, label: `Consumed ${formatRelativeTime(last.at)}` }] : []),
  ]

  return (
    <div className='flex flex-col'>
      <ObjectHeader
        node={node}
        icon={History}
        tone='amber'
        parents={[node.catalog ?? '', database].filter(Boolean)}
        name={node.label}
        badge={
          ready ? (
            <StatusBadge tone='success'>Readable</StatusBadge>
          ) : (
            <StatusBadge tone='warning'>{data.status.charAt(0) + data.status.slice(1).toLowerCase().replace(/_/g, ' ')}</StatusBadge>
          )
        }
        facts={facts}
        actions={
          <>
            <Button variant='outline' size='sm' onClick={() => void askAstro(`Explain what the stream ${qualified} captures and how to consume it.`)}>
              <MessageSquare />
              Ask Astro
            </Button>
            {onQuery ? (
              <Button size='sm' onClick={() => onQuery(`SELECT *\nFROM ${qualified}\nLIMIT 100;`)}>
                <Terminal />
                Read changes
              </Button>
            ) : null}
          </>
        }
      />
      <Tabs value={tab} onValueChange={(value) => setTab(value as StreamTab)} className='gap-0'>
        <TabsList aria-label='Stream views' className='w-full px-5'>
          <TabsTrigger value='insights'>Insights</TabsTrigger>
          <TabsTrigger value='changes'>Changes waiting</TabsTrigger>
          <TabsTrigger value='consumers'>Consumers</TabsTrigger>
          <TabsTrigger value='ddl'>DDL</TabsTrigger>
        </TabsList>
        <TabsContent value='insights'>
          <ObjectBody>
            {!ready && data.reason ? <Quiet>{data.reason}</Quiet> : null}
            <InsightsHeading period='Last 7 days' />
            <div className='grid items-start gap-3 xl:grid-cols-2'>
              <InsightCard title='Changes waiting' link={{ label: 'View changes', onClick: () => setTab('changes') }}>
                <Figures>
                  <Figure label='Inserted' value={counts ? compactCount(counts.inserted) : '—'} />
                  <Figure label='Updated' value={counts ? compactCount(counts.updated) : '—'} />
                  <Figure label='Deleted' value={counts ? compactCount(counts.deleted) : '—'} />
                </Figures>
                <Quiet>Rows changed since the last consume.</Quiet>
              </InsightCard>
              <InsightCard
                title='Consumed by'
                link={consumer ? { label: 'View task', to: '/tasks/$graphId', params: { graphId: consumer.graph_id } } : undefined}
              >
                {consumer ? (
                  <>
                    <ItemRow
                      icon={Workflow}
                      name={consumer.task}
                      meta={`${describeSchedule(consumer.schedule_kind, consumer.schedule_expr)}${consumer.on_data ? ' · when the stream has data' : ''}`}
                      mono
                    />
                    <Figures>
                      <Figure label='Runs today' value={compactCount(consumer.runs_today)} />
                      <Figure label='Rows applied' value={counts ? compactCount(counts.rows_applied_today, true) : '—'} />
                      <Figure label='Last run' value={lastRun} note={lastRunNote} />
                    </Figures>
                  </>
                ) : (
                  <Quiet>{consumers.isLoading ? 'Loading…' : 'No task you can see consumes this stream.'}</Quiet>
                )}
              </InsightCard>
            </div>
            <div className='flex flex-col items-start gap-3 xl:flex-row'>
              <InsightCard title='Changes per hour' className='w-full xl:flex-1'>
                {counts ? (
                  <Spark
                    values={counts.changes_per_hour.map((item) => item.changes)}
                    titles={counts.changes_per_hour.map((item) => `${new Date(item.hour).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}: ${item.changes.toLocaleString('en-US')}`)}
                    width={560}
                    height={60}
                    label='Changes per hour, last 24 hours'
                  />
                ) : (
                  <Quiet>{insights.isLoading ? 'Loading…' : 'No changes recorded.'}</Quiet>
                )}
              </InsightCard>
              <InsightCard title='Bookmark' className='w-full xl:w-[320px] xl:shrink-0'>
                <KitProps
                  keyWidth={110}
                  items={[
                    { key: 'Offset', value: data.offset != null ? `v.${data.offset}` : '—', mono: true },
                    { key: 'Source version', value: data.head != null ? `v.${data.head}` : '—', mono: true },
                    { key: 'Stale after', value: data.stale_after ? `${shortDay(data.stale_after)} if not read` : '—' },
                    { key: 'Source rules', value: sourceRules },
                  ]}
                />
              </InsightCard>
            </div>
          </ObjectBody>
        </TabsContent>
        <TabsContent value='changes'>
          <ObjectBody tab>
            <DetailCard title='Changes waiting'>
              <Figures>
                <Figure label='Row changes' value={backlog.data ? compactCount(backlog.data.pending_row_changes) : '—'} />
                <Figure label='Commits' value={backlog.data ? compactCount(backlog.data.pending_commits) : '—'} />
                <Figure
                  label='Oldest change'
                  value={backlog.data?.oldest_pending_commit_at ? formatRelativeTime(backlog.data.oldest_pending_commit_at) : '—'}
                />
              </Figures>
              <Quiet>Row changes since the last consume, before reduction. A Standard stream may return fewer.</Quiet>
              {onQuery ? (
                <div>
                  <Button variant='outline' size='sm' onClick={() => onQuery(`SELECT *\nFROM ${qualified}\nLIMIT 100;`)}>
                    <Terminal />
                    Read changes
                  </Button>
                </div>
              ) : null}
            </DetailCard>
          </ObjectBody>
        </TabsContent>
        <TabsContent value='consumers'>
          <ObjectBody tab>
            {consumptions.data?.consumptions.length ? (
              <div className='overflow-hidden rounded-lg border border-border'>
                <DataTable>
                  <TableHeader>
                    <TableRow className='hover:bg-transparent'>
                      <TableHead>Target</TableHead>
                      <TableHead className='w-[140px]'>By</TableHead>
                      <TableHead className='w-[150px] text-right'>Offsets</TableHead>
                      <TableHead className='w-[130px]'>State</TableHead>
                      <TableHead className='w-[110px]'>When</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {consumptions.data.consumptions.map((item) => (
                      <TableRow key={`${item.consume_id}:${item.state}`}>
                        <TableCell className='h-[34px] type-mono'>{item.target}</TableCell>
                        <TableCell>{item.principal}</TableCell>
                        <TableCell className='text-right tabular-nums'>
                          {item.offset_from} → {item.offset_to}
                        </TableCell>
                        <TableCell>{item.state.toLowerCase().replace(/_/g, ' ')}</TableCell>
                        <TableCell>{formatRelativeTime(item.at)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </DataTable>
              </div>
            ) : (
              <Quiet>{consumptions.isLoading ? 'Loading…' : 'Nothing has consumed this stream yet.'}</Quiet>
            )}
          </ObjectBody>
        </TabsContent>
        <TabsContent value='ddl'>
          <ObjectBody tab>
            <SqlCodeBlock source={streamDdl(qualified, data)} label='Stream DDL' />
          </ObjectBody>
        </TabsContent>
      </Tabs>
    </div>
  )
}
