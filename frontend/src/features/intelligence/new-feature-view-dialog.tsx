import { formatDuration } from '@/lib/format'
import { useMemo, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Boxes } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { api } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import { IconTile } from './lake-kit'
import { RelationField } from './metadata-fields'
import { DialogSteps } from './new-semantic-view-dialog'
import { REFRESH_CHOICES, featureStoreApi, type FeatureEntity, type SourcePreview } from './feature-store-api'

const STEPS = ['Source', 'Features', 'Serving'] as const
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const TIME_TYPES = /^(DATE|DATETIME|TIMESTAMP)/i
const TEXT_TYPES = /^(VARCHAR|CHAR|STRING|TEXT|JSON)/i
const STALE = [
  { value: '3600', label: 'After 1 hour' }, { value: '21600', label: 'After 6 hours' },
  { value: '86400', label: 'After 1 day' }, { value: '259200', label: 'After 3 days' },
]
const KEEP = [
  { value: '86400', label: '1 day' }, { value: '604800', label: '7 days' }, { value: '2592000', label: '30 days' },
]

/**
 * Frame 19c: New feature view in three steps. Source picks the table and
 * reads its columns as the active role; Features names the view, picks its
 * entity, the columns to keep, the timestamp and the refresh; Serving says
 * when values count as stale and how long lookups keep them. Create builds
 * the first version and serves it.
 */
export function NewFeatureViewDialog({ open, onOpenChange, entities }: {
  open: boolean; onOpenChange: (open: boolean) => void; entities: FeatureEntity[]
}) {
  const queryClient = useQueryClient()
  const role = useAuthStore((state) => state.auth.user?.activeRole) ?? ''
  const [step, setStep] = useState(0)
  const [source, setSource] = useState('')
  const [name, setName] = useState('')
  const [entityId, setEntityId] = useState('')
  const [dropped, setDropped] = useState<Set<string>>(new Set())
  const [timestamp, setTimestamp] = useState('')
  const [refresh, setRefresh] = useState('60')
  const [stale, setStale] = useState('86400')
  const [keep, setKeep] = useState('604800')
  const preview = useMutation({
    mutationFn: (relation: string) => featureStoreApi.preview(relation),
    onSuccess: (result) => {
      const names = new Set(result.columns.map((column) => column.name.toLowerCase()))
      const fits = entities.filter((item) => (item.relation === null || item.relation === result.relation)
        && item.key_columns.every((key) => names.has(key.toLowerCase())))
      setEntityId((current) => fits.some((item) => item.id === current) ? current
        : (fits.find((item) => item.relation === result.relation) ?? fits[0])?.id ?? '')
      setTimestamp(result.columns.find((column) => TIME_TYPES.test(column.type))?.name ?? '')
      setDropped(new Set(result.columns.filter((column) => TEXT_TYPES.test(column.type)).map((column) => column.name)))
      setStep(1)
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const columns = useMemo(() => preview.data?.columns ?? [], [preview.data])
  const eligible = useMemo(() => {
    const names = new Set(columns.map((column) => column.name.toLowerCase()))
    return entities.filter((item) => (item.relation === null || item.relation === preview.data?.relation)
      && item.key_columns.every((key) => names.has(key.toLowerCase())))
  }, [entities, columns, preview.data])
  const entity = eligible.find((item) => item.id === entityId)
  const keys = new Set((entity?.key_columns ?? []).map((key) => key.toLowerCase()))
  const candidates = columns.filter((column) => !keys.has(column.name.toLowerCase()) && column.name !== timestamp)
  const kept = candidates.filter((column) => !dropped.has(column.name))
  const choice = REFRESH_CHOICES.find((item) => item.value === refresh) ?? REFRESH_CHOICES[2]

  const reset = () => {
    setStep(0); setSource(''); setName(''); setEntityId(''); setDropped(new Set()); setTimestamp('')
    setRefresh('60'); setStale('86400'); setKeep('604800'); preview.reset()
  }
  const close = (next: boolean) => {
    onOpenChange(next)
    if (!next) reset()
  }
  const create = useMutation({
    mutationFn: () => api.post('/features/views', {
      name: name.trim(), entity_id: entityId, source_relation: preview.data?.relation,
      event_timestamp: timestamp, feature_columns: kept.map((column) => column.name),
      freshness_seconds: Number(stale), ttl_seconds: Number(keep), schedule: choice.schedule,
    }),
    onSuccess: () => {
      toast.success(`${name.trim()} built and now serves its first version`)
      void queryClient.invalidateQueries({ queryKey: ['intelligence'] })
      close(false)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const nameValid = NAME.test(name.trim())
  const canNext = step === 0 ? Boolean(source) && !preview.isPending
    : step === 1 ? nameValid && Boolean(entity) && Boolean(timestamp) && kept.length > 0 : true
  const ranAs = preview.data ? `Preview ran as ${preview.data.as_role ?? role} · ${formatDuration(preview.data.elapsed_ms)}` : ''
  const footLeft = step === 0 ? `Columns are read as ${role || 'your role'}` : step === 1 ? ranAs
    : `Builds the first version as ${role || 'your role'}`

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent placement='top' className='top-14 flex max-h-[calc(100dvh-72px)] flex-col sm:max-w-[680px]'>
        <DialogHeader className='flex-row items-center gap-2.5 pb-0'>
          <IconTile icon={Boxes} tone='lake' />
          <div className='flex min-w-0 flex-col gap-0.5'>
            <DialogTitle>New feature view</DialogTitle>
            <DialogDescription>A set of features computed by one query, for one entity.</DialogDescription>
          </div>
        </DialogHeader>
        <DialogSteps step={step} labels={STEPS} />
        <div className='-mx-5 -mt-px flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-5'>
          {step === 0 ? <>
            <RelationField label='Source table' value={source} onChange={setSource} />
            <p className='type-caption text-muted-foreground'>Each row needs the entity&apos;s key and a date or time column. Next reads the columns and one sample row.</p>
          </> : step === 1 ? <FeaturesStep name={name} onName={setName} nameValid={nameValid}
              entityId={entityId} onEntity={setEntityId} eligible={eligible}
              candidates={candidates} dropped={dropped} onToggle={(column) => setDropped((set) => {
                const next = new Set(set)
                if (next.has(column)) next.delete(column)
                else next.add(column)
                return next
              })}
              columns={columns} timestamp={timestamp} onTimestamp={setTimestamp}
              refresh={refresh} onRefresh={setRefresh} />
          : <>
            <div className='flex gap-2'>
              <Choice label='Values are stale' value={stale} onChange={setStale} options={STALE} />
              <Choice label='Lookups keep values for' value={keep} onChange={setKeep} options={KEEP} />
            </div>
            <dl className='grid grid-cols-[120px_1fr] gap-x-3 gap-y-2 rounded-[10px] border border-border p-3 type-body'>
              <dt className='text-muted-foreground'>Name</dt><dd className='type-mono'>{name.trim()}</dd>
              <dt className='text-muted-foreground'>Source</dt><dd className='type-mono'>{preview.data?.relation}</dd>
              <dt className='text-muted-foreground'>Entity</dt><dd>{entity ? `${entity.name} · ${entity.key_columns.join(', ')}` : '—'}</dd>
              <dt className='text-muted-foreground'>Features</dt><dd className='type-mono'>{kept.map((column) => column.name).join(', ')}</dd>
              <dt className='text-muted-foreground'>Refresh</dt><dd>{choice.label}</dd>
            </dl>
            <p className='type-caption text-muted-foreground'>A Feature Group serves the view online. Open the view after it is built to add it to one.</p>
          </>}
        </div>
        <DialogFooter className='sm:justify-start'>
          <span className='type-caption text-muted-foreground'>{footLeft}</span>
          <span className='flex-1' />
          {step === 0 ? <Button variant='ghost' onClick={() => close(false)}>Cancel</Button>
            : <Button variant='ghost' onClick={() => setStep((value) => value - 1)}>Back</Button>}
          {step === 0 ? <Button disabled={!canNext} onClick={() => preview.mutate(source)}>{preview.isPending ? 'Reading…' : 'Next'}</Button>
            : step === 1 ? <Button disabled={!canNext} onClick={() => setStep(2)}>Next</Button>
            : <Button disabled={create.isPending} onClick={() => create.mutate()}>{create.isPending ? 'Building…' : 'Create feature view'}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function FeaturesStep({ name, onName, nameValid, entityId, onEntity, eligible, candidates, dropped, onToggle,
  columns, timestamp, onTimestamp, refresh, onRefresh }: {
  name: string; onName: (value: string) => void; nameValid: boolean
  entityId: string; onEntity: (value: string) => void; eligible: FeatureEntity[]
  candidates: SourcePreview['columns']; dropped: Set<string>; onToggle: (column: string) => void
  columns: SourcePreview['columns']; timestamp: string; onTimestamp: (value: string) => void
  refresh: string; onRefresh: (value: string) => void
}) {
  const times = columns.filter((column) => TIME_TYPES.test(column.type))
  return <>
    <div className='flex gap-2'>
      <label className='flex min-w-0 flex-1 flex-col gap-1.5'>
        <span className='type-caption text-ink-secondary'>Name</span>
        <Input value={name} placeholder='customer_support_v1' aria-invalid={name !== '' && !nameValid}
          onChange={(event) => onName(event.target.value)} />
      </label>
      <Choice label='Entity' value={entityId} onChange={onEntity} placeholder='Choose an entity'
        options={eligible.map((item) => ({ value: item.id, label: `${item.name} · ${item.key_columns.join(', ')}` }))} />
    </div>
    {name !== '' && !nameValid ? <p className='-mt-2 type-caption text-status-danger'>Use letters, digits and underscores, starting with a letter.</p> : null}
    {eligible.length === 0 ? <p role='alert' className='type-caption text-status-danger'>No entity has its keys in this table. Create one under Entities first.</p> : null}
    <p className='type-caption text-ink-secondary'>The query returns {candidates.length} {candidates.length === 1 ? 'column' : 'columns'}. Choose the ones to keep as features.</p>
    <div className='overflow-hidden rounded-xl border border-border'>
      <table aria-label='Columns' className='w-full table-fixed border-separate border-spacing-0'>
        <colgroup><col style={{ width: 40 }} /><col style={{ width: 190 }} /><col style={{ width: 90 }} /><col /><col style={{ width: 80 }} /></colgroup>
        <thead>
          <tr className='[&>th]:h-[30px] [&>th]:border-b [&>th]:border-border [&>th]:px-2.5 [&>th]:type-caption [&>th]:font-normal [&>th]:text-muted-foreground'>
            <th scope='col'><span className='sr-only'>Keep</span></th>
            <th scope='col' className='text-start'>Column</th>
            <th scope='col' className='text-start'>Type</th>
            <th scope='col' className='text-start'>Description</th>
            <th scope='col' className='text-end'>Sample</th>
          </tr>
        </thead>
        <tbody>
          {candidates.map((column) => {
            const on = !dropped.has(column.name)
            return <tr key={column.name} className='group/row [&>td]:h-8 [&>td]:border-b [&>td]:border-divider [&>td]:px-2.5 [&>td]:align-middle group-last/row:[&>td]:border-b-0'>
              <td><Checkbox checked={on} onCheckedChange={() => onToggle(column.name)} aria-label={`Keep ${column.name}`} /></td>
              <td className='truncate type-mono'>{column.name}</td>
              <td className='type-body'>{column.type}</td>
              <td className='truncate type-body'>{column.description ?? <span className='text-muted-foreground'>—</span>}</td>
              <td className={cn('truncate text-end type-body tabular-nums', column.sample === null && 'text-muted-foreground')}>
                {column.sample ?? '—'}</td>
            </tr>
          })}
        </tbody>
      </table>
    </div>
    <div className='flex gap-2'>
      <Choice label='Timestamp column' value={timestamp} onChange={onTimestamp} placeholder='Choose a date column'
        options={times.map((column) => ({ value: column.name, label: column.name }))}
        hint='Keeps training data correct at each point in time.' />
      <Choice label='Refresh' value={refresh} onChange={onRefresh}
        options={REFRESH_CHOICES} />
    </div>
  </>
}

function Choice({ label, value, onChange, options, placeholder, hint }: {
  label: string; value: string; onChange: (value: string) => void
  options: { value: string; label: string }[]; placeholder?: string; hint?: string
}) {
  const id = `feature-${label.toLowerCase().replace(/[^a-z]+/g, '-')}`
  return (
    <div className='flex min-w-0 flex-1 flex-col gap-1.5'>
      <span id={id} className='type-caption text-ink-secondary'>{label}</span>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger aria-labelledby={id} className='w-full'><SelectValue placeholder={placeholder} /></SelectTrigger>
        <SelectContent>
          {options.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
        </SelectContent>
      </Select>
      {hint ? <p className='type-caption text-muted-foreground'>{hint}</p> : null}
    </div>
  )
}
