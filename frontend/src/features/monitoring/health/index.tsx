import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { AlertCircle, RefreshCw } from 'lucide-react'
import { cn } from '@/lib/utils'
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
import {
  Callout,
  type CalloutTone,
  LakeEmpty,
  LakePage,
  SectionHeading,
  SkeletonRows,
  StatsStrip,
  TableCard,
} from '../components/lake-kit'
import {
  OVERALL_LABEL,
  OVERALL_TONE,
  VERDICT_TONE,
  fetchAlerts,
  fetchReadiness,
  firingAlerts,
  sortAlerts,
  sortFindings,
  verdictLabel,
  type Alert,
  type FindingStatus,
} from './api'

const FINDING_CALLOUT: Record<FindingStatus, CalloutTone> = {
  PASS: 'success',
  NEEDS_CHANGE: 'warning',
  BLOCKED: 'danger',
  REVIEW: 'info',
}

const FINDING_LABEL: Record<FindingStatus, string> = {
  PASS: 'Pass',
  NEEDS_CHANGE: 'Needs change',
  BLOCKED: 'Blocked',
  REVIEW: 'Review',
}

function alertState(alert: Alert): {
  tone: 'danger' | 'warning' | 'success' | 'neutral' | 'info'
  label: string
} {
  if (alert.status === 'unknown') return { tone: 'neutral', label: 'No data' }
  if (alert.status === 'ok') return { tone: 'success', label: 'OK' }
  if (alert.severity === 'critical') return { tone: 'danger', label: 'Critical' }
  if (alert.severity === 'warning') return { tone: 'warning', label: 'Warning' }
  return { tone: 'info', label: 'Info' }
}

function formatNow(value: Alert['value']) {
  if (value === null || value === undefined || value === '') return '—'
  return String(value)
}

function AlertTable({ alerts }: { alerts: Alert[] }) {
  return (
    <TableCard>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className='ps-2.5'>Rule</TableHead>
            <TableHead className='hidden w-[240px] md:table-cell'>Signal</TableHead>
            <TableHead className='hidden w-[120px] sm:table-cell'>Threshold</TableHead>
            <TableHead className='w-[100px] text-right'>Now</TableHead>
            <TableHead className='w-[120px] pe-2.5'>State</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {alerts.map((alert) => {
            const state = alertState(alert)
            return (
              <TableRow key={alert.id}>
                <TableCell className='ps-2.5'>
                  <span className='block truncate type-body-medium' title={alert.description}>
                    {alert.title}
                  </span>
                </TableCell>
                <TableCell className='hidden md:table-cell'>
                  <span className='block truncate type-mono text-ink-secondary'>
                    {alert.detail}
                  </span>
                </TableCell>
                <TableCell className='hidden truncate sm:table-cell'>{alert.threshold}</TableCell>
                <TableCell className='text-right tabular-nums'>
                  {formatNow(alert.value)}
                </TableCell>
                <TableCell className='pe-2.5'>
                  <StatusBadge tone={state.tone}>{state.label}</StatusBadge>
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
    </TableCard>
  )
}

export function MonitoringHealth() {
  const alertsQuery = useQuery({
    queryKey: ['monitoring-alerts'],
    queryFn: fetchAlerts,
    refetchInterval: 30_000,
  })
  const readinessQuery = useQuery({
    queryKey: ['monitoring-readiness'],
    queryFn: fetchReadiness,
  })

  const alerts = useMemo(() => sortAlerts(alertsQuery.data?.alerts ?? []), [alertsQuery.data])
  const findings = useMemo(
    () => sortFindings(readinessQuery.data?.findings ?? []),
    [readinessQuery.data]
  )

  const summary = alertsQuery.data?.summary
  const firing = useMemo(() => firingAlerts(alerts), [alerts])
  // Each section shows its own first load; the banner is only for a refresh
  // over data already on screen.
  const isFirstLoad = alertsQuery.isLoading || readinessQuery.isLoading
  const isFetching = alertsQuery.isFetching || readinessQuery.isFetching

  const refetchAll = () => {
    void alertsQuery.refetch()
    void readinessQuery.refetch()
  }

  return (
    <LakePage
      title='Production Health'
      description='Alert rules and the production readiness audit.'
      badge={
        summary ? (
          <StatusBadge tone={OVERALL_TONE[summary.overall]} aria-label='Overall health'>
            {OVERALL_LABEL[summary.overall]}
          </StatusBadge>
        ) : null
      }
      actions={
        <Button variant='outline' onClick={refetchAll} disabled={isFetching}>
          <RefreshCw className={cn(isFetching && 'animate-spin')} />
          Refresh
        </Button>
      }
      bodyClassName='relative'
    >
      {isFetching && !isFirstLoad ? <RefreshBanner label='Refreshing' /> : null}

      {alertsQuery.isLoading ? (
        <TableCard>
          <SkeletonRows rows={4} label='Loading alert rules' />
        </TableCard>
      ) : alertsQuery.isError ? (
        <TableCard>
          <LakeEmpty
            icon={AlertCircle}
            title='Could not load alert rules'
            description='The engine did not answer the alert probes. The cluster may still be serving queries.'
            action={
              <Button variant='outline' onClick={() => void alertsQuery.refetch()}>
                Retry
              </Button>
            }
          />
        </TableCard>
      ) : (
        <>
          <StatsStrip
            items={[
              {
                label: 'Critical',
                value: summary?.counts.critical ?? 0,
                tone: (summary?.counts.critical ?? 0) > 0 ? 'danger' : undefined,
              },
              {
                label: 'Warnings',
                value: summary?.counts.warning ?? 0,
                tone: (summary?.counts.warning ?? 0) > 0 ? 'warning' : undefined,
              },
              { label: 'No data', value: summary?.unknown ?? 0 },
              { label: 'Rules', value: alerts.length },
            ]}
          />
          <section aria-label='Alert rules' className='flex flex-col gap-3'>
            <SectionHeading
              title='Alert rules'
              count={alerts.length}
              right={
                <span className='sr-only'>{firing.length} firing</span>
              }
            />
            {alerts.length > 0 ? (
              <AlertTable alerts={alerts} />
            ) : (
              <TableCard>
                <LakeEmpty title='No alert rules' description='The engine reported no alert rules.' />
              </TableCard>
            )}
          </section>
        </>
      )}

      <section aria-label='Production readiness audit' className='flex flex-col gap-3'>
        <SectionHeading
          title='Readiness audit'
          description='Read only.'
          right={
            readinessQuery.data ? (
              <StatusBadge tone={VERDICT_TONE[readinessQuery.data.result] ?? 'neutral'}>
                {verdictLabel(readinessQuery.data.result)}
              </StatusBadge>
            ) : null
          }
        />
        {readinessQuery.isLoading ? (
          <SkeletonRows rows={3} height={40} label='Loading readiness audit' />
        ) : readinessQuery.isError ? (
          <Callout
            tone='danger'
            title='Could not load the readiness audit'
            action={
              <Button variant='outline' onClick={() => void readinessQuery.refetch()}>
                Retry
              </Button>
            }
          >
            The engine did not answer the readiness probes. The cluster may still be serving
            queries.
          </Callout>
        ) : findings.length === 0 ? (
          <p className='type-caption text-muted-foreground'>The audit returned no findings.</p>
        ) : (
          <div className='flex flex-col gap-2'>
            {findings.map((finding, index) => (
              <Callout
                key={`${finding.category}-${finding.name}-${index}`}
                tone={FINDING_CALLOUT[finding.status]}
                role='group'
              >
                <span className='flex flex-wrap items-baseline gap-x-2'>
                  <span className='text-foreground'>{finding.name}</span>
                  <span>{finding.detail}</span>
                  <span className='type-caption text-muted-foreground'>
                    {FINDING_LABEL[finding.status]} · {finding.category}
                  </span>
                </span>
              </Callout>
            ))}
            <p className='type-caption text-muted-foreground'>
              Review gates are things LakeSpace cannot prove from inside the engine, such as
              backup restore, failure domains and alert delivery. Check them separately.
            </p>
          </div>
        )}
      </section>
    </LakePage>
  )
}
