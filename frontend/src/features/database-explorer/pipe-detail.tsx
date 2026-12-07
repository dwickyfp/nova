import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { CirclePause, Code, HardDrive, MessageSquare, Play, RefreshCw, Split, Table, UserCog } from 'lucide-react'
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
import { compactCount, formatBytes } from './helpers'
import { ObjectBody, ObjectHeader, type Fact } from './object-header'
import { browserZone, everyInterval } from './object-format'
import { Figures, InsightsHeading, KitProps, Spark } from './object-insights'
import { SqlCodeBlock } from './sql-code-block'
import { Figure, InsightCard, Quiet } from './table-insights'
import { seconds } from './view-detail'
import type { ExplorerNode, PipeDetailResponse } from './types'

export type PipeInsights = {
  loaded: number
  waiting: number
  failed: number
  files_per_day: { day: string; files: number }[]
  rows_loaded: number
  rows_per_file: number | null
  median_load_seconds: number | null
  last_file_at: string | null
  last_error: { file_name: string; row: number | null; message: string | null; at: string | null } | null
  path: string
  format: string | null
  header_row: boolean
  on_error: string
  poll_interval_seconds: number
  owner_role: string | null
  target_table: string | null
}

type PipeFile = { file_name: string; state: string; file_size: number | null; error_message: string | null; loaded_at: string | null }
type PipeTab = 'insights' | 'files' | 'errors' | 'ddl'


function stateTone(state: string | null): 'success' | 'warning' | 'danger' | 'neutral' {
  if (state === 'RUNNING') return 'success'
  if (state === 'SUSPENDED') return 'warning'
  if (state === 'ERROR') return 'danger'
  return 'neutral'
}

function stateLabel(state: string | null): string {
  if (!state) return 'Unknown'
  return state.charAt(0) + state.slice(1).toLowerCase()
}

/** The file's own name, as the error names it, without the folders above it. */
const baseName = (path: string) => path.split('/').pop() || path

const fileState: Record<string, string> = { FINISHED: 'Loaded', LOADING: 'Loading', UNLOADED: 'Waiting', ERROR: 'Failed' }

/**
 * Frame 04m: a pipe's files, rows, last error and settings, read from the
 * pipe's file ledger as the caller. Pause, Resume and Retry file run the
 * pipe's own SQL as the caller, so the pipe's role rules apply.
 */
export function PipeDetail({ node, detail }: { node: ExplorerNode; detail: PipeDetailResponse }) {
  const [tab, setTab] = useState<PipeTab>('insights')
  const [busy, setBusy] = useState(false)
  const { askAstro } = useAssistant()
  const queryClient = useQueryClient()
  const epoch = useAuthStore((state) => state.securityEpoch)
  const zone = browserZone()
  const database = detail.database
  const qualified = `${database}.${detail.name}`
  const insights = useQuery<PipeInsights>({
    queryKey: ['explorer', 'pipe-insights', epoch, database, detail.name, zone],
    queryFn: () =>
      api.get<PipeInsights>(
        `/explorer/databases/${encodeURIComponent(database)}/pipes/${encodeURIComponent(detail.name)}/insights?days=7&tz=${encodeURIComponent(zone)}`,
      ),
    retry: false,
  })
  const files = useQuery<{ files: PipeFile[]; count: number }>({
    queryKey: ['explorer', 'pipe-files', epoch, database, detail.name],
    queryFn: () =>
      api.get<{ files: PipeFile[]; count: number }>(
        `/pipes/${encodeURIComponent(detail.name)}/files?database=${encodeURIComponent(database)}`,
      ),
    enabled: tab === 'files' || tab === 'errors',
    retry: false,
  })
  const data = insights.data
  const running = detail.state === 'RUNNING'
  const target = detail.target_table ? (detail.target_table.includes('.') ? detail.target_table : `${database}.${detail.target_table}`) : null
  const total = data ? data.loaded + data.waiting + data.failed : undefined

  const run = async (sql: string, done: string, failed: string) => {
    setBusy(true)
    try {
      await api.post('/query/execute', { sql, database })
      toast.success(done)
      await queryClient.invalidateQueries({ queryKey: ['explorer'] })
    } catch (caught) {
      toast.error(failed, { description: caught instanceof Error ? caught.message : undefined })
    } finally {
      setBusy(false)
    }
  }
  const retry = (fileName: string) =>
    void run(`ALTER PIPE ${qualified} RETRY FILE '${fileName.replace(/'/g, "''")}';`, `${fileName} will load again`, 'Could not retry the file')

  const facts: Fact[] = [
    ...(data?.path ? [{ icon: HardDrive, label: data.path, mono: true }] : []),
    ...(target ? [{ icon: Table, label: `Into ${target}` }] : []),
    ...(data?.owner_role ? [{ icon: UserCog, label: `Owner ${data.owner_role}` }] : []),
    ...(data?.last_file_at ? [{ dot: 'success' as const, label: `Last file ${formatRelativeTime(data.last_file_at)}` }] : []),
  ]
  const error = data?.last_error

  return (
    <div className='flex flex-col'>
      <ObjectHeader
        node={node}
        icon={Split}
        tone='green'
        parents={[node.catalog ?? '', database].filter(Boolean)}
        name={detail.name}
        badge={detail.state ? <StatusBadge tone={stateTone(detail.state)}>{stateLabel(detail.state)}</StatusBadge> : null}
        facts={facts}
        actions={
          <>
            {running ? (
              <Button variant='outline' size='sm' disabled={busy} onClick={() => void run(`ALTER PIPE ${qualified} SUSPEND;`, `${detail.name} paused`, 'Could not pause the pipe')}>
                <CirclePause />
                Pause
              </Button>
            ) : detail.state === 'SUSPENDED' ? (
              <Button variant='outline' size='sm' disabled={busy} onClick={() => void run(`ALTER PIPE ${qualified} RESUME;`, `${detail.name} resumed`, 'Could not resume the pipe')}>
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
      <Tabs value={tab} onValueChange={(value) => setTab(value as PipeTab)} className='gap-0'>
        <TabsList aria-label='Pipe views' className='w-full px-5'>
          <TabsTrigger value='insights'>Insights</TabsTrigger>
          <TabsTrigger value='files'>
            Files
            {total !== undefined ? <span className='type-caption text-muted-foreground tabular-nums'>{total}</span> : null}
          </TabsTrigger>
          <TabsTrigger value='errors'>Errors</TabsTrigger>
          <TabsTrigger value='ddl'>DDL</TabsTrigger>
        </TabsList>
        <TabsContent value='insights'>
          <ObjectBody>
            <InsightsHeading period='Last 7 days' />
            {insights.isError ? <Quiet>Insights could not be read for your role.</Quiet> : null}
            <div className='grid items-start gap-3 xl:grid-cols-2'>
              <InsightCard title='Files' link={{ label: 'View files', onClick: () => setTab('files') }}>
                <Figures>
                  <Figure label='Loaded' value={data ? data.loaded.toLocaleString('en-US') : '—'} tone='text-status-success' />
                  <Figure label='Waiting' value={data ? data.waiting.toLocaleString('en-US') : '—'} />
                  <Figure label='Failed' value={data ? data.failed.toLocaleString('en-US') : '—'} tone={data?.failed ? 'text-status-danger' : undefined} />
                </Figures>
                <span className='type-caption text-muted-foreground'>Files loaded per day</span>
                {data ? (
                  <Spark
                    values={data.files_per_day.map((day) => day.files)}
                    titles={data.files_per_day.map((day) => `${day.day}: ${day.files.toLocaleString('en-US')}`)}
                    width={360}
                    height={34}
                    label='Files loaded per day, last 7 days'
                  />
                ) : null}
              </InsightCard>
              <InsightCard title='Last error' link={{ label: 'View errors', onClick: () => setTab('errors') }}>
                {error ? (
                  <>
                    <div className='flex flex-col gap-0.5 rounded-lg bg-status-danger-bg px-2.5 py-2'>
                      <span className='type-mono break-all text-status-danger'>
                        {`${baseName(error.file_name)}${error.row != null ? ` · row ${error.row.toLocaleString('en-US')}` : ''}`}
                      </span>
                      <span className='max-w-[380px] type-caption text-ink-secondary'>
                        {`${error.message ?? 'The file did not load.'} The file was skipped; other files kept loading.`}
                      </span>
                    </div>
                    <div className='flex gap-1.5'>
                      <Button variant='outline' size='sm' disabled={busy} onClick={() => retry(error.file_name)}>
                        <RefreshCw />
                        Retry file
                      </Button>
                      <Button
                        variant='ghost'
                        size='sm'
                        onClick={() => void askAstro(`The pipe ${qualified} could not load ${error.file_name}: ${error.message ?? ''} How do I fix it?`)}
                      >
                        <MessageSquare />
                        Ask Astro
                      </Button>
                    </div>
                  </>
                ) : (
                  <Quiet>{insights.isLoading ? 'Loading…' : 'No file has failed.'}</Quiet>
                )}
              </InsightCard>
              <InsightCard title='Rows loaded'>
                <Figures>
                  <Figure label='This week' value={data ? compactCount(data.rows_loaded, true) : '—'} />
                  <Figure label='Per file' value={data?.rows_per_file != null ? compactCount(data.rows_per_file, true) : '—'} />
                  <Figure
                    label='Load time'
                    value={data?.median_load_seconds != null ? seconds(data.median_load_seconds * 1000) : '—'}
                    note={data?.median_load_seconds != null ? 'median' : undefined}
                  />
                </Figures>
              </InsightCard>
              <InsightCard title='Settings'>
                <KitProps
                  keyWidth={120}
                  items={[
                    { key: 'Format', value: data?.format ? `${data.format}${data.header_row ? ' · header row' : ''}` : '—' },
                    { key: 'On error', value: 'Skip file' },
                    { key: 'Checks for files', value: data ? everyInterval(data.poll_interval_seconds) : '—' },
                  ]}
                />
              </InsightCard>
            </div>
          </ObjectBody>
        </TabsContent>
        <TabsContent value='files'>
          <ObjectBody tab>
            <FileTable files={files.data?.files} loading={files.isLoading} empty='No files found yet.' />
          </ObjectBody>
        </TabsContent>
        <TabsContent value='errors'>
          <ObjectBody tab>
            <FileTable
              files={files.data?.files.filter((file) => file.state === 'ERROR')}
              loading={files.isLoading}
              empty='No file has failed.'
              onRetry={busy ? undefined : retry}
            />
          </ObjectBody>
        </TabsContent>
        <TabsContent value='ddl'>
          <ObjectBody tab>{detail.create_ddl ? <SqlCodeBlock source={detail.create_ddl} label='Pipe DDL' /> : <Quiet>No definition.</Quiet>}</ObjectBody>
        </TabsContent>
      </Tabs>
    </div>
  )
}

function FileTable({
  files,
  loading,
  empty,
  onRetry,
}: {
  files: PipeFile[] | undefined
  loading: boolean
  empty: string
  onRetry?: (fileName: string) => void
}) {
  if (!files?.length) return <Quiet>{loading ? 'Loading…' : empty}</Quiet>
  return (
    <div className='overflow-hidden rounded-lg border border-border'>
      <DataTable>
        <TableHeader>
          <TableRow className='hover:bg-transparent'>
            <TableHead>File</TableHead>
            <TableHead className='w-[100px]'>State</TableHead>
            <TableHead className='w-[100px] text-right'>Size</TableHead>
            <TableHead className='w-[120px]'>Loaded</TableHead>
            {onRetry ? <TableHead className='w-[110px]' /> : null}
          </TableRow>
        </TableHeader>
        <TableBody>
          {files.map((file) => (
            <TableRow key={file.file_name}>
              <TableCell className='h-[34px]'>
                <span className='block truncate type-mono'>{file.file_name}</span>
                {file.error_message ? <span className='block truncate type-caption text-status-danger'>{file.error_message}</span> : null}
              </TableCell>
              <TableCell>{fileState[file.state] ?? file.state}</TableCell>
              <TableCell className='text-right tabular-nums'>{file.file_size != null ? formatBytes(file.file_size) : '—'}</TableCell>
              <TableCell>{file.loaded_at ? formatRelativeTime(file.loaded_at) : '—'}</TableCell>
              {onRetry ? (
                <TableCell>
                  <Button variant='outline' size='sm' onClick={() => onRetry(file.file_name)}>
                    <RefreshCw />
                    Retry file
                  </Button>
                </TableCell>
              ) : null}
            </TableRow>
          ))}
        </TableBody>
      </DataTable>
    </div>
  )
}
