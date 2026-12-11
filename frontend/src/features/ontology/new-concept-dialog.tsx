import { useMemo, useRef, useState } from 'react'
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { Plus, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { metadataApi } from '@/features/agents/metadata-api'
import { Tag } from '@/features/intelligence/lake-kit'
import { FilterChip } from '@/features/native-dataviz/lake-kit'
import { cn } from '@/lib/utils'
import { ontologyApi, operationId, type Cardinality, type Change, type OntologyGraph, type RelationType } from './api'
import { ICONS, TILE, toneOf } from './canvas-kit'
import { cardinalityText } from './graph-layout'
import { useOntologyKey } from './model'

/**
 * How the new concept relates to another, read from the new concept's side.
 * `reverse` stores the relation from the other concept, with its own verb.
 */
const VERBS: { label: string; type: RelationType; reverse: boolean; verb: string; cardinality: Cardinality | null }[] = [
  { label: 'is part of', type: 'HAS_PART', reverse: true, verb: 'includes', cardinality: '1-n' },
  { label: 'belongs to', type: 'RELATED_TO', reverse: false, verb: 'belongs to', cardinality: 'n-1' },
  { label: 'is a kind of', type: 'IS_A', reverse: false, verb: 'is a kind of', cardinality: null },
  { label: 'is related to', type: 'RELATED_TO', reverse: false, verb: 'is related to', cardinality: null },
  { label: 'is measured by', type: 'MEASURES', reverse: true, verb: 'measures', cardinality: null },
]

const MAX_DATABASES = 8

type Row = { verb: string; target: string }

function slugOf(name: string): string {
  const slug = name.trim().replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return /^[A-Za-z]/.test(slug) ? slug.slice(0, 64) : `c_${slug}`.slice(0, 64)
}

function Label({ children, id }: { children: React.ReactNode; id?: string }) {
  return <span id={id} className='type-caption text-ink-secondary'>{children}</span>
}

/** The tables the caller can read, as `catalog.database.table`. */
function useTables(open: boolean) {
  const databases = useQuery({
    queryKey: ['ontology', 'new-concept', 'databases'],
    queryFn: ({ signal }) => metadataApi.listDatabases(false, signal),
    enabled: open,
  })
  const lists = useQueries({
    queries: (databases.data ?? []).slice(0, MAX_DATABASES).map((database) => ({
      queryKey: ['ontology', 'new-concept', 'tables', database],
      queryFn: ({ signal }: { signal: AbortSignal }) => metadataApi.listTables(database, signal),
      enabled: open,
      staleTime: 60_000,
    })),
  })
  return lists.flatMap((list) => list.data ? list.data.tables.map((table) => `${list.data.database}.${table.name}`) : [])
}

/**
 * Frame 16a: propose a concept with its domain, definition, the table that
 * stands for it, its relations and synonyms. The domain's stewards review the
 * proposal; nothing reaches agents until the next release.
 */
export function NewConceptDialog({ open, onOpenChange, graph }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  graph: OntologyGraph | undefined
}) {
  const queryClient = useQueryClient()
  const prefix = useOntologyKey()
  const domains = graph?.domains ?? []
  const [operation, setOperation] = useState(operationId)
  const [name, setName] = useState('')
  const [domainId, setDomainId] = useState('')
  const [definition, setDefinition] = useState('')
  const [table, setTable] = useState('')
  const [key, setKey] = useState('')
  const [rows, setRows] = useState<Row[]>([])
  const [synonyms, setSynonyms] = useState<string[]>([])
  const [adding, setAdding] = useState<string | null>(null)
  const addRef = useRef<HTMLButtonElement>(null)
  const tables = useTables(open)
  const [catalog = '', schema = '', tableName = ''] = table.split('.')
  const database = catalog && schema ? `${catalog}.${schema}` : ''
  const columns = useQuery({
    queryKey: ['ontology', 'new-concept', 'columns', table],
    queryFn: () => metadataApi.getTableDetail(database, tableName),
    enabled: open && Boolean(database && tableName),
  })
  const domain = domains.find((item) => item.id === domainId) ?? null
  const tone = toneOf(domain?.tone)
  const Icon = ICONS[domain?.icon ?? 'tag']
  const targets = useMemo(() => [...(graph?.concepts ?? [])].sort((a, b) => a.label.localeCompare(b.label)), [graph])
  const label = name.trim() || 'This concept'

  const reset = () => {
    setName(''); setDomainId(''); setDefinition(''); setTable(''); setKey(''); setRows([]); setSynonyms([]); setAdding(null)
    setOperation(operationId())
  }
  const close = (next: boolean) => { if (!next) reset(); onOpenChange(next) }
  const ready = Boolean(name.trim() && domainId && definition.trim() && (!table || key) && rows.every((row) => row.target))

  const propose = useMutation({
    mutationFn: () => {
      const changes: Change[] = [{
        target: 'concept',
        op: 'create',
        body: {
          domain_id: domainId, kind: 'BUSINESS_ENTITY', slug: slugOf(name), label: name.trim(), definition: definition.trim(),
          aliases: synonyms, unit: null, grain: null, time_semantics: null, exclusions: [], classification: 'INTERNAL',
          stands_for: table && key ? { table, keys: [key] } : null,
        },
      }]
      for (const row of rows) {
        const verb = VERBS.find((item) => item.label === row.verb) ?? VERBS[0]
        const other = targets.find((item) => item.id === row.target)
        changes.push({
          target: 'relation', op: 'create', type: verb.type,
          source_id: verb.reverse ? row.target : '@0',
          target_id: verb.reverse ? '@0' : row.target,
          verb: verb.verb, cardinality: verb.cardinality,
          justification: `${name.trim()} ${verb.label} ${other?.label ?? 'another concept'}`,
        })
      }
      return ontologyApi.propose({ title: `Add concept ${name.trim()}`, rationale: definition.trim(), changes, operation_id: operation })
    },
    onSuccess: async () => {
      toast.success(`${name.trim()} sent to ${domain?.name ?? 'its'} stewards`)
      await queryClient.invalidateQueries({ queryKey: prefix })
      close(false)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const addSynonym = (refocus = false) => {
    const text = (adding ?? '').trim()
    if (text && !synonyms.some((item) => item.toLowerCase() === text.toLowerCase())) setSynonyms([...synonyms, text])
    setAdding(null)
    // Enter returns focus to the Add chip, so the next synonym is one key away.
    if (refocus) window.requestAnimationFrame(() => addRef.current?.focus())
  }

  return <Dialog open={open} onOpenChange={close}>
    <DialogContent placement='top' className='top-[72px] flex max-h-[calc(100dvh-104px)] flex-col sm:max-w-[540px]'>
      <DialogHeader className='shrink-0 flex-row items-center gap-2.5'>
        <span aria-hidden className={cn('flex size-7 shrink-0 items-center justify-center rounded-md [&>svg]:size-4', TILE[tone])}><Icon /></span>
        <div className='flex min-w-0 flex-col gap-0.5'>
          <DialogTitle>New concept</DialogTitle>
          <DialogDescription>A business thing people talk about, linked to the data that stands for it.</DialogDescription>
        </div>
      </DialogHeader>
      <div className='-mx-5 flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-5 pt-1'>
        <div className='flex gap-2'>
          <label className='flex min-w-0 flex-1 flex-col gap-1.5'>
            <Label>Name</Label>
            <Input value={name} maxLength={200} onChange={(event) => setName(event.target.value)} />
          </label>
          <div className='flex w-[150px] shrink-0 flex-col gap-1.5'>
            <Label id='concept-domain'>Domain</Label>
            <Select value={domainId} onValueChange={setDomainId}>
              <SelectTrigger aria-labelledby='concept-domain' className='w-full'><SelectValue placeholder='Choose' /></SelectTrigger>
              <SelectContent>{domains.map((item) =>
                <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>)}</SelectContent>
            </Select>
          </div>
        </div>
        <label className='flex flex-col gap-1.5'>
          <Label>Definition</Label>
          <Textarea value={definition} maxLength={8000} onChange={(event) => setDefinition(event.target.value)} className='h-[52px] min-h-[52px] resize-none' />
        </label>
        <div className='flex flex-col gap-1.5'>
          <Label id='concept-table'>Stands for</Label>
          <div className='flex gap-1.5'>
            <Select value={table} onValueChange={(value) => { setTable(value); setKey('') }}>
              <SelectTrigger aria-labelledby='concept-table' className='min-w-0 flex-1'><SelectValue placeholder='Choose a table' /></SelectTrigger>
              <SelectContent>{tables.map((item) => <SelectItem key={item} value={item}>{item}</SelectItem>)}</SelectContent>
            </Select>
            <Select value={key} onValueChange={setKey} disabled={!table}>
              <SelectTrigger aria-label='Key column' className='w-[170px] shrink-0'>
                <SelectValue placeholder='Key'>{key ? `Key: ${key}` : undefined}</SelectValue>
              </SelectTrigger>
              <SelectContent>{(columns.data?.columns ?? []).map((column) => <SelectItem key={column.name} value={column.name}>{column.name}</SelectItem>)}</SelectContent>
            </Select>
          </div>
        </div>
        <div className='flex flex-col gap-1.5'>
          <Label>Relations</Label>
          {rows.length ? <ul aria-label='Relations' className='overflow-hidden rounded-[10px] border border-border'>
            {rows.map((row, index) => {
              const verb = VERBS.find((item) => item.label === row.verb) ?? VERBS[0]
              const other = targets.find((item) => item.id === row.target)
              const update = (change: Partial<Row>) => setRows(rows.map((item, at) => at === index ? { ...item, ...change } : item))
              return <li key={index} className='flex h-9 items-center gap-2 border-b border-divider ps-3 pe-2 last:border-0'>
                <span className='w-16 shrink-0 truncate type-body text-muted-foreground'>{label}</span>
                <Select value={row.verb} onValueChange={(value) => update({ verb: value })}>
                  <SelectTrigger aria-label={`Relation ${index + 1}`} className='w-[130px] shrink-0'><SelectValue /></SelectTrigger>
                  <SelectContent>{VERBS.map((item) => <SelectItem key={item.label} value={item.label}>{item.label}</SelectItem>)}</SelectContent>
                </Select>
                <Select value={row.target} onValueChange={(value) => update({ target: value })}>
                  <SelectTrigger aria-label={`Related concept ${index + 1}`} className='min-w-0 flex-1'>
                    <SelectValue placeholder='Choose a concept'>
                      {other ? `${other.label}${verb.cardinality ? ` · ${cardinalityText(verb.cardinality)}` : ''}` : undefined}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>{targets.map((item) => <SelectItem key={item.id} value={item.id}>{item.label}</SelectItem>)}</SelectContent>
                </Select>
                <Button variant='ghost' size='icon-sm' className='[&_svg]:size-4' aria-label={`Remove relation ${index + 1}`}
                  onClick={() => setRows(rows.filter((_, at) => at !== index))}><X /></Button>
              </li>
            })}
          </ul> : null}
          <Button variant='ghost' size='sm' className='self-start' onClick={() => setRows([...rows, { verb: VERBS[0].label, target: '' }])}>
            <Plus />Add relation
          </Button>
        </div>
        <div className='flex flex-col gap-1.5'>
          <Label>Synonyms</Label>
          <div className='flex flex-wrap items-center gap-1'>
            {/* Frame 16a draws plain tags; selecting one removes it. */}
            {synonyms.map((word) => <button key={word} type='button' aria-label={`Remove synonym ${word}`} title='Remove'
              className='rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring'
              onClick={() => setSynonyms(synonyms.filter((item) => item !== word))}><Tag>{word}</Tag></button>)}
            {adding === null ? <FilterChip ref={addRef} label='Add' aria-label='Add a synonym' onClick={() => setAdding('')} />
              : <Input autoFocus aria-label='New synonym' value={adding} className='h-[22px] w-[140px] type-caption'
                onChange={(event) => setAdding(event.target.value)} onBlur={() => addSynonym()}
                onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addSynonym(true) } if (event.key === 'Escape') setAdding(null) }} />}
          </div>
        </div>
      </div>
      <DialogFooter className='shrink-0 items-center sm:justify-between'>
        <span className='type-caption text-muted-foreground'>{domain ? `${domain.name} stewards review it before the next release` : 'The domain stewards review it before the next release'}</span>
        <div className='flex gap-2'>
          <Button variant='ghost' onClick={() => close(false)}>Cancel</Button>
          <Button disabled={!ready || propose.isPending} onClick={() => propose.mutate()}>Propose concept</Button>
        </div>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
