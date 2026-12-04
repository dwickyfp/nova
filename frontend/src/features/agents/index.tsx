import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import {
  Check,
  Ellipsis,
  ExternalLink,
  Layers,
  Link2,
  ListFilter,
  MessageSquare,
  Pencil,
  Plus,
  Search,
  Trash2,
} from 'lucide-react'
import { toast } from 'sonner'
import { z } from 'zod'
import { useNevaSurface } from '@/features/assistant/neva-surface-hook'
import { defineNevaCapability } from '@/features/assistant/surface-registry'
import { semanticViewsApi } from '@/features/intelligence/semantic-views-api'
import {
  ContextChip,
  IconTile,
  ListRow,
  ListRows,
  SectionHeading,
  SegmentedFilter,
  SkeletonListRows,
  toneFor,
} from '@/features/intelligence/lake-kit'
import { useAuthStore } from '@/stores/auth-store'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Button } from '@/components/ui/button'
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
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { PageHeader } from '@/components/ui/page-header'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { StatusBadge } from '@/components/ui/status-badge'
import { Textarea } from '@/components/ui/textarea'
import { agentsApi, type Agent } from './api'

type Visibility = 'all' | 'shared' | 'private'
type SortKey = 'edited' | 'name'

const SORT_LABEL: Record<SortKey, string> = {
  edited: 'Recently edited',
  name: 'Name A–Z',
}

const NO_SOURCE = '__none__'

/** "2 days ago" for the row stat; the full date stays in the tooltip. */
function editedAgo(value: string, now = Date.now()): string {
  const then = new Date(value).getTime()
  if (Number.isNaN(then)) return '—'
  const days = Math.floor((now - then) / 86_400_000)
  if (days <= 0) return 'Today'
  if (days === 1) return 'Yesterday'
  if (days < 30) return `${days} days ago`
  return new Date(value).toLocaleDateString(undefined, { month: 'short', day: '2-digit' })
}

export function AgentsPage() {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const username = useAuthStore((state) => state.auth.user?.username ?? '')
  const [search, setSearch] = useState('')
  const [visibility, setVisibility] = useState<Visibility>('all')
  const [sort, setSort] = useState<SortKey>('edited')
  const [onlyMine, setOnlyMine] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<Agent | null>(null)
  const [draft, setDraft] = useState({ name: '', description: '', source: NO_SOURCE })

  const agentsQuery = useQuery({
    queryKey: ['agents', 'list'],
    queryFn: () => agentsApi.list(),
  })
  const viewsQuery = useQuery({
    queryKey: ['semantic-views'],
    queryFn: () => semanticViewsApi.list(),
  })
  const viewNames = useMemo(
    () => new Map((viewsQuery.data ?? []).map((view) => [view.id, view.name])),
    [viewsQuery.data]
  )
  const publishedViews = useMemo(
    () => (viewsQuery.data ?? []).filter((view) => view.active_version !== null),
    [viewsQuery.data]
  )

  const createAgent = useMutation({
    mutationFn: () =>
      agentsApi.create({
        name: draft.name.trim(),
        description: draft.description.trim(),
        default_tools: ['semantic_query', 'data_to_chart'],
        policy: 'auto_read_only',
        ...(draft.source !== NO_SOURCE ? { semantic_view_ids: [draft.source] } : {}),
      }),
    onSuccess: (agent) => {
      toast.success(`Agent "${agent.name}" created`)
      setCreateOpen(false)
      setDraft({ name: '', description: '', source: NO_SOURCE })
      queryClient.invalidateQueries({ queryKey: ['agents', 'list'] })
      navigate({ to: '/agents/$agentId', params: { agentId: agent.agent_id } })
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const removeAgent = useMutation({
    mutationFn: (agent: Agent) => agentsApi.remove(agent.agent_id),
    onSuccess: () => {
      toast.success('Agent deleted')
      setPendingDelete(null)
      queryClient.invalidateQueries({ queryKey: ['agents', 'list'] })
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const all = useMemo(() => agentsQuery.data?.agents ?? [], [agentsQuery.data])
  const counts = useMemo(
    () => ({
      all: all.length,
      shared: all.filter((a) => a.visibility === 'shared').length,
      private: all.filter((a) => a.visibility !== 'shared').length,
    }),
    [all]
  )

  const agents = useMemo(() => {
    const term = search.trim().toLowerCase()
    const shown = all.filter((a) => {
      if (visibility === 'shared' && a.visibility !== 'shared') return false
      if (visibility === 'private' && a.visibility === 'shared') return false
      if (onlyMine && a.owner_name !== username) return false
      if (!term) return true
      return a.name.toLowerCase().includes(term) || a.description.toLowerCase().includes(term)
    })
    return [...shown].sort((a, b) =>
      sort === 'name'
        ? a.name.localeCompare(b.name)
        : new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime()
    )
  }, [all, search, visibility, onlyMine, username, sort])

  useNevaSurface({
    id: 'agents.list',
    route: '/agents',
    title: 'Agents',
    context: () => ({
      view: {
        filters: { search },
        summary: { shown: agents.length, total: agentsQuery.data?.agents.length ?? 0 },
      },
    }),
    capabilities: [
      defineNevaCapability({
        name: 'surface.refresh', risk: 'safe', argsSchema: z.object({}),
        execute: () => agentsQuery.refetch({ throwOnError: true }),
      }),
      defineNevaCapability({
        name: 'surface.set_filter', risk: 'safe',
        argsSchema: z.object({ filter: z.enum(['search']), value: z.string().max(120) }),
        execute: ({ value }) => setSearch(value),
      }),
      defineNevaCapability({
        name: 'surface.select', risk: 'safe', mayChangeSurface: true,
        argsSchema: z.object({ id: z.string().min(1).max(160) }),
        execute: ({ id }) => {
          if (!(agentsQuery.data?.agents ?? []).some((agent) => agent.agent_id === id))
            throw new Error('Agent is not in the current list')
          return navigate({ to: '/agents/$agentId', params: { agentId: id } })
        },
      }),
    ],
    suggestedActions: [
      { label: 'Which agent fits', prompt: 'Which agent should I use for sales questions?' },
      { label: 'Create an agent', prompt: 'How do I create an agent for my team?' },
    ],
  })

  const openAgent = (agent: Agent) =>
    navigate({ to: '/agents/$agentId', params: { agentId: agent.agent_id } })

  const copyLink = async (agent: Agent) => {
    const url = `${window.location.origin}/agents/${encodeURIComponent(agent.agent_id)}`
    try {
      await navigator.clipboard.writeText(url)
      toast.success('Link copied')
    } catch {
      toast.error('Could not copy the link')
    }
  }

  return (
    <>
      <Header fixed />
      <Main scroll className='gap-4'>
        <PageHeader
          title='Agents'
          description='Assistants that answer questions with your governed data.'
          actions={
            <>
              <Button variant='outline' onClick={() => navigate({ to: '/semantic-views' })}>
                <Layers />
                Semantic Views
              </Button>
              <Button onClick={() => setCreateOpen(true)}>
                <Plus />
                New agent
              </Button>
            </>
          }
        />

        <SectionHeading
          className='mt-2'
          title='Your agents'
          description='Each agent answers as the role you use it with.'
          right={
            <>
              <div className='relative'>
                <Search
                  aria-hidden='true'
                  className='pointer-events-none absolute start-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground'
                />
                <Input
                  aria-label='Search agents'
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder='Search agents'
                  className='h-[26px] w-[200px] ps-7'
                />
              </div>
              <SegmentedFilter
                label='Show agents'
                value={visibility}
                onChange={setVisibility}
                items={[
                  { value: 'all', label: 'All', count: counts.all },
                  { value: 'shared', label: 'Shared', count: counts.shared },
                  { value: 'private', label: 'Private', count: counts.private },
                ]}
              />
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant='outline' size='sm'>
                    <ListFilter />
                    Sort: {SORT_LABEL[sort]}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align='end' className='w-[200px]'>
                  <DropdownMenuLabel>Sort by</DropdownMenuLabel>
                  {(Object.keys(SORT_LABEL) as SortKey[]).map((key) => (
                    <DropdownMenuItem key={key} onSelect={() => setSort(key)}>
                      <span className='flex-1'>{SORT_LABEL[key]}</span>
                      {sort === key ? <Check className='text-lake' /> : null}
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel>Show</DropdownMenuLabel>
                  <DropdownMenuItem onSelect={() => setOnlyMine((v) => !v)}>
                    <span className='flex-1'>Only agents I own</span>
                    {onlyMine ? <Check className='text-lake' /> : null}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          }
        />

        <div className='min-h-0 min-w-0'>
          {agentsQuery.isLoading ? (
            <SkeletonListRows count={5} />
          ) : agentsQuery.isError ? (
            <EmptyState
              variant='error'
              icon={MessageSquare}
              title='Could not load agents'
              description='Check your connection, then try again.'
              action={
                <Button variant='outline' onClick={() => agentsQuery.refetch()}>
                  Try again
                </Button>
              }
            />
          ) : agents.length === 0 ? (
            all.length === 0 ? (
              <EmptyState
                icon={MessageSquare}
                title='No agents yet'
                description='Create your first agent to answer business questions from published Semantic Views.'
                action={
                  <Button variant='outline' onClick={() => setCreateOpen(true)}>
                    <Plus />
                    New agent
                  </Button>
                }
              />
            ) : (
              <EmptyState
                icon={Search}
                title='No agents match'
                description='Change the search or the filter to see more agents.'
              />
            )
          ) : (
            <ListRows aria-label='Agents' role='list'>
              {agents.map((agent) => {
                const sources = agent.semantic_view_ids ?? []
                const sourceName = sources.length
                  ? (viewNames.get(sources[0]) ?? `${sources.length} view${sources.length === 1 ? '' : 's'}`)
                  : 'Not set'
                return (
                  <ListRow
                    key={agent.agent_id}
                    role='listitem'
                    onClick={() => openAgent(agent)}
                    tile={<IconTile icon={MessageSquare} tone={toneFor(agent.agent_id)} />}
                    name={
                      <Link
                        to='/agents/$agentId'
                        params={{ agentId: agent.agent_id }}
                        className='rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2'
                        title={agent.name}
                        onClick={(event) => event.stopPropagation()}
                      >
                        {agent.name}
                      </Link>
                    }
                    description={agent.description || undefined}
                    chip={
                      <ContextChip
                        icon={Layers}
                        label='Source'
                        value={sources.length > 1 ? `${sourceName} +${sources.length - 1}` : sourceName}
                      />
                    }
                    stats={[
                      { label: 'Owner', value: agent.owner_name },
                      { label: 'Views', value: sources.length || '—' },
                      {
                        label: 'Edited',
                        value: (
                          <span title={new Date(agent.updated_at).toLocaleString()}>
                            {editedAgo(agent.updated_at)}
                          </span>
                        ),
                      },
                    ]}
                    statWidth={88}
                    end={
                      <>
                        <StatusBadge tone={agent.visibility === 'shared' ? 'success' : 'neutral'}>
                          {agent.visibility === 'shared' ? 'Shared' : 'Private'}
                        </StatusBadge>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant='ghost'
                              size='icon-sm'
                              aria-label={`Actions for ${agent.name}`}
                            >
                              <Ellipsis />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align='end' className='w-[212px]'>
                            <DropdownMenuItem onSelect={() => openAgent(agent)}>
                              <Pencil />
                              Open
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onSelect={() =>
                                window.open(
                                  `/studio?agent=${encodeURIComponent(agent.agent_id)}`,
                                  '_blank',
                                  'noopener'
                                )
                              }
                            >
                              <ExternalLink />
                              Open in Studio
                            </DropdownMenuItem>
                            <DropdownMenuItem onSelect={() => void copyLink(agent)}>
                              <Link2 />
                              Copy link
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              variant='destructive'
                              onSelect={() => setPendingDelete(agent)}
                            >
                              <Trash2 />
                              Delete agent
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </>
                    }
                  />
                )
              })}
            </ListRows>
          )}
        </div>
      </Main>

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => !open && setPendingDelete(null)}
        title={`Delete ${pendingDelete?.name ?? 'agent'}?`}
        desc='The agent and its active memories are removed for everyone it is shared with. This cannot be undone.'
        confirmText='Delete agent'
        destructive
        isLoading={removeAgent.isPending}
        handleConfirm={() => pendingDelete && removeAgent.mutate(pendingDelete)}
      />

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent placement='top' className='top-24 sm:max-w-[520px]'>
          <DialogHeader className='flex-row items-center gap-2.5'>
            <IconTile icon={MessageSquare} tone='lake' />
            <div className='flex flex-col gap-0.5'>
              <DialogTitle>New agent</DialogTitle>
              <DialogDescription>It answers with the data the person asking can see.</DialogDescription>
            </div>
          </DialogHeader>
          {/* A form, so Enter in the name field creates the agent. */}
          <form
            id='create-agent'
            className='flex flex-col gap-3.5'
            onSubmit={(event) => {
              event.preventDefault()
              if (draft.name.trim() && !createAgent.isPending) createAgent.mutate()
            }}
          >
            <div className='flex flex-col gap-1.5'>
              <Label htmlFor='agent-name'>Name</Label>
              <Input
                id='agent-name'
                value={draft.name}
                onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                placeholder='Revenue Analyst'
              />
            </div>
            <div className='flex flex-col gap-1.5'>
              <Label htmlFor='agent-desc'>What should it answer?</Label>
              <Textarea
                id='agent-desc'
                value={draft.description}
                onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
                placeholder='Answers sales and revenue questions'
              />
            </div>
            <div className='flex flex-col gap-1.5'>
              <Label htmlFor='agent-source'>Main source</Label>
              <Select
                value={draft.source}
                onValueChange={(source) => setDraft((d) => ({ ...d, source }))}
              >
                <SelectTrigger id='agent-source' className='w-full'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_SOURCE}>Choose later</SelectItem>
                  {publishedViews.map((view) => (
                    <SelectItem key={view.id} value={view.id}>
                      {view.name} · semantic view
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className='type-caption text-muted-foreground'>
                Agents use semantic views first and write SQL only when a metric is missing.
              </p>
            </div>
          </form>
          <DialogFooter>
            <Button type='button' variant='ghost' onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button
              type='submit'
              form='create-agent'
              disabled={!draft.name.trim() || createAgent.isPending}
            >
              Create agent
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

export type { Agent }
