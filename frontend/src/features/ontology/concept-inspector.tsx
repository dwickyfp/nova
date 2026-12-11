import { useQueries, useQuery } from '@tanstack/react-query'
import { BadgeCheck, CircleAlert, CircleCheck, Ellipsis, Plus, Sigma, Sparkle, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { StatusBadge } from '@/components/ui/status-badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Tag } from '@/features/intelligence/lake-kit'
import { cn } from '@/lib/utils'
import { ontologyApi, type GraphConcept, type GraphDomain, type GraphRelation, type Headline, type OntologyGraph } from './api'
import { formatChange, formatFigure } from './figures'
import { askAstro, conceptIcon, TILE, toneOf } from './canvas-kit'
import { Trend } from '@/components/ui/lake-kit'
import { cardinalityText } from './graph-layout'
import { KIND_LABELS, useOntologyKey } from './model'

export type InspectorTab = 'details' | 'relations' | 'data'

const shortDay = (value: string | null) =>
  value ? new Date(value).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : ''

function plusMore(items: string[]): string {
  return items.length ? `${items[0]}${items.length > 1 ? ` +${items.length - 1}` : ''}` : '—'
}

function ago(value: string | null | undefined): string | null {
  if (!value) return null
  const at = new Date(value.includes('T') ? value : value.replace(' ', 'T')).getTime()
  if (Number.isNaN(at)) return null
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60000))
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`
}

function Props({ rows, keyWidth, rowClass }: { rows: [string, React.ReactNode, boolean?][]; keyWidth: number; rowClass: string }) {
  return <dl className='flex flex-col'>
    {rows.map(([label, value, mono]) => <div key={label} className={cn('flex items-center gap-3', rowClass)}>
      <dt className='shrink-0 type-body text-muted-foreground' style={{ width: keyWidth }}>{label}</dt>
      <dd className={cn('min-w-0 truncate', mono ? 'font-mono text-[11px] text-foreground' : 'type-body text-foreground')}>{value}</dd>
    </div>)}
  </dl>
}

function Section({ title, count, right }: { title: string; count?: number; right?: React.ReactNode }) {
  // A heading with a note on the right is 26 high in frame 16d; a plain one is 18.
  return <div className={cn('flex items-center gap-1.5', right ? 'h-[26px]' : 'h-[18px]')}>
    <h3 className='type-title-section text-foreground'>{title}</h3>
    {count !== undefined ? <span className='inline-flex h-4 min-w-4 items-center justify-center rounded-[9px] bg-muted px-1.5 type-caption text-ink-secondary tabular-nums'>{count}</span> : null}
    {right ? <><span className='flex-1' />{right}</> : null}
  </div>
}

function Kpi({ figure }: { figure: Headline }) {
  const change = formatChange(figure)
  // Frame 16e draws the tile 70 high, so its trend sits on the bottom edge.
  return <div className='flex h-[70px] w-[140px] min-w-0 flex-col gap-1 rounded-[10px] border border-divider bg-subtle px-3 py-2.5 [&>*]:shrink-0'>
    <span className='truncate type-caption text-muted-foreground'>{figure.label}</span>
    <span className='type-figure-large text-foreground tabular-nums'>{figure.value === null ? '—' : formatFigure(figure.value, figure.unit)}</span>
    {change ? <Trend direction={change.direction} text={change.text} /> : null}
  </div>
}

function Details({ concept, domain, graph }: { concept: GraphConcept; domain: GraphDomain; graph: OntologyGraph }) {
  // The concept's own figure and the figure of the first metric that measures it.
  const measuring = graph.relations.filter((relation) => relation.target_id === concept.id && relation.type === 'MEASURES')
    .map((relation) => graph.concepts.find((item) => item.id === relation.source_id))
    .filter((item): item is GraphConcept => Boolean(item))
  const shown = [concept, ...measuring].slice(0, 2)
  const key = useOntologyKey('headline')
  const figures = useQueries({
    queries: shown.map((item) => ({ queryKey: [...key, item.id], queryFn: () => ontologyApi.headline(item.id), retry: false, staleTime: 60_000 })),
  })
  const checkKey = useOntologyKey('join-check')
  const touching = graph.relations.filter((relation) => relation.source_id === concept.id || relation.target_id === concept.id)
  const checks = useQueries({
    queries: touching.map((relation) => ({
      queryKey: [...checkKey, relation.id],
      queryFn: () => ontologyApi.joinCheck(relation.id),
      retry: false,
      staleTime: 60_000,
    })),
  })
  const verified = checks.filter((check) => (check.data?.match_rate ?? 0) >= 0.99).length
  const settled = checks.every((check) => !check.isPending)
  const live = graph.release && concept.trust !== 'draft'
  return <div className='flex flex-col gap-3'>
    {/* The definition, then what it leaves out (frame 16e). */}
    <p className='type-body text-ink-secondary'>{[concept.definition, ...concept.exclusions].join(' ')}</p>
    {figures.some((result) => result.data) ? <div className='flex gap-2'>
      {figures.map((result, index) => {
        const figure = result.data
        if (!figure) return null
        const label = index === 0 ? figure.label : `${shown[index].label} · 30 days`
        return figure.value === null ? null : <Kpi key={shown[index].id} figure={{ ...figure, label }} />
      })}
    </div> : null}
    <Section title='Stands for' />
    <Props keyWidth={100} rowClass='h-[26px]' rows={[
      ['Semantic views', plusMore(concept.views), true],
      ['Tables', plusMore(concept.tables), true],
      ['Key', concept.stands_for?.keys.join(', ') || '—', true],
      ['Grain', concept.grain ?? '—'],
    ]} />
    <Section title='Trust' />
    <ul className='flex flex-col gap-3'>
      {concept.trust === 'draft' ? <li className='flex items-center gap-2'>
        <CircleAlert aria-hidden className='size-3.5 text-muted-foreground' />
        <span className='type-body text-foreground'>Approved, waiting for release v{concept.draft_release}</span>
      </li> : <li className='flex items-center gap-2'>
        <BadgeCheck aria-hidden className='size-3.5 text-status-success' />
        <span className='type-body text-foreground'>Certified by {concept.certified_role ?? concept.certified_by ?? 'a steward'}{concept.certified_at ? ` on ${shortDay(concept.certified_at)}` : ''}</span>
      </li>}
      {concept.trust === 'drift' ? <li className='flex items-center gap-2'>
        <CircleAlert aria-hidden className='size-3.5 text-status-warning' />
        <span className='type-body text-foreground'>Its Semantic View changed since the release</span>
      </li> : null}
      <li className='flex items-center gap-2'>
        {concept.checks_passed ? <CircleCheck aria-hidden className='size-3.5 text-status-success' /> : <CircleAlert aria-hidden className='size-3.5 text-status-warning' />}
        <span className='type-body text-foreground'>{concept.checks_passed ? 'Meaning checks passed' : 'Meaning checks found a problem'}</span>
      </li>
      {touching.length ? <li className='flex items-center gap-2'>
        {settled && verified === touching.length ? <CircleCheck aria-hidden className='size-3.5 text-status-success' /> : <CircleAlert aria-hidden className='size-3.5 text-muted-foreground' />}
        <span className='type-body text-foreground'>{settled ? `Joins verified on ${verified} of ${touching.length} relations` : 'Checking joins'}</span>
      </li> : null}
    </ul>
    <Props keyWidth={100} rowClass='h-[26px]' rows={[
      ['Release', live ? `v${graph.release!.sequence} · Live` : `v${concept.draft_release} · Draft`],
      ['Steward', domain.steward_roles[0] ?? '—', true],
    ]} />
    {concept.aliases.length ? <>
      <Section title='Also called' />
      <div className='flex flex-wrap gap-1'>{concept.aliases.map((alias) => <Tag key={alias}>{alias}</Tag>)}</div>
    </> : null}
    <Button variant='outline' size='sm' className='self-start' onClick={() => askAstro(`Tell me about ${concept.label} in the Business Ontology.`)}>
      <Sparkle />Ask Astro about {concept.label}
    </Button>
  </div>
}

function Relations({ concept, graph, onAdd, onOpenConcept }: {
  concept: GraphConcept; graph: OntologyGraph; onAdd: () => void; onOpenConcept: (id: string) => void
}) {
  const names = new Map(graph.concepts.map((item) => [item.id, item.label]))
  // Relations that join tables first, then the metrics that measure or derive.
  const rows = graph.relations.filter((relation) => relation.source_id === concept.id || relation.target_id === concept.id)
    .sort((a, b) => Number(!a.cardinality) - Number(!b.cardinality))
  // A draft says which release brings it; a join names the table it goes through.
  const describe = (relation: GraphRelation) =>
    relation.draft ? `Draft in v${graph.draft?.sequence ?? ''} · ${relation.justification}`
      : relation.join ? `Through ${relation.join.table}` : relation.justification
  return <div className='flex flex-col gap-3'>
    <p className='type-caption text-muted-foreground'>How {concept.label} connects to other concepts. Agents follow these to join data.</p>
    {rows.length ? <ul aria-label='Relations' className='overflow-hidden rounded-xl border border-border'>
      {rows.map((relation) => {
        const other = relation.source_id === concept.id ? relation.target_id : relation.source_id
        return <li key={relation.id} className='flex flex-col gap-0.5 border-b border-divider py-2 ps-3 pe-2 last:border-0'>
          <div className='flex items-center gap-1.5'>
            <span className='type-body-medium text-foreground'>{names.get(relation.source_id)}</span>
            <span className='type-body text-muted-foreground'>{relation.verb ?? relation.type.toLowerCase().replace(/_/g, ' ')}</span>
            <span className='type-body-medium text-foreground'>{names.get(relation.target_id)}</span>
            <span className='flex-1' />
            {relation.cardinality ? <span className='font-mono text-[11px] text-muted-foreground'>{cardinalityText(relation.cardinality)}</span> : null}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant='ghost' size='icon-sm' aria-label={`More for ${names.get(relation.source_id)} ${relation.verb ?? ''} ${names.get(relation.target_id)}`}><Ellipsis /></Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align='end'>
                <DropdownMenuItem onSelect={() => onOpenConcept(other)}>Focus on {names.get(other)}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          {relation.justification ? <span className='type-caption text-muted-foreground'>{describe(relation)}</span> : null}
        </li>
      })}
    </ul> : <p className='type-body text-muted-foreground'>No relations yet.</p>}
    <Button variant='outline' size='sm' className='self-start' onClick={onAdd}><Plus />Add relation</Button>
  </div>
}

function Data({ concept }: { concept: GraphConcept }) {
  const data = useQuery({
    queryKey: useOntologyKey('concept-data', concept.id),
    queryFn: () => ontologyApi.conceptData(concept.id),
    retry: false,
  })
  const value = data.data
  if (data.isPending) return <p className='type-caption text-muted-foreground'>Reading the data as your role</p>
  if (!value || !value.table) return <p className='type-body text-muted-foreground'>{value?.reason ?? 'Could not read the data.'}</p>
  const fresh = ago(value.updated_at)
  const metrics = value.metrics ?? []
  return <div className='flex flex-col gap-3'>
    <p className='type-caption text-muted-foreground'>The data that stands for {concept.label}. Queries run as your role.</p>
    <Props keyWidth={80} rowClass='h-7' rows={[
      ['Table', value.table, true],
      ['Key', (value.keys ?? []).join(', '), true],
      ['Rows', value.rows === null || value.rows === undefined ? (value.reason ?? '—') : value.rows.toLocaleString('en-US')],
      ['Freshness', fresh ? <StatusBadge tone='success'>{fresh}</StatusBadge> : '—'],
    ]} />
    <Section title='Metrics' count={metrics.length} />
    {metrics.length ? <ul className='flex flex-col gap-3'>
      {metrics.slice(0, 3).map((metric) => <li key={`${metric.view}.${metric.name}`} className='flex h-4 items-center gap-2'>
        <Sigma aria-hidden className='size-3.5 text-muted-foreground' />
        <span className='flex-1 truncate font-mono text-[11px] text-foreground'>{metric.name}</span>
        <span className='type-caption text-muted-foreground'>{metric.view}</span>
      </li>)}
    </ul> : <p className='type-caption text-muted-foreground'>No Semantic View measures this table.</p>}
    <Section title='Sample' right={<span className='type-caption text-muted-foreground'>As {value.as_role ?? 'your role'}</span>} />
    {value.sample && value.sample.rows.length ? <div className='overflow-hidden rounded-xl border border-border'>
      <table className='w-full'>
        <thead><tr className='border-b border-border'>
          {value.sample.columns.map((column, index) => <th key={column}
            className={cn('h-[29px] px-2.5 type-caption font-normal text-muted-foreground', index ? 'w-[90px] text-end' : 'text-start')}>{column}</th>)}
        </tr></thead>
        <tbody>{value.sample.rows.map((row, rowIndex) => <tr key={rowIndex} className='h-[30px] border-b border-divider last:border-0'>
          {row.map((cell, index) => <td key={index} className={cn('px-2.5', index ? 'text-end type-body text-foreground tabular-nums' : 'font-mono text-[11px] text-foreground')}>
            {typeof cell === 'number' ? cell.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : String(cell ?? '—')}
          </td>)}
        </tr>)}</tbody>
      </table>
    </div> : <p className='type-caption text-muted-foreground'>No rows to show as your role.</p>}
  </div>
}

/** Frames 16c, 16d and 16e: the focused concept's details, relations and data. */
export function ConceptInspector({ concept, domain, graph, tab, onTabChange, onClose, onAddRelation, onOpenConcept }: {
  concept: GraphConcept
  domain: GraphDomain
  graph: OntologyGraph
  tab: InspectorTab
  onTabChange: (tab: InspectorTab) => void
  onClose: () => void
  onAddRelation: () => void
  onOpenConcept: (id: string) => void
}) {
  const Icon = conceptIcon(concept)
  const count = graph.relations.filter((relation) => relation.source_id === concept.id || relation.target_id === concept.id).length
  return <aside aria-label={concept.label} className='flex min-h-0 w-full shrink-0 flex-col border-border max-lg:border-t lg:w-[320px] lg:border-s'>
    <div className='flex min-h-[50px] shrink-0 items-center gap-2.5 ps-4 pe-3'>
      <span aria-hidden className={cn('flex size-7 shrink-0 items-center justify-center rounded-md [&>svg]:size-4', TILE[toneOf(domain.tone)])}><Icon /></span>
      <div className='flex min-w-0 flex-1 flex-col'>
        <span className='truncate type-caption text-muted-foreground'>{KIND_LABELS[concept.kind]} · {domain.name}</span>
        <span className='truncate type-body-medium text-foreground'>{concept.label}</span>
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild><Button variant='ghost' size='icon-sm' aria-label={`More for ${concept.label}`}><Ellipsis /></Button></DropdownMenuTrigger>
        <DropdownMenuContent align='end'>
          <DropdownMenuItem onSelect={onAddRelation}>Add relation</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => askAstro(`Tell me about ${concept.label} in the Business Ontology.`)}>Ask Astro</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Button variant='ghost' size='icon-sm' aria-label='Close details' onClick={onClose}><X /></Button>
    </div>
    <Tabs value={tab} onValueChange={(value) => onTabChange(value as InspectorTab)} className='flex min-h-0 flex-1 flex-col gap-0'>
      <TabsList className='w-full shrink-0 justify-start px-4'>
        <TabsTrigger value='details'>Details</TabsTrigger>
        <TabsTrigger value='relations'>Relations<span className='type-caption text-muted-foreground tabular-nums'>{count}</span></TabsTrigger>
        <TabsTrigger value='data'>Data</TabsTrigger>
      </TabsList>
      <div className='min-h-0 flex-1 overflow-y-auto py-4 ps-4 pe-[15px]'>
        <TabsContent value='details'><Details concept={concept} domain={domain} graph={graph} /></TabsContent>
        <TabsContent value='relations'><Relations concept={concept} graph={graph} onAdd={onAddRelation} onOpenConcept={onOpenConcept} /></TabsContent>
        <TabsContent value='data'><Data concept={concept} /></TabsContent>
      </div>
    </Tabs>
  </aside>
}
