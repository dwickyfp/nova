import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Boxes } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { StateBadge } from '@/components/ui/status-badge'
import { api } from '@/lib/api-client'
import { ColumnField, RelationField } from './metadata-fields'
import { useRelationColumns } from './use-relation-columns'
import { IconTile, toneFor } from './lake-kit'
import {
  featureStoreApi,
  refreshChoices,
  refreshValue,
  type FeatureEntity,
  type FeatureSchedule,
  type FeatureViewRow,
} from './feature-store-api'

type ViewDetail = {
  name: string
  entity_id: string
  source_relation: string
  feature_columns: string[]
  active_version: number | null
  status: string
  schedule: FeatureSchedule
}
type FeatureGroup = { name: string; entity_id: string; active_version: number | null; status: string }

/**
 * A Feature View's drawer: its source and features, a refresh that serves
 * the new version, its schedule, and the Feature Groups of its entity, where
 * a group is created from this view, looked up and trained from.
 */
export function FeatureViewSheet({ name, onClose, epoch, entities, views }: {
  name: string; onClose: () => void; epoch: number; entities: FeatureEntity[]; views: FeatureViewRow[]
}) {
  const queryClient = useQueryClient()
  const detail = useQuery({
    queryKey: ['intelligence', 'feature-view', name, epoch],
    queryFn: () => api.get<ViewDetail>(`/features/views/${encodeURIComponent(name)}`),
    enabled: Boolean(name),
  })
  const groups = useQuery({
    queryKey: ['intelligence', 'feature-groups', epoch],
    queryFn: () => api.get<FeatureGroup[]>('/features/groups'),
    enabled: Boolean(name),
  })
  const view = detail.data
  const entity = entities.find((item) => item.id === view?.entity_id)
  const done = (message: string) => {
    toast.success(message)
    void queryClient.invalidateQueries({ queryKey: ['intelligence'] })
  }
  const failed = (error: Error) => toast.error(error.message)
  const refresh = useMutation({
    mutationFn: () => featureStoreApi.runAgain(name),
    onSuccess: (result) => done(`Version ${result.version} built and now serves`),
    onError: (error: Error) => { failed(error); void queryClient.invalidateQueries({ queryKey: ['intelligence'] }) },
  })
  const schedule = useMutation({
    mutationFn: (next: FeatureSchedule) => featureStoreApi.setSchedule(name, next),
    onSuccess: () => done('Refresh schedule saved'),
    onError: failed,
  })
  const row = views.find((item) => item.name === name)
  const entityGroups = (groups.data ?? []).filter((group) => group.entity_id === view?.entity_id)

  return (
    <Sheet open={Boolean(name)} onOpenChange={(open) => { if (!open) onClose() }}>
      <SheetContent className='flex w-full flex-col gap-0 sm:max-w-[520px]'>
        <SheetHeader className='flex-row items-center gap-2.5'>
          <IconTile icon={Boxes} tone={toneFor(name)} />
          <div className='flex min-w-0 flex-col gap-0.5'>
            <SheetTitle className='truncate'>{name}</SheetTitle>
            <SheetDescription>{entity ? `Feature view · ${entity.name}` : 'Feature view'}</SheetDescription>
          </div>
        </SheetHeader>
        <div className='flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-[18px] py-4'>
          {detail.isPending ? <p className='type-caption text-muted-foreground'>Loading the feature view…</p>
            : detail.isError || !view ? <p role='alert' className='type-body text-status-danger'>Could not load this feature view.</p>
            : <>
              <dl className='grid grid-cols-[110px_1fr] gap-x-3 gap-y-2 type-body'>
                <dt className='text-muted-foreground'>Source</dt><dd className='type-mono'>{view.source_relation}</dd>
                <dt className='text-muted-foreground'>Features</dt><dd className='type-mono'>{view.feature_columns.join(', ')}</dd>
                <dt className='text-muted-foreground'>Serving</dt><dd>{view.active_version ? `Version ${view.active_version}` : 'No version yet'}</dd>
                <dt className='text-muted-foreground'>Owner</dt><dd>{row?.owner ?? '—'}</dd>
              </dl>
              <div className='flex flex-wrap items-end gap-2'>
                <div className='flex min-w-[220px] flex-1 flex-col gap-1.5'>
                  <span id='feature-refresh' className='type-caption text-ink-secondary'>Refresh</span>
                  <Select value={refreshValue(view.schedule)} disabled={schedule.isPending}
                    onValueChange={(value) => schedule.mutate(refreshChoices(view.schedule).find((choice) => choice.value === value)?.schedule ?? null)}>
                    <SelectTrigger aria-labelledby='feature-refresh' className='w-full'><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {refreshChoices(view.schedule).map((choice) => <SelectItem key={choice.value} value={choice.value}>{choice.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
                <Button variant='outline' disabled={refresh.isPending} onClick={() => refresh.mutate()}>Refresh now</Button>
              </div>
              <GroupsPanel view={view} entity={entity} groups={entityGroups} loading={groups.isPending}
                error={groups.isError} onDone={done} onFailed={failed} />
            </>}
        </div>
      </SheetContent>
    </Sheet>
  )
}

function GroupsPanel({ view, entity, groups, loading, error, onDone, onFailed }: {
  view: ViewDetail; entity: FeatureEntity | undefined; groups: FeatureGroup[]; loading: boolean; error: boolean
  onDone: (message: string) => void; onFailed: (error: Error) => void
}) {
  const [groupName, setGroupName] = useState('')
  const [selected, setSelected] = useState('')
  const [lookup, setLookup] = useState<Record<string, string>>({})
  const [result, setResult] = useState<unknown>(null)
  const [labelRelation, setLabelRelation] = useState('')
  const [labelTimestamp, setLabelTimestamp] = useState('')
  const [target, setTarget] = useState('')
  const [modelName, setModelName] = useState('')
  const [modelType, setModelType] = useState<'classification' | 'regression'>('classification')
  const labelColumns = useRelationColumns(labelRelation).data?.columns.map((column) => column.name) ?? []
  const keys = entity?.key_columns ?? []
  const create = useMutation({
    mutationFn: () => api.post('/features/groups', {
      name: groupName.trim(), entity_id: view.entity_id,
      members: [{ view_name: view.name, version: view.active_version }],
    }),
    onSuccess: () => { onDone('Feature Group created'); setSelected(groupName.trim()); setGroupName('') },
    onError: onFailed,
  })
  const find = useMutation({
    mutationFn: () => api.post(`/features/groups/${encodeURIComponent(selected)}/lookup`, {
      entity_key: Object.fromEntries(keys.map((column) => [column, lookup[column]?.trim() ?? ''])),
    }),
    onSuccess: setResult,
    onError: onFailed,
  })
  const train = useMutation({
    mutationFn: () => api.post(`/features/groups/${encodeURIComponent(selected)}/train`, {
      label_relation: labelRelation, entity_keys: keys, event_timestamp: labelTimestamp,
      label_columns: [target], model_name: modelName, model_type: modelType, target_column: target,
    }),
    onSuccess: () => onDone('Model trained from the Feature Group'),
    onError: onFailed,
  })
  return (
    <section aria-label='Feature Groups' className='flex flex-col gap-3 border-t border-border pt-4'>
      <div>
        <h3 className='type-title-section'>Feature Groups</h3>
        <p className='type-caption text-muted-foreground'>Live views combined for one entity. Pick a group to look up values or train a model.</p>
      </div>
      {loading ? <p className='type-caption text-muted-foreground'>Loading groups…</p>
        : error ? <p role='alert' className='type-caption text-status-danger'>Could not load Feature Groups.</p>
        : groups.length === 0 ? <p className='type-caption text-muted-foreground'>No group uses this entity yet.</p>
        : <ul className='flex flex-col gap-1.5'>
          {groups.map((group) => <li key={group.name}>
            <button type='button' aria-current={selected === group.name ? 'true' : undefined}
              onClick={() => { setSelected(group.name); setLookup({}); setResult(null) }}
              className='flex h-9 w-full items-center gap-2 rounded-lg border border-border px-3 text-start outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring aria-[current=true]:border-lake aria-[current=true]:bg-selected'>
              <span className='min-w-0 flex-1 truncate type-body-medium'>{group.name}</span>
              <span className='type-caption text-muted-foreground'>{group.active_version ? `Version ${group.active_version}` : 'No live version'}</span>
              <StateBadge status={group.status} />
            </button>
          </li>)}
        </ul>}
      <div className='flex items-end gap-2'>
        <label className='flex min-w-0 flex-1 flex-col gap-1.5'>
          <span className='type-caption text-ink-secondary'>New group from this view</span>
          <Input value={groupName} placeholder='customer_features' onChange={(event) => setGroupName(event.target.value)} />
        </label>
        <Button variant='outline' disabled={!groupName.trim() || !view.active_version || create.isPending}
          onClick={() => create.mutate()}>Create group</Button>
      </div>
      {!view.active_version ? <p className='type-caption text-muted-foreground'>A group needs a built version of this view.</p> : null}
      {selected ? <div className='flex flex-col gap-3 rounded-xl border border-border p-3'>
        <h4 className='type-body-medium'>Look up {selected}</h4>
        <p className='type-caption text-muted-foreground'>Enter every key of one record to see its stored values.</p>
        {keys.map((column) => <label key={column} className='flex flex-col gap-1.5'>
          <span className='type-caption text-ink-secondary'>{column}</span>
          <Input value={lookup[column] ?? ''} onChange={(event) => setLookup((current) => ({ ...current, [column]: event.target.value }))} />
        </label>)}
        <Button className='self-start' disabled={!keys.length || keys.some((column) => !lookup[column]?.trim()) || find.isPending}
          onClick={() => find.mutate()}>Look up</Button>
        {result !== null ? <pre className='overflow-x-auto rounded-md bg-muted p-3 type-mono'>{JSON.stringify(result, null, 2)}</pre> : null}
        <div className='flex flex-col gap-3 border-t border-border pt-3'>
          <h4 className='type-body-medium'>Train a model</h4>
          <p className='type-caption text-muted-foreground'>Choose a table with known outcomes. Its timestamp matches past feature values to each outcome.</p>
          <RelationField label='Label table' value={labelRelation}
            onChange={(next) => { setLabelRelation(next); setLabelTimestamp(''); setTarget('') }} />
          <ColumnField label='Label timestamp column' value={labelTimestamp} onChange={setLabelTimestamp} options={labelColumns} />
          <ColumnField label='Target column' value={target} onChange={setTarget}
            options={labelColumns.filter((column) => column !== labelTimestamp && !keys.includes(column))} />
          <label className='flex flex-col gap-1.5'>
            <span className='type-caption text-ink-secondary'>Model name</span>
            <Input value={modelName} onChange={(event) => setModelName(event.target.value)} />
          </label>
          <div className='flex flex-col gap-1.5'>
            <span id='feature-model-type' className='type-caption text-ink-secondary'>Model type</span>
            <Select value={modelType} onValueChange={(value) => setModelType(value as typeof modelType)}>
              <SelectTrigger aria-labelledby='feature-model-type' className='w-full'><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value='classification'>Classification</SelectItem>
                <SelectItem value='regression'>Regression</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <Button className='self-start' disabled={!labelRelation || !labelTimestamp || !target || !modelName || train.isPending}
            onClick={() => train.mutate()}>Train model</Button>
        </div>
      </div> : null}
    </section>
  )
}
