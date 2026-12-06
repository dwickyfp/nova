import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  ArrowDownRight, ArrowUpRight, Layers, Maximize, Minus, Plus, Search, Sparkle, Table, type LucideIcon,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { StatusBadge } from '@/components/ui/status-badge'
import { AppliedFilterChip, InitialsAvatar, Segmented } from '@/features/native-dataviz/lake-kit'
import { cn } from '@/lib/utils'
import { ontologyApi, type GraphConcept, type GraphRelation, type Headline, type OntologyGraph, type Trust } from './api'
import { askAstro, conceptIcon, ICONS, REGION, STROKE, TILE, toneOf, useHeadlines, type Tone } from './canvas-kit'
import { formatChange, formatFigure, type Direction } from './figures'
import { cardinalityText, layoutGraph, type EdgePath, type Rect } from './graph-layout'
import { KIND_LABELS, useOntologyKey } from './model'

export function TrustBadge({ concept }: { concept: Pick<GraphConcept, 'trust' | 'draft_release'> }) {
  if (concept.trust === 'draft') return <StatusBadge tone='neutral'>Draft · v{concept.draft_release}</StatusBadge>
  if (concept.trust === 'drift') return <StatusBadge tone='warning'>Drift</StatusBadge>
  return <StatusBadge tone='success'>Certified</StatusBadge>
}

const TREND: Record<Direction, [LucideIcon, string]> = {
  up: [ArrowUpRight, 'bg-status-success-bg text-status-success'],
  down: [ArrowDownRight, 'bg-status-danger-bg text-status-danger'],
  flat: [Minus, 'bg-status-neutral-bg text-status-neutral'],
}

/** SPEC Trend: 18 high, padding 0 6 0 4, gap 2, radius 6, Caption/Medium. */
export function Trend({ direction, text }: { direction: Direction; text: string }) {
  const [Icon, tone] = TREND[direction]
  return <span className={cn('inline-flex h-[18px] w-fit shrink-0 items-center gap-0.5 rounded-sm ps-1 pe-1.5 type-caption-medium tabular-nums', tone)}>
    <Icon aria-hidden className='size-3' />{text}
  </span>
}

function Sparkline({ data, width, tone }: { data: number[]; width: number; tone: Tone }) {
  if (data.length < 2) return <span className='h-6' style={{ width }} />
  const low = Math.min(...data)
  const high = Math.max(...data)
  const step = width / (data.length - 1)
  const d = data.map((value, index) => `${index ? 'L' : 'M'}${(index * step).toFixed(1)} ${(21 - ((value - low) / (high - low || 1)) * 18).toFixed(1)}`).join('')
  return <svg aria-hidden width={width} height={24} className='shrink-0 overflow-visible'>
    <path d={d} fill='none' stroke={STROKE[tone]} strokeWidth={1.5} strokeLinecap='round' strokeLinejoin='round' />
  </svg>
}

function ConceptCard({ concept, domainName, tone, rect, figure, state, onOpen }: {
  concept: GraphConcept
  domainName: string
  tone: Tone
  rect: Rect
  figure: Headline | undefined
  state: 'focus' | 'lit' | 'faded' | 'plain'
  onOpen: () => void
}) {
  const Icon = conceptIcon(concept)
  const inner = rect.w - 28
  const change = figure ? formatChange(figure) : null
  return <>
    {state === 'focus' ? <span aria-hidden className='absolute rounded-[17px] bg-lake-subtle'
      style={{ left: rect.x - 5, top: rect.y - 5, width: rect.w + 10, height: rect.h + 10 }} /> : null}
    <button type='button' onClick={onOpen} aria-label={`${concept.label}, ${KIND_LABELS[concept.kind]} in ${domainName}`}
      aria-pressed={state === 'focus'}
      className={cn('absolute flex flex-col gap-2 rounded-xl bg-surface px-3.5 py-3 text-start shadow-[0_1px_2px_rgb(24_24_27/0.06)] outline-none transition-opacity focus-visible:ring-2 focus-visible:ring-ring',
        state === 'focus' ? 'border-2 border-lake' : state === 'lit' ? 'border-[1.5px] border-lake' : 'border border-border',
        state === 'faded' && 'opacity-40')}
      style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }}>
      <span className='flex h-8 w-full items-center gap-2.5'>
        <span aria-hidden className={cn('flex size-8 shrink-0 items-center justify-center rounded-md [&>svg]:size-4', TILE[tone])}><Icon /></span>
        <span className='flex min-w-0 flex-1 flex-col justify-center'>
          <span className='truncate type-title-section text-foreground'>{concept.label}</span>
          <span className='type-caption whitespace-nowrap text-muted-foreground'>{KIND_LABELS[concept.kind]} · {domainName}</span>
        </span>
      </span>
      <span className='line-clamp-2 h-7 w-full type-caption text-ink-secondary'>{concept.summary ?? concept.definition}</span>
      <span className='flex h-[46px] w-full flex-col gap-0.5'>
        <span className='truncate type-caption text-muted-foreground'>{figure?.label ?? concept.headline_label ?? 'Last 30 days'}</span>
        <span className='flex h-7 items-center gap-2'>
          {figure && figure.value !== null ? <>
            <span className='type-figure-large text-foreground tabular-nums'>{formatFigure(figure.value, figure.unit)}</span>
            {change ? <Trend direction={change.direction} text={change.text} /> : null}
            <span className='flex-1' />
            <Sparkline data={figure.series} width={Math.max(36, Math.min(96, inner - 150))} tone={tone} />
          </> : <span className='truncate type-caption text-muted-foreground' title={figure?.reason}>
            {figure ? (figure.reason ?? 'No figure') : 'Loading the figure'}
          </span>}
        </span>
      </span>
      <span className='flex h-5 w-full items-center gap-1'>
        <TrustBadge concept={concept} />
        <span className='flex-1' />
        <Layers aria-label='Semantic views' className='size-3 text-muted-foreground' />
        <span className='type-caption text-ink-secondary tabular-nums'>{concept.views.length}</span>
        <span className='w-1' />
        <Table aria-label='Tables' className='size-3 text-muted-foreground' />
        <span className='type-caption text-ink-secondary tabular-nums'>{concept.tables.length}</span>
        <span className='w-1' />
        {concept.owner ? <InitialsAvatar name={concept.owner} /> : null}
      </span>
    </button>
  </>
}

function RelationPill({ edge, state, onEnter, onLeave, onOpen }: {
  edge: EdgePath
  state: 'lit' | 'dim' | 'faded' | 'plain'
  onEnter: () => void
  onLeave: () => void
  onOpen: () => void
}) {
  const verb = edge.relation.verb ?? edge.relation.type.toLowerCase().replace(/_/g, ' ')
  const lit = state === 'lit'
  return <button type='button' onMouseEnter={onEnter} onMouseLeave={onLeave} onFocus={onEnter} onBlur={onLeave} onClick={onOpen}
    aria-label={`Relation ${verb}`}
    className={cn('absolute inline-flex h-5 -translate-x-1/2 -translate-y-1/2 items-center gap-1.5 rounded-[10px] border px-2 whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring',
      lit ? 'border-lake bg-lake-subtle' : 'border-border bg-surface', state === 'faded' && 'opacity-50')}
    style={{ left: edge.label.x, top: edge.label.y }}>
    <span className={cn('type-caption', lit ? 'text-lake-strong' : 'text-ink-secondary')}>{verb}</span>
    {edge.relation.cardinality ? <span className={cn('font-mono text-[11px] leading-[14px]', lit ? 'text-lake-strong' : 'text-muted-foreground')}>
      {cardinalityText(edge.relation.cardinality)}</span> : null}
  </button>
}

/** Frame 16f: what a relation means, how it joins and whether the join holds, as your role. */
function RelationCard({ edge, names, at, onOpen, onEnter, onLeave }: {
  edge: EdgePath
  names: Map<string, string>
  at: { x: number; y: number }
  onOpen: () => void
  onEnter: () => void
  onLeave: () => void
}) {
  const relation = edge.relation
  const verb = relation.verb ?? relation.type.toLowerCase().replace(/_/g, ' ')
  const check = useQuery({
    queryKey: useOntologyKey('join-check', relation.id),
    queryFn: () => ontologyApi.joinCheck(relation.id),
    enabled: Boolean(relation.join || relation.cardinality),
    retry: false,
    staleTime: 60_000,
  })
  const rate = check.data?.match_rate
  const source = names.get(relation.source_id) ?? ''
  const target = names.get(relation.target_id) ?? ''
  const rows: [string, React.ReactNode, boolean?][] = [
    ['Joined through', relation.join?.table ?? 'Their keys', Boolean(relation.join)],
    ['Keys', relation.join?.keys.join(' · ') ?? '—', Boolean(relation.join)],
    ['Join check', rate === undefined || rate === null
      ? <span className='type-body text-muted-foreground'>{check.isPending && relation.cardinality ? 'Checking' : (check.data?.reason ?? 'Not checked')}</span>
      : <StatusBadge tone={rate >= 0.99 ? 'success' : rate >= 0.9 ? 'warning' : 'danger'}>{(rate * 100).toFixed(1)}% of rows match</StatusBadge>],
    ['Approved by', relation.draft ? 'Not released yet' : relation.approved_by.join(' and ')],
  ]
  return <div role='dialog' aria-label={`${source} ${verb} ${target}`} onMouseEnter={onEnter} onMouseLeave={onLeave}
    className='absolute z-20 flex w-[300px] flex-col rounded-xl border border-border bg-surface shadow-[0_8px_24px_rgb(24_24_27/0.12),0_2px_6px_rgb(24_24_27/0.06)]'
    style={{ left: at.x, top: at.y }}>
    <div className='flex flex-col gap-2.5 px-3.5 py-3'>
      <div className='flex h-5 items-center gap-1.5'>
        <span className='type-body-medium text-foreground'>{source}</span>
        <span className='type-body text-muted-foreground'>{verb}</span>
        <span className='type-body-medium text-foreground'>{target}</span>
        <span className='flex-1' />
        <span className='font-mono text-[11px] text-muted-foreground'>{relation.type}</span>
      </div>
      {relation.justification ? <p className='type-caption text-ink-secondary'>{relation.justification}</p> : null}
      <dl className='flex flex-col'>
        {rows.map(([label, value, mono]) => <div key={label} className='flex h-6 items-center gap-3'>
          <dt className='w-[92px] shrink-0 type-body text-muted-foreground'>{label}</dt>
          <dd className={cn('min-w-0 truncate', mono ? 'font-mono text-[11px] text-foreground' : 'type-body text-foreground')}>{value}</dd>
        </div>)}
      </dl>
    </div>
    <div className='flex h-11 items-center gap-1.5 border-t border-divider px-3.5'>
      <Button variant='outline' size='sm' onClick={onOpen}>Open relation</Button>
      <Button variant='ghost' size='sm' onClick={() => askAstro(`Explain how ${source} ${verb} ${target} in the Business Ontology.`)}><Sparkle />Ask Astro</Button>
    </div>
  </div>
}

function ChoiceChip({ name, value, options, onChange }: {
  name: string; value: string; options: string[]; onChange: (value: string | null) => void
}) {
  const [open, setOpen] = useState(false)
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverAnchor asChild><span className='inline-flex'>
      <AppliedFilterChip name={name} value={value} onClick={() => setOpen(true)} onClear={() => onChange(null)}
        clearLabel={`Clear the ${name.toLowerCase()} filter`} />
    </span></PopoverAnchor>
    <PopoverContent align='start' className='w-[200px] p-1'>
      <ul role='listbox' aria-label={name}>
        {options.map((option) => <li key={option} role='option' aria-selected={option === value}>
          <button type='button' onClick={() => { onChange(option); setOpen(false) }}
            className={cn('flex h-7 w-full items-center rounded-md px-2 text-start type-body hover:bg-subtle', option === value && 'bg-selected')}>
            {option}
          </button>
        </li>)}
      </ul>
    </PopoverContent>
  </Popover>
}

const TRUST_WORD: Record<Trust, string> = { certified: 'Certified', draft: 'Draft', drift: 'Drift' }

export type CanvasView = 'graph' | 'list'

/**
 * Frame 16: domains as regions, concepts as cards with their live figure and
 * trust, relations as lines with a readable verb. Selecting a card focuses it
 * (16e); hovering a verb shows how the relation joins (16f).
 */
export function GraphCanvas({ graph, focusId, onFocus, onOpenRelation, view, onViewChange }: {
  graph: OntologyGraph
  focusId: string | null
  onFocus: (conceptId: string | null) => void
  onOpenRelation: (relation: GraphRelation) => void
  view: CanvasView
  onViewChange: (view: CanvasView) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(1204)
  const [search, setSearch] = useState('')
  const [domainFilter, setDomainFilter] = useState<string | null>(null)
  const [trustFilter, setTrustFilter] = useState<Trust | null>(null)
  const [draftOnly, setDraftOnly] = useState(false)
  const [hover, setHover] = useState<string | null>(null)
  const [zoom, setZoom] = useState(1)
  const leave = useRef<number | undefined>(undefined)

  useLayoutEffect(() => {
    const element = host.current
    if (!element) return
    // The design's canvas runs under the page's 1 px side borders: 2 px wider than what shows.
    const measure = () => setWidth(element.clientWidth + 2)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  useEffect(() => () => window.clearTimeout(leave.current), [])

  const domains = useMemo(() => new Map(graph.domains.map((domain) => [domain.id, domain])), [graph.domains])
  const layout = useMemo(() => layoutGraph(graph.domains, graph.concepts, graph.relations, width), [graph, width])
  const names = useMemo(() => new Map(graph.concepts.map((concept) => [concept.id, concept.label])), [graph.concepts])
  const figures = useHeadlines(graph.concepts)
  const focus = focusId ? graph.concepts.find((concept) => concept.id === focusId) ?? null : null
  const neighbours = useMemo(() => {
    const near = new Set<string>()
    if (!focusId) return near
    near.add(focusId)
    for (const relation of graph.relations) {
      if (relation.source_id === focusId) near.add(relation.target_id)
      if (relation.target_id === focusId) near.add(relation.source_id)
    }
    return near
  }, [focusId, graph.relations])
  const hovered = hover ? layout.edges.find((edge) => edge.relation.id === hover) ?? null : null

  const query = search.trim().toLowerCase()
  const matches = (concept: GraphConcept) =>
    (!query || [concept.label, concept.definition, ...concept.aliases].some((text) => text.toLowerCase().includes(query)))
    && (!domainFilter || domains.get(concept.domain_id)?.name === domainFilter)
    && (!trustFilter || concept.trust === trustFilter)
    && (!draftOnly || concept.trust === 'draft')
  const filtering = Boolean(query || domainFilter || trustFilter || draftOnly)

  const cardState = (concept: GraphConcept): 'focus' | 'lit' | 'faded' | 'plain' => {
    if (focusId) return concept.id === focusId ? 'focus' : neighbours.has(concept.id) ? 'plain' : 'faded'
    if (hovered && (hovered.relation.source_id === concept.id || hovered.relation.target_id === concept.id)) return 'lit'
    return filtering && !matches(concept) ? 'faded' : 'plain'
  }
  const edgeState = (edge: EdgePath): 'lit' | 'dim' | 'faded' | 'plain' => {
    const ends = [edge.relation.source_id, edge.relation.target_id]
    if (focusId) return ends.includes(focusId) ? 'lit' : 'faded'
    if (hovered) return hovered === edge ? 'lit' : 'dim'
    return 'plain'
  }
  const enter = (id: string) => { window.clearTimeout(leave.current); setHover(id) }
  const exit = () => { window.clearTimeout(leave.current); leave.current = window.setTimeout(() => setHover(null), 120) }

  const release = graph.release ? `v${graph.release.sequence} · Live` : 'None'
  const draftName = graph.draft ? `v${graph.draft.sequence} · Draft` : null
  const scale = Math.min((layout.minimap.w - 16) / layout.width, (layout.minimap.h - 16) / (layout.height - 20))
  const offsetX = Math.round((layout.minimap.w - layout.width * scale) / 2)

  return <div ref={host} className='relative min-h-0 flex-1 overflow-auto border-t border-border bg-subtle'>
    <div className='absolute inset-x-5 top-3 z-10 flex h-7 items-center gap-2'>
      <div className={cn('relative', focus ? 'w-[200px]' : 'w-[260px]')}>
        <Search aria-hidden className='pointer-events-none absolute start-[9px] top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground' />
        <Input type='search' aria-label='Find a concept' value={search} onChange={(event) => setSearch(event.target.value)}
          placeholder={focus ? 'Find a concept' : 'Find a concept, metric or synonym'} className='h-[26px] bg-surface ps-[27px]' />
      </div>
      {focus ? <AppliedFilterChip name='Focus' value={focus.label} onClear={() => onFocus(null)} clearLabel='Leave focus' /> : null}
      <ChoiceChip name='Domain' value={domainFilter ?? 'All'} options={['All', ...graph.domains.map((domain) => domain.name)]}
        onChange={(value) => setDomainFilter(value && value !== 'All' ? value : null)} />
      {focus ? null : <>
        <ChoiceChip name='Trust' value={trustFilter ? TRUST_WORD[trustFilter] : 'Any'} options={['Any', 'Certified', 'Draft', 'Drift']}
          onChange={(value) => setTrustFilter(value && value !== 'Any' ? (value.toLowerCase() as Trust) : null)} />
        <ChoiceChip name='Release' value={draftOnly && draftName ? draftName : release} options={[release, ...(draftName ? [draftName] : [])]}
          onChange={(value) => setDraftOnly(Boolean(value && value === draftName))} />
      </>}
      <span className='flex-1' />
      <Segmented<CanvasView> label='View' role='tablist' value={view} onChange={onViewChange}
        items={[{ value: 'graph', label: 'Graph' }, { value: 'list', label: 'List' }]} />
      <Button variant='outline' size='sm' onClick={() => askAstro(focus ? `Tell me about ${focus.label} in the Business Ontology.` : 'Summarise the Business Ontology: its domains, concepts and how they relate.')}>
        <Sparkle />Ask Astro about {focus ? focus.label : 'this model'}
      </Button>
    </div>

    {/* The design measures from the canvas's top edge, through its 1 px border. */}
    <div className='relative -mt-px origin-top-left' style={{ width: layout.width, height: layout.height, transform: `scale(${zoom})` }}>
      {layout.regions.map((region) => {
        const tone = toneOf(region.domain.tone)
        const Icon = ICONS[region.domain.icon ?? 'tag']
        return <section key={region.domain.id} aria-label={`${region.domain.name} domain`}>
          <span aria-hidden className={cn('absolute rounded-2xl opacity-55', REGION[tone])}
            style={{ left: region.x, top: region.y, width: region.w, height: region.h }} />
          <div className='absolute flex h-6 items-center gap-1.5' style={{ left: region.x + 14, top: region.y + 10, width: region.w - 28 }}>
            <Icon aria-hidden className={cn('size-3.5', TILE[tone].split(' ')[1])} />
            <h2 className='type-title-section text-foreground'>{region.domain.name}</h2>
            <span className='type-caption text-muted-foreground'>{region.count} {region.count === 1 ? 'concept' : 'concepts'}</span>
            {!region.band && layout.stewardFits && region.domain.steward_roles[0] ? <>
              <span className='flex-1' />
              <span className='font-mono text-[11px] text-muted-foreground'>{region.domain.steward_roles[0]}</span>
            </> : null}
          </div>
        </section>
      })}

      <svg aria-hidden className='pointer-events-none absolute inset-0 overflow-visible' width={layout.width} height={layout.height}>
        {layout.edges.map((edge) => {
          const state = edgeState(edge)
          const color = state === 'lit' ? 'var(--accent-lake)' : state === 'plain' ? 'var(--border-strong)' : 'var(--border-default)'
          const strokeWidth = state === 'lit' ? 2 : 1.25
          return <g key={edge.relation.id}>
            <path d={edge.path} fill='none' stroke={color} strokeWidth={strokeWidth} strokeDasharray={edge.relation.cardinality ? undefined : '4 3'} />
            <path d={edge.arrow} fill='none' stroke={color} strokeWidth={strokeWidth} />
          </g>
        })}
      </svg>
      {layout.edges.map((edge) => <RelationPill key={edge.relation.id} edge={edge} state={edgeState(edge)}
        onEnter={() => enter(edge.relation.id)} onLeave={exit} onOpen={() => onOpenRelation(edge.relation)} />)}

      {graph.concepts.map((concept) => {
        const rect = layout.cards.get(concept.id)
        const domain = domains.get(concept.domain_id)
        if (!rect || !domain) return null
        return <ConceptCard key={concept.id} concept={concept} domainName={domain.name} tone={toneOf(domain.tone)} rect={rect}
          figure={figures.get(concept.id)} state={cardState(concept)} onOpen={() => onFocus(concept.id === focusId ? null : concept.id)} />
      })}

      <div className='absolute flex flex-col gap-[7px] rounded-xl border border-border bg-surface px-3 py-2.5'
        style={{ left: layout.legend.x, top: layout.legend.y, width: layout.legend.w, height: layout.legend.h }}>
        <h2 className='type-caption-medium text-foreground'>How to read this</h2>
        {([[undefined, 'Relationship · 1—n is one to many'], ['4 3', 'A metric measures or derives']] as const).map(([dash, text]) =>
          <div key={text} className='flex h-4 items-center gap-2'>
            <svg aria-hidden width={22} height={16}><path d='M1 8L21 8' stroke='var(--border-strong)' strokeWidth={1.25} strokeDasharray={dash} /></svg>
            <span className='type-caption text-ink-secondary'>{text}</span>
          </div>)}
        <div className='flex h-[18px] items-center gap-1'>
          <StatusBadge tone='success'>Certified</StatusBadge><StatusBadge tone='neutral'>Draft</StatusBadge><StatusBadge tone='warning'>Drift</StatusBadge>
        </div>
      </div>
      <div aria-label='Minimap' role='img' className='absolute overflow-hidden rounded-xl border border-border bg-surface'
        style={{ left: layout.minimap.x, top: layout.minimap.y, width: layout.minimap.w, height: layout.minimap.h }}>
        {layout.regions.map((region) => <span key={region.domain.id} className={cn('absolute rounded-[2px]', REGION[toneOf(region.domain.tone)])}
          style={{ left: offsetX + region.x * scale, top: 8 + region.y * scale, width: region.w * scale, height: region.h * scale }} />)}
        {graph.concepts.map((concept) => {
          const rect = layout.cards.get(concept.id)
          return rect ? <span key={concept.id} className={cn('absolute rounded-[1px]', concept.id === focusId ? 'bg-lake' : 'bg-input')}
            style={{ left: offsetX + rect.x * scale, top: 8 + rect.y * scale, width: rect.w * scale, height: rect.h * scale }} /> : null
        })}
        <span className='absolute rounded-[3px] border-[1.5px] border-lake'
          style={{ left: offsetX - 2, top: 6, width: layout.width * scale / zoom + 4, height: (layout.height - 20) * scale / zoom + 2 }} />
      </div>
      <div className='absolute flex flex-col items-center justify-center gap-0.5 rounded-xl border border-border bg-surface py-[3px] [&_svg]:size-4'
        style={{ left: layout.zoom.x, top: layout.zoom.y, width: layout.zoom.w, height: layout.zoom.h }}>
        <Button variant='ghost' size='icon-sm' aria-label='Zoom in' onClick={() => setZoom((value) => Math.min(2, +(value + 0.1).toFixed(2)))}><Plus /></Button>
        <Button variant='ghost' size='icon-sm' aria-label='Zoom out' onClick={() => setZoom((value) => Math.max(0.5, +(value - 0.1).toFixed(2)))}><Minus /></Button>
        <Button variant='ghost' size='icon-sm' aria-label='Fit to screen' onClick={() => setZoom(1)}><Maximize /></Button>
      </div>
      {hovered && !focusId ? <RelationCard edge={hovered} names={names} at={{ x: Math.round(hovered.label.x - 150), y: Math.round(hovered.label.y + 18) }}
        onOpen={() => onOpenRelation(hovered.relation)} onEnter={() => enter(hovered.relation.id)} onLeave={exit} /> : null}
    </div>
  </div>
}

