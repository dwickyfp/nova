import { useMemo, useState } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import { Check, Database, Layers, MoreHorizontal, Search } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { StatusBadge } from '@/components/ui/status-badge'
import { AppliedFilterChip, FilterChip } from '@/features/native-dataviz/lake-kit'
import { ContextChip, IconTile, ListRow, ListRows, SegmentedFilter, SkeletonListRows, toneFor } from './lake-kit'
import type { SemanticView } from './semantic-views-api'

type ViewFilter = 'all' | 'published' | 'drafts'

const live = (view: SemanticView) => view.status !== 'DEPRECATED'
const published = (view: SemanticView) => live(view) && Boolean(view.active_version)

/** "3,410"; a view nobody queried in seven days shows a dash. */
function queries(view: SemanticView) {
  return view.queries_7d ? view.queries_7d.toLocaleString('en-US') : '—'
}

/**
 * Frame 14: the Semantic Views list. Each row names the view, says what it
 * covers, which tables it reads, how many metrics and dimensions it defines and
 * how often everyone queried it in the last seven days.
 */
export function SemanticViewsList({ views, loading, error, retry, onSelected }: {
  views: SemanticView[] | undefined
  /** Tells Astro which view the person picked. */
  onSelected: (view: SemanticView) => void
  loading: boolean
  error: boolean
  retry: () => void
}) {
  const navigate = useNavigate()
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<ViewFilter>('all')
  const [owner, setOwner] = useState('')
  const all = useMemo(() => (views ?? []).filter(live), [views])
  const owners = useMemo(() => [...new Set(all.map((view) => view.owner_name))].sort(), [all])
  const shown = useMemo(() => {
    const term = search.trim().toLowerCase()
    return all.filter((view) => {
      if (filter === 'published' && !published(view)) return false
      if (filter === 'drafts' && published(view)) return false
      if (owner && view.owner_name !== owner) return false
      return !term || [view.name, view.description ?? '', view.database_name ?? '']
        .some((text) => text.toLowerCase().includes(term))
    })
  }, [all, search, filter, owner])

  const open = (view: SemanticView) => {
    onSelected(view)
    void navigate({ to: '/semantic-views/$viewId', params: { viewId: view.id } })
  }

  return (
    <section className='flex flex-col gap-4' aria-label='Semantic Views'>
      <div className='flex flex-wrap items-center gap-2'>
        <div className='relative'>
          <Search aria-hidden='true' className='pointer-events-none absolute start-2 top-1/2 size-[13px] -translate-y-1/2 text-muted-foreground' />
          <Input aria-label='Search views' placeholder='Search views' className='h-[26px] w-[220px] rounded-(--radius-nav) border-shell ps-[27px]'
            value={search} onChange={(event) => setSearch(event.target.value)} />
        </div>
        <SegmentedFilter label='Show views' value={filter} onChange={setFilter} items={[
          { value: 'all', label: 'All', count: all.length },
          { value: 'published', label: 'Published', count: all.filter(published).length },
          { value: 'drafts', label: 'Drafts', count: all.filter((view) => !published(view)).length },
        ]} />
        {owner ? <AppliedFilterChip name='Owner' value={owner} onClear={() => setOwner('')} clearLabel='Clear the owner filter' />
          : <Popover>
            <PopoverTrigger asChild><FilterChip label='Owner' aria-haspopup='dialog' /></PopoverTrigger>
            <PopoverContent align='start' className='w-56 p-1'>
              <div role='listbox' aria-label='Owner'>
                {owners.length === 0 ? <p className='px-2 py-1.5 type-caption text-muted-foreground'>No owners yet</p>
                  : owners.map((name) => <button key={name} type='button' role='option' aria-selected={owner === name}
                    className='flex h-7 w-full items-center gap-2 rounded-sm px-2 text-start type-body hover:bg-subtle focus-visible:bg-subtle focus-visible:outline-none'
                    onClick={() => setOwner(name)}>
                    <span className='min-w-0 flex-1 truncate'>{name}</span>
                    {owner === name && <Check aria-hidden className='size-3.5' />}
                  </button>)}
              </div>
            </PopoverContent>
          </Popover>}
      </div>
      {loading ? <SkeletonListRows count={5} label='Loading Semantic Views' />
        : error ? <div role='alert' className='flex items-center gap-2 rounded-lg bg-status-danger-bg px-3 py-2.5 type-body text-ink-secondary'>
            Could not load Semantic Views.<Button variant='outline' size='sm' onClick={retry}>Retry</Button>
          </div>
        : all.length === 0 ? <EmptyState icon={Layers} title='No Semantic Views yet'
            description='Pick tables and check the metrics LakeSpace suggests.'
            action={<Button variant='outline' size='sm' asChild><Link to='/semantic-views/builder'>Build one field by field</Link></Button>} />
        : shown.length === 0 ? <EmptyState icon={Search} title='No views match' description='Change the search or the filters to see more views.' />
        : <ListRows role='list' aria-label='Your views'>
          {shown.map((view) => {
            const isPublished = published(view)
            return <ListRow key={view.id} role='listitem' onClick={() => open(view)}
              tile={<IconTile icon={Layers} tone={isPublished ? toneFor(view.id) : 'slate'} />}
              name={<Link to='/semantic-views/$viewId' params={{ viewId: view.id }}
                className='rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2'
                onClick={(event) => {
                  event.stopPropagation()
                  onSelected(view)
                }}>{view.name}</Link>}
              description={view.description || undefined}
              chip={<ContextChip icon={Database} label='Tables'
                value={view.table_count !== undefined ? `${view.table_count} in ${view.database_name}` : view.database_name} />}
              stats={[
                { label: 'Metrics', value: view.metric_count ?? '—' },
                { label: 'Dimensions', value: view.dimension_count ?? '—' },
                { label: 'Queries · 7 d', value: queries(view) },
              ]}
              statWidth={80}
              end={<>
                <StatusBadge tone={isPublished ? 'success' : 'neutral'}>{isPublished ? 'Published' : 'Draft'}</StatusBadge>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button size='icon-sm' variant='ghost' aria-label={`Actions for ${view.name}`}><MoreHorizontal /></Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align='end'>
                    <DropdownMenuItem onSelect={() => open(view)}>Open</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => {
                      void navigator.clipboard?.writeText(view.name).then(() => toast.success('Name copied'))
                    }}>Copy name</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </>}
            />
          })}
        </ListRows>}
    </section>
  )
}
