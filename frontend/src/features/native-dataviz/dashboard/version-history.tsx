import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { RotateCcw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { StatusBadge } from '@/components/ui/status-badge'
import { cn } from '@/lib/utils'
import type { RevisionSummary } from '../contracts'
import { nativeDocuments } from '../documents'
import { InitialsAvatar, Segmented } from '../lake-kit'

const WHEN = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const DAY = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })

/** "12 s ago", "40 min ago", "1 h ago" today; a date and time this week; a date after that. */
function versionTime(iso: string, now = Date.now()) {
  const seconds = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000))
  if (seconds < 60) return `${seconds} s ago`
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`
  return seconds < 7 * 86_400 ? WHEN.format(new Date(iso)) : DAY.format(new Date(iso))
}

type Filter = 'all' | 'published'

/**
 * D10b Version history: every saved version, newest first, with the published
 * ones marked and their release notes. A published version can be restored
 * into the draft; publishing again is still a separate step.
 */
export function VersionHistory({ open, onOpenChange, dashboardId, epoch, current, published, title, canRestore, onRestore }: {
  open: boolean; onOpenChange: (open: boolean) => void; dashboardId: string; epoch: number
  current: number; published?: number; title: string
  canRestore: boolean
  onRestore: (item: RevisionSummary) => Promise<void>
}) {
  const history = useQuery({
    queryKey: ['native-dataviz', 'history', epoch, dashboardId, current],
    queryFn: ({ signal }) => nativeDocuments(epoch).history('dashboards', dashboardId, { limit: 50, signal }),
    enabled: open, retry: false,
  })
  const [filter, setFilter] = useState<Filter>('all')
  const [picked, setPicked] = useState<number | null>(null)
  const [restoring, setRestoring] = useState(false)
  const items = (history.data ?? []).filter(item => filter === 'all' || item.publication_id)
  const selected = (history.data ?? []).find(item => item.revision === (picked ?? current))
  const restorable = Boolean(selected?.publication_id) && selected?.revision !== current
  return <Sheet open={open} onOpenChange={onOpenChange}>
    <SheetContent className='flex min-h-0 flex-col gap-0 sm:max-w-[420px]'>
      <SheetHeader className='border-b border-border'>
        <p className='truncate type-caption text-muted-foreground'>{title}</p>
        <SheetTitle>Version history</SheetTitle>
        <SheetDescription className='sr-only'>Every saved change is kept. Viewers see the published version until you publish again.</SheetDescription>
      </SheetHeader>
      <div className='flex min-h-0 flex-1 flex-col gap-3.5 px-[18px] py-4'>
        <Segmented label='Show versions' value={filter} onChange={value => setFilter(value)}
          items={[{ value: 'all', label: 'All' }, { value: 'published', label: 'Published' }]} />
        <ol aria-label='Versions' className='-mx-[18px] flex min-h-0 flex-1 flex-col overflow-y-auto px-[18px]'>
          {history.isPending ? <li role='status' className='px-2.5 py-2 type-body text-muted-foreground'>Loading…</li>
            : history.isError ? <li role='alert' className='px-2.5 py-2 type-body text-muted-foreground'>History is unavailable.</li>
              : !items.length ? <li className='px-2.5 py-2 type-body text-muted-foreground'>No published version yet.</li>
                : items.map(item => {
                  const isCurrent = item.revision === current
                  const notes = item.release_notes?.split('\n').filter(Boolean) ?? []
                  const description = item.publication_id
                    ? `Published.${notes.length ? ` ${notes[0]}${notes.length > 1 ? ` and ${notes.length - 1} more ${notes.length === 2 ? 'change' : 'changes'}` : ''}` : ''}`
                    : isCurrent ? 'Not published yet' : ''
                  return <li key={item.revision}>
                    <button type='button' aria-pressed={item.revision === (picked ?? current)} onClick={() => setPicked(item.revision)}
                      className={cn('flex w-full items-start gap-2.5 rounded-md p-2.5 text-start transition-colors hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                        item.revision === (picked ?? current) && 'bg-selected hover:bg-selected')}>
                      <InitialsAvatar name={item.author_name} className='mt-px' />
                      <span className='flex min-w-0 flex-1 flex-col gap-[3px]'>
                        <span className='flex min-w-0 items-center gap-1.5'>
                          <span className='min-w-0 flex-1 truncate type-body-medium text-foreground'>{isCurrent ? 'Current draft' : `Version ${item.revision}`}</span>
                          {isCurrent && <StatusBadge tone='warning'>Current</StatusBadge>}
                          {item.revision === published && <StatusBadge tone='success'>Published</StatusBadge>}
                        </span>
                        {description && <span className='line-clamp-2 type-caption text-ink-secondary'>{description}</span>}
                        <span className='truncate type-caption text-muted-foreground'>
                          {item.author_name} · <time className='tabular-nums' dateTime={item.created_at}>{versionTime(item.created_at)}</time>
                        </span>
                      </span>
                    </button>
                  </li>
                })}
        </ol>
      </div>
      {canRestore && <div className='flex min-h-[52px] shrink-0 items-center gap-2 border-t border-border pr-4 pl-[18px]'>
        {selected && !restorable && <p className='min-w-0 flex-1 truncate type-caption text-muted-foreground'>
          {selected.revision === current ? 'This is the current draft.' : 'Only published versions can be restored.'}
        </p>}
        <Button variant='outline' size='sm' className='ms-auto' disabled={!restorable || restoring}
          onClick={async () => {
            if (!selected) return
            setRestoring(true)
            try { await onRestore(selected); setPicked(null) } finally { setRestoring(false) }
          }}><RotateCcw />{restoring ? 'Restoring…' : 'Restore this version'}</Button>
      </div>}
    </SheetContent>
  </Sheet>
}
