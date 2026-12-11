import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import {
  Check,
  CircleCheck,
  CirclePause,
  CirclePlay,
  Copy,
  Ellipsis,
  ExternalLink,
  Layers,
  LayoutGrid,
  Link as LinkIcon,
  ListFilter,
  MessageSquare,
  Pencil,
  Play,
  Plus,
  Search,
  Timer,
  Trash2,
  UserCog,
} from 'lucide-react'
import { toast } from 'sonner'
import { z } from 'zod'
import { useAstroSurface } from '@/features/assistant/astro-surface-hook'
import { defineAstroCapability } from '@/features/assistant/surface-registry'
import { semanticViewsApi } from '@/features/intelligence/semantic-views-api'
import {
  ContextChip,
  IconTile,
  ListRow,
  ListRows,
  SectionHeading,
  SegmentedFilter,
  SkeletonListRows,
  storedTone,
} from '@/features/intelligence/lake-kit'
import { useAuthStore } from '@/stores/auth-store'
import { cn } from '@/lib/utils'
import { FigureCard, type FigureTrend } from '@/components/ui/figure-card'
import { Switch } from '@/components/ui/switch'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Button } from '@/components/ui/button'
import { LoadErrorCard } from '@/components/ui/load-error-card'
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
import { agentsApi, type Agent, type AgentUsage } from './api'
import { AgentTemplatesDialog, type AgentTemplate } from './agent-templates'

type Lifecycle = 'active' | 'paused' | 'draft'
type Show = 'all' | Lifecycle
type SortKey = 'used' | 'helpful' | 'fastest' | 'edited' | 'name'

const SORT_LABEL: Record<SortKey, string> = {
  used: 'Most used',
  helpful: 'Most helpful',
  fastest: 'Fastest answers',
  edited: 'Recently edited',
  name: 'Name A–Z',
}

const LIFECYCLE_BADGE: Record<Lifecycle, { tone: 'success' | 'warning' | 'neutral'; label: string }> = {
  active: { tone: 'success', label: 'Active' },
  paused: { tone: 'warning', label: 'Paused' },
  draft: { tone: 'neutral', label: 'Draft' },
}

const lifecycleOf = (agent: Agent): Lifecycle => agent.lifecycle ?? (agent.paused ? 'paused' : 'active')

const helpfulShare = (usage?: AgentUsage | null) =>
  usage && usage.rated > 0 ? usage.helpful / usage.rated : null

const formatSeconds = (seconds: number) => `${seconds.toFixed(1)} s`

/** "+1", "+14%", "+2.3%" or "+0.8 s"; the tone says whether the change is good news. */
function trend(change: number | null, label: string, goodWhenUp = true): FigureTrend | undefined {
  if (change === null || !Number.isFinite(change)) return undefined
  if (Math.abs(change) < 1e-9)
    return { label, direction: 'flat', tone: 'neutral', good: true, words: 'no change' }
  const up = change > 0
  const good = goodWhenUp ? up : !up
  return { label, direction: up ? 'up' : 'down', tone: good ? 'success' : 'danger', good, words: label }
}

const signed = (value: number, digits = 0, unit = '') =>
  `${value >= 0 ? '+' : '−'}${Math.abs(value).toFixed(digits)}${unit}`

/** Frame 10: active agents, questions, helpful answers and answer time. */
function AgentFigures({ agents, total }: { agents: Agent[]; total?: AgentUsage | null }) {
  const active = agents.filter((agent) => lifecycleOf(agent) === 'active')
  const paused = agents.filter((agent) => lifecycleOf(agent) === 'paused').length
  const drafts = agents.filter((agent) => lifecycleOf(agent) === 'draft').length
  const monthAgo = Date.now() - 30 * 86_400_000
  const newlyActive = active.filter((agent) => new Date(agent.created_at).getTime() >= monthAgo).length
  const helpful = helpfulShare(total)
  const helpfulBefore =
    total && total.rated_prior > 0 ? total.helpful_prior / total.rated_prior : null
  const questionsChange =
    total && total.questions_prior > 0
      ? (total.questions - total.questions_prior) / total.questions_prior
      : null
  const timeChange =
    total?.p50_seconds != null && total.p50_seconds_prior != null
      ? total.p50_seconds - total.p50_seconds_prior
      : null
  const cards = [
    {
      title: 'Active agents',
      icon: MessageSquare,
      tone: 'lake' as const,
      value: String(active.length),
      // No chip on an empty list: "+0" beside a zero says nothing.
      trend: agents.length ? trend(newlyActive, signed(newlyActive)) : undefined,
      footer: [paused && `${paused} paused`, drafts && `${drafts} draft${drafts === 1 ? '' : 's'}`]
        .filter(Boolean)
        .join(' · ') || 'None paused',
    },
    {
      title: 'Questions',
      icon: MessageSquare,
      tone: 'green' as const,
      value: total ? total.questions.toLocaleString('en-US') : undefined,
      trend: questionsChange === null ? undefined : trend(questionsChange, signed(questionsChange * 100, 0, '%')),
      footer: 'Last 30 days',
    },
    {
      title: 'Helpful answers',
      icon: CircleCheck,
      tone: 'teal' as const,
      value: helpful === null ? undefined : `${Math.round(helpful * 100)}%`,
      trend:
        helpful === null || helpfulBefore === null
          ? undefined
          : trend(helpful - helpfulBefore, signed((helpful - helpfulBefore) * 100, 1, '%')),
      footer: 'Rated by users',
    },
    {
      title: 'Avg answer time',
      icon: Timer,
      tone: 'amber' as const,
      value: total?.p50_seconds == null ? undefined : formatSeconds(total.p50_seconds),
      trend: timeChange === null ? undefined : trend(timeChange, signed(timeChange, 1, ' s'), false),
      footer: 'p50 last 7 days',
    },
  ]
  return (
    <section aria-label='Agent figures' className='grid grid-cols-2 gap-3 xl:grid-cols-4'>
      {cards.map((card) => (
        <FigureCard
          key={card.title}
          title={card.title}
          icon={card.icon}
          tone={card.tone}
          value={card.value}
          trend={card.trend}
          footer={card.footer}
          loading={false}
          failed={false}
          menu={
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant='ghost' size='icon-sm' aria-label={`Actions for ${card.title}`}>
                  <Ellipsis />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align='end'>
                <DropdownMenuItem
                  disabled={card.value === undefined}
                  onSelect={() =>
                    void navigator.clipboard
                      .writeText(`${card.title}: ${card.value} (${card.footer})`)
                      .then(() => toast.success('Figure copied'))
                      .catch(() => toast.error('Could not copy the figure'))
                  }
                >
                  <Copy />
                  Copy figure
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          }
        />
      ))}
    </section>
  )
}

const NO_SOURCE = '__none__'

/** Frame 10a: who the agent answers as. Agents answer as the person asking. */
function AnswersAsChoice({
  selected,
  disabled,
  title,
  description,
}: {
  selected: boolean
  disabled?: boolean
  title: string
  description: string
}) {
  return (
    <div
      role='radio'
      aria-checked={selected}
      aria-disabled={disabled || undefined}
      title={disabled ? description : undefined}
      className={cn(
        'flex gap-2.5 rounded-[10px] border px-3 py-2.5',
        selected ? 'border-lake bg-selected' : 'border-border',
        disabled && 'text-muted-foreground'
      )}
    >
      <span
        aria-hidden='true'
        className={cn(
          'mt-px flex size-4 shrink-0 items-center justify-center rounded-full border',
          selected ? 'border-lake bg-lake' : 'border-input bg-surface'
        )}
      >
        {selected ? <span className='size-1.5 rounded-full bg-surface' /> : null}
      </span>
      <span className='flex min-w-0 flex-col gap-0.5'>
        <span className={cn('type-body-medium', disabled ? 'text-ink-secondary' : 'text-foreground')}>{title}</span>
        <span className='type-caption text-muted-foreground'>{description}</span>
      </span>
    </div>
  )
}

export function AgentsPage() {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const username = useAuthStore((state) => state.auth.user?.username ?? '')
  const [search, setSearch] = useState('')
  const [show, setShow] = useState<Show>('all')
  const [sort, setSort] = useState<SortKey>('used')
  const [onlyMine, setOnlyMine] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [templatesOpen, setTemplatesOpen] = useState(false)
  const [template, setTemplate] = useState<AgentTemplate | null>(null)
  const [pendingDelete, setPendingDelete] = useState<Agent | null>(null)
  const [transferring, setTransferring] = useState<Agent | null>(null)
  const [recipient, setRecipient] = useState('')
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
        ...(template
          ? {
              instructions_response: template.instructions,
              sample_questions: template.questions,
            }
          : {}),
        ...(draft.source !== NO_SOURCE ? { semantic_view_ids: [draft.source] } : {}),
      }),
    onSuccess: (agent) => {
      toast.success(`Agent "${agent.name}" created`)
      setCreateOpen(false)
      setDraft({ name: '', description: '', source: NO_SOURCE })
      setTemplate(null)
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

  const setPaused = useMutation({
    mutationFn: ({ agent, paused }: { agent: Agent; paused: boolean }) =>
      agentsApi.update(agent.agent_id, { paused }),
    onSuccess: (agent) => {
      toast.success(agent.paused ? `${agent.name} paused` : `${agent.name} resumed`)
      queryClient.invalidateQueries({ queryKey: ['agents', 'list'] })
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const duplicate = useMutation({
    mutationFn: (agent: Agent) =>
      agentsApi.create({
        name: `${agent.name} copy`.slice(0, 128),
        description: agent.description,
        instructions_response: agent.instructions_response,
        instructions_orchestration: agent.instructions_orchestration,
        sample_questions: agent.sample_questions,
        default_tools: agent.default_tools,
        default_skills: agent.default_skills,
        model_provider_id: agent.model_provider_id,
        model_name: agent.model_name,
        policy: 'auto_read_only',
        semantic_view_ids: agent.semantic_view_ids ?? [],
      }),
    onSuccess: (agent) => {
      toast.success(`Created "${agent.name}"`)
      queryClient.invalidateQueries({ queryKey: ['agents', 'list'] })
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const transfer = useMutation({
    mutationFn: ({ agent, to }: { agent: Agent; to: string }) => agentsApi.transfer(agent.agent_id, to),
    onSuccess: (result, { agent }) => {
      toast.success(`${agent.name} now belongs to ${result.owner_name}`)
      setTransferring(null)
      setRecipient('')
      queryClient.invalidateQueries({ queryKey: ['agents', 'list'] })
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const all = useMemo(() => agentsQuery.data?.agents ?? [], [agentsQuery.data])
  const counts = useMemo(
    () => ({
      all: all.length,
      active: all.filter((a) => lifecycleOf(a) === 'active').length,
      paused: all.filter((a) => lifecycleOf(a) === 'paused').length,
      draft: all.filter((a) => lifecycleOf(a) === 'draft').length,
    }),
    [all]
  )

  const agents = useMemo(() => {
    const term = search.trim().toLowerCase()
    const shown = all.filter((a) => {
      if (show !== 'all' && lifecycleOf(a) !== show) return false
      if (onlyMine && a.owner_name !== username) return false
      if (!term) return true
      return a.name.toLowerCase().includes(term) || a.description.toLowerCase().includes(term)
    })
    const edited = (a: Agent) => new Date(a.updated_at).getTime()
    // Agents without figures sort last, then by name.
    // Most used: the questions you asked it, then everyone's.
    const figure = (a: Agent): number | null =>
      sort === 'used'
        ? (a.question_count ?? 0) * 1e9 + (a.usage?.questions ?? 0) || null
        : sort === 'helpful'
          ? helpfulShare(a.usage)
          : sort === 'fastest' && a.usage?.p50_seconds != null
            ? -a.usage.p50_seconds
            : null
    return [...shown].sort((a, b) => {
      if (sort === 'name') return a.name.localeCompare(b.name)
      if (sort === 'edited') return edited(b) - edited(a)
      const [x, y] = [figure(a), figure(b)]
      if (x !== y) return y === null ? -1 : x === null ? 1 : y - x
      return a.name.localeCompare(b.name)
    })
  }, [all, search, show, onlyMine, username, sort])

  useAstroSurface({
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
      defineAstroCapability({
        name: 'surface.refresh', risk: 'safe', argsSchema: z.object({}),
        execute: () => agentsQuery.refetch({ throwOnError: true }),
      }),
      defineAstroCapability({
        name: 'surface.set_filter', risk: 'safe',
        argsSchema: z.object({ filter: z.enum(['search']), value: z.string().max(120) }),
        execute: ({ value }) => setSearch(value),
      }),
      defineAstroCapability({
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
              <Button variant='outline' onClick={() => setTemplatesOpen(true)}>
                <LayoutGrid />
                Templates
              </Button>
              <Button onClick={() => setCreateOpen(true)}>
                <Plus />
                New agent
              </Button>
            </>
          }
        />

        <AgentFigures agents={all} total={agentsQuery.data?.usage_total} />

        <SectionHeading
          title='Your agents'
          description='Each agent answers as the role you use it with.'
          right={
            <>
              <SegmentedFilter
                label='Show agents'
                value={show}
                onChange={setShow}
                items={[
                  { value: 'all', label: 'All', count: counts.all },
                  { value: 'active', label: 'Active', count: counts.active },
                  { value: 'paused', label: 'Paused', count: counts.paused },
                  { value: 'draft', label: 'Drafts', count: counts.draft },
                ]}
              />
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant='outline' size='sm'>
                    <ListFilter />
                    Sort: {SORT_LABEL[sort]}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align='end' sideOffset={6} className='w-[200px]'>
                  <DropdownMenuLabel>Sort by</DropdownMenuLabel>
                  {(Object.keys(SORT_LABEL) as SortKey[]).map((key) => (
                    <DropdownMenuItem inset key={key} onSelect={() => setSort(key)}>
                      <span className='flex-1'>{SORT_LABEL[key]}</span>
                      {sort === key ? <Check className='text-lake' /> : null}
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel>Show</DropdownMenuLabel>
                  <DropdownMenuItem inset onSelect={() => setOnlyMine((v) => !v)}>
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
            // Frame 83 "Error": the lake-kit card, with Try again and Production Health.
            <LoadErrorCard
              title='Agents could not load'
              onRetry={() => void agentsQuery.refetch()}
              retrying={agentsQuery.isFetching}
            >
              The service did not answer. Your agents are safe. Try again, or check Production Health.
            </LoadErrorCard>
          ) : agents.length === 0 ? (
            all.length === 0 ? (
              <EmptyState
                icon={MessageSquare}
                title='No agents yet'
                description='Start from a template or write your own.'
                action={
                  <Button variant='outline' onClick={() => setTemplatesOpen(true)}>
                    Browse templates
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
                const lifecycle = lifecycleOf(agent)
                const helpful = helpfulShare(agent.usage)
                const owned = agent.owner_name === username
                const sourceName = sources.length
                  ? (viewNames.get(sources[0]) ?? `${sources.length} view${sources.length === 1 ? '' : 's'}`)
                  : 'Not set'
                return (
                  <ListRow
                    key={agent.agent_id}
                    role='listitem'
                    onClick={() => openAgent(agent)}
                    tile={
                      <IconTile
                        icon={MessageSquare}
                        tone={lifecycle === 'draft' ? 'slate' : storedTone(agent.color, agent.agent_id)}
                      />
                    }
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
                      {
                        label: 'Questions',
                        value: agent.usage?.questions ? agent.usage.questions.toLocaleString('en-US') : '—',
                      },
                      {
                        label: 'Helpful',
                        value: helpful === null ? '—' : `${Math.round(helpful * 100)}%`,
                      },
                      {
                        label: 'Avg time',
                        value: agent.usage?.p50_seconds == null ? '—' : formatSeconds(agent.usage.p50_seconds),
                      },
                    ]}
                    end={
                      <>
                        <StatusBadge tone={LIFECYCLE_BADGE[lifecycle].tone}>
                          {LIFECYCLE_BADGE[lifecycle].label}
                        </StatusBadge>
                        <Switch
                          aria-label={lifecycle === 'paused' ? `Resume ${agent.name}` : `Pause ${agent.name}`}
                          checked={lifecycle === 'active'}
                          disabled={!owned || lifecycle === 'draft' || setPaused.isPending}
                          title={
                            !owned
                              ? 'Only the owner can pause this agent'
                              : lifecycle === 'draft'
                                ? 'Choose a data source before the agent can answer'
                                : undefined
                          }
                          onCheckedChange={(on) => setPaused.mutate({ agent, paused: !on })}
                        />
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
                          <DropdownMenuContent align='end' sideOffset={6} className='w-[212px]'>
                            <DropdownMenuItem onSelect={() => openAgent(agent)}>
                              <Pencil />
                              Open
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              disabled={lifecycle !== 'active'}
                              onSelect={() =>
                                navigate({
                                  to: '/agents/$agentId',
                                  params: { agentId: agent.agent_id },
                                  search: { test: true },
                                })
                              }
                            >
                              <Play />
                              Test agent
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
                            <DropdownMenuItem onSelect={() => duplicate.mutate(agent)}>
                              <Copy />
                              Duplicate
                            </DropdownMenuItem>
                            <DropdownMenuItem onSelect={() => void copyLink(agent)}>
                              <LinkIcon />
                              Copy link
                            </DropdownMenuItem>
                            {owned ? (
                              <>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  disabled={lifecycle === 'draft'}
                                  onSelect={() =>
                                    setPaused.mutate({ agent, paused: lifecycle !== 'paused' })
                                  }
                                >
                                  {lifecycle === 'paused' ? <CirclePlay /> : <CirclePause />}
                                  {lifecycle === 'paused' ? 'Resume' : 'Pause'}
                                </DropdownMenuItem>
                                <DropdownMenuItem onSelect={() => setTransferring(agent)}>
                                  <UserCog />
                                  Transfer ownership
                                </DropdownMenuItem>
                              </>
                            ) : null}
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

      <Dialog
        open={transferring !== null}
        onOpenChange={(open) => {
          if (!open) {
            setTransferring(null)
            setRecipient('')
          }
        }}
      >
        <DialogContent className='sm:max-w-[440px]'>
          <DialogHeader>
            <DialogTitle>Transfer {transferring?.name ?? 'agent'}</DialogTitle>
            <DialogDescription>
              The new owner's roles must already reach every source and tool this agent uses.
            </DialogDescription>
          </DialogHeader>
          <form
            id='transfer-agent'
            className='flex flex-col gap-1.5'
            onSubmit={(event) => {
              event.preventDefault()
              if (transferring && recipient.trim() && !transfer.isPending)
                transfer.mutate({ agent: transferring, to: recipient.trim() })
            }}
          >
            <Label htmlFor='transfer-recipient'>New owner</Label>
            <Input
              id='transfer-recipient'
              value={recipient}
              onChange={(e) => setRecipient(e.target.value)}
              placeholder='User name'
              autoComplete='off'
            />
            <p className='type-caption text-muted-foreground'>
              They are told in their notifications. You keep your own conversations with it.
            </p>
          </form>
          <DialogFooter>
            <Button type='button' variant='ghost' onClick={() => setTransferring(null)}>
              Cancel
            </Button>
            <Button
              type='submit'
              form='transfer-agent'
              disabled={!recipient.trim() || transfer.isPending}
            >
              Transfer
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AgentTemplatesDialog
        open={templatesOpen}
        onOpenChange={setTemplatesOpen}
        onUse={(chosen) => {
          setTemplate(chosen)
          setDraft((d) => ({ ...d, name: chosen.name, description: chosen.description }))
          setTemplatesOpen(false)
          setCreateOpen(true)
        }}
      />

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className='sm:top-24 sm:max-w-[520px]'>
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
            className='flex flex-col gap-3.5 pt-1'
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
                className='h-16 min-h-16'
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
            <div role='radiogroup' aria-label='Answers as' className='flex flex-col gap-1.5'>
              <span className='type-caption text-ink-secondary'>Answers as</span>
              <AnswersAsChoice
                selected
                title='The person asking'
                description='Uses their active role. Two people can get different answers.'
              />
              <AnswersAsChoice
                selected={false}
                disabled
                title='A service role'
                description='Not available yet. Every answer runs as the person asking.'
              />
            </div>
          </form>
          <DialogFooter>
            <Button
              type='button'
              variant='ghost'
              className='sm:me-auto'
              onClick={() => {
                setCreateOpen(false)
                setTemplatesOpen(true)
              }}
            >
              <LayoutGrid />
              Start from a template
            </Button>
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
