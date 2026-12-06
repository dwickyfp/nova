import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { CirclePause, Code, Play, Plug, RadioTower, Table, UserCog } from 'lucide-react'
import { api } from '@/lib/api-client'
import { cn } from '@/lib/utils'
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
import { compactCount, formatBytes } from './helpers'
import { ObjectBody, ObjectHeader, PropertyList, type Fact } from './object-header'
import { Figures, InsightsHeading, KitLine } from './object-insights'
import { SqlCodeBlock } from './sql-code-block'
import { Failure } from './stream-detail'
import { Figure, InsightCard, Quiet } from './table-insights'
import type { ExplorerNode, RoutineLoadDetailResponse, RoutineLoadProgress } from './types'

/** A partition this many messages behind the topic is behind (a warning). */
export const BEHIND_LAG = 1000

type RoutineTab = 'insights' | 'partitions' | 'errors' | 'ddl'

/** Kit `barList` with a 140 px bar: Body label, the lag on the right; behind partitions in warning. */
function LagBars({ partitions }: { partitions: { partition: string; lag: number | null }[] }) {
  const max = Math.max(1, ...partitions.map((item) => item.lag ?? 0))
  return (
    <ul className='flex flex-col gap-2.5'>
      {partitions.map((item) => {
        const behind = (item.lag ?? 0) >= BEHIND_LAG
        return (
          <li key={item.partition} className='flex h-[22px] items-center gap-2'>
            <span className='min-w-0 flex-1 truncate type-body text-foreground'>{`Partition ${item.partition}`}</span>
            <span className='h-1.5 w-[140px] shrink-0 overflow-hidden rounded-[3px] bg-muted'>
              <span
                className={cn('block h-full rounded-[3px]', behind ? 'bg-status-warning' : 'bg-lake')}
                style={{ width: Math.max(3, Math.round(((item.lag ?? 0) / max) * 140)) }}
              />
            </span>
            <span className='min-w-11 shrink-0 text-right type-caption text-ink-secondary tabular-nums'>
              {item.lag != null ? item.lag.toLocaleString('en-US') : '—'}
            </span>
          </li>
        )
      })}
    </ul>
  )
}

/** 24-hour local time of an instant, as in "since 09:40". */
function clock(value: string): string {
  return new Date(value).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })
}

/** Labels at the start and each third of the window, then "Now" (kit lineChart labels). */
function windowLabels(hours: number, now = Date.now()): string[] {
  const start = now - hours * 3_600_000
  return [0, 1, 2].map((i) => clock(new Date(start + (i * hours * 3_600_000) / 3).toISOString())).concat('Now')
}

function title(state: string): string {
  return state.charAt(0) + state.slice(1).toLowerCase()
}

/**
 * Frame 04n: a routine load's rate, errors and lag per partition, from the
 * engine's own view of a job whose target the caller's session lists.
 */
export function RoutineLoadDetail({ node }: { node: ExplorerNode }) {
  const [tab, setTab] = useState<RoutineTab>('insights')
  const [busy, setBusy] = useState(false)
  const queryClient = useQueryClient()
  const epoch = useAuthStore((state) => state.securityEpoch)
  const database = node.database ?? ''
  const detail = useQuery<RoutineLoadDetailResponse>({
    queryKey: ['explorer', 'routine-load', epoch, database, node.label],
    queryFn: () =>
      api.get<RoutineLoadDetailResponse>(
        `/explorer/databases/${encodeURIComponent(database)}/routine-loads/${encodeURIComponent(node.label)}`,
      ),
    retry: false,
  })
  const progress = useQuery<RoutineLoadProgress>({
    queryKey: ['explorer', 'routine-load-progress', epoch, database, node.label],
    queryFn: () =>
      api.get<RoutineLoadProgress>(
        `/explorer/databases/${encodeURIComponent(database)}/routine-loads/${encodeURIComponent(node.label)}/load-progress?tz=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone)}`,
      ),
    retry: false,
  })

  if (detail.isLoading) return <p className='px-5 py-8 type-body text-muted-foreground'>Loading routine load…</p>
  if (detail.isError || !detail.data) return <Failure message='This routine load could not be read for your role.' />
  const data = detail.data
  const qualified = `${database}.${data.name}`
  const state = (data.engine_state ?? data.state).toUpperCase()
  const running = state === 'RUNNING'
  const behind = data.partitions.filter((item) => (item.lag ?? 0) >= BEHIND_LAG)
  const lagging = running && behind.length > 0
  const target = data.table_name.includes('.') ? data.table_name : `${database}.${data.table_name}`
  const history = progress.data
  // Since when loading into this table has waited, from the pipe ledger (routine load retires at W5).
  const since = history?.waiting_files && history.waiting_since ? ` since ${clock(history.waiting_since)}` : ''

  const run = async (sql: string, done: string, failed: string) => {
    setBusy(true)
    try {
      await api.post('/query/execute', { sql, database })
      toast.success(done)
      await queryClient.invalidateQueries({ queryKey: ['explorer', 'routine-load'] })
    } catch (caught) {
      toast.error(failed, { description: caught instanceof Error ? caught.message : undefined })
    } finally {
      setBusy(false)
    }
  }

  const facts: Fact[] = [
    { icon: Plug, label: `${data.connection_name} · topic ${data.topic}`, mono: true },
    { icon: Table, label: `Into ${target}` },
    { icon: UserCog, label: `Owner ${data.owner_role}` },
    { dot: lagging ? 'warning' : running ? 'success' : 'neutral', label: title(state) },
  ]

  return (
    <div className='flex flex-col'>
      <ObjectHeader
        node={node}
        icon={RadioTower}
        tone='rose'
        parents={[node.catalog ?? 'default_catalog', database]}
        name={data.name}
        badge={
          lagging ? (
            <StatusBadge tone='warning'>Behind</StatusBadge>
          ) : (
            <StatusBadge tone={running ? 'success' : 'warning'}>{title(state)}</StatusBadge>
          )
        }
        facts={facts}
        actions={
          <>
            {running ? (
              <Button variant='outline' size='sm' disabled={busy} onClick={() => void run(`PAUSE ROUTINE LOAD FOR ${qualified};`, `${data.name} paused`, 'Could not pause the routine load')}>
                <CirclePause />
                Pause
              </Button>
            ) : state === 'PAUSED' ? (
              <Button variant='outline' size='sm' disabled={busy} onClick={() => void run(`RESUME ROUTINE LOAD FOR ${qualified};`, `${data.name} resumed`, 'Could not resume the routine load')}>
                <Play />
                Resume
              </Button>
            ) : null}
            <Button variant='outline' size='sm' onClick={() => setTab('ddl')}>
              <Code />
              Show DDL
            </Button>
          </>
        }
      />
      <Tabs value={tab} onValueChange={(value) => setTab(value as RoutineTab)} className='gap-0'>
        <TabsList aria-label='Routine load views' className='w-full px-5'>
          <TabsTrigger value='insights'>Insights</TabsTrigger>
          <TabsTrigger value='partitions'>Partitions</TabsTrigger>
          <TabsTrigger value='errors'>Errors</TabsTrigger>
          <TabsTrigger value='ddl'>DDL</TabsTrigger>
        </TabsList>
        <TabsContent value='insights'>
          <ObjectBody>
            <InsightsHeading period='Last 24 hours' />
            {data.pause_reason || data.reason_of_state_changed ? <Quiet>{data.pause_reason ?? data.reason_of_state_changed}</Quiet> : null}
            <div className='grid items-start gap-3 xl:grid-cols-2'>
              <InsightCard title='Throughput'>
                <Figures>
                  <Figure label='Rows per second' value={data.rows_per_second != null ? data.rows_per_second.toLocaleString('en-US') : '—'} />
                  <Figure label='Rows today' value={history?.rows_today != null ? compactCount(history.rows_today, true) : '—'} />
                  <Figure
                    label='Error rows'
                    value={data.error_rows != null ? data.error_rows.toLocaleString('en-US') : '—'}
                    tone={data.error_rows ? 'text-status-warning' : undefined}
                  />
                </Figures>
                {history?.rows_per_second.length ? (
                  <KitLine
                    values={history.rows_per_second}
                    width={420}
                    height={70}
                    labels={windowLabels(history.hours)}
                    label={`Rows per second over the last ${history.hours} hours, loaded by ${history.pipes.join(', ')}`}
                  />
                ) : (
                  <Quiet>{progress.isLoading ? 'Loading…' : 'No pipe loads this table, so there is no load history yet.'}</Quiet>
                )}
              </InsightCard>
              <InsightCard title='Lag by partition' link={{ label: 'View partitions', onClick: () => setTab('partitions') }}>
                {data.partitions.length ? <LagBars partitions={data.partitions} /> : <Quiet>The engine reports no partitions yet.</Quiet>}
                {lagging ? (
                  <Quiet>
                    {behind.length === 1
                      ? `Partition ${behind[0].partition} is behind${since}.`
                      : `Partitions ${behind.map((item) => item.partition).join(', ')} are behind${since}.`}
                    {history?.larger_than_usual ? ' Messages there are larger than usual.' : null}
                  </Quiet>
                ) : null}
              </InsightCard>
            </div>
          </ObjectBody>
        </TabsContent>
        <TabsContent value='partitions'>
          <ObjectBody tab>
            {data.partitions.length ? (
              <div className='overflow-hidden rounded-lg border border-border'>
                <DataTable>
                  <TableHeader>
                    <TableRow className='hover:bg-transparent'>
                      <TableHead>Partition</TableHead>
                      <TableHead className='w-[160px] text-right'>Messages behind</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.partitions.map((item) => (
                      <TableRow key={item.partition}>
                        <TableCell className='h-[34px] tabular-nums'>{item.partition}</TableCell>
                        <TableCell className='text-right tabular-nums'>{item.lag ?? '—'}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </DataTable>
              </div>
            ) : (
              <Quiet>The engine reports no partitions yet.</Quiet>
            )}
            <PropertyList
              items={[
                ['Format', data.data_format],
                ['Received', data.received_bytes != null ? formatBytes(data.received_bytes) : '—'],
              ]}
            />
          </ObjectBody>
        </TabsContent>
        <TabsContent value='errors'>
          <ObjectBody tab>
            <PropertyList items={[['Error rows', data.error_rows != null ? data.error_rows.toLocaleString('en-US') : '—']]} />
            {data.error_urls.length ? (
              <Quiet>The engine keeps the rejected rows in its error log; an administrator can read it.</Quiet>
            ) : (
              <Quiet>No rejected rows.</Quiet>
            )}
          </ObjectBody>
        </TabsContent>
        <TabsContent value='ddl'>
          <ObjectBody tab>{data.create_ddl ? <SqlCodeBlock source={data.create_ddl} label='Routine load DDL' /> : <Quiet>No definition.</Quiet>}</ObjectBody>
        </TabsContent>
      </Tabs>
    </div>
  )
}
