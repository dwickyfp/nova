import { useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { AlertCircle, Copy, Gauge, RefreshCw, Server } from 'lucide-react'
import { Link } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { Sheet, SheetContent, SheetFooter } from '@/components/ui/sheet'
import { Button } from '@/components/ui/button'
import { RefreshBanner } from '@/components/ui/loading-overlay'
import { StatusBadge } from '@/components/ui/status-badge'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { formatDateTime, formatDuration, formatNumber } from '@/lib/format'
import { cn } from '@/lib/utils'
import {
  Callout,
  IconTile,
  LakeEmpty,
  LakePage,
  SectionHeading,
  SkeletonRows,
  StatsStrip,
  TableCard,
} from '@/features/monitoring/components/lake-kit'
import {
  DrawerTitleRow,
  PropertyList,
} from '@/features/monitoring/components/lake-overlays'
import {
  countAlive,
  fetchFeMetrics,
  fetchNodes,
  fetchRuntimeHealth,
  hasAnyMetric,
  metricValue,
  successRate,
  type NodeRow,
  type RuntimeHealthResponse,
  type RuntimeHealthStatus,
} from './api'

function nodeTone(node: NodeRow) {
  if (node.alive === true) return 'success' as const
  if (node.alive === false) return 'danger' as const
  return 'neutral' as const
}

function nodeStatusLabel(node: NodeRow) {
  if (node.alive === true) return 'Alive'
  if (node.alive === false) return 'Down'
  return 'Unknown'
}

function nodeAddress(node: NodeRow) {
  return `${node.host || '—'}${node.port ? `:${node.port}` : ''}`
}

/** A percentage the engine reports as text such as "87.00 %". */
function percent(value: string | undefined) {
  if (!value) return null
  const number = Number.parseFloat(value)
  return Number.isFinite(number) ? Math.round(number) : null
}

type OpenNode = { kind: 'Frontend' | 'Backend'; node: NodeRow }

/**
 * Node detail drawer (frame 53a): the load figures and every field the
 * engine reported for this node. History and per-table sizes are not read.
 */
function NodeSheet({ open, onClose }: { open: OpenNode | null; onClose: () => void }) {
  const node = open?.node
  const raw = node?.raw ?? {}
  const tiles = [
    { label: 'Disk', value: percent(raw.MaxDiskUsedPct), unit: '%' },
    { label: 'CPU', value: percent(raw.CpuUsedPct), unit: '%' },
    { label: 'Memory', value: percent(raw.MemUsedPct), unit: '%' },
    {
      label: 'Tablets',
      value: raw.TabletNum ? Number.parseInt(raw.TabletNum, 10) : null,
      unit: '',
    },
  ].filter((tile) => tile.value != null && Number.isFinite(tile.value))
  const storage =
    raw.TotalCapacity && raw.AvailCapacity
      ? `${raw.TotalCapacity} · ${raw.AvailCapacity} free`
      : null
  const copyHost = () => {
    if (!node) return
    void navigator.clipboard
      ?.writeText(nodeAddress(node))
      .then(() => toast.success('Host copied'))
      .catch(() => toast.error('Could not copy the host'))
  }
  return (
    <Sheet open={Boolean(open)} onOpenChange={(next) => !next && onClose()}>
      <SheetContent
        className='sm:max-w-[460px]'
      >
        {open && node ? (
          <>
            <DrawerTitleRow
              tile={
                <IconTile icon={Server} tone={node.alive === false ? 'rose' : 'amber'} />
              }
              eyebrow={`${open.kind} node`}
              title={<span className='type-mono'>{nodeAddress(node)}</span>}
            />
            <div className='flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-[18px] py-4'>
              {raw.ErrMsg ? <Callout tone='danger'>{raw.ErrMsg}</Callout> : null}
              {tiles.length > 0 ? (
                <StatsStrip
                  items={tiles.map((tile) => ({
                    label: tile.label,
                    value: `${formatNumber(tile.value)}${tile.unit}`,
                  }))}
                />
              ) : null}
              <PropertyList
                keyWidth={110}
                items={[
                  {
                    label: 'State',
                    value: <StatusBadge tone={nodeTone(node)}>{nodeStatusLabel(node)}</StatusBadge>,
                  },
                  {
                    label: 'Up since',
                    value: raw.LastStartTime || raw.StartTime
                      ? formatDateTime(raw.LastStartTime || raw.StartTime)
                      : null,
                  },
                  {
                    label: 'Heartbeat',
                    value: node.lastHeartbeat ? formatDateTime(node.lastHeartbeat) : null,
                  },
                  { label: 'Storage', value: storage },
                  { label: 'Version', value: raw.Version || null, mono: true },
                ]}
              />
              <details className='group flex flex-col gap-1.5'>
                <summary className='cursor-pointer type-body-medium text-foreground marker:text-muted-foreground'>
                  Everything the engine reported
                </summary>
                <PropertyList
                  keyWidth={150}
                  items={Object.entries(raw)
                    .filter(([, value]) => value !== '')
                    .map(([label, value]) => ({ label, value, mono: true }))}
                />
              </details>
            </div>
            <SheetFooter className='justify-end'>
              <Button variant='outline' size='sm' onClick={copyHost}>
                <Copy />
                Copy host
              </Button>
              <Button variant='outline' size='sm' asChild>
                <Link to='/monitoring/health'>
                  <Gauge />
                  Open alert rules
                </Link>
              </Button>
            </SheetFooter>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  )
}

function runtimeStatusTone(status: RuntimeHealthStatus) {
  if (status === 'healthy') return 'success' as const
  if (status === 'unhealthy') return 'danger' as const
  return 'warning' as const
}

function runtimeStatusLabel(status: RuntimeHealthStatus) {
  if (status === 'healthy') return 'Healthy'
  if (status === 'unhealthy') return 'Unhealthy'
  return 'Unknown'
}

export function RuntimeHealthPanel({
  data,
  isLoading,
  isError,
  onRetry,
}: {
  data: RuntimeHealthResponse | undefined
  isLoading: boolean
  isError: boolean
  onRetry: () => void
}) {
  const services = data
    ? [
        { label: 'Session store', health: data.redis },
        { label: 'Scheduler', health: data.scheduler },
        { label: 'Workers', health: data.worker },
      ]
    : []
  const unhealthy = services.filter(({ health }) => health.status === 'unhealthy').length
  const unknown = services.filter(({ health }) => health.status === 'unknown').length
  const summary =
    unhealthy > 0
      ? {
          tone: 'danger' as const,
          label:
            unhealthy === 1
              ? '1 service needs attention'
              : `${unhealthy} services need attention`,
        }
      : unknown > 0
        ? { tone: 'warning' as const, label: `${unknown} unknown` }
        : { tone: 'success' as const, label: 'All healthy' }

  return (
    <section aria-label='LakeSpace services' className='flex flex-col gap-3'>
      <SectionHeading
        className='sr-only'
        title='Services'
        description='The session store and the processes that run tasks.'
        right={
          !isLoading && !isError && data ? (
            <StatusBadge tone={summary.tone}>{summary.label}</StatusBadge>
          ) : null
        }
      />
      {isLoading ? (
        <SkeletonRows rows={1} height={60} label='Checking services' />
      ) : isError ? (
        <Callout
          tone='danger'
          title='Could not check LakeSpace services'
          action={
            <Button variant='outline' onClick={onRetry}>
              Retry
            </Button>
          }
        >
          The runtime health endpoint did not respond. Cluster data below is unaffected.
        </Callout>
      ) : (
        <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-3'>
          {services.map(({ label, health }) => (
            <div
              key={label}
              className='flex min-w-0 flex-col gap-1 rounded-xl border border-border bg-surface px-3.5 py-[11px]'
            >
              <div className='flex items-center justify-between gap-2'>
                <span className='truncate type-body-medium text-foreground'>{label}</span>
                <StatusBadge tone={runtimeStatusTone(health.status)}>
                  {runtimeStatusLabel(health.status)}
                </StatusBadge>
              </div>
              <p className='truncate type-caption text-muted-foreground' title={health.message}>
                {health.message}
              </p>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

function NodeTable({
  title,
  nodes,
  isLoading,
  isError,
  onRetry,
  openNode,
  onOpen,
}: {
  title: string
  nodes: NodeRow[]
  isLoading: boolean
  isError: boolean
  onRetry: () => void
  openNode: NodeRow | null
  onOpen: (node: NodeRow) => void
}) {
  const { alive, total } = countAlive(nodes)

  return (
    <section aria-label={title} className='flex min-w-0 flex-col gap-3'>
      <SectionHeading
        title={title}
        count={isLoading || isError ? undefined : total}
        right={
          !isLoading && !isError && total > 0 && alive < total ? (
            <StatusBadge tone='warning'>
              {alive} of {total} alive
            </StatusBadge>
          ) : null
        }
      />
      <TableCard>
        {isLoading ? (
          <SkeletonRows rows={3} label={`Loading ${title.toLowerCase()}`} />
        ) : isError ? (
          <LakeEmpty
            icon={AlertCircle}
            title={`Could not load ${title.toLowerCase()}`}
            description='The engine did not answer the node inventory query. The cluster may still be serving queries.'
            action={
              <Button variant='outline' onClick={onRetry}>
                Retry
              </Button>
            }
          />
        ) : nodes.length === 0 ? (
          <LakeEmpty
            icon={Server}
            title='No nodes reported'
            description={`The engine returned an empty ${title.toLowerCase()} list.`}
          />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className='ps-2.5'>Host</TableHead>
                <TableHead className='w-[100px]'>Role</TableHead>
                <TableHead className='hidden w-[150px] sm:table-cell'>Heartbeat</TableHead>
                <TableHead className='w-[90px] pe-2.5'>State</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {nodes.map((node, index) => (
                <TableRow
                  key={`${node.host}-${node.port}-${index}`}
                  data-state={openNode === node ? 'selected' : undefined}
                  className='cursor-pointer'
                  onClick={() => onOpen(node)}
                >
                  <TableCell className='max-w-0 ps-2.5'>
                    <button
                      type='button'
                      aria-label={`Open node ${nodeAddress(node)}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        onOpen(node)
                      }}
                      className='block max-w-full truncate rounded-xs text-start type-mono outline-none focus-visible:ring-2 focus-visible:ring-ring'
                    >
                      {nodeAddress(node)}
                    </button>
                  </TableCell>
                  <TableCell className='capitalize'>
                    {node.role ? node.role.toLowerCase() : '—'}
                  </TableCell>
                  <TableCell className='hidden text-ink-secondary sm:table-cell'>
                    {formatDateTime(node.lastHeartbeat || null)}
                  </TableCell>
                  <TableCell className='pe-2.5'>
                    <StatusBadge tone={nodeTone(node)}>{nodeStatusLabel(node)}</StatusBadge>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </TableCard>
    </section>
  )
}

export function ClusterMonitorPage() {
  const frontendsQuery = useQuery({
    queryKey: ['cluster', 'frontends'],
    queryFn: () => fetchNodes('frontends'),
  })
  const backendsQuery = useQuery({
    queryKey: ['cluster', 'backends'],
    queryFn: () => fetchNodes('backends'),
  })
  const metricsQuery = useQuery({
    queryKey: ['cluster', 'fe-metrics'],
    queryFn: fetchFeMetrics,
  })
  const runtimeHealthQuery = useQuery({
    queryKey: ['cluster', 'runtime-health'],
    queryFn: fetchRuntimeHealth,
    refetchInterval: 15_000,
  })

  useEffect(() => {
    if (metricsQuery.error) {
      toast.error('Failed to load FE metrics', {
        description: metricsQuery.error.message,
      })
    }
  }, [metricsQuery.error])

  const metrics = metricsQuery.data?.metrics
  const metricsAvailable = hasAnyMetric(metrics)
  const rate = successRate(metrics)
  const frontends = frontendsQuery.data ?? []
  const backends = backendsQuery.data ?? []

  const isRefreshing =
    frontendsQuery.isFetching ||
    backendsQuery.isFetching ||
    metricsQuery.isFetching ||
    runtimeHealthQuery.isFetching

  const refreshAll = () => {
    void frontendsQuery.refetch()
    void backendsQuery.refetch()
    void metricsQuery.refetch()
    void runtimeHealthQuery.refetch()
  }
  const [openNode, setOpenNode] = useState<OpenNode | null>(null)
  const downNodes = [...frontends, ...backends].filter((node) => node.alive === false).length

  return (
    <LakePage
      title='Cluster Monitor'
      description='Services, query health and nodes, read live from the engine.'
      badge={
        downNodes > 0 ? (
          <StatusBadge tone='danger'>
            {downNodes === 1 ? '1 node down' : `${downNodes} nodes down`}
          </StatusBadge>
        ) : null
      }
      actions={
        <Button variant='outline' disabled={isRefreshing} onClick={refreshAll}>
          <RefreshCw className={cn(isRefreshing && 'animate-spin')} />
          Refresh
        </Button>
      }
      bodyClassName='relative'
    >
      {isRefreshing && !frontendsQuery.isLoading && !backendsQuery.isLoading ? (
        <RefreshBanner label='Refreshing cluster state…' />
      ) : null}

      <RuntimeHealthPanel
        data={runtimeHealthQuery.data}
        isLoading={runtimeHealthQuery.isLoading}
        isError={runtimeHealthQuery.isError}
        onRetry={() => void runtimeHealthQuery.refetch()}
      />

      <section aria-label='Query health' className='flex flex-col gap-3'>
        <SectionHeading
          title='Query health'
          description='Counters since the frontend last started.'
        />
        {metricsQuery.isLoading ? (
          <SkeletonRows rows={1} height={60} label='Loading query health' />
        ) : metricsQuery.isError ? (
          <Callout
            tone='danger'
            title='Could not load frontend metrics'
            action={
              <Button variant='outline' onClick={() => void metricsQuery.refetch()}>
                Retry
              </Button>
            }
          >
            The monitoring endpoint did not respond. Node inventory below is unaffected.
          </Callout>
        ) : !metricsAvailable ? (
          <Callout tone='info' title='No frontend counters reported'>
            The engine returned an empty metric set. This is normal on a cluster whose frontend
            has not served a query yet.
          </Callout>
        ) : (
          <StatsStrip
            items={[
              {
                label: 'Success rate',
                value: rate == null ? '—' : `${(rate * 100).toFixed(1)}%`,
                note: `${formatNumber(metricValue(metrics, 'query_success'))} of ${formatNumber(metricValue(metrics, 'query_total'))}`,
              },
              {
                label: 'Failed',
                value: formatNumber(metricValue(metrics, 'query_err')),
              },
              { label: 'Slow', value: formatNumber(metricValue(metrics, 'slow_query')) },
              {
                label: 'Average',
                value: formatDuration(metricValue(metrics, 'query_latency_ms')),
              },
              {
                label: 'p95',
                value: formatDuration(metricValue(metrics, 'query_latency_95th_ms')),
              },
              {
                label: 'p99',
                value: formatDuration(metricValue(metrics, 'query_latency_99th_ms')),
              },
              {
                label: 'Connections',
                value: formatNumber(metricValue(metrics, 'connection_total')),
              },
            ]}
          />
        )}
      </section>

      <div className='grid min-w-0 gap-4 lg:grid-cols-2'>
        <NodeTable
          title='Frontends'
          nodes={frontends}
          isLoading={frontendsQuery.isLoading}
          isError={frontendsQuery.isError}
          onRetry={() => void frontendsQuery.refetch()}
          openNode={openNode?.node ?? null}
          onOpen={(node) => setOpenNode({ kind: 'Frontend', node })}
        />
        <NodeTable
          title='Backends'
          nodes={backends}
          isLoading={backendsQuery.isLoading}
          isError={backendsQuery.isError}
          onRetry={() => void backendsQuery.refetch()}
          openNode={openNode?.node ?? null}
          onOpen={(node) => setOpenNode({ kind: 'Backend', node })}
        />
      </div>
      <NodeSheet open={openNode} onClose={() => setOpenNode(null)} />
    </LakePage>
  )
}
