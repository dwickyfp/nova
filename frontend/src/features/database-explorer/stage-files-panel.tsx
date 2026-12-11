import {
  Fragment,
  useCallback,
  useState,
} from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  AlertCircle,
  File,
  FileBraces,
  FileCode,
  FileText,
  Folder,
  HardDrive,
  RefreshCw,
  Split,
  Terminal,
  UserCog,
  Trash2,
  Upload,
  X,
  type LucideIcon,
} from 'lucide-react'
import { api } from '@/lib/api-client'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { Table as DataTable, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { formatRelativeTime } from '@/features/dashboard/home-data'
import { IconTile, Segmented, Toolbar, ToolbarSearch, ToolbarSpacer } from '@/features/monitoring/components/lake-kit'
import { PropertyList, RowMenu } from '@/features/monitoring/components/lake-overlays'
import { GroupPager, type PageSize } from './group-table'
import { filesErrorMessage } from './stage-files-error'
import { StageUploadDialog } from './stage-upload-dialog'
import { stageUrl } from './stage-url'
import { formatBytes } from './helpers'
import { readersFact, type StageAccess } from './insight-format'
import { ObjectHeader, type Fact } from './object-header'
import { SqlCodeBlock } from './sql-code-block'
import { Figures, InsightsHeading, ItemRow } from './object-insights'
import { AccessTab, Figure, InsightCard, Quiet, RankedBars } from './table-insights'
import { useAuthStore } from '@/stores/auth-store'
import type { DatabaseObjectsResponse, ExplorerNode, TableAccessResponse } from './types'

// ── Stage Files Panel ─────────────────────────────────────────

type StageTab = 'files' | 'insights' | 'access' | 'ddl'

type StageInsights = {
  days: number
  scope: string
  files: number
  bytes: number
  truncated: boolean
  last_upload_at: string | null
  formats: { format: string; files: number; bytes: number }[]
  most_queried: { label: string; count: number }[]
  top_roles: { label: string; count: number }[]
  loaded_by: { name: string; target_table: string | null; path: string | null }[]
}


type FileInspection = {
  path: string
  format: string
  size: number | null
  rows_estimate: number | null
  header: boolean | null
  delimiter: string | null
  loaded_by: string[]
  iceberg: { data_files: number | null; bytes: number | null; records: number | null; snapshot_id: string | null; snapshot_at: string | null } | null
}

/** Sizes as frame 06 prints them: "1.2 GB", "96 MB". */
const sizeLabel = (bytes: number | null) => formatBytes(bytes).replace(/\.0 /, ' ')

/** "4.1M" rows, "18,204" below ten thousand. */
function rowsLabel(value: number): string {
  if (value < 10_000) return value.toLocaleString('en-US')
  if (value < 1_000_000) return `${Number((value / 1000).toPrecision(3))}K`
  return `${Number((value / 1_000_000).toPrecision(2))}M`
}


type StageFile = {
  name: string
  size: number
  last_modified: string | null
  is_dir: boolean
}

const FORMATS: { label: string; ext: RegExp; icon: LucideIcon }[] = [
  { label: 'CSV', ext: /\.(csv|tsv)(\.gz)?$/i, icon: FileText },
  { label: 'Parquet', ext: /\.parquet$/i, icon: File },
  { label: 'JSON', ext: /\.(json|jsonl|ndjson)(\.gz)?$/i, icon: FileBraces },
]

/** "Today 06:02", "Yesterday", "Nov 01". */
function fileDate(value: string): string {
  const date = new Date(value)
  const today = new Date()
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const diff = Math.round((day(today) - day(date)) / 86_400_000)
  if (diff === 0) return `Today ${date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`
  if (diff === 1) return 'Yesterday'
  return date.toLocaleDateString('en-US', { month: 'short', day: '2-digit' })
}

/**
 * Frame 06: a stage as an Explorer object. Files of the current folder on the
 * left, the selected file on the right with a query that reads it.
 */
export function StageFilesPanel({
  node,
  objects,
  onQuery,
}: {
  node: ExplorerNode
  objects?: DatabaseObjectsResponse
  onQuery?: (sql: string) => void
}) {
  const queryClient = useQueryClient()
  const stageName = node.label.replace(/^@/, '')
  const database = node.database || ''
  const catalog = node.catalog ?? null
  const stageRef = { catalog, database, name: stageName }

  const [uploadOpen, setUploadOpen] = useState(false)
  const [currentPath, setCurrentPath] = useState<string[]>([])
  const [refreshing, setRefreshing] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null)
  const [tab, setTab] = useState<StageTab>('files')
  const epoch = useAuthStore((state) => state.securityEpoch)
  const role = useAuthStore((state) => state.auth.user?.activeRole ?? null)
  const [search, setSearch] = useState('')
  const [format, setFormat] = useState('all')
  const [activeName, setActiveName] = useState<string | null>(null)
  const [checked, setChecked] = useState<string[]>([])
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState<PageSize>('50')

  const pathPrefix = currentPath.join('/')

  // Fetch files with current path prefix
  const {
    data: filesData,
    isLoading: filesLoading,
    isFetching: filesFetching,
    error: filesError,
    refetch: refetchFiles,
  } = useQuery<{ files: StageFile[]; count: number }>({
    queryKey: ['explorer-stage-files', catalog, database, stageName, pathPrefix],
    queryFn: () => api.get(stageUrl(stageRef, 'files', { prefix: pathPrefix })),
    enabled: !!database && !!stageName,
  })

  const insights = useQuery({
    queryKey: ['explorer', 'stage-insights', epoch, catalog, database, stageName],
    queryFn: () => api.get<StageInsights>(stageUrl(stageRef, 'insights', { days: 30 })),
    enabled: !!database && !!stageName,
    staleTime: 60_000,
    retry: false,
  })
  const access = useQuery({
    queryKey: ['explorer', 'stage-access', epoch, catalog, database, stageName],
    queryFn: () => api.get<StageAccess>(stageUrl(stageRef, 'access')),
    enabled: !!database && !!stageName,
    staleTime: 60_000,
    retry: false,
  })

  // An upload or delete changes the files and the header's counts.
  const refreshAfterChange = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['explorer-stage-files', catalog, database, stageName] })
    void queryClient.invalidateQueries({ queryKey: ['explorer', 'stage-insights', epoch, catalog, database, stageName] })
  }, [queryClient, epoch, catalog, database, stageName])

  const handleRefreshFiles = useCallback(async () => {
    setRefreshing(true)
    await refetchFiles()
    setRefreshing(false)
  }, [refetchFiles])

  const files = filesData?.files ?? []

  // Delete handler
  const handleDelete = useCallback(async (filename: string) => {
    try {
      const targetName = currentPath.length > 0 ? `${currentPath.join('/')}/${filename}` : filename
      await api.delete(stageUrl(stageRef, `files/${targetName.split('/').map(encodeURIComponent).join('/')}`))
      toast.success(`Deleted "${filename}"`)
      refreshAfterChange()
    } catch (err) {
      toast.error(`Delete failed: ${String(err)}`)
    }
    setDeleteTarget(null)
  }, [catalog, database, stageName, refreshAfterChange, currentPath])

  const formatOf = (name: string) => FORMATS.find((format) => format.ext.test(name))?.label ?? null
  const needle = search.trim().toLowerCase()
  const listed = files.filter(
    (file) =>
      (!needle || file.name.toLowerCase().includes(needle)) &&
      (format === 'all' || (!file.is_dir && formatOf(file.name) === format)),
  )
  const plainFiles = files.filter((file) => !file.is_dir)
  // The whole stage from the bounded recursive listing; the open folder until
  // it answers, or when the listing stopped early.
  const stageFiles = insights.data && !insights.data.truncated ? insights.data.files : null
  const unfiltered = format === 'all' && !search.trim()
  const totalSize = plainFiles.reduce((sum, file) => sum + file.size, 0)
  const latest = plainFiles.map((file) => file.last_modified).filter((value): value is string => !!value).sort().slice(-1)[0]
  const size = Number(pageSize)
  const pages = Math.max(1, Math.ceil(listed.length / size))
  const current = Math.min(page, pages - 1)
  const shown = listed.slice(current * size, (current + 1) * size)
  const active = files.find((file) => !file.is_dir && file.name === activeName) ?? null
  const activePath = active ? [...currentPath, active.name].join('/') : null
  const inspection = useQuery({
    queryKey: ['explorer', 'stage-inspect', epoch, database, stageName, activePath],
    queryFn: () => api.get<FileInspection>(stageUrl(stageRef, 'inspect', { path: activePath ?? '' })),
    enabled: !!activePath,
    staleTime: 60_000,
    retry: false,
  })
  const inspected = inspection.data?.path === activePath ? inspection.data : undefined
  const readers = readersFact(access.data, role)
  const accessView = {
    isLoading: access.isLoading,
    isError: access.isError,
    data: access.data
      ? ({
          scope: access.data.scope,
          rules: [],
          grants: access.data.grants.map((grant) => ({
            role: grant.role,
            privileges: grant.privileges,
            how: grant.write ? 'Read and write' : 'Read',
            members: grant.members ?? null,
            granted_by: grant.granted_by ?? null,
          })),
        } as TableAccessResponse)
      : undefined,
  }
  const pathOf = (name: string) => [...currentPath, name].join('/')
  const queryOf = (name: string) => `SELECT *\nFROM @${stageName}/${pathOf(name)}\nLIMIT 100;`
  const summary = objects?.stages.find((stage) => stage.name === stageName)
  const ddl = `CREATE STAGE ${database}.${stageName}${summary?.storage_connection ? `\nCONNECTION = ${summary.storage_connection}` : ''}${summary?.base_prefix ? `\nPREFIX = '${summary.base_prefix}'` : ''};`
  const facts: Fact[] = [
    { icon: HardDrive, label: summary?.storage_connection ? `Connection ${summary.storage_connection}` : 'Managed' },
    ...(insights.data
      ? [{ icon: File, label: `${insights.data.files.toLocaleString('en-US')}${insights.data.truncated ? '+' : ''} file${insights.data.files === 1 ? '' : 's'} · ${sizeLabel(insights.data.bytes)}` }]
      : filesData
        ? [{ icon: File, label: `${plainFiles.length.toLocaleString('en-US')} file${plainFiles.length === 1 ? '' : 's'} · ${sizeLabel(totalSize)}` }]
        : []),
    ...(readers ? [{ icon: UserCog, label: readers }] : []),
    ...((insights.data?.last_upload_at ?? latest)
      ? [{ dot: 'success' as const, label: `Upload ${formatRelativeTime((insights.data?.last_upload_at ?? latest)!)}` }]
      : []),
  ]
  const openUpload = () => setUploadOpen(true)
  const enter = (name: string) => {
    setCurrentPath([...currentPath, name])
    setActiveName(null)
    setChecked([])
    setPage(0)
  }
  const toggle = (name: string) => setChecked((prev) => (prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name]))

  return (
    <div className='flex min-h-full'>
      <div className='flex min-w-0 flex-1 flex-col'>
        <ObjectHeader
          node={node}
          icon={HardDrive}
          tone='green'
          parents={[node.catalog ?? '', database].filter(Boolean)}
          name={`@${stageName}`}
          facts={facts}
          menuItems={
            <DropdownMenuItem onSelect={() => void handleRefreshFiles()} disabled={refreshing || filesFetching}>
              <RefreshCw />
              Refresh files
            </DropdownMenuItem>
          }
          actions={
            <>
              <Button variant='outline' size='sm' onClick={openUpload}>
                <Upload />
                Upload
              </Button>
              {onQuery ? (
                <Button size='sm' onClick={() => onQuery(`SELECT *\nFROM @${stageName}/${currentPath.length ? `${currentPath.join('/')}/` : ''}*\nLIMIT 100;`)}>
                  <Terminal />
                  Query files
                </Button>
              ) : null}
            </>
          }
        />
        <Tabs value={tab} onValueChange={(value) => setTab(value as StageTab)} className='gap-0'>
          <TabsList aria-label='Stage views' className='w-full px-5'>
            <TabsTrigger value='files'>
              Files
              {insights.data || filesData ? (
                <span className='type-caption text-muted-foreground tabular-nums'>
                  {(insights.data?.files ?? plainFiles.length).toLocaleString('en-US')}
                </span>
              ) : null}
            </TabsTrigger>
            <TabsTrigger value='insights'>Insights</TabsTrigger>
            <TabsTrigger value='access'>Access</TabsTrigger>
            <TabsTrigger value='ddl'>DDL</TabsTrigger>
          </TabsList>
          <TabsContent value='files'>
            <div className='flex flex-col gap-3 px-5 pt-3 pb-5'>
              <Toolbar>
                <ToolbarSearch
                  value={search}
                  onChange={(value) => {
                    setSearch(value)
                    setPage(0)
                  }}
                  placeholder='Search files'
                />
                <Segmented
                  label='File format'
                  value={format}
                  onChange={(value) => {
                    setFormat(value)
                    setPage(0)
                  }}
                  items={[{ value: 'all', label: 'All', count: stageFiles ?? plainFiles.length }, ...FORMATS.map((item) => ({ value: item.label, label: item.label }))]}
                />
                <ToolbarSpacer />
                <nav aria-label='Folder' className='flex items-center gap-1 type-caption text-muted-foreground'>
                  {currentPath.length ? (
                    <button
                      type='button'
                      aria-label={`Back to the top of @${stageName}`}
                      className='hover:text-foreground'
                      onClick={() => {
                        setCurrentPath([])
                        setActiveName(null)
                      }}
                    >
                      /
                    </button>
                  ) : null}
                  {currentPath.length ? (
                    currentPath.map((segment, index) => (
                      <Fragment key={index}>
                        <button
                          type='button'
                          className='hover:text-foreground'
                          onClick={() => {
                            setCurrentPath(currentPath.slice(0, index + 1))
                            setActiveName(null)
                          }}
                        >
                          {segment}
                        </button>
                        <span>/</span>
                      </Fragment>
                    ))
                  ) : (
                    <span>/</span>
                  )}
                </nav>
              </Toolbar>
              {filesLoading ? (
                <Quiet>Loading files…</Quiet>
              ) : filesError ? (
                <p role='alert' className='flex items-center gap-2 type-body text-status-danger'>
                  <AlertCircle className='size-4' />
                  {filesErrorMessage(filesError)}
                </p>
              ) : files.length === 0 && currentPath.length === 0 ? (
                <Quiet>
                  No files yet. Upload files, then query them with <code className='type-mono'>SELECT * FROM @{stageName}/your_file.csv</code>.
                </Quiet>
              ) : (
                <div className='overflow-hidden rounded-xl border border-border bg-surface'>
                  <DataTable>
                    <TableHeader>
                      <TableRow className='hover:bg-transparent'>
                        <TableHead className='w-[40px]'>
                          <span className='sr-only'>Selected</span>
                        </TableHead>
                        <TableHead>Name</TableHead>
                        <TableHead className='w-[80px]'>Format</TableHead>
                        <TableHead className='w-[76px] text-right'>Size</TableHead>
                        <TableHead className='w-[104px]'>Modified</TableHead>
                        <TableHead className='w-[44px]'>
                          <span className='sr-only'>Actions</span>
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {shown.length === 0 ? (
                        <TableRow className='hover:bg-transparent'>
                          <TableCell colSpan={6} className='h-[34px] text-muted-foreground'>
                            {files.length ? 'Nothing matches your filters.' : 'This folder is empty.'}
                          </TableCell>
                        </TableRow>
                      ) : (
                        shown.map((file) => {
                          const Icon = file.is_dir ? Folder : (FORMATS.find((item) => item.ext.test(file.name))?.icon ?? File)
                          const selected = file.name === activeName
                          return (
                            <TableRow
                              key={file.name}
                              tabIndex={0}
                              data-state={selected ? 'selected' : undefined}
                              className='cursor-pointer focus-visible:bg-subtle focus-visible:outline-none'
                              onClick={() => {
                                if (file.is_dir) enter(file.name)
                                else setActiveName(file.name)
                              }}
                              onKeyDown={(event) => {
                                if (event.key !== 'Enter') return
                                if (file.is_dir) enter(file.name)
                                else setActiveName(file.name)
                              }}
                            >
                              <TableCell onClick={(event) => event.stopPropagation()}>
                                {file.is_dir ? null : (
                                  <Checkbox
                                    aria-label={`Select ${file.name}`}
                                    checked={checked.includes(file.name) || selected}
                                    onCheckedChange={() => toggle(file.name)}
                                  />
                                )}
                              </TableCell>
                              <TableCell className='h-[34px]'>
                                <span className='flex min-w-0 items-center gap-2'>
                                  <Icon aria-hidden='true' className='size-3.5 shrink-0 text-muted-foreground' />
                                  <span className='truncate type-body-medium'>{file.name}</span>
                                </span>
                              </TableCell>
                              <TableCell>{file.is_dir ? '—' : (formatOf(file.name) ?? '—')}</TableCell>
                              <TableCell className='text-right tabular-nums'>{file.is_dir ? '—' : sizeLabel(file.size)}</TableCell>
                              <TableCell>{file.last_modified ? fileDate(file.last_modified) : '—'}</TableCell>
                              <TableCell className='text-right'>
                                {file.is_dir ? (
                                  <RowMenu label={`Actions for ${file.name}`}>
                                    <DropdownMenuItem onSelect={() => enter(file.name)}>
                                      <Folder />
                                      Open folder
                                    </DropdownMenuItem>
                                    {onQuery ? (
                                      <DropdownMenuItem onSelect={() => onQuery(`SELECT *\nFROM @${stageName}/${pathOf(file.name)}/*\nLIMIT 100;`)}>
                                        <Terminal />
                                        Query files in this folder
                                      </DropdownMenuItem>
                                    ) : null}
                                  </RowMenu>
                                ) : (
                                  <RowMenu label={`Actions for ${file.name}`}>
                                    {onQuery ? (
                                      <DropdownMenuItem onSelect={() => onQuery(queryOf(file.name))}>
                                        <Terminal />
                                        Query this file
                                      </DropdownMenuItem>
                                    ) : null}
                                    <DropdownMenuItem variant='destructive' onSelect={() => setDeleteTarget(file.name)}>
                                      <Trash2 />
                                      Delete
                                    </DropdownMenuItem>
                                  </RowMenu>
                                )}
                              </TableCell>
                            </TableRow>
                          )
                        })
                      )}
                    </TableBody>
                  </DataTable>
                  {listed.length > 0 ? (
                    <GroupPager
                      first={current * size + 1}
                      last={current * size + shown.length}
                      total={unfiltered && stageFiles != null ? Math.max(stageFiles, listed.length) : listed.length}
                      pageSize={pageSize}
                      onPageSize={(value) => {
                        setPageSize(value)
                        setPage(0)
                      }}
                      onPrevious={current === 0 ? undefined : () => setPage(current - 1)}
                      onNext={current >= pages - 1 ? undefined : () => setPage(current + 1)}
                    />
                  ) : null}
                </div>
              )}
            </div>
          </TabsContent>
          <TabsContent value='insights'>
            <div className='flex flex-col gap-3 px-5 pt-3.5 pb-5'>
              <InsightsHeading period='Last 30 days' />
              {insights.isLoading ? (
                <Quiet>Loading…</Quiet>
              ) : insights.isError || !insights.data ? (
                <Quiet>Insights could not be read right now. Try again in a moment.</Quiet>
              ) : (
                <>
                  <div className='grid items-start gap-3 xl:grid-cols-2'>
                    <InsightCard title='Files' link={{ label: 'View files', onClick: () => setTab('files') }}>
                      <Figures>
                        <Figure label='Files' value={`${insights.data.files.toLocaleString('en-US')}${insights.data.truncated ? '+' : ''}`} />
                        <Figure label='Size' value={sizeLabel(insights.data.bytes)} />
                        <Figure
                          label='Last upload'
                          value={insights.data.last_upload_at ? formatRelativeTime(insights.data.last_upload_at).replace(/ ago$/, '') : '—'}
                          note={insights.data.last_upload_at && / ago$/.test(formatRelativeTime(insights.data.last_upload_at)) ? 'ago' : undefined}
                        />
                      </Figures>
                      {insights.data.formats.length ? (
                        <RankedBars items={insights.data.formats.map((item) => ({ label: item.format, count: item.bytes, display: sizeLabel(item.bytes) }))} />
                      ) : (
                        <Quiet>No files yet.</Quiet>
                      )}
                    </InsightCard>
                    <InsightCard title='Most queried files' link={{ label: 'View in Queries', to: '/monitoring/queries', search: { tab: 'history' } }}>
                      {insights.data.most_queried.length ? (
                        <RankedBars items={insights.data.most_queried} mono />
                      ) : (
                        <Quiet>
                          {insights.data.scope === 'own'
                            ? 'You have not queried a file of this stage in the last 30 days.'
                            : 'No file of this stage was queried in the last 30 days.'}
                        </Quiet>
                      )}
                    </InsightCard>
                  </div>
                  <div className='grid items-start gap-3 xl:grid-cols-2'>
                    <InsightCard title='Top roles reading this stage' link={{ label: 'View access', onClick: () => setTab('access') }}>
                      {insights.data.top_roles.length ? (
                        <RankedBars items={insights.data.top_roles} mono />
                      ) : (
                        <Quiet>No role read this stage in the last 30 days.</Quiet>
                      )}
                    </InsightCard>
                    <InsightCard title='Loaded by'>
                      {insights.data.loaded_by.length ? (
                        insights.data.loaded_by.map((pipe) => (
                          <ItemRow
                            key={pipe.name}
                            icon={Split}
                            name={pipe.name}
                            meta={[pipe.path && pipe.path !== '/' ? pipe.path : null, pipe.target_table ? `into ${pipe.target_table}` : null].filter(Boolean).join(' · ')}
                            mono
                          />
                        ))
                      ) : (
                        <Quiet>No pipe of your role loads from this stage.</Quiet>
                      )}
                    </InsightCard>
                  </div>
                </>
              )}
            </div>
          </TabsContent>
          <TabsContent value='access'>
            <AccessTab detail={{ database, name: stageName }} access={accessView} noun='stage' rules={false} />
          </TabsContent>
          <TabsContent value='ddl'>
            <div className='px-5 pt-3 pb-5'>
              <SqlCodeBlock source={ddl} label='Stage DDL' />
            </div>
          </TabsContent>
        </Tabs>
      </div>
      {active ? (
        <aside aria-label='Selected file' className='flex w-[300px] shrink-0 flex-col border-s border-border'>
          <div className='flex min-h-[50px] items-center gap-2.5 border-b border-border py-2 ps-4 pe-3'>
            <IconTile tone='green' icon={FORMATS.find((item) => item.ext.test(active.name))?.icon ?? File} size={28} />
            <div className='flex min-w-0 flex-1 flex-col'>
              <span className='type-caption text-muted-foreground'>File</span>
              <span className='truncate type-body-medium'>{active.name}</span>
            </div>
            <Button variant='ghost' size='icon-sm' aria-label='Close file' onClick={() => setActiveName(null)}>
              <X />
            </Button>
          </div>
          <div className='flex flex-col gap-3.5 p-4'>
            <PropertyList
              keyWidth={88}
              items={[
                { label: 'Path', value: pathOf(active.name), mono: true },
                { label: 'Size', value: sizeLabel(active.size) },
                ...(inspected?.iceberg
                  ? [
                      { label: 'Data files', value: inspected.iceberg.data_files?.toLocaleString('en-US') ?? null },
                      { label: 'Table size', value: inspected.iceberg.bytes != null ? sizeLabel(inspected.iceberg.bytes) : null },
                      { label: 'Snapshot', value: inspected.iceberg.snapshot_at ? formatRelativeTime(inspected.iceberg.snapshot_at) : inspected.iceberg.snapshot_id, mono: !inspected.iceberg.snapshot_at },
                    ]
                  : []),
                { label: 'Rows (est.)', value: inspected?.rows_estimate != null ? rowsLabel(inspected.rows_estimate) : inspection.isLoading ? '…' : null },
                ...(formatOf(active.name) === 'CSV'
                  ? [
                      { label: 'Header', value: inspected?.header == null ? (inspection.isLoading ? '…' : null) : inspected.header ? 'Detected' : 'Not detected' },
                      { label: 'Delimiter', value: inspected?.delimiter ?? (inspection.isLoading ? '…' : null) },
                    ]
                  : []),
                { label: 'Loaded by', value: inspected?.loaded_by.length ? inspected.loaded_by.join(', ') : inspection.isLoading ? '…' : null },
              ]}
            />
            <h3 className='type-title-section text-foreground'>Query this file</h3>
            <SqlCodeBlock inset numbers={false} source={queryOf(active.name)} label='Query this file' />
            {onQuery ? (
              <div className='flex flex-wrap gap-2'>
                <Button variant='outline' size='sm' onClick={() => onQuery(queryOf(active.name))}>
                  <FileCode />
                  Open in editor
                </Button>
                <Button variant='ghost' size='sm' onClick={() => onQuery(`COPY INTO ${database}.<table>\nFROM @${stageName}/${pathOf(active.name)};`)}>
                  <Upload />
                  Load into table
                </Button>
              </div>
            ) : null}
          </div>
        </aside>
      ) : null}

      <StageUploadDialog
        open={uploadOpen}
        onOpenChange={setUploadOpen}
        catalog={catalog}
        database={database}
        stage={stageName}
        folder={currentPath}
        subfolders={files.filter((file) => file.is_dir).map((file) => file.name)}
        onUploaded={refreshAfterChange}
      />

      {/* Delete Confirmation Dialog */}
      <AlertDialog open={!!deleteTarget} onOpenChange={(open) => { if (!open) setDeleteTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete File</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete <strong>{deleteTarget}</strong>? This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setDeleteTarget(null)}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => deleteTarget && handleDelete(deleteTarget)}
              className='bg-destructive text-destructive-foreground hover:bg-destructive/90'
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
