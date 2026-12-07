import { useState } from 'react'
import { useQueries, useQuery } from '@tanstack/react-query'
import { RotateCcw, Sparkle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { StatusBadge } from '@/components/ui/status-badge'
import { cn } from '@/lib/utils'
import type { DashboardDefinition, RevisionSummary } from '../contracts'
import { nativeDocuments } from '../documents'
import { InitialsAvatar, Segmented } from '../lake-kit'
import { publishChanges } from './publish-changes'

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

type Filter = 'all' | 'published' | 'astro'

/**
 * D10b Version history: every saved version, newest first, with the published
 * ones marked and their release notes. A published version can be restored
 * into the draft; publishing again is still a separate step. "By Astro" lists
 * the versions that saved a change Astro drafted for the person.
 */
export function VersionHistory({ open, onOpenChange, dashboardId, epoch, current, published, title, canRestore, onRestore, draftChanges = [], titleOf }: {
  open: boolean; onOpenChange: (open: boolean) => void; dashboardId: string; epoch: number
  current: number; published?: number; title: string
  canRestore: boolean
  onRestore: (item: RevisionSummary) => Promise<void>
  /** What the draft changes against the published version (the Publish list), for the draft's row. */
  draftChanges?: string[]
  /** How the canvas names an element ("Orders"), for the version titles. */
  titleOf?: Parameters<typeof publishChanges>[2]
}) {
  const history = useQuery({
    queryKey: ['native-dataviz', 'history', epoch, dashboardId, current],
    queryFn: ({ signal }) => nativeDocuments(epoch).history('dashboards', dashboardId, { limit: 50, signal }),
    enabled: open, retry: false,
  })
  const [filter, setFilter] = useState<Filter>('all')
  const [picked, setPicked] = useState<number | null>(null)
  const [restoring, setRestoring] = useState(false)
  // A saved version is titled by what it changed against the version before it
  // ("New calculated field avg_basket_members"), as the frame titles its rows.
  // Saved versions never change, so each definition is read once.
  const titled = (history.data ?? []).filter(item => item.revision !== current && !item.publication_id).slice(0, 12).map(item => item.revision)
  const wanted = [...new Set(titled.flatMap(revision => revision > 1 ? [revision, revision - 1] : [revision]))]
  const definitions = useQueries({ queries: wanted.map(revision => ({
    queryKey: ['native-dataviz', 'revision', epoch, dashboardId, revision],
    queryFn: ({ signal }: { signal: AbortSignal }) => nativeDocuments(epoch).read('dashboards', dashboardId, { draft: true, revision, signal }),
    enabled: open, retry: false, staleTime: Infinity,
  })) })
  const definitionOf = (revision: number) => definitions[wanted.indexOf(revision)]?.data?.definition as DashboardDefinition | undefined
  const changesOf = (revision: number) => {
    const after = definitionOf(revision)
    const before = revision > 1 ? definitionOf(revision - 1) : undefined
    if (!after || (revision > 1 && !before)) return []
    return publishChanges(before, after, titleOf).map(change => change.text)
  }
  const items = (history.data ?? []).filter(item => filter === 'all' || (filter === 'published' ? item.publication_id : item.author_kind === 'astro'))
  const selected = (history.data ?? []).find(item => item.revision === (picked ?? current))
  const restorable = Boolean(selected?.publication_id) && selected?.revision !== current
  // The draft's row says what it changes, as the frame does ("Moved the combo chart. Shadow off.").
  const draftNote = draftChanges.length
    ? `${draftChanges.slice(0, 2).join('. ')}.${draftChanges.length > 2 ? ` And ${draftChanges.length - 2} more.` : ''}`
    : 'Not published yet'
  // D10b draws the drawer over the editor without dimming it (kit drawer: 8 px inset, 14 px radius).
  return <Sheet open={open} onOpenChange={onOpenChange}>
    <SheetContent overlayClassName='bg-transparent' className='flex min-h-0 flex-col gap-0 rounded-[14px] sm:max-w-[420px]'>
      <SheetHeader className='border-b border-border'>
        <p className='truncate type-caption text-muted-foreground'>{title}</p>
        <SheetTitle>Version history</SheetTitle>
        <SheetDescription className='sr-only'>Every saved change is kept. Viewers see the published version until you publish again.</SheetDescription>
      </SheetHeader>
      <div className='flex min-h-0 flex-1 flex-col gap-3.5 px-[18px] py-4'>
        <Segmented label='Show versions' value={filter} onChange={value => setFilter(value)}
          items={[{ value: 'all', label: 'All' }, { value: 'published', label: 'Published' }, { value: 'astro', label: 'By Astro' }]} />
        <ol aria-label='Versions' className='-mx-[18px] flex min-h-0 flex-1 flex-col overflow-y-auto px-[18px]'>
          {history.isPending ? <li role='status' className='px-2.5 py-2 type-body text-muted-foreground'>Loading…</li>
            : history.isError ? <li role='alert' className='px-2.5 py-2 type-body text-muted-foreground'>History is unavailable.</li>
              : !items.length ? <li className='px-2.5 py-2 type-body text-muted-foreground'>{filter === 'astro' ? 'No version saved a change by Astro yet.' : filter === 'published' ? 'No published version yet.' : 'No saved version yet.'}</li>
                : items.map(item => {
                  const isCurrent = item.revision === current
                  const astro = item.author_kind === 'astro'
                  const notes = item.release_notes?.split('\n').filter(Boolean) ?? []
                  const changed = !isCurrent && !item.publication_id ? changesOf(item.revision) : []
                  const more = changed.length > 1 ? `And ${changed.length - 1} more ${changed.length === 2 ? 'change' : 'changes'}.` : ''
                  const description = item.publication_id
                    ? `Published.${notes.length ? ` ${notes[0]}${notes.length > 1 ? ` and ${notes.length - 1} more ${notes.length === 2 ? 'change' : 'changes'}` : ''}` : ''}`
                    : astro ? [`Drafted by Astro, saved by ${item.author_name}.`, more].filter(Boolean).join(' ')
                      : isCurrent ? draftNote : more
                  return <li key={item.revision}>
                    <button type='button' aria-pressed={item.revision === (picked ?? current)} onClick={() => setPicked(item.revision)}
                      className={cn('flex w-full items-start gap-2.5 rounded-md p-2.5 text-start transition-colors hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                        item.revision === (picked ?? current) && 'bg-selected hover:bg-selected')}>
                      {astro
                        ? <span aria-hidden className='mt-px inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-lake text-[var(--text-inverse)]'><Sparkle className='size-[11px]' /></span>
                        : <InitialsAvatar name={item.author_name} className='mt-px' />}
                      <span className='flex min-w-0 flex-1 flex-col gap-[3px]'>
                        <span className='flex min-w-0 items-center gap-1.5'>
                          <span className='min-w-0 flex-1 truncate type-body-medium text-foreground'>{isCurrent ? 'Current draft' : changed[0] ?? `Version ${item.revision}`}</span>
                          {isCurrent && <StatusBadge tone='warning'>Current</StatusBadge>}
                          {item.revision === published && <StatusBadge tone='success'>Published</StatusBadge>}
                        </span>
                        {description && <span className='line-clamp-2 type-caption text-ink-secondary'>{description}</span>}
                        <span className='truncate type-caption text-muted-foreground'>
                          {astro ? 'Astro' : item.author_name} · <time className='tabular-nums' dateTime={item.created_at}>{versionTime(item.created_at)}</time>
                        </span>
                      </span>
                    </button>
                  </li>
                })}
        </ol>
      </div>
      {canRestore && <div className='flex min-h-[52px] shrink-0 items-center gap-2 border-t border-border pr-4 pl-[18px]'>
        {selected && !restorable && <p id='restore-reason' className='sr-only'>
          {selected.revision === current ? 'This is the current draft.' : 'Only published versions can be restored.'}
        </p>}
        <Button variant='outline' size='sm' className='ms-auto' disabled={!restorable || restoring}
          aria-describedby={selected && !restorable ? 'restore-reason' : undefined}
          onClick={async () => {
            if (!selected) return
            setRestoring(true)
            try { await onRestore(selected); setPicked(null) } finally { setRestoring(false) }
          }}><RotateCcw />{restoring ? 'Restoring…' : 'Restore this version'}</Button>
      </div>}
    </SheetContent>
  </Sheet>
}
