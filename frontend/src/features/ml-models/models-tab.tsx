import { useCallback, useEffect, useMemo, useState } from 'react'
import { Brain, ChartLine, Eye, Loader2, MoreHorizontal, Plus, Search, Trash2, Zap } from 'lucide-react'
import { toast } from 'sonner'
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
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { MetricCard } from '@/components/ui/metric-card'
import { StatusBadge } from '@/components/ui/status-badge'
import { Trend } from '@/components/ui/lake-kit'
import { api } from '@/lib/api-client'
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
import { ModelDrawer } from './model-drawer'
import {
  algorithmLabel,
  compactNumber,
  formatMetric,
  isTraining,
  lowerIsBetter,
  metricLabel,
  modelStatus,
  modelTypeLabel,
  primaryMetric,
  type ModelInfo,
} from './model-format'
import { listScopedAliases, type ScopedAlias } from './model-scope'
import { TrainModelDialog } from './train-model-dialog'

type Segment = 'all' | 'serving' | 'training'

/** SPEC Trend: the arrow and colour follow the sign of the change. */
const trendOf = (delta: number) => (delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat')

/** The best score across models that report the most common headline metric. */
function bestScore(models: ModelInfo[]) {
  const scored = models
    .map((m) => ({ model: m, metric: primaryMetric(m.latest_metrics) }))
    .filter((s): s is { model: ModelInfo; metric: { key: string; value: number } } => !!s.metric)
  if (scored.length === 0) return null
  const counts = new Map<string, number>()
  for (const s of scored) {
    const label = metricLabel(s.metric.key)
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  const label = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0]
  const same = scored.filter((s) => metricLabel(s.metric.key) === label)
  const lower = lowerIsBetter(same[0].metric.key)
  const best = same.reduce((a, b) =>
    (lower ? b.metric.value < a.metric.value : b.metric.value > a.metric.value) ? b : a
  )
  const prior = best.model.previous_metrics?.[best.metric.key]
  const delta = typeof prior === 'number' && Number.isFinite(prior) ? best.metric.value - prior : null
  return { label, value: best.metric.value, model: best.model, delta }
}

/**
 * 20 ML Models, Models tab: three summary cards and the model list rows.
 * Opening a row shows its versions (20b); Train model opens 20a.
 */
export function ModelsTab({
  trainOpen: trainOpenProp,
  onTrainOpenChange,
}: {
  trainOpen?: boolean
  onTrainOpenChange?: (open: boolean) => void
} = {}) {
  const [models, setModels] = useState<ModelInfo[]>([])
  const [aliases, setAliases] = useState<ScopedAlias[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [segment, setSegment] = useState<Segment>('all')

  const [trainOpenState, setTrainOpenState] = useState(false)
  const trainOpen = trainOpenProp ?? trainOpenState
  const setTrainOpen = onTrainOpenChange ?? setTrainOpenState

  const [openModel, setOpenModel] = useState<ModelInfo | null>(null)
  const [editing, setEditing] = useState<ModelInfo | null>(null)
  const [description, setDescription] = useState('')
  const [deleteDialog, setDeleteDialog] = useState<ModelInfo | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const fetchModels = useCallback(async () => {
    try {
      const res = await api.get<{ models: ModelInfo[]; count: number }>('/ml/models')
      setModels(res.models)
      setLoadError(null)
      try {
        setAliases(await listScopedAliases(res.models))
      } catch {
        setAliases([])
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to load ML models'
      setLoadError(message)
      toast.error(message)
    }
  }, [])

  useEffect(() => {
    fetchModels().finally(() => setLoading(false))
  }, [fetchModels])

  const servedVersions = useMemo(() => {
    const map = new Map<string, number[]>()
    for (const a of aliases) map.set(a.model_id, [...(map.get(a.model_id) ?? []), a.version])
    return map
  }, [aliases])

  const servingCount = models.filter((m) => servedVersions.has(m.model_id)).length
  const trainingCount = models.filter((m) => (m.training_version != null || isTraining(m.latest_status))).length
  const served = models.filter((model) => servedVersions.has(model.model_id))
  const endpointModels = served.filter((model) => model.endpoint_calls_7d).length
  const batchModels = served.filter((model) => model.batch_calls_7d).length
  const predictions = models.reduce((sum, model) => sum + (model.predictions_7d ?? 0), 0)
  const previous = models.reduce((sum, model) => sum + (model.previous_predictions_7d ?? 0), 0)
  const growth = previous ? Math.round(100 * (predictions - previous) / previous) : null
  const best = bestScore(models)

  const filtered = useMemo(() => {
    let result = models
    if (segment === 'serving') result = result.filter((m) => servedVersions.has(m.model_id))
    if (segment === 'training') result = result.filter((m) => (m.training_version != null || isTraining(m.latest_status)))
    const q = search.trim().toLowerCase()
    if (q) {
      result = result.filter((m) =>
        [
          m.model_name,
          m.description ?? '',
          m.model_type,
          modelTypeLabel(m.model_type),
          m.algorithm ?? '',
          algorithmLabel(m.algorithm),
          m.target_column ?? '',
          m.created_by ?? '',
        ].some((v) => v.toLowerCase().includes(q))
      )
    }
    return result
  }, [models, search, segment, servedVersions])

  useEffect(() => {
    if (!trainingCount) return
    const timer = window.setInterval(() => { if (!document.hidden) void fetchModels() }, 5000)
    return () => window.clearInterval(timer)
  }, [fetchModels, trainingCount])

  const saveDescription = async () => {
    if (!editing?.metadata_revision) return
    setSubmitting(true)
    try {
      await api.patch(`/ml/models/${encodeURIComponent(editing.model_id)}/description`, {
        description, expected_revision: editing.metadata_revision,
      })
      setEditing(null)
      await fetchModels()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not save description')
    } finally {
      setSubmitting(false)
    }
  }

  const handleDelete = async () => {
    if (!deleteDialog) return
    setSubmitting(true)
    try {
      await api.delete(`/ml/models/${deleteDialog.model_id}`)
      toast.success(`Model '${deleteDialog.model_name}' deleted`)
      setDeleteDialog(null)
      await fetchModels()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete model')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className='flex flex-col gap-4'>
      <div className='grid gap-3 md:grid-cols-3'>
        <MetricCard
          label='Serving'
          icon={Brain}
          tone='primary'
          value={loading ? '—' : servingCount}
          hint={
            `${endpointModels} ${endpointModels === 1 ? 'endpoint' : 'endpoints'} · ${batchModels} batch`
          }
        />
        <MetricCard
          label='Predictions'
          icon={Zap}
          tone='success'
          value={loading ? '—' : compactNumber(predictions)}
          trend={growth === null ? undefined : <Trend direction={trendOf(growth)} text={`${growth > 0 ? '+' : ''}${growth}%`} />}
          hint='Last 7 days'
        />
        <MetricCard
          label={best ? `Best ${best.label}` : 'Best score'}
          icon={ChartLine}
          className='[&>div:first-child>span]:bg-tile-teal-bg [&>div:first-child>span]:text-tile-teal'
          value={best ? formatMetric(best.value) : '—'}
          trend={best?.delta != null && <Trend direction={trendOf(best.delta)}
            text={`${best.delta > 0 ? '+' : ''}${formatMetric(best.delta)}`} />}
          hint={best ? `${best.model.model_name} v${best.model.latest_version ?? 1}` : 'No scored model yet'}
        />
      </div>

      <SectionHeading
        title='Models'
        right={
          <>
            <div className='relative w-[200px]'>
              <Search aria-hidden className='pointer-events-none absolute start-2 top-1/2 size-[13px] -translate-y-1/2 text-muted-foreground' />
              <Input
                type='search'
                aria-label='Search models'
                placeholder='Search models'
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className='h-[26px] rounded-(--radius-nav) border-shell ps-[27px]'
              />
            </div>
            <SegmentedFilter<Segment>
              label='Show models'
              value={segment}
              onChange={setSegment}
              items={[
                { value: 'all', label: 'All', count: models.length },
                { value: 'serving', label: 'Serving', count: servingCount },
                { value: 'training', label: 'Training', count: trainingCount },
              ]}
            />
          </>
        }
      />

      {loading ? (
        <SkeletonListRows label='Loading models' />
      ) : loadError && models.length === 0 ? (
        <EmptyState
          variant='error'
          icon={Brain}
          title='Models did not load'
          description={loadError}
          action={
            <Button variant='outline' onClick={() => fetchModels()}>
              Try again
            </Button>
          }
        />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={Brain}
          title={models.length === 0 ? 'No models trained yet' : 'No models match'}
          description={
            models.length === 0
              ? 'Train a classification or regression model from a SQL query.'
              : 'Clear the search or choose All to see every model.'
          }
          action={
            models.length === 0 ? (
              <Button variant='outline' onClick={() => setTrainOpen(true)}>
                <Plus />
                Train model
              </Button>
            ) : undefined
          }
        />
      ) : (
        <ListRows className='max-h-[226px] overflow-y-auto [&>[data-slot=list-row]]:shrink-0'>
          {filtered.map((model) => {
            const metric = primaryMetric(model.latest_metrics)
            const served = servedVersions.get(model.model_id)
            const training = model.training_version != null || isTraining(model.latest_status)
            const status = modelStatus(training ? "TRAINING" : model.latest_status, !!served)
            const version = model.training_version ?? (served?.length ? Math.max(...served) : (model.latest_version ?? 1))
            return (
              <ListRow
                key={model.model_id}
                role='button'
                tabIndex={0}
                aria-label={`Open ${model.model_name}`}
                onClick={() => setOpenModel(model)}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setOpenModel(model)
                  }
                }}
                selected={openModel?.model_id === model.model_id}
                tile={<IconTile icon={Brain} tone={toneFor(model.model_name)} />}
                name={model.model_name}
                description={model.description || `${modelTypeLabel(model.model_type)}${model.target_column ? ` · predicts ${model.target_column}` : ''}`}
                chip={
                  <ContextChip
                    label='Version'
                    value={`v${version} · ${training ? (model.training_percent == null ? 'training' : `training ${model.training_percent}%`) : algorithmLabel(model.algorithm).toLowerCase()}`}
                  />
                }
                stats={[
                  {
                    label: metric ? metricLabel(metric.key) : model.model_type === 'regression' ? 'R²' : 'Score',
                    value: metric ? formatMetric(metric.value) : '—',
                  },
                  { label: 'Calls · 7 d', value: model.endpoint_calls_7d ? compactNumber(model.endpoint_calls_7d) : model.batch_calls_7d ? 'Batch' : '—' },
                  { label: 'Latency', value: model.latency_ms == null ? '—' : `${model.latency_ms} ms` },
                ]}
                end={
                  <>
                    <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant='ghost' size='icon-sm' aria-label={`More for ${model.model_name}`}>
                          <MoreHorizontal />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align='end'>
                        <DropdownMenuItem onClick={() => setOpenModel(model)}>
                          <Eye />
                          View versions
                        </DropdownMenuItem>
                        {/* Only the owner changes or deletes a model; a shared one is used, not managed. */}
                        {!model.access || model.access === 'owner' ? <>
                          <DropdownMenuItem disabled={!model.metadata_revision} onClick={() => {
                            setEditing(model)
                            setDescription(model.description ?? '')
                          }}>Edit description</DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem variant='destructive' onClick={() => setDeleteDialog(model)}>
                            <Trash2 />
                            Delete model
                          </DropdownMenuItem>
                        </> : null}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </>
                }
              />
            )
          })}
        </ListRows>
      )}

      <TrainModelDialog
        open={trainOpen}
        onOpenChange={setTrainOpen}
        models={models}
        servingVersions={servedVersions}
        onTrained={async (compare) => { await fetchModels(); if (compare) setOpenModel(compare) }}
      />

      <ModelDrawer
        model={openModel}
        aliases={aliases}
        onOpenChange={(open) => !open && setOpenModel(null)}
        onDeployed={fetchModels}
      />

      <Dialog open={!!editing} onOpenChange={open => { if (!open) setEditing(null) }}>
        <DialogContent>
          <DialogHeader><DialogTitle>Edit description</DialogTitle>
            <DialogDescription>{editing?.model_name}</DialogDescription></DialogHeader>
          <Input aria-label="Model description" maxLength={512} value={description}
            onChange={event => setDescription(event.target.value)} />
          <DialogFooter>
            <Button variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
            <Button disabled={submitting} onClick={() => void saveDescription()}>Save description</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={!!deleteDialog} onOpenChange={(open) => !open && setDeleteDialog(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete model</DialogTitle>
            <DialogDescription>
              Delete {deleteDialog?.model_name} and all its versions? Aliases that point at it are removed too.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant='ghost' onClick={() => setDeleteDialog(null)}>
              Cancel
            </Button>
            <Button variant='destructive' onClick={handleDelete} disabled={submitting}>
              {submitting ? <Loader2 className='animate-spin' /> : null}
              Delete model
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
