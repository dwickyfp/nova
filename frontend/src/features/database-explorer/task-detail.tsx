import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { toast } from 'sonner'
import { ArrowDownRight, ArrowUpRight, Clock, ExternalLink, GitBranch, Play, Send, UserCog, Workflow } from 'lucide-react'
import { api } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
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
import { formatRelativeTime } from '@/features/dashboard/home-data'
import {
  fetchGraph,
  fetchGraphRunsPage,
  fetchGraphs,
  fetchTaskSQL,
  runGraph,
  type GraphRunResponse,
} from '@/features/task-orchestration/api'
import { ObjectBody, ObjectHeader, type Fact } from './object-header'
import { dayAndTime, describeSchedule, timeUntil } from './object-format'
import { Figures, InsightsHeading, ItemRow, Spark } from './object-insights'
import { SqlCodeBlock } from './sql-code-block'
import { Failure } from './stream-detail'
import { Figure, InsightCard, Quiet } from './table-insights'
import { seconds } from './view-detail'
import type { ExplorerNode } from './types'

type TaskTab = 'insights' | 'steps' | 'runs' | 'ddl'
type TableUse = { name: string; catalog: string }
type TaskNotification = { target: string; channel: 'slack' | 'email'; on_event: 'failure' }
type TaskFailureEvent = { graph_run_id: string; target: string; channel: 'slack' | 'email'; failed_at: string }
type GraphInsights = {
  graph_id: string
  next_run_at: string | null
  reads: TableUse[]
  writes: TableUse[]
  /** Who is told when a run fails, and the failures kept for them (shown in the app, never sent). */
  notifications?: TaskNotification[]
  failures?: TaskFailureEvent[]
}
type TaskRow = { id: string; name: string; graph_id: string }

const DAYS = 30
const SUCCESS = new Set<string>(['success'])
const FAILED = new Set<string>(['failed', 'cancelled'])

function duration(run: GraphRunResponse): number | null {
  if (!run.started_at || !run.finished_at) return null
  const ms = new Date(run.finished_at).getTime() - new Date(run.started_at).getTime()
  return Number.isFinite(ms) && ms >= 0 ? ms : null
}

function median(values: number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}


/**
 * Frame 04o: a task's runs and the tables it reads and writes, a summary next
 * to its full run graph on Tasks. Reads the task's graph as the caller: the
 * graph is visible only to its owner role (or an administrator).
 */
export function TaskDetail({ node }: { node: ExplorerNode }) {
  const [tab, setTab] = useState<TaskTab>('insights')
  const [starting, setStarting] = useState(false)
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const epoch = useAuthStore((state) => state.securityEpoch)
  const database = node.database ?? ''
  const tasks = useQuery<{ tasks: TaskRow[] }>({
    queryKey: ['explorer', 'task-rows', epoch, database],
    queryFn: () => api.get<{ tasks: TaskRow[] }>(`/task-orchestration/tasks?database=${encodeURIComponent(database)}`),
    retry: false,
  })
  const task = tasks.data?.tasks.find((item) => item.name === node.label)
  const graphId = task?.graph_id
  const graphs = useQuery({ queryKey: ['explorer', 'task-graphs', epoch], queryFn: ({ signal }) => fetchGraphs(signal), retry: false })
  const graph = graphs.data?.graphs.find((item) => item.graph_id === graphId)
  const runs = useQuery({
    queryKey: ['explorer', 'task-runs', epoch, graphId],
    queryFn: ({ signal }) => fetchGraphRunsPage(graphId ?? '', { limit: 100, offset: 0 }, signal),
    enabled: !!graphId,
    retry: false,
  })
  const insights = useQuery<GraphInsights>({
    queryKey: ['explorer', 'task-insights', epoch, graphId],
    queryFn: () => api.get<GraphInsights>(`/task-orchestration/graphs/${encodeURIComponent(graphId ?? '')}/insights`),
    enabled: !!graphId,
    retry: false,
  })
  const steps = useQuery({
    queryKey: ['explorer', 'task-steps', epoch, graphId],
    queryFn: ({ signal }) => fetchGraph(graphId ?? '', signal),
    enabled: !!graphId && tab === 'steps',
    retry: false,
  })
  const code = useQuery({
    queryKey: ['explorer', 'task-code', epoch, graphId, task?.id],
    queryFn: ({ signal }) => fetchTaskSQL(graphId ?? '', task?.id ?? '', signal),
    enabled: !!graphId && !!task && tab === 'ddl',
    retry: false,
  })

  if (tasks.isLoading) return <p className='px-5 py-8 type-body text-muted-foreground'>Loading task…</p>
  if (tasks.isError || !task || !graphId) return <Failure message='This task could not be read for your role.' />

  const since = Date.now() - DAYS * 86_400_000
  const recent = (runs.data?.runs ?? []).filter((run) => run.started_at && new Date(run.started_at).getTime() >= since)
  const ordered = [...recent].reverse()
  const succeeded = recent.filter((run) => SUCCESS.has(run.state)).length
  const finished = recent.filter((run) => SUCCESS.has(run.state) || FAILED.has(run.state)).length
  const typical = median(recent.filter((run) => SUCCESS.has(run.state)).map(duration).filter((ms): ms is number => ms != null))
  const lastStart = recent[0]?.started_at ?? graph?.last_run?.started_at ?? null
  const active = (graph?.lifecycle_state ?? 'STARTED') === 'STARTED'
  const next = insights.data?.next_run_at
  const notifications = insights.data?.notifications ?? []
  const failures = insights.data?.failures ?? []

  const start = async () => {
    setStarting(true)
    try {
      await runGraph(graphId)
      toast.success(`${node.label} started`)
      await queryClient.invalidateQueries({ queryKey: ['explorer', 'task-runs'] })
    } catch (caught) {
      toast.error('Could not start the task', { description: caught instanceof Error ? caught.message : undefined })
    } finally {
      setStarting(false)
    }
  }
  const openTasks = () => void navigate({ to: '/tasks/$graphId', params: { graphId } })

  const facts: Fact[] = [
    ...(graph
      ? [{ icon: Clock, label: `${describeSchedule(graph.schedule_kind, graph.schedule_expr)}${graph.timezone && graph.schedule_kind === 'cron' ? ` · ${graph.timezone}` : ''}` }]
      : []),
    ...(graph?.owner_role ? [{ icon: UserCog, label: `Runs as ${graph.owner_role}` }] : []),
    ...(graph ? [{ icon: GitBranch, label: `${graph.node_count} ${graph.node_count === 1 ? 'step' : 'steps'}` }] : []),
    ...(next && active ? [{ dot: 'success' as const, label: `Next run ${timeUntil(next)}` }] : []),
  ]

  return (
    <div className='flex flex-col'>
      <ObjectHeader
        node={node}
        icon={Workflow}
        tone='amber'
        parents={[node.catalog ?? '', database].filter(Boolean)}
        name={node.label}
        badge={graph ? <StatusBadge tone={active ? 'success' : 'warning'}>{active ? 'Active' : 'Suspended'}</StatusBadge> : null}
        facts={facts}
        actions={
          <>
            {graph?.can_run ? (
              <Button variant='outline' size='sm' disabled={starting} onClick={() => void start()}>
                <Play />
                Run now
              </Button>
            ) : null}
            <Button size='sm' onClick={openTasks}>
              <ExternalLink />
              Open in Tasks
            </Button>
          </>
        }
      />
      <Tabs value={tab} onValueChange={(value) => setTab(value as TaskTab)} className='gap-0'>
        <TabsList aria-label='Task views' className='w-full px-5'>
          <TabsTrigger value='insights'>Insights</TabsTrigger>
          <TabsTrigger value='steps'>Steps</TabsTrigger>
          <TabsTrigger value='runs'>Runs</TabsTrigger>
          <TabsTrigger value='ddl'>DDL</TabsTrigger>
        </TabsList>
        <TabsContent value='insights'>
          <ObjectBody>
            <InsightsHeading period={`Last ${DAYS} days`} />
            <div className='grid items-start gap-3 xl:grid-cols-2'>
              <InsightCard title='Runs' link={{ label: 'View runs', onClick: () => setTab('runs') }}>
                <Figures>
                  <Figure
                    label='Succeeded'
                    value={runs.data ? String(succeeded) : '—'}
                    note={runs.data ? `of ${finished}` : undefined}
                    tone={succeeded ? 'text-status-success' : undefined}
                  />
                  <Figure label='Median time' value={typical != null ? seconds(typical) : '—'} />
                  <Figure label='Last run' value={lastStart ? dayAndTime(lastStart) : '—'} />
                </Figures>
                {ordered.length ? (
                  <Spark
                    values={ordered.map((run) => duration(run) ?? 0)}
                    tones={ordered.map((run) => (FAILED.has(run.state) ? 'bg-status-danger' : SUCCESS.has(run.state) ? 'bg-status-success' : 'bg-status-neutral'))}
                    titles={ordered.map((run) => `${run.started_at ? dayAndTime(run.started_at) : ''}: ${run.state}`)}
                    width={420}
                    height={30}
                    label={`Last ${ordered.length} runs`}
                  />
                ) : (
                  <Quiet>{runs.isLoading ? 'Loading…' : `No runs in the last ${DAYS} days.`}</Quiet>
                )}
              </InsightCard>
              <InsightCard title='Reads and writes' link={{ label: 'View lineage', onClick: openTasks }}>
                {insights.data && (insights.data.reads.length || insights.data.writes.length || notifications.length) ? (
                  <>
                    {insights.data.reads.map((item) => (
                      <ItemRow key={`r:${item.name}`} icon={ArrowDownRight} name={item.name} meta='Reads' mono />
                    ))}
                    {insights.data.writes.map((item) => (
                      <ItemRow key={`w:${item.name}`} icon={ArrowUpRight} name={item.name} meta='Writes' mono />
                    ))}
                    {notifications.map((item) => (
                      <ItemRow key={`n:${item.target}`} icon={Send} name={item.target} meta='Notifies on failure' />
                    ))}
                  </>
                ) : (
                  <Quiet>{insights.isLoading ? 'Loading…' : 'Its steps read and write no tables.'}</Quiet>
                )}
              </InsightCard>
            </div>
          </ObjectBody>
        </TabsContent>
        <TabsContent value='steps'>
          <ObjectBody tab>
            {steps.data?.nodes.length ? (
              <div className='overflow-hidden rounded-lg border border-border'>
                <DataTable>
                  <TableHeader>
                    <TableRow className='hover:bg-transparent'>
                      <TableHead>Step</TableHead>
                      <TableHead className='w-[120px]'>Language</TableHead>
                      <TableHead className='w-[140px]'>Last state</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {steps.data.nodes.map((step) => (
                      <TableRow key={step.task_id}>
                        <TableCell className='h-[34px] type-mono'>{step.name}</TableCell>
                        <TableCell>{step.language === 'python' ? 'Python' : 'SQL'}</TableCell>
                        <TableCell>{step.last_state ?? '—'}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </DataTable>
              </div>
            ) : (
              <Quiet>{steps.isLoading ? 'Loading…' : 'No steps.'}</Quiet>
            )}
          </ObjectBody>
        </TabsContent>
        <TabsContent value='runs'>
          <ObjectBody tab>
            {recent.length ? (
              <div className='overflow-hidden rounded-lg border border-border'>
                <DataTable>
                  <TableHeader>
                    <TableRow className='hover:bg-transparent'>
                      <TableHead>Started</TableHead>
                      <TableHead className='w-[140px]'>State</TableHead>
                      <TableHead className='w-[120px] text-right'>Time</TableHead>
                      <TableHead className='w-[120px]'>Trigger</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {recent.map((run) => (
                      <TableRow key={run.id}>
                        <TableCell className='h-[34px]'>{run.started_at ? dayAndTime(run.started_at) : '—'}</TableCell>
                        <TableCell>{run.state}</TableCell>
                        <TableCell className='text-right tabular-nums'>{duration(run) != null ? seconds(duration(run) ?? 0) : '—'}</TableCell>
                        <TableCell>{run.trigger_type}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </DataTable>
              </div>
            ) : (
              <Quiet>{runs.isLoading ? 'Loading…' : `No runs in the last ${DAYS} days.`}</Quiet>
            )}
            {graph?.last_run?.started_at ? <Quiet>{`Last run ${formatRelativeTime(graph.last_run.started_at)}.`}</Quiet> : null}
            {notifications.length ? (
              <Quiet>
                {failures.length
                  ? `${failures.length} ${failures.length === 1 ? 'failure' : 'failures'} recorded for ${[...new Set(failures.map((item) => item.target))].join(', ')} in the last ${DAYS} days, the latest ${dayAndTime(failures[0].failed_at)}. LakeSpace shows them here and does not send them to Slack or email.`
                  : `No failures recorded for ${notifications.map((item) => item.target).join(', ')} in the last ${DAYS} days.`}
              </Quiet>
            ) : null}
          </ObjectBody>
        </TabsContent>
        <TabsContent value='ddl'>
          <ObjectBody tab>
            {code.data?.sql ? <SqlCodeBlock source={code.data.sql} label='Task SQL' /> : <Quiet>{code.isLoading ? 'Loading…' : 'No SQL for this task.'}</Quiet>}
          </ObjectBody>
        </TabsContent>
      </Tabs>
    </div>
  )
}
