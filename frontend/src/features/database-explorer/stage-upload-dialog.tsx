import { useCallback, useEffect, useRef, useState } from 'react'
import { CircleCheck, CloudUpload, File, FileBraces, FileText, RefreshCw, Replace, X } from 'lucide-react'
import { api, ApiError } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { formatBytes } from './helpers'
import { stageUrl } from './stage-url'

/** `exists`: the stage already holds a file of that name; the user may replace it. */
type UploadState = 'uploading' | 'done' | 'error' | 'exists'

export type StageUpload = {
  id: number
  file: globalThis.File
  target: string
  loaded: number
  state: UploadState
  error: string | null
  startedAt: number
  /** Replace a file of the same name in the stage. */
  overwrite: boolean
}

/** "40 s left" from the bytes sent so far; nothing until the rate settles. */
export function timeLeft(loaded: number, total: number, elapsedMs: number): string | null {
  if (loaded <= 0 || elapsedMs < 1000 || loaded >= total) return null
  const seconds = Math.ceil(((total - loaded) / loaded) * (elapsedMs / 1000))
  if (seconds < 60) return `${seconds} s left`
  const minutes = Math.ceil(seconds / 60)
  return minutes < 60 ? `${minutes} min left` : `${Math.ceil(minutes / 60)} h left`
}

/** The status line of one upload row (frame 06a). */
export function uploadStatus(upload: Pick<StageUpload, 'file' | 'loaded' | 'state' | 'error' | 'startedAt'>, now: number): string {
  if (upload.state === 'done') return `${formatBytes(upload.file.size)} · Uploaded`
  if (upload.state === 'exists') return 'Already in this folder'
  if (upload.state === 'error') return `Stopped · ${(upload.error ?? 'upload failed').replace(/^./, (c) => c.toLowerCase())}`
  const left = timeLeft(upload.loaded, upload.file.size, now - upload.startedAt)
  return `${formatBytes(upload.loaded)} of ${formatBytes(upload.file.size)}${left ? ` · ${left}` : ''}`
}

/** The same icons as the stage file list: braces for JSON, lines for text, a plain file otherwise. */
const iconFor = (name: string) =>
  /\.(json|jsonl|ndjson)$/i.test(name) ? FileBraces : /\.(csv|tsv|txt)$/i.test(name) ? FileText : File

/**
 * Frame 06a: files upload as soon as they are dropped or chosen. Each row shows
 * its progress; a running upload can be stopped and a stopped one retried.
 * Uploads keep running after Done, and the stage's file list refreshes as each
 * one finishes.
 */
export function StageUploadDialog({
  open,
  onOpenChange,
  catalog = null,
  database,
  stage,
  folder,
  subfolders = [],
  onUploaded,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  catalog?: string | null
  database: string
  stage: string
  /** The folder the stage is showing; files land in it unless another is chosen. */
  folder: string[]
  /** Folders inside it, offered as other destinations. */
  subfolders?: string[]
  onUploaded: () => void
}) {
  const [uploads, setUploads] = useState<StageUpload[]>([])
  const [dragOver, setDragOver] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const controllers = useRef(new Map<number, AbortController>())
  const nextId = useRef(1)
  const input = useRef<HTMLInputElement>(null)
  const here = folder.join('/')
  const [destination, setDestination] = useState(here)
  useEffect(() => setDestination(here), [here, open])
  const prefix = destination ? `${destination}/` : ''
  const destinations = [here, ...subfolders.map((name) => (here ? `${here}/${name}` : name))]
  const running = uploads.some((upload) => upload.state === 'uploading')

  useEffect(() => {
    if (!running) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [running])

  const patch = (id: number, change: Partial<StageUpload>) =>
    setUploads((current) => current.map((upload) => (upload.id === id ? { ...upload, ...change } : upload)))

  const send = useCallback(
    (upload: StageUpload) => {
      const controller = new AbortController()
      controllers.current.set(upload.id, controller)
      const form = new FormData()
      form.append('file', upload.file)
      form.append('filename', upload.target)
      form.append('overwrite', upload.overwrite ? 'true' : 'false')
      api
        .uploadWithProgress(
          stageUrl({ catalog, database, name: stage }, 'files'),
          form,
          (loaded) => patch(upload.id, { loaded }),
          controller.signal,
        )
        .then(() => {
          patch(upload.id, { state: 'done', loaded: upload.file.size })
          onUploaded()
        })
        .catch((caught: unknown) => {
          if (caught instanceof DOMException && caught.name === 'AbortError') {
            setUploads((current) => current.filter((item) => item.id !== upload.id))
            return
          }
          if (caught instanceof ApiError && caught.status === 409 && !upload.overwrite) {
            patch(upload.id, { state: 'exists', error: caught.message })
            return
          }
          patch(upload.id, { state: 'error', error: caught instanceof Error ? caught.message : 'upload failed' })
        })
        .finally(() => controllers.current.delete(upload.id))
    },
    [catalog, database, stage, onUploaded],
  )

  const add = (files: globalThis.File[]) => {
    const started = Date.now()
    const added = files.map((file) => ({
      id: nextId.current++,
      file,
      target: `${prefix}${file.name}`,
      loaded: 0,
      state: 'uploading' as const,
      error: null,
      startedAt: started,
      overwrite: false,
    }))
    setUploads((current) => [...current, ...added])
    added.forEach(send)
  }

  const retry = (upload: StageUpload, overwrite = upload.overwrite) => {
    const again = { ...upload, loaded: 0, state: 'uploading' as const, error: null, startedAt: Date.now(), overwrite }
    patch(upload.id, again)
    send(again)
  }

  const stopAll = () => {
    for (const controller of controllers.current.values()) controller.abort()
    setUploads([])
    onOpenChange(false)
  }

  const close = (next: boolean) => {
    if (!next) setUploads((current) => current.filter((upload) => upload.state === 'uploading'))
    onOpenChange(next)
  }

  const total = uploads.reduce((sum, upload) => sum + upload.file.size, 0)

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent placement='top' className='top-[120px] gap-0 p-0 sm:max-w-[520px]'>
        <DialogHeader className='gap-0 px-5 pt-[18px] pb-4.5'>
          <DialogTitle>{`Upload to @${stage}`}</DialogTitle>
          <DialogDescription>Files can be queried as soon as they finish.</DialogDescription>
        </DialogHeader>
        <div className='flex flex-col gap-3 px-5 pb-3.5'>
          <button
            type='button'
            onClick={() => input.current?.click()}
            onDragOver={(event) => {
              event.preventDefault()
              setDragOver(true)
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(event) => {
              event.preventDefault()
              setDragOver(false)
              const dropped = Array.from(event.dataTransfer.files)
              if (dropped.length) add(dropped)
            }}
            className={cn(
              'flex h-24 w-full flex-col items-center justify-center gap-1 rounded-[10px] border border-dashed border-[var(--border-strong)] bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
              dragOver && 'border-lake bg-selected',
            )}
          >
            <CloudUpload aria-hidden='true' className='size-5 text-muted-foreground' />
            <span className='type-body-medium text-foreground'>
              Drop files here or <span className='text-lake'>browse</span>
            </span>
            <span className='type-caption text-muted-foreground'>CSV, Parquet, JSON, ORC or Avro</span>
          </button>
          <input
            ref={input}
            type='file'
            multiple
            className='hidden'
            aria-label='Choose files to upload'
            onChange={(event) => {
              const chosen = Array.from(event.target.files ?? [])
              event.target.value = ''
              if (chosen.length) add(chosen)
            }}
          />
          <div className='flex items-center gap-2'>
            <span className='type-caption text-ink-secondary'>Folder</span>
            <Select value={destination || '/'} onValueChange={(value) => setDestination(value === '/' ? '' : value)}>
              <SelectTrigger aria-label='Folder' className='h-8 w-[220px]'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {destinations.map((path) => (
                  <SelectItem key={path || '/'} value={path || '/'}>
                    {[`@${stage}`, ...(path ? path.split('/') : [])].join(' / ')}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <span className='ms-auto type-caption text-muted-foreground tabular-nums'>
              {uploads.length ? `${uploads.length} file${uploads.length === 1 ? '' : 's'} · ${formatBytes(total)}` : null}
            </span>
          </div>
          {uploads.length ? (
            <ul aria-label='Uploads' className='flex max-h-[240px] flex-col gap-3.5 overflow-y-auto'>
              {uploads.map((upload) => {
                const Icon = iconFor(upload.file.name)
                const pct = upload.file.size ? Math.min(100, (upload.loaded / upload.file.size) * 100) : 100
                return (
                  <li key={upload.id} className='flex flex-col gap-1.5 rounded-lg border border-border px-2.5 py-2'>
                    <div className='flex items-center gap-2'>
                      <Icon aria-hidden='true' className='size-3.5 shrink-0 text-muted-foreground' />
                      <span className='min-w-0 flex-1 truncate type-body text-foreground'>{upload.file.name}</span>
                      <span className={cn('type-caption tabular-nums', upload.state === 'error' ? 'text-danger' : 'text-muted-foreground')}>
                        {uploadStatus(upload, now)}
                      </span>
                      {upload.state === 'done' ? (
                        <CircleCheck aria-label='Uploaded' className='size-3.5 shrink-0 text-success' />
                      ) : upload.state === 'exists' ? (
                        <Button variant='ghost' size='sm' aria-label={`Replace ${upload.file.name}`} onClick={() => retry(upload, true)}>
                          <Replace />
                          Replace
                        </Button>
                      ) : upload.state === 'error' ? (
                        <Button variant='ghost' size='icon-sm' aria-label={`Retry ${upload.file.name}`} onClick={() => retry(upload)}>
                          <RefreshCw />
                        </Button>
                      ) : (
                        <Button
                          variant='ghost'
                          size='icon-sm'
                          aria-label={`Stop ${upload.file.name}`}
                          onClick={() => controllers.current.get(upload.id)?.abort()}
                        >
                          <X />
                        </Button>
                      )}
                    </div>
                    {upload.state === 'done' || upload.state === 'exists' ? null : (
                      <div className='h-1 w-full overflow-hidden rounded-sm bg-muted' role='progressbar' aria-label={`${upload.file.name} progress`} aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
                        <div className={cn('h-full rounded-sm', upload.state === 'error' ? 'bg-danger' : 'bg-lake')} style={{ width: `${pct}%` }} />
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          ) : null}
        </div>
        <DialogFooter className='border-t border-border px-5 py-3'>
          <Button variant='ghost' onClick={stopAll} disabled={!running}>
            Cancel uploads
          </Button>
          <Button onClick={() => close(false)}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
