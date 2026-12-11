import { useDeferredValue, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  BookText,
  Box,
  CalendarClock,
  Play,
  Workflow,
  Layers,
  type LucideIcon,
  Ruler,
  Search as SearchIcon,
  ShieldCheck,
  Sigma,
  Target,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { LoadingLines } from '@/components/ui/loading-overlay'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { StatusBadge } from '@/components/ui/status-badge'
import { ContextChip, IconTile, ListRow, ListRows, toneFor } from '@/features/intelligence/lake-kit'
import { Segmented } from '@/features/native-dataviz/lake-kit'
import { ontologyApi, type ConceptKind, type Scope } from './api'
import { ConceptSheet } from './concept-detail'
import { KIND_LABELS, useDomains, useOntologyKey } from './model'
import { BootstrapDialog, ConceptDialog } from './proposal-forms'

const ALL = '__all__'

const KIND_ICONS: Partial<Record<ConceptKind, LucideIcon>> = {
  METRIC: Sigma,
  MEASURE: Ruler,
  DIMENSION: Layers,
  BUSINESS_ENTITY: Box,
  TERM: BookText,
  POLICY: ShieldCheck,
  GOAL: Target,
  BUSINESS_EVENT_TYPE: CalendarClock,
  ACTION_TYPE: Play,
  PROCESS: Workflow,
}

export function ConceptsTab() {
  const [scope, setScope] = useState<Scope>('current')
  const [domainId, setDomainId] = useState(ALL)
  const [search, setSearch] = useState('')
  const [showDeprecated, setShowDeprecated] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [proposing, setProposing] = useState(false)
  const [drafting, setDrafting] = useState(false)
  const query = useDeferredValue(search.trim())
  const domains = useDomains()
  const concepts = useQuery({
    queryKey: useOntologyKey('concepts', scope, domainId, query, showDeprecated),
    queryFn: () =>
      ontologyApi.concepts({
        scope,
        domainId: domainId === ALL ? undefined : domainId,
        q: query || undefined,
        includeDeprecated: showDeprecated,
      }),
  })
  const list = concepts.data?.concepts ?? []
  const filtered = Boolean(query) || domainId !== ALL

  return (
    <div className='flex flex-col gap-4'>
      <div className='flex flex-wrap items-center gap-2'>
        <Segmented<Scope>
          label='Which definitions to show'
          role='tablist'
          value={scope}
          onChange={setScope}
          items={[
            { value: 'current', label: 'Published' },
            { value: 'working', label: 'Latest approved' },
          ]}
        />
        <div className='relative min-w-48 flex-1 sm:max-w-[260px]'>
          <SearchIcon aria-hidden className='pointer-events-none absolute start-2 top-1/2 size-[13px] -translate-y-1/2 text-muted-foreground' />
          <Input
            type='search'
            aria-label='Search concepts'
            placeholder='Name, label or other name'
            className='h-[26px] rounded-(--radius-nav) border-shell ps-[27px]'
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <Select value={domainId} onValueChange={setDomainId}>
          <SelectTrigger aria-label='Domain' className='h-[26px] w-44'>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All domains</SelectItem>
            {(domains.data ?? []).map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {item.qualified_path}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {scope === 'working' ? (
          <div className='flex items-center gap-2'>
            <Checkbox
              id='show-deprecated'
              checked={showDeprecated}
              onCheckedChange={(value) => setShowDeprecated(value === true)}
            />
            <Label htmlFor='show-deprecated' className='font-normal text-muted-foreground'>
              Show deprecated
            </Label>
          </div>
        ) : null}
        <div className='flex w-full flex-wrap gap-2 sm:ml-auto sm:w-auto'>
          <Button variant='outline' onClick={() => setDrafting(true)}>
            Draft from a Semantic View
          </Button>
          <Button variant='outline' onClick={() => setProposing(true)}>Propose a concept</Button>
        </div>
      </div>

      <p className='type-caption text-muted-foreground'>
        {scope === 'current'
          ? concepts.data?.release_id
            ? `Release ${concepts.data.release_id}: the definitions Studio uses now.`
            : 'The definitions Studio uses now.'
          : 'Approved definitions, including those not yet in a published release.'}
      </p>

      {concepts.isLoading ? (
        <LoadingLines rows={6} />
      ) : concepts.isError ? (
        <EmptyState
          variant='error'
          icon={BookText}
          title='Concepts could not be loaded'
          description={concepts.error.message}
          action={<Button variant='outline' onClick={() => concepts.refetch()}>Try again</Button>}
        />
      ) : list.length === 0 ? (
        filtered ? (
          <EmptyState
            icon={SearchIcon}
            title='No concept matches'
            description='Try another name, or choose all domains.'
          />
        ) : scope === 'current' && !concepts.data?.release_id ? (
          <EmptyState
            icon={BookText}
            title='No release is published yet'
            description='Approved definitions wait under Latest approved until then.'
            action={<Button variant='outline' onClick={() => setScope('working')}>Show latest approved</Button>}
          />
        ) : (
          <EmptyState
            icon={BookText}
            title='No concepts you can see'
            description='Propose the first definition for a domain, or draft them from a published Semantic View.'
            action={<Button variant='outline' onClick={() => setProposing(true)}>Propose a concept</Button>}
          />
        )
      ) : (
        <ListRows>
          {list.map((concept) => (
            <ListRow
              key={concept.id}
              selected={selected === concept.id}
              onClick={() => setSelected(concept.id)}
              tile={
                <IconTile
                  icon={KIND_ICONS[concept.kind] ?? BookText}
                  tone={toneFor(concept.qualified_name.split('.')[0])}
                  size={28}
                />
              }
              name={
                <button
                  type='button'
                  className='max-w-full truncate rounded-sm text-start focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
                  onClick={(event) => {
                    event.stopPropagation()
                    setSelected(concept.id)
                  }}
                >
                  {concept.qualified_name}
                </button>
              }
              description={`${concept.label} · ${KIND_LABELS[concept.kind]}`}
              chip={
                concept.aliases.length ? (
                  <ContextChip label='Also' value={concept.aliases.join(', ')} />
                ) : null
              }
              stats={concept.unit ? [{ label: 'Unit', value: concept.unit }] : []}
              end={
                <StatusBadge tone={concept.status === 'DEPRECATED' ? 'neutral' : 'success'}>
                  {concept.status === 'DEPRECATED' ? 'Deprecated' : 'Approved'}
                </StatusBadge>
              }
            />
          ))}
        </ListRows>
      )}
      {concepts.data?.truncated ? (
        <p className='type-caption text-muted-foreground'>
          Showing the first {list.length} concepts. Search or choose a domain to narrow the list.
        </p>
      ) : null}

      <ConceptSheet conceptId={selected} scope={scope} onClose={() => setSelected(null)} />
      <ConceptDialog open={proposing} onOpenChange={setProposing} />
      <BootstrapDialog open={drafting} onOpenChange={setDrafting} />
    </div>
  )
}
