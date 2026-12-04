import { useQuery } from '@tanstack/react-query'
import { AlertCircle, History, Radio, Table, Terminal, UserRound } from 'lucide-react'
import { api } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { Button } from '@/components/ui/button'
import {
  Table as DataTable,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { formatRelativeTime } from '@/features/dashboard/home-data'
import { compactCount, formatBytes } from './helpers'
import { DetailCard, ObjectBody, ObjectHeader, PropertyList } from './object-header'
import { SqlCodeBlock } from './sql-code-block'
import type { ExplorerNode, RoutineLoadDetailResponse } from './types'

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

type Consumption = {
  consume_id: string
  state: string
  offset_from: number
  offset_to: number
  target: string
  principal: string
  at: string
}

function Loading({ what }: { what: string }) {
  return <p className='px-6 py-8 type-body text-muted-foreground'>Loading {what}…</p>
}

function Failure({ message }: { message: string }) {
  return (
    <div className='mx-6 mt-4 flex items-center gap-2 rounded-lg border border-border bg-surface p-3 type-body text-status-danger'>
      <AlertCircle aria-hidden='true' className='size-4' />
      {message}
    </div>
  )
}

function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className='flex flex-col gap-0.5'>
      <span className='type-caption text-muted-foreground'>{label}</span>
      <span className='type-figure-large text-foreground'>{value}</span>
    </div>
  )
}

function shortDate(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

/**
 * Frame 04l: a stream reads its status, backlog and consumptions from the
 * stream service as the caller; it never shows changed rows or SQL text.
 */
export function StreamDetail({ node, onQuery }: { node: ExplorerNode; onQuery?: (sql: string) => void }) {
  const epoch = useAuthStore((state) => state.securityEpoch)
  const database = node.database ?? ''
  const base = `/streams/${encodeURIComponent(database)}/${encodeURIComponent(node.label)}`
  const status = useQuery<StreamStatus>({
    queryKey: ['explorer', 'stream', epoch, database, node.label],
    queryFn: () => api.get<StreamStatus>(base),
    retry: false,
  })
  const backlog = useQuery<StreamBacklog>({
    queryKey: ['explorer', 'stream-backlog', epoch, database, node.label],
    queryFn: () => api.get<StreamBacklog>(`${base}/backlog`),
    retry: false,
  })
  const consumptions = useQuery<{ consumptions: Consumption[] }>({
    queryKey: ['explorer', 'stream-consumptions', epoch, database, node.label],
    queryFn: () => api.get<{ consumptions: Consumption[] }>(`${base}/consumptions?limit=20`),
    retry: false,
  })

  if (status.isLoading) return <Loading what='stream' />
  if (status.isError || !status.data) return <Failure message='This stream could not be read for your role.' />
  const data = status.data
  const ready = data.status === 'READY'
  const last = consumptions.data?.consumptions[0]
  const qualified = `${database}.${node.label}`

  return (
    <div className='flex flex-col'>
      <ObjectHeader
        node={node}
        icon={History}
        parents={[node.catalog ?? 'default_catalog', database]}
        name={node.label}
        badge={
          <span
            className={
              ready
                ? 'inline-flex h-5 items-center gap-1 rounded-full bg-status-success-bg px-2 type-caption text-status-success'
                : 'inline-flex h-5 items-center gap-1 rounded-full bg-status-warning-bg px-2 type-caption text-status-warning'
            }
          >
            {ready ? 'Readable' : data.status.charAt(0) + data.status.slice(1).toLowerCase().replace(/_/g, ' ')}
          </span>
        }
        facts={[
          { icon: Table, label: `On ${data.source}` },
          { icon: History, label: `${data.mode.charAt(0).toUpperCase()}${data.mode.slice(1).toLowerCase()} mode` },
          ...(data.owner_role ? [{ icon: UserRound, label: `Owner ${data.owner_role}` }] : []),
          ...(last ? [{ dot: 'success' as const, label: `Consumed ${formatRelativeTime(last.at)}` }] : []),
        ]}
        actions={
          onQuery ? (
            <Button size='sm' onClick={() => onQuery(`SELECT *\nFROM ${qualified}\nLIMIT 100;`)}>
              <Terminal />
              Read changes
            </Button>
          ) : null
        }
      />
      <ObjectBody>
        {!ready && data.reason ? <Failure message={data.reason} /> : null}
        <div className='grid gap-3 xl:grid-cols-2'>
          <DetailCard title='Changes waiting'>
            <div className='grid grid-cols-2 gap-3'>
              <Figure label='Row changes' value={backlog.data ? compactCount(backlog.data.pending_row_changes) : '—'} />
              <Figure label='Commits' value={backlog.data ? compactCount(backlog.data.pending_commits) : '—'} />
            </div>
            <p className='type-caption text-muted-foreground'>
              Row changes since the last consume, before reduction. A Standard stream may return fewer.
            </p>
          </DetailCard>
          <DetailCard title='Bookmark'>
            <PropertyList
              items={[
                ['Offset', data.offset != null ? `v.${data.offset}` : '—'],
                ['Source version', data.head != null ? `v.${data.head}` : '—'],
                ['Stale after', data.stale_after ? `${shortDate(data.stale_after)} if not read` : '—'],
                ['Retention', data.retention_days ? `${data.retention_days} days` : '—'],
              ]}
            />
          </DetailCard>
        </div>
        <DetailCard title='Consumers'>
          {consumptions.data?.consumptions.length ? (
            <div className='overflow-hidden rounded-lg border border-border'>
              <DataTable>
                <TableHeader>
                  <TableRow className='hover:bg-transparent'>
                    <TableHead>Target</TableHead>
                    <TableHead className='w-[140px]'>By</TableHead>
                    <TableHead className='w-[150px] text-right'>Offsets</TableHead>
                    <TableHead className='w-[100px]'>State</TableHead>
                    <TableHead className='w-[110px]'>When</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {consumptions.data.consumptions.map((item) => (
                    <TableRow key={item.consume_id}>
                      <TableCell className='h-[34px] type-mono'>{item.target}</TableCell>
                      <TableCell>{item.principal}</TableCell>
                      <TableCell className='text-right tabular-nums'>
                        {item.offset_from} → {item.offset_to}
                      </TableCell>
                      <TableCell>{item.state.toLowerCase()}</TableCell>
                      <TableCell>{formatRelativeTime(item.at)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </DataTable>
            </div>
          ) : (
            <p className='type-caption text-muted-foreground'>
              {consumptions.isLoading ? 'Loading…' : 'Nothing has consumed this stream yet.'}
            </p>
          )}
        </DetailCard>
      </ObjectBody>
    </div>
  )
}

/** Frame 04n: a routine load's state, progress and lag per partition. */
export function RoutineLoadDetail({ node }: { node: ExplorerNode }) {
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

  if (detail.isLoading) return <Loading what='routine load' />
  if (detail.isError || !detail.data) return <Failure message='This routine load could not be read for your role.' />
  const data = detail.data
  const state = (data.engine_state ?? data.state).toUpperCase()
  const running = state === 'RUNNING'
  const lag = data.partitions.reduce((total, item) => total + (item.lag ?? 0), 0)

  return (
    <div className='flex flex-col'>
      <ObjectHeader
        node={node}
        icon={Radio}
        parents={[node.catalog ?? 'default_catalog', database]}
        name={data.name}
        badge={
          <span
            className={
              running
                ? 'inline-flex h-5 items-center rounded-full bg-status-success-bg px-2 type-caption text-status-success'
                : 'inline-flex h-5 items-center rounded-full bg-status-warning-bg px-2 type-caption text-status-warning'
            }
          >
            {state.charAt(0) + state.slice(1).toLowerCase()}
          </span>
        }
        facts={[
          { icon: Radio, label: `${data.connection_name} · ${data.topic}` },
          { icon: Table, label: `Loads ${data.table_name}` },
          { icon: UserRound, label: `Owner ${data.owner_role}` },
        ]}
      />
      <ObjectBody>
        {data.reason_of_state_changed || data.pause_reason ? (
          <Failure message={data.pause_reason ?? data.reason_of_state_changed ?? ''} />
        ) : null}
        <div className='grid gap-3 xl:grid-cols-3'>
          <DetailCard title='Loaded'>
            <div className='grid grid-cols-2 gap-3'>
              <Figure label='Rows' value={data.loaded_rows != null ? compactCount(data.loaded_rows) : '—'} />
              <Figure label='Received' value={data.received_bytes != null ? formatBytes(data.received_bytes) : '—'} />
            </div>
          </DetailCard>
          <DetailCard title='Errors'>
            <Figure label='Rows rejected' value={data.error_rows != null ? compactCount(data.error_rows) : '—'} />
          </DetailCard>
          <DetailCard title='Lag'>
            <Figure label='Messages behind' value={data.partitions.length ? compactCount(lag) : '—'} />
          </DetailCard>
        </div>
        {data.partitions.length ? (
          <DetailCard title='Partitions'>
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
          </DetailCard>
        ) : null}
        <DetailCard title='Settings'>
          <PropertyList
            items={[
              ['Connection', data.connection_name],
              ['Topic', data.topic],
              ['Format', data.data_format],
              ['Created', shortDate(data.created_at)],
            ]}
          />
        </DetailCard>
        {data.create_ddl ? <SqlCodeBlock source={data.create_ddl} label='Routine load DDL' /> : null}
      </ObjectBody>
    </div>
  )
}
