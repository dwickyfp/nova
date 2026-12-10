import { useMemo, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Layers, Search, Table } from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useAuthStore } from '@/stores/auth-store'
import { metadataApi, splitDatabase, type ColumnInfo } from '@/features/agents/metadata-api'
import { draftToOssieYaml } from '@/features/agents/semantic-draft'
import { IconTile } from './lake-kit'
import {
  buildDraft,
  keyColumns,
  rowsCaption,
  suggestDimensions,
  suggestMetrics,
  suggestRelationships,
  type PickedTable,
  type Suggestion,
} from './semantic-suggest'
import { semanticViewsApi } from './semantic-views-api'

const STEPS = ['Tables', 'Relationships', 'Metrics', 'Review'] as const
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
/** Only the tables a list can show at once are described for their keys. */
const DESCRIBED = 50

/** "1 Tables — 2 Relationships — 3 Metrics — 4 Review" (kit dialog steps). */
export function DialogSteps({ step, labels = STEPS, className }: { step: number; labels?: readonly string[]; className?: string }) {
  return (
    <ol aria-label='Steps' className={cn('-mt-[3px] flex items-center gap-1.5', className)}>
      {labels.map((label, index) => {
        const current = index === step
        const done = index < step
        return (
          <li key={label} className='flex items-center gap-1.5'>
            {index > 0 ? <span aria-hidden='true' className='h-px w-4 bg-border' /> : null}
            <span aria-hidden='true' className={cn('flex size-[18px] items-center justify-center rounded-full type-caption tabular-nums',
              current ? 'bg-lake text-primary-foreground' : done ? 'bg-lake-subtle text-lake' : 'bg-muted text-muted-foreground')}>
              {done ? <Check className='size-[11px]' /> : index + 1}
            </span>
            <span aria-current={current ? 'step' : undefined}
              className={cn('type-caption', current ? 'text-foreground' : 'text-muted-foreground')}>{label}</span>
          </li>
        )
      })}
    </ol>
  )
}

/** A bordered group of 32 px check rows (kit `boxed` + `checkRow`). */
function CheckList<T>({ label, items, checked, onToggle, mono, icon, empty }: {
  label: string
  items: { key: string; label: string; detail: string | null; value?: T }[]
  checked: Set<string>
  onToggle: (key: string) => void
  mono?: boolean
  icon?: boolean
  empty: string
}) {
  if (items.length === 0) return <p className='rounded-[10px] border border-border px-3 py-2.5 type-caption text-muted-foreground'>{empty}</p>
  return (
    <ul aria-label={label} className='max-h-[196px] overflow-y-auto rounded-[10px] border border-border'>
      {items.map((item) => {
        const on = checked.has(item.key)
        return (
          <li key={item.key} className={cn('group/row border-b border-divider last:border-b-0', on && 'bg-subtle')}>
            <label className='flex h-[31px] cursor-pointer items-center gap-2.5 px-3 group-last/row:h-8'>
              <Checkbox checked={on} onCheckedChange={() => onToggle(item.key)} aria-label={item.label} />
              {icon ? <Table aria-hidden className='size-3.5 shrink-0 text-muted-foreground' /> : null}
              <span className={cn('min-w-0 flex-1 truncate text-foreground', mono ? 'type-mono' : 'type-body')}>{item.label}</span>
              {item.detail ? <span className='shrink-0 truncate type-caption text-muted-foreground'>{item.detail}</span> : null}
            </label>
          </li>
        )
      })}
    </ul>
  )
}

const toggled = (set: Set<string>, key: string) => {
  const next = new Set(set)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  return next
}

/**
 * Frame 14a: New semantic view. The person names the view, picks a database
 * and its tables; LakeSpace suggests the joins, metrics and dimensions for
 * them to check, and saves a draft that the view's page then validates and
 * publishes. Tables come from the Database Explorer as the active role sees
 * them, so a table the role cannot read is never offered.
 */
export function NewSemanticViewDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const role = useAuthStore((state) => state.auth.user?.activeRole) ?? 'your role'
  const [step, setStep] = useState(0)
  const [name, setName] = useState('')
  const [database, setDatabase] = useState('')
  const [search, setSearch] = useState('')
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [dropped, setDropped] = useState<Set<string>>(new Set())

  const databases = useQuery({
    queryKey: ['intelligence', 'semantic-new', 'databases'],
    queryFn: ({ signal }) => metadataApi.listDatabases(false, signal),
    enabled: open,
  })
  const chosenDatabase = database || databases.data?.[0] || ''
  const tables = useQuery({
    queryKey: ['intelligence', 'semantic-new', 'tables', chosenDatabase],
    queryFn: ({ signal }) => metadataApi.listTables(chosenDatabase, signal),
    enabled: open && Boolean(chosenDatabase),
  })
  const tableList = useMemo(() => tables.data?.tables ?? [], [tables.data])
  const details = useQueries({
    queries: tableList.slice(0, DESCRIBED).map((table) => ({
      queryKey: ['intelligence', 'semantic-new', 'columns', chosenDatabase, table.name],
      queryFn: () => metadataApi.getTableDetail(chosenDatabase, table.name),
      enabled: open,
      staleTime: 60_000,
    })),
  })
  const columnsOf = useMemo(() => {
    const map = new Map<string, ColumnInfo[]>()
    details.forEach((detail) => { if (detail.data) map.set(detail.data.table, detail.data.columns) })
    return map
  }, [details])

  const shownTables = tableList.filter((table) => !search.trim() || table.name.toLowerCase().includes(search.trim().toLowerCase()))
  const pickedTables: PickedTable[] = tableList.filter((table) => picked.has(table.name))
    .map((table) => ({ name: table.name, columns: columnsOf.get(table.name) ?? [] }))
  // Suggestions are made once per step change, not on every render, so the
  // ids in a kept suggestion stay the same through to the saved draft.
  const relationships = useMemo(() => suggestRelationships(pickedTables), [step])
  const metrics = useMemo(() => suggestMetrics(pickedTables), [step])
  const dimensions = useMemo(() => suggestDimensions(pickedTables), [step])
  const kept = <T,>(items: Suggestion<T>[]) => items.filter((item) => !dropped.has(item.key))
  const keptRelationships = kept(relationships)
  const keptMetrics = kept(metrics)
  const keptDimensions = kept(dimensions)

  const reset = () => {
    setStep(0); setName(''); setDatabase(''); setSearch(''); setPicked(new Set()); setDropped(new Set())
  }
  const close = (next: boolean) => {
    onOpenChange(next)
    if (!next) reset()
  }

  const create = useMutation({
    mutationFn: () => {
      const draft = buildDraft({
        name: name.trim(), database: chosenDatabase, tables: pickedTables,
        relationships: keptRelationships.map((item) => item.value),
        metrics: keptMetrics.map((item) => item.value),
        dimensions: new Set(keptDimensions.map((item) => item.key)),
      })
      const { catalog, database: schema } = splitDatabase(chosenDatabase)
      return semanticViewsApi.create({
        name: name.trim(), database: catalog, schema_name: schema, definition: draftToOssieYaml(draft),
      })
    },
    onSuccess: (view) => {
      toast.success(`"${view.name}" saved as a draft. Check it, then publish it.`)
      void queryClient.invalidateQueries({ queryKey: ['intelligence', 'semantic'] })
      close(false)
      if (view.id) void navigate({ to: '/semantic-views/$viewId', params: { viewId: view.id } })
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const nameValid = NAME.test(name.trim())
  const columnsReady = pickedTables.every((table) => table.columns.length > 0)
  const canNext = step === 0 ? nameValid && picked.size > 0 && columnsReady
    : step === 2 ? keptMetrics.length > 0 : true
  const footLeft = step === 0 ? `${picked.size} ${picked.size === 1 ? 'table' : 'tables'} selected`
    : step === 1 ? `${keptRelationships.length} of ${relationships.length} joins kept`
    : step === 2 ? `${keptMetrics.length} metrics · ${keptDimensions.length} dimensions`
    : `Saved as a draft for you to check`

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent placement='top' className='top-16 flex max-h-[calc(100dvh-80px)] flex-col sm:max-w-[640px]'>
        <DialogHeader className='flex-row items-center gap-2.5 pb-0'>
          <IconTile icon={Layers} tone='lake' />
          <div className='flex min-w-0 flex-col gap-0.5'>
            <DialogTitle>New semantic view</DialogTitle>
            <DialogDescription>Pick the tables. LakeSpace then suggests metrics and dimensions for you to check.</DialogDescription>
          </div>
        </DialogHeader>
        <DialogSteps step={step} />
        <div className='-mx-5 -mt-px flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-5'>
          {step === 0 ? <>
            <div className='flex gap-2'>
              <label className='flex min-w-0 flex-1 flex-col gap-1.5'>
                <span className='type-caption text-ink-secondary'>Name</span>
                <Input value={name} placeholder='returns_analysis' aria-invalid={name !== '' && !nameValid}
                  onChange={(event) => setName(event.target.value)} />
              </label>
              <div className='flex min-w-0 flex-1 flex-col gap-1.5'>
                <span id='semantic-new-database' className='type-caption text-ink-secondary'>Database</span>
                <Select value={chosenDatabase} onValueChange={(next) => { setDatabase(next); setPicked(new Set()); setDropped(new Set()) }}>
                  <SelectTrigger aria-labelledby='semantic-new-database' className='w-full'><SelectValue placeholder='Choose a database' /></SelectTrigger>
                  <SelectContent>
                    {(databases.data ?? []).map((item) => <SelectItem key={item} value={item}>{item}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
            </div>
            {name !== '' && !nameValid ? <p className='-mt-2 type-caption text-status-danger'>Use letters, digits and underscores, starting with a letter.</p> : null}
            <div className='-mb-[3px] flex items-center gap-2'>
              <div className='relative min-w-0 flex-1'>
                <Search aria-hidden className='pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground' />
                <Input aria-label='Search tables' placeholder='Search tables' className='ps-8' value={search} onChange={(event) => setSearch(event.target.value)} />
              </div>
              <span className='shrink-0 type-caption text-muted-foreground'>Only tables {role} can read</span>
            </div>
            {tables.isPending && chosenDatabase ? <p className='type-caption text-muted-foreground'>Loading tables…</p>
              : tables.isError ? <p role='alert' className='type-caption text-status-danger'>Could not load the tables of {chosenDatabase}.</p>
              : <CheckList label='Tables' mono icon checked={picked} onToggle={(key) => setPicked((set) => toggled(set, key))}
                  empty={search ? 'No tables match.' : 'This database has no tables you can read.'}
                  items={shownTables.map((table) => {
                    const keys = keyColumns(columnsOf.get(table.name) ?? [])
                    const rows = rowsCaption(table.row_count)
                    return { key: table.name, label: table.name,
                      detail: [rows, keys.length ? `key ${keys.join(', ')}` : null].filter(Boolean).join(' · ') || null }
                  })} />}
            <p className='type-caption text-muted-foreground'>Masked columns stay masked for every role that queries this view.</p>
          </> : step === 1 ? <>
            <p className='type-body text-ink-secondary'>Joins found where one table holds another table's key. Keep the ones that are right.</p>
            <CheckList label='Relationships' mono checked={new Set(keptRelationships.map((item) => item.key))}
              onToggle={(key) => setDropped((set) => toggled(set, key))}
              empty='No joins found between these tables. A view can still use one table at a time.'
              items={relationships} />
          </> : step === 2 ? <>
            <p className='type-body-medium text-foreground'>Metrics</p>
            <CheckList label='Metrics' mono checked={new Set(keptMetrics.map((item) => item.key))}
              onToggle={(key) => setDropped((set) => toggled(set, key))}
              empty='No numbers or keys to measure in these tables.' items={metrics} />
            <p className='type-body-medium text-foreground'>Dimensions</p>
            <CheckList label='Dimensions' mono checked={new Set(keptDimensions.map((item) => item.key))}
              onToggle={(key) => setDropped((set) => toggled(set, key))}
              empty='No text or date columns to slice by.' items={dimensions} />
          </> : <dl className='grid grid-cols-[120px_1fr] gap-x-3 gap-y-2 rounded-[10px] border border-border p-3 type-body'>
            <dt className='text-muted-foreground'>Name</dt><dd className='type-mono'>{name.trim()}</dd>
            <dt className='text-muted-foreground'>Database</dt><dd>{chosenDatabase}</dd>
            <dt className='text-muted-foreground'>Tables</dt><dd className='type-mono'>{pickedTables.map((table) => table.name).join(', ')}</dd>
            <dt className='text-muted-foreground'>Joins</dt><dd>{keptRelationships.length}</dd>
            <dt className='text-muted-foreground'>Metrics</dt><dd>{keptMetrics.length}</dd>
            <dt className='text-muted-foreground'>Dimensions</dt><dd>{keptDimensions.length}</dd>
          </dl>}
        </div>
        <DialogFooter className='sm:justify-start'>
          <span className='type-caption text-muted-foreground'>{footLeft}</span>
          <span className='flex-1' />
          {step === 0 ? <Button variant='ghost' onClick={() => close(false)}>Cancel</Button>
            : <Button variant='ghost' onClick={() => setStep((value) => value - 1)}>Back</Button>}
          {step < STEPS.length - 1
            ? <Button disabled={!canNext} onClick={() => setStep((value) => value + 1)}>Next</Button>
            : <Button disabled={create.isPending} onClick={() => create.mutate()}>Create draft</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
