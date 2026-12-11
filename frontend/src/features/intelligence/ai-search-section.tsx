import { formatDuration } from '@/lib/format'
import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Check, ChevronDown, FileText, Layers, LoaderCircle, MoreHorizontal, Plus, Search, Table2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator } from '@/components/ui/command'
import { StatusBadge, type StatusTone } from '@/components/ui/status-badge'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { formatRelativeTime } from '@/features/dashboard/home-data'
import { dayAndTime } from '@/features/database-explorer/object-format'
import { LakeEmpty, SkeletonRows, TableCard } from '@/features/monitoring/components/lake-kit'
import { api } from '@/lib/api-client'
import { SectionHeading, Tag } from './lake-kit'

export type SearchIndex = {
  name: string
  source_relation: string
  model_alias: string | null
  active_version: number | null
  status: string
  /** Rows the served version holds. */
  indexed_rows?: number | null
  /** When the served version finished building. */
  pause_reason?: string
  refreshed_at?: string | null
  /** A newer version is queued or building. */
  build_percent?: number | null
  building?: boolean
}

type SearchHit = {
  source_key: string
  content: string
  score: number
  columns?: Record<string, string | null>
}
type SearchResult = { hits: SearchHit[]; version: number; mode: string; elapsed_ms?: number }
type Versions = { versions: { version: number; build_status: string }[] }
type IndexResult = { index: string; data: SearchResult }

/** "support_docs" from the key ``["support_docs"]``, "a · b" from a key of two columns. */
function keyText(sourceKey: string): string {
  try {
    const key = JSON.parse(sourceKey) as unknown
    return Array.isArray(key) ? key.map(String).join(' · ') : sourceKey
  } catch {
    return sourceKey
  }
}

/** Title, snippet and path of a result: the first content column titles it when there are several. */
function hitParts(hit: SearchHit): { title: string; snippet: string; path: string } {
  const values = Object.values(hit.columns ?? {}).filter((value): value is string => Boolean(value))
  const path = keyText(hit.source_key)
  if (values.length >= 2) return { title: values[0], snippet: values.slice(1).join(' '), path }
  return { title: path, snippet: hit.content, path: '' }
}

function indexState(index: SearchIndex): { tone: StatusTone; label: string } {
  if (index.status === 'PAUSED') return { tone: 'warning', label: 'Paused' }
  if (index.status === 'FAILED') return { tone: 'danger', label: 'Failed' }
  if (index.building || !index.active_version) return { tone: 'info', label: 'Indexing' }
  return { tone: 'success', label: 'Ready' }
}

/** "1 h ago" within two hours, then "Today 06:00". */
function refreshedText(index: SearchIndex, now = Date.now()): string {
  if (!index.refreshed_at) return index.building || !index.active_version ? 'Building' : '—'
  const at = new Date(index.refreshed_at).getTime()
  return now - at < 2 * 3600_000 ? formatRelativeTime(index.refreshed_at, now) : dayAndTime(index.refreshed_at)
}

function pickerDescription(index: SearchIndex): string {
  if (index.building && index.build_percent != null) return `Indexing · ${index.build_percent}%`
  if (!index.active_version) return indexState(index).label
  const parts = []
  if (index.indexed_rows != null) parts.push(`${index.indexed_rows.toLocaleString()} chunks`)
  if (index.refreshed_at) {
    const time = refreshedText(index)
    parts.push(time.endsWith('ago') ? `refreshed ${time}` : time.toLowerCase())
  }
  return parts.join(' · ')
}

/**
 * Frame 17: search one index by text or meaning, then the indexes this role can
 * read. Results come back under the asker's role.
 */
export function AiSearchSection({
  indexes,
  loading,
  error,
  retry,
  busy,
  run,
  onDelete,
  onCreate,
}: {
  onCreate: () => void
  indexes: SearchIndex[]
  loading: boolean
  error: boolean
  retry: () => void
  busy: boolean
  run: (action: () => Promise<unknown>, success: string) => Promise<boolean>
  onDelete: (name: string) => void
}) {
  const [query, setQuery] = useState('')
  const [chosen, setChosen] = useState<string | null>('')
  const [pickerOpen, setPickerOpen] = useState(false)
  const [results, setResults] = useState<IndexResult[]>([])
  const ready = indexes.filter((index) => index.active_version)
  const selected = indexes.find((index) => index.name === chosen) ?? ready[0] ?? indexes[0]
  const targets = chosen === null ? ready : selected?.active_version ? [selected] : []
  const searching = useMutation({
    mutationFn: async () => {
      const groups: IndexResult[] = []
      for (const index of targets) {
        const data = await api.post<SearchResult>(`/ai/search/${encodeURIComponent(index.name)}/query`, {
          query, mode: index.model_alias ? 'HYBRID' : 'LEXICAL',
        })
        groups.push({ index: index.name, data })
      }
      return groups
    },
    onSuccess: setResults,
    onError: (failure: Error) => toast.error(failure.message),
  })
  function choose(name: string | null) {
    setChosen(name)
    setResults([])
    setPickerOpen(false)
  }

  return (
    <section className='flex flex-col gap-4' aria-label='AI Search'>
      <form
        role='search'
        className='flex h-11 items-center gap-2.5 rounded-xl border border-border-strong bg-surface ps-3.5 pe-2'
        onSubmit={(event) => {
          event.preventDefault()
          if (!searching.isPending && query.trim() && targets.length) searching.mutate()
        }}
      >
        <Search aria-hidden className='size-4 shrink-0 text-muted-foreground' />
        <input
          aria-label='Search query'
          placeholder='Ask a question or enter words'
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className='h-7 min-w-0 flex-1 bg-transparent type-body text-foreground outline-none placeholder:text-muted-foreground'
        />
        <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
          <PopoverTrigger asChild>
            <Button type='button' variant='outline' aria-label='Index' aria-expanded={pickerOpen}
              disabled={searching.isPending} className='w-40 justify-between font-normal'>
              {chosen === null ? 'All indexes' : selected?.name ?? 'No index'}<ChevronDown aria-hidden />
            </Button>
          </PopoverTrigger>
          <PopoverContent align='end' sideOffset={6} alignOffset={-4} className='w-[280px] p-1'>
            <Command className="[&_[data-slot=command-input-wrapper]]:h-[30px] [&_[data-slot=command-input-wrapper]]:px-2">
              <CommandInput placeholder='Find an index' />
              <CommandList className="p-0">
                <CommandEmpty>No matching indexes.</CommandEmpty>
                {indexes.length ? <><CommandGroup>
                  {indexes.map((index) => {
                    const Icon = !index.active_version ? LoaderCircle : index.source_relation.startsWith('@') ? FileText : Table2
                    return <CommandItem key={index.name} value={index.name} disabled={!index.active_version}
                      onSelect={() => choose(index.name)} className='h-10 gap-2 data-[disabled=true]:opacity-100'>
                      <Icon aria-hidden />
                      <span className='min-w-0 flex-1'>
                        <span className='block truncate type-mono'>{index.name}</span>
                        <span className='block type-caption text-muted-foreground'>{pickerDescription(index)}</span>
                      </span>
                      {!index.active_version ? <Tag>Not ready</Tag> : chosen !== null && selected?.name === index.name && <Check aria-hidden />}
                    </CommandItem>
                  })}
                </CommandGroup>
                <CommandSeparator /></> : null}
                <CommandGroup>
                  <CommandItem disabled={!ready.length} onSelect={() => choose(null)}><Layers />Search all indexes</CommandItem>
                  <CommandItem onSelect={() => { setPickerOpen(false); onCreate() }}><Plus />New index</CommandItem>
                </CommandGroup>
              </CommandList>
            </Command>
          </PopoverContent>
        </Popover>
        <Button type='submit' disabled={searching.isPending || !query.trim() || !targets.length}>
          Search
        </Button>
      </form>
      {chosen !== null && selected && !selected.active_version ? (
        <p role='status' className='type-caption text-muted-foreground'>
          {selected.name} has no searchable version yet. It can be searched when indexing finishes.
        </p>
      ) : null}
      {results.map((result) => (
        <div key={result.index} className="flex flex-col gap-4">
          <p className='type-caption text-muted-foreground'>
            {result.data.hits.length} {result.data.hits.length === 1 ? 'result' : 'results'} in {result.index}
            {result.data.elapsed_ms !== undefined ? ` · ${formatDuration(result.data.elapsed_ms)}` : ''}
          </p>
          {result.data.hits.length ? (
            <ul className='flex max-h-[283px] flex-col gap-2 overflow-y-auto' aria-label='Search results'>
              {result.data.hits.map((hit) => {
                const { title, snippet, path } = hitParts(hit)
                return (
                  <li key={hit.source_key} className='flex flex-col gap-1 rounded-xl border border-border bg-surface px-4 py-3'>
                    <div className='flex items-center gap-2'>
                      <FileText aria-hidden className='size-3.5 shrink-0 text-muted-foreground' />
                      <span className='min-w-0 flex-1 truncate type-body-medium text-foreground'>{title}</span>
                      <Tag className='tabular-nums'>Match {hit.score.toFixed(2)}</Tag>
                    </div>
                    <p className='truncate type-body text-ink-secondary'>{snippet}</p>
                    {path ? <p className='truncate type-mono text-muted-foreground'>{path}</p> : null}
                  </li>
                )
              })}
            </ul>
          ) : (
            <p role='status' className='rounded-lg bg-subtle px-3 py-2 type-body'>
              No matching records. Try other words.
            </p>
          )}
        </div>
      ))}
      <SectionHeading title='Indexes' count={loading ? undefined : indexes.length} />
      {!loading && !error && !indexes.length ? (
        <TableCard>
          <LakeEmpty icon={Layers} title='No indexes yet' description='New index builds one from a table or a stage.' />
        </TableCard>
      ) : (
        <TableCard>
          {/* The fixed columns take 600 px; below this width the table scrolls
              instead of squeezing Index to nothing (QA D13). */}
          <Table className='min-w-[760px] table-fixed'>
            <TableHeader>
              <TableRow>
                <TableHead>Index</TableHead>
                <TableHead className='w-[220px]'>Source</TableHead>
                <TableHead className='w-[120px] text-end'>Chunks</TableHead>
                <TableHead className='w-[140px]'>Refreshed</TableHead>
                <TableHead className='w-[120px]'>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading ? (
                <TableRow className='hover:bg-transparent'>
                  <TableCell colSpan={5} className='h-auto p-0'>
                    <SkeletonRows rows={3} label='Loading indexes' />
                  </TableCell>
                </TableRow>
              ) : error ? (
                <TableRow>
                  <TableCell colSpan={5}>
                    <span role='alert' className='text-destructive'>Could not load search indexes. </span>
                    <Button size='sm' variant='ghost' onClick={retry}>Retry</Button>
                  </TableCell>
                </TableRow>
              ) : (
                indexes.map((index) => {
                  const state = indexState(index)
                  return (
                    <TableRow key={index.name} className='group'>
                      <TableCell className='truncate type-body-medium'>{index.name}</TableCell>
                      <TableCell className='truncate type-mono text-ink-secondary'>{index.source_relation}</TableCell>
                      <TableCell className='text-end tabular-nums'>
                        {index.indexed_rows != null && index.active_version ? index.indexed_rows.toLocaleString('en-US') : '—'}
                      </TableCell>
                      <TableCell>{refreshedText(index)}</TableCell>
                      <TableCell>
                        <span className='flex items-center justify-between gap-1'>
                          <span title={index.pause_reason}><StatusBadge tone={state.tone}>{state.label}</StatusBadge>{index.pause_reason && <span className="block type-caption">{index.pause_reason}</span>}</span>
                          <IndexMenu index={index} busy={busy} run={run} onDelete={onDelete} />
                        </span>
                      </TableCell>
                    </TableRow>
                  )
                })
              )}
            </TableBody>
          </Table>
        </TableCard>
      )}
    </section>
  )
}

/** Rebuild, version actions and delete. The server refuses them for a role that cannot manage the index. */
function IndexMenu({
  index,
  busy,
  run,
  onDelete,
}: {
  index: SearchIndex
  busy: boolean
  run: (action: () => Promise<unknown>, success: string) => Promise<boolean>
  onDelete: (name: string) => void
}) {
  const [open, setOpen] = useState(false)
  const name = encodeURIComponent(index.name)
  const versions = useQuery({
    queryKey: ['intelligence', 'search', index.name, 'versions'],
    queryFn: () => api.get<Versions>(`/ai/search/${name}`),
    enabled: open,
  })
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          size='icon-sm'
          variant='ghost'
          aria-label={`Actions for ${index.name}`}
          className='-my-1 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100'
        >
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align='end'>
        <DropdownMenuItem disabled={busy} onSelect={() => void run(() => api.post(`/ai/search/${name}/rebuild`, {}), 'Rebuild queued')}>
          Rebuild
        </DropdownMenuItem>
        {(versions.data?.versions ?? []).map((version) =>
          version.build_status === 'READY' ? (
            <DropdownMenuItem key={version.version} disabled={busy}
              onSelect={() => void run(() => api.post(`/ai/search/${name}/versions/${version.version}/activate`), 'Search version activated')}>
              Use version {version.version}
            </DropdownMenuItem>
          ) : version.build_status === 'FAILED' ? (
            <DropdownMenuItem key={version.version} disabled={busy}
              onSelect={() => void run(() => api.post(`/ai/search/${name}/versions/${version.version}/retry`), 'Build retry queued')}>
              Retry version {version.version}
            </DropdownMenuItem>
          ) : null,
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem variant='destructive' onSelect={() => onDelete(index.name)}>
          Delete index
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
