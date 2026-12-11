import { Fragment, useCallback, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { toast } from 'sonner'
import { useAuthStore } from '@/stores/auth-store'
import {
  AlertCircle,
  CircleCheck,
  Copy,
  CornerLeftUp,
  Download,
  Ellipsis,
  File,
  FileBraces,
  FileCode,
  FileText,
  Folder,
  FolderOpen,
  HardDrive,
  Plug,
  RefreshCw,
  Search,
  Terminal,
  Trash2,
  Upload,
  UploadCloud,
  X,
  type LucideIcon,
} from 'lucide-react'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadingLines } from '@/components/ui/loading-overlay'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { SqlCodeBlock } from '@/features/database-explorer/sql-code-block'
import { cn } from '@/lib/utils'
import {
  deleteStageFile,
  fetchStageFiles,
  formatBytes,
  queryRefFor,
  stageFileDownloadHeaders,
  stageFileDownloadUrl,
  uploadStageFile,
  type Stage,
  type StageFile,
} from './api'
import { fileFormat, formatModified } from './stage-format'
import { Fact, IconTile, TableFooterBar } from './stage-ui'

type StageBrowserProps = {
  stage: Stage
  onBack: () => void
  onDelete: () => void
}

type UploadState = 'waiting' | 'uploading' | 'done' | 'failed'

function fileIcon(file: StageFile): LucideIcon {
  if (file.is_dir) return Folder
  const format = fileFormat(file.name)
  if (format === 'CSV' || format === 'TSV' || format === 'Text') return FileText
  if (format === 'JSON') return FileBraces
  return File
}

/**
 * One stage (frame 06): object header, the files table and, for the chosen
 * file, an inspector with its facts and the query that reads it.
 */
export function StageBrowser({ stage, onBack, onDelete }: StageBrowserProps) {
  const securityEpoch = useAuthStore((state) => state.securityEpoch)
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const [path, setPath] = useState<string[]>([])
  const [search, setSearch] = useState('')
  const [format, setFormat] = useState('all')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(50)
  const [inspected, setInspected] = useState<StageFile | null>(null)
  const [uploadOpen, setUploadOpen] = useState(false)
  const [pendingFiles, setPendingFiles] = useState<File[]>([])
  const [uploadStates, setUploadStates] = useState<UploadState[]>([])
  const [dragOver, setDragOver] = useState(false)
  const [dropTarget, setDropTarget] = useState<StageFile | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const prefix = path.join('/')
  const fullName = useCallback(
    (file: StageFile) => (prefix ? `${prefix}/${file.name}` : file.name),
    [prefix]
  )

  const filesQuery = useQuery({
    queryKey: ['stage-files', stage.id, securityEpoch, prefix],
    queryFn: () => fetchStageFiles(stage.id, prefix),
  })

  const uploadMutation = useMutation({
    mutationFn: async (files: File[]) => {
      for (const [index, file] of files.entries()) {
        setUploadStates((prev) => prev.map((state, i) => (i === index ? 'uploading' : state)))
        try {
          await uploadStageFile(stage.id, file, prefix)
        } catch (err) {
          setUploadStates((prev) => prev.map((state, i) => (i === index ? 'failed' : state)))
          throw err
        }
        setUploadStates((prev) => prev.map((state, i) => (i === index ? 'done' : state)))
      }
    },
    onSuccess: () => {
      toast.success(`Uploaded ${pendingFiles.length} file${pendingFiles.length === 1 ? '' : 's'}`)
      setUploadOpen(false)
      setPendingFiles([])
      setUploadStates([])
      queryClient.invalidateQueries({ queryKey: ['stage-files', stage.id] })
    },
    onError: (err: Error) => {
      toast.error('Upload failed', { description: err.message })
      queryClient.invalidateQueries({ queryKey: ['stage-files', stage.id] })
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (file: StageFile) => deleteStageFile(stage.id, fullName(file)),
    onSuccess: (_result, file) => {
      toast.success('File deleted')
      setDropTarget(null)
      if (inspected?.name === file.name) setInspected(null)
      queryClient.invalidateQueries({ queryKey: ['stage-files', stage.id] })
    },
    onError: (err: Error) => toast.error('Could not delete file', { description: err.message }),
  })

  const download = useCallback(
    (file: StageFile) => {
      fetch(stageFileDownloadUrl(stage.id, fullName(file)), {
        headers: stageFileDownloadHeaders(),
      })
        .then(async (res) => {
          if (!res.ok) throw new Error('Download failed')
          const blob = await res.blob()
          const url = URL.createObjectURL(blob)
          const anchor = document.createElement('a')
          anchor.href = url
          anchor.download = file.name
          anchor.click()
          URL.revokeObjectURL(url)
        })
        .catch((err: Error) => toast.error('Download failed', { description: err.message }))
    },
    [fullName, stage.id]
  )

  const copyQueryRef = useCallback(
    (file: StageFile) => {
      const ref = queryRefFor(stage, fullName(file))
      void navigator.clipboard.writeText(ref).then(() => {
        toast.success('Query reference copied', { description: ref })
      })
    },
    [fullName, stage]
  )

  const querySql = useCallback(
    (file: StageFile) => `SELECT *\nFROM ${queryRefFor(stage, fullName(file))}\nLIMIT 100;`,
    [fullName, stage]
  )

  const openInEditor = (file: StageFile) =>
    void navigate({ to: '/workspaces', search: { q: querySql(file) } })

  const openEntry = (file: StageFile) => {
    if (file.is_dir) {
      setPath((prev) => [...prev, file.name])
      setInspected(null)
      setPage(1)
      return
    }
    setInspected(file)
  }

  const files = useMemo(() => filesQuery.data?.files ?? [], [filesQuery.data])
  const regularFiles = files.filter((file) => !file.is_dir)
  const totalBytes = regularFiles.reduce((sum, file) => sum + file.size, 0)
  const formats = useMemo(() => {
    const counts = new Map<string, number>()
    for (const file of files) {
      if (file.is_dir) continue
      const value = fileFormat(file.name)
      counts.set(value, (counts.get(value) ?? 0) + 1)
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
  }, [files])
  const shown = files.filter((file) => {
    if (search && !file.name.toLowerCase().includes(search.toLowerCase())) return false
    if (format !== 'all' && (file.is_dir || fileFormat(file.name) !== format)) return false
    return true
  })
  const pageItems = shown.slice((page - 1) * pageSize, page * pageSize)
  const pendingBytes = pendingFiles.reduce((sum, file) => sum + file.size, 0)

  const addPending = (added: File[]) => {
    setPendingFiles((prev) => [...prev, ...added])
    setUploadStates((prev) => [...prev, ...added.map(() => 'waiting' as const)])
  }
  const handleDrop = (event: React.DragEvent) => {
    event.preventDefault()
    setDragOver(false)
    const dropped = Array.from(event.dataTransfer.files)
    if (dropped.length) addPending(dropped)
  }
  const openUpload = () => {
    setPendingFiles([])
    setUploadStates([])
    setUploadOpen(true)
  }

  return (
    <div data-layout='fixed' className='flex min-h-0 min-w-0 flex-1 overflow-hidden'>
      <section className='flex min-h-0 min-w-0 flex-1 flex-col'>
        <div className='flex flex-col gap-2 px-5 pt-3.5 pb-2.5'>
          <div className='flex min-h-7 flex-wrap items-center gap-2.5'>
            <IconTile icon={HardDrive} />
            <h1 className='flex min-w-0 flex-1 items-center gap-1 type-title-page'>
              <button
                type='button'
                onClick={onBack}
                className='rounded-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
              >
                Stages
              </button>
              <span aria-hidden='true' className='text-disabled'>/</span>
              <span className='hidden text-muted-foreground sm:inline'>{stage.database_name}</span>
              <span aria-hidden='true' className='hidden text-disabled sm:inline'>/</span>
              <span className='truncate text-foreground'>@{stage.name}</span>
            </h1>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant='outline' size='icon-sm' aria-label={`More actions for @${stage.name}`}>
                  <Ellipsis />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align='end'>
                <DropdownMenuItem
                  disabled={filesQuery.isFetching}
                  onClick={() => void filesQuery.refetch()}
                >
                  <RefreshCw />
                  Refresh files
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() =>
                    void navigator.clipboard
                      .writeText(`@${stage.name}`)
                      .then(() => toast.success('Stage reference copied'))
                  }
                >
                  <Copy />
                  Copy reference
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant='destructive' onClick={onDelete}>
                  <Trash2 />
                  Delete stage…
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button variant='outline' size='sm' onClick={openUpload}>
              <Upload />
              Upload
            </Button>
            <Button
              size='sm'
              disabled={!inspected}
              title={inspected ? undefined : 'Choose a file to query'}
              onClick={() => inspected && openInEditor(inspected)}
            >
              <Terminal />
              Query files
            </Button>
          </div>
          <div className='flex flex-wrap items-center gap-x-3.5 gap-y-1 sm:ps-[38px]'>
            <Fact icon={Plug}>{stage.storage_connection}</Fact>
            <Fact icon={FileText}>
              {regularFiles.length} file{regularFiles.length === 1 ? '' : 's'} · {formatBytes(totalBytes)}
            </Fact>
            <Fact icon={FolderOpen}>
              {stage.database_name}.{stage.schema_name}
            </Fact>
            {stage.created_at ? <Fact dot>Created {formatModified(stage.created_at)}</Fact> : null}
          </div>
        </div>

        <div className='flex h-8 shrink-0 items-end gap-[18px] border-b border-border px-5'>
          <span className='-mb-px flex h-8 items-center gap-[5px] border-b-2 border-foreground type-body-medium text-foreground'>
            Files
            <span className='type-caption text-muted-foreground tabular-nums'>{files.length}</span>
          </span>
        </div>

        <div className='flex min-h-0 flex-1 flex-col gap-3 overflow-auto px-5 pt-3 pb-5'>
          <div className='flex flex-wrap items-center gap-2'>
            <div className='relative w-full sm:w-[220px]'>
              <Search
                aria-hidden='true'
                className='pointer-events-none absolute top-1/2 left-2 size-[13px] -translate-y-1/2 text-muted-foreground'
              />
              <Input
                type='search'
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value)
                  setPage(1)
                }}
                placeholder='Search files'
                aria-label='Search files'
                className='h-[26px] ps-[27px]'
              />
            </div>
            <Tabs
              value={format}
              onValueChange={(value) => {
                setFormat(value)
                setPage(1)
              }}
            >
              <TabsList indicatorVariant='pill' aria-label='Filter files by format'>
                <TabsTrigger value='all'>
                  All <span className='text-muted-foreground tabular-nums'>{files.length}</span>
                </TabsTrigger>
                {formats.map(([value]) => (
                  <TabsTrigger key={value} value={value}>
                    {value}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            <nav aria-label='Stage path' className='ms-auto flex items-center gap-1 type-caption text-muted-foreground'>
              {path.length === 0 ? (
                <span>/</span>
              ) : (
                path.map((segment, index) => (
                  <Fragment key={`${segment}-${index}`}>
                    {index === path.length - 1 ? (
                      <span className='text-ink-secondary'>{segment}</span>
                    ) : (
                      <button
                        type='button'
                        className='rounded-xs hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
                        onClick={() => {
                          setPath(path.slice(0, index + 1))
                          setInspected(null)
                        }}
                      >
                        {segment}
                      </button>
                    )}
                    <span aria-hidden='true'>/</span>
                  </Fragment>
                ))
              )}
            </nav>
          </div>

          {filesQuery.isLoading ? (
            <LoadingLines rows={6} />
          ) : filesQuery.isError ? (
            <EmptyState
              variant='error'
              icon={AlertCircle}
              title='Could not list stage files'
              description='The storage connection did not respond. Check the connection and retry.'
              action={
                <Button variant='outline' size='sm' onClick={() => void filesQuery.refetch()}>
                  Retry
                </Button>
              }
            />
          ) : files.length === 0 ? (
            <EmptyState
              icon={FolderOpen}
              title={path.length > 0 ? 'This folder is empty' : 'This stage has no files yet'}
              description={
                path.length > 0
                  ? 'Upload a file here, or go up a level to browse other folders.'
                  : `Upload a file to query it as SELECT * FROM @${stage.name}.your_file.csv`
              }
              action={
                <Button variant='outline' size='sm' onClick={openUpload}>
                  <Upload />
                  Upload
                </Button>
              }
            />
          ) : (
            <div className='overflow-hidden rounded-xl border border-border bg-surface'>
              <div className='overflow-x-auto'>
                <table className='w-full min-w-[520px]'>
                  <thead>
                    <tr>
                      <Th>Name</Th>
                      <Th className='w-20'>Format</Th>
                      <Th className='w-[76px] text-right'>Size</Th>
                      <Th className='w-[104px]'>Modified</Th>
                      <Th className='w-11'>
                        <span className='sr-only'>Actions</span>
                      </Th>
                    </tr>
                  </thead>
                  <tbody>
                    {path.length > 0 ? (
                      <tr
                        className='h-[34px] cursor-pointer border-b border-divider hover:bg-subtle'
                        onClick={() => {
                          setPath(path.slice(0, -1))
                          setInspected(null)
                        }}
                      >
                        <td colSpan={5} className='px-2.5'>
                          <span className='flex items-center gap-2 type-body text-ink-secondary'>
                            <CornerLeftUp aria-hidden='true' className='size-3.5 text-muted-foreground' />
                            Up one level
                          </span>
                        </td>
                      </tr>
                    ) : null}
                    {pageItems.length === 0 ? (
                      <tr>
                        <td colSpan={5} className='h-[68px] px-2.5 text-center type-caption text-muted-foreground'>
                          No file matches the search and format filter.
                        </td>
                      </tr>
                    ) : null}
                    {pageItems.map((file) => {
                      const Icon = fileIcon(file)
                      const selected = !file.is_dir && inspected?.name === file.name
                      return (
                        <tr
                          key={`${file.is_dir ? 'dir' : 'file'}-${file.name}`}
                          data-state={selected ? 'selected' : undefined}
                          className='h-[34px] cursor-pointer border-b border-divider transition-colors last:border-0 hover:bg-subtle data-[state=selected]:bg-selected'
                          onClick={() => openEntry(file)}
                        >
                          <td className='px-2.5'>
                            <button
                              type='button'
                              aria-label={file.is_dir ? `Open folder ${file.name}` : `Show ${file.name}`}
                              className='flex min-w-0 items-center gap-2 rounded-xs text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
                              onClick={(event) => {
                                event.stopPropagation()
                                openEntry(file)
                              }}
                            >
                              <Icon aria-hidden='true' className='size-3.5 shrink-0 text-muted-foreground' />
                              <span className='truncate type-body-medium text-foreground'>{file.name}</span>
                            </button>
                          </td>
                          <td className='px-2.5 type-body text-foreground'>
                            {file.is_dir ? <span className='text-muted-foreground'>—</span> : fileFormat(file.name)}
                          </td>
                          <td className='px-2.5 text-right type-body whitespace-nowrap text-foreground tabular-nums'>
                            {file.is_dir ? <span className='text-muted-foreground'>—</span> : formatBytes(file.size)}
                          </td>
                          <td className='px-2.5 type-body whitespace-nowrap text-foreground'>
                            {formatModified(file.last_modified)}
                          </td>
                          <td className='px-2.5 text-right'>
                            {!file.is_dir ? (
                              <FileMenu
                                file={file}
                                onQuery={() => openInEditor(file)}
                                onCopy={() => copyQueryRef(file)}
                                onDownload={() => download(file)}
                                onDelete={() => setDropTarget(file)}
                              />
                            ) : null}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              <TableFooterBar
                page={page}
                pageSize={pageSize}
                total={shown.length}
                onPageChange={setPage}
                onPageSizeChange={(value) => {
                  setPageSize(value)
                  setPage(1)
                }}
              />
            </div>
          )}
        </div>
      </section>

      {inspected ? (
        <aside
          aria-label={`File ${inspected.name}`}
          className='fixed inset-y-2 right-2 z-30 flex w-[min(300px,calc(100%-16px))] flex-col overflow-y-auto rounded-xl border border-border bg-surface shadow-xl lg:static lg:inset-auto lg:z-auto lg:w-[300px] lg:shrink-0 lg:rounded-none lg:border-0 lg:border-l lg:shadow-none'
        >
          <div className='flex h-[50px] shrink-0 items-center gap-2.5 border-b border-border pr-3 pl-4'>
            <IconTile icon={fileIcon(inspected)} />
            <div className='flex min-w-0 flex-1 flex-col'>
              <span className='type-caption text-muted-foreground'>File</span>
              <span className='truncate type-body-medium text-foreground'>{inspected.name}</span>
            </div>
            <Button variant='ghost' size='icon-sm' aria-label='Close file details' onClick={() => setInspected(null)}>
              <X />
            </Button>
          </div>
          <div className='flex flex-col gap-3.5 p-4'>
            <dl className='flex flex-col'>
              <Property label='Path' mono>
                {fullName(inspected)}
              </Property>
              <Property label='Size'>{formatBytes(inspected.size)}</Property>
              <Property label='Format'>{fileFormat(inspected.name)}</Property>
              <Property label='Modified'>{formatModified(inspected.last_modified)}</Property>
              <Property label='Stage'>@{stage.name}</Property>
            </dl>
            <h2 className='type-title-section text-foreground'>Query this file</h2>
            <div className='[&_pre]:px-3 [&_pre]:py-2.5'>
              <SqlCodeBlock source={querySql(inspected)} label='Query this file' />
            </div>
            <div className='flex flex-wrap items-center gap-2'>
              <Button variant='outline' size='sm' onClick={() => openInEditor(inspected)}>
                <FileCode />
                Open in editor
              </Button>
              <Button variant='ghost' size='sm' onClick={() => download(inspected)}>
                <Download />
                Download
              </Button>
            </div>
          </div>
        </aside>
      ) : null}

      <Dialog
        open={uploadOpen}
        onOpenChange={(open) => {
          if (!uploadMutation.isPending) setUploadOpen(open)
        }}
      >
        <DialogContent className='sm:max-w-[520px]'>
          <DialogHeader>
            <DialogTitle>Upload to @{stage.name}</DialogTitle>
            <DialogDescription>Files can be queried as soon as they finish.</DialogDescription>
          </DialogHeader>
          <div className='flex flex-col gap-3.5'>
            <button
              type='button'
              onDragOver={(event) => {
                event.preventDefault()
                setDragOver(true)
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={handleDrop}
              onClick={() => fileInputRef.current?.click()}
              className={cn(
                'flex h-24 flex-col items-center justify-center gap-1 rounded-xl border border-dashed px-6 text-center transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                dragOver ? 'border-lake bg-selected' : 'border-input hover:bg-subtle'
              )}
            >
              <UploadCloud aria-hidden='true' className='mb-1 size-4 text-ink-secondary' />
              <span className='type-body-medium text-foreground'>Drop files here or browse</span>
              <span className='type-caption text-ink-secondary'>CSV, JSON, Parquet, ORC or Avro</span>
            </button>
            <input
              ref={fileInputRef}
              type='file'
              multiple
              className='hidden'
              onChange={(event) => {
                const selected = Array.from(event.target.files ?? [])
                if (selected.length) addPending(selected)
                event.target.value = ''
              }}
            />
            <div className='flex items-center gap-2.5'>
              <span className='type-body text-ink-secondary'>Folder</span>
              <span className='flex h-7 min-w-0 flex-1 items-center rounded-md border border-input bg-surface px-2.5 type-body text-foreground sm:max-w-[220px]'>
                <span className='truncate'>
                  @{stage.name}
                  {path.length ? ` / ${path.join(' / ')}` : ''}
                </span>
              </span>
              <span className='ms-auto type-caption text-muted-foreground tabular-nums'>
                {pendingFiles.length} file{pendingFiles.length === 1 ? '' : 's'} · {formatBytes(pendingBytes)}
              </span>
            </div>
            {pendingFiles.length > 0 ? (
              <ul aria-label='Files to upload' className='flex max-h-56 flex-col gap-2 overflow-y-auto'>
                {pendingFiles.map((file, index) => {
                  const state = uploadStates[index] ?? 'waiting'
                  return (
                    <li
                      key={`${file.name}-${index}`}
                      className='flex min-h-9 items-center gap-2.5 rounded-lg border border-border px-3 py-2'
                    >
                      <FileText aria-hidden='true' className='size-3.5 shrink-0 text-muted-foreground' />
                      <span className='min-w-0 flex-1 truncate type-body text-foreground'>{file.name}</span>
                      <span
                        className={cn(
                          'type-caption tabular-nums',
                          state === 'failed' ? 'text-status-danger' : 'text-muted-foreground'
                        )}
                      >
                        {formatBytes(file.size)}
                        {state === 'uploading' ? ' · Uploading' : ''}
                        {state === 'done' ? ' · Uploaded' : ''}
                        {state === 'failed' ? ' · Failed' : ''}
                      </span>
                      {state === 'done' ? (
                        <CircleCheck aria-hidden='true' className='size-3.5 text-status-success' />
                      ) : (
                        <Button
                          variant='ghost'
                          size='icon-sm'
                          aria-label={`Remove ${file.name}`}
                          disabled={uploadMutation.isPending}
                          onClick={() => {
                            setPendingFiles((prev) => prev.filter((_, i) => i !== index))
                            setUploadStates((prev) => prev.filter((_, i) => i !== index))
                          }}
                        >
                          <X />
                        </Button>
                      )}
                    </li>
                  )
                })}
              </ul>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant='ghost' disabled={uploadMutation.isPending} onClick={() => setUploadOpen(false)}>
              Cancel
            </Button>
            <Button
              disabled={pendingFiles.length === 0 || uploadMutation.isPending}
              onClick={() => {
                setUploadStates(pendingFiles.map(() => 'waiting'))
                uploadMutation.mutate(pendingFiles)
              }}
            >
              {uploadMutation.isPending
                ? 'Uploading…'
                : `Upload ${pendingFiles.length || ''}`.trim()}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(dropTarget)}
        onOpenChange={(open) => {
          if (!open) setDropTarget(null)
        }}
        title={`Delete ${dropTarget?.name ?? ''}?`}
        desc='This removes the file from the stage storage. Queries that read it stop working. It cannot be undone.'
        destructive
        confirmText='Delete file'
        isLoading={deleteMutation.isPending}
        handleConfirm={() => {
          if (dropTarget) deleteMutation.mutate(dropTarget)
        }}
      />
    </div>
  )
}

function FileMenu({
  file,
  onQuery,
  onCopy,
  onDownload,
  onDelete,
}: {
  file: StageFile
  onQuery: () => void
  onCopy: () => void
  onDownload: () => void
  onDelete: () => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant='ghost'
          size='icon-sm'
          aria-label={`Actions for ${file.name}`}
          onClick={(event) => event.stopPropagation()}
        >
          <Ellipsis />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align='end' className='w-[220px]' onClick={(event) => event.stopPropagation()}>
        <DropdownMenuItem onClick={onQuery}>
          <Terminal />
          Query file
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={onCopy}>
          <Copy />
          Copy query reference
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onDownload}>
          <Download />
          Download
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant='destructive' onClick={onDelete}>
          <Trash2 />
          Delete file…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function Property({ label, mono, children }: { label: string; mono?: boolean; children: React.ReactNode }) {
  return (
    <div className='flex min-h-7 items-center gap-3'>
      <dt className='w-[88px] shrink-0 type-body text-muted-foreground'>{label}</dt>
      <dd className={cn('min-w-0 flex-1 truncate text-foreground', mono ? 'type-mono' : 'type-body')}>
        {children}
      </dd>
    </div>
  )
}

function Th({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <th
      scope='col'
      className={cn(
        'h-[30px] border-b border-border px-2.5 text-left type-caption font-normal text-muted-foreground',
        className
      )}
    >
      {children}
    </th>
  )
}
