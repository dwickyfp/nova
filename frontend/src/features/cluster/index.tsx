import { useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { RefreshCw } from 'lucide-react'
import { useEffect } from 'react'
import { Button } from '@/components/ui/button'
import { RefreshBanner } from '@/components/ui/loading-overlay'
import { StatusBadge } from '@/components/ui/status-badge'
import { formatDuration, formatNumber } from '@/lib/format'
import { cn } from '@/lib/utils'
import {
  Callout,
  LakePage,
  SectionHeading,
  SkeletonRows,
  StatsStrip,
} from '@/features/monitoring/components/lake-kit'
import {
  fetchFeMetrics,
  fetchRuntimeHealth,
  hasAnyMetric,
  metricValue,
  successRate,
  type RuntimeHealthResponse,
  type RuntimeHealthStatus,
} from './api'

function runtimeStatusTone(status: RuntimeHealthStatus) {
  if (status === 'healthy') return 'success' as const
  if (status === 'unhealthy') return 'danger' as const
  return 'warning' as const
}

/** "3 active workers reporting heartbeats" reads as "3 ready". */
function workersReady(message: string) {
  const count = /(\d+)\s+active\s+worker/i.exec(message)?.[1]
  return count ? `${count} ready` : 'Ready to run tasks'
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
        { label: 'Query engine', health: data.gateway, ready: 'Ready for queries' },
        { label: 'Session store', health: data.redis, ready: 'Keeping sessions' },
        { label: 'Scheduler', health: data.scheduler, ready: 'Running tasks on schedule' },
        { label: 'Workers', health: data.worker, ready: workersReady(data.worker.message) },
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
        description='The query engine, the session store and the processes that run tasks.'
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
          LakeSpace could not read their health. Query health below is unaffected.
        </Callout>
      ) : (
        <div className='grid gap-3 sm:grid-cols-2 xl:grid-cols-4'>
          {services.map(({ label, health, ready }) => (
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
              {/* A healthy service gets a plain line; the service's own message
                  names its internals, so it shows only when something is wrong. */}
              <p className='truncate type-caption text-muted-foreground' title={health.status === 'healthy' ? undefined : health.message}>
                {health.status === 'healthy' ? ready : health.message}
              </p>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

export function ClusterMonitorPage() {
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
      toast.error('Could not load query health')
    }
  }, [metricsQuery.error])

  const metrics = metricsQuery.data?.metrics
  const metricsAvailable = hasAnyMetric(metrics)
  const rate = successRate(metrics)
  const isRefreshing = metricsQuery.isFetching || runtimeHealthQuery.isFetching
  const refreshAll = () => {
    void metricsQuery.refetch()
    void runtimeHealthQuery.refetch()
  }
  const engineDown = runtimeHealthQuery.data?.gateway.status === 'unhealthy'

  return (
    <LakePage
      title='Cluster Monitor'
      description='Services and query health, read live.'
      badge={
        engineDown ? <StatusBadge tone='danger'>Query engine not ready</StatusBadge> : null
      }
      actions={
        <Button variant='outline' disabled={isRefreshing} onClick={refreshAll}>
          <RefreshCw className={cn(isRefreshing && 'animate-spin')} />
          Refresh
        </Button>
      }
      bodyClassName='relative'
    >
      {isRefreshing && !metricsQuery.isLoading && !runtimeHealthQuery.isLoading ? (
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
          description='Counters since the query engine last started.'
        />
        {metricsQuery.isLoading ? (
          <SkeletonRows rows={1} height={60} label='Loading query health' />
        ) : metricsQuery.isError ? (
          <Callout
            tone='danger'
            title='Could not load query engine metrics'
            action={
              <Button variant='outline' onClick={() => void metricsQuery.refetch()}>
                Retry
              </Button>
            }
          >
            LakeSpace could not read the query engine's counters. Services above are unaffected.
          </Callout>
        ) : !metricsAvailable ? (
          <Callout tone='info' title='No query counters reported'>
            The query engine reported no counters. Only the ACCOUNTADMIN role reads them, and a
            query engine that has not served a query yet has none.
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

    </LakePage>
  )
}
