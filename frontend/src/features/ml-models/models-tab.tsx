import { useCallback, useEffect, useMemo, useState } from 'react'
import { Brain, ChartLine, Eye, Loader2, MoreHorizontal, Plus, Trash2, Zap } from 'lucide-react'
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
  return { label, value: best.metric.value, model: best.model }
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
  const trainingCount = models.filter((m) => isTraining(m.latest_status)).length
  const readyCount = models.filter((m) => m.latest_status?.toLowerCase() === 'ready').length
  const failedCount = models.filter((m) => m.latest_status?.toLowerCase() === 'failed').length
  const databases = new Set(aliases.map((a) => a.database_name ?? '')).size
  const best = bestScore(models)

  const filtered = useMemo(() => {
    let result = models
    if (segment === 'serving') result = result.filter((m) => servedVersions.has(m.model_id))
    if (segment === 'training') result = result.filter((m) => isTraining(m.latest_status))
    const q = search.trim().toLowerCase()
    if (q) {
      result = result.filter((m) =>
        [
          m.model_name,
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
            aliases.length
              ? `${aliases.length} ${aliases.length === 1 ? 'alias' : 'aliases'} · ${databases} ${databases === 1 ? 'database' : 'databases'}`
              : 'No alias points at a model yet'
          }
        />
        <MetricCard
          label='Ready'
          icon={Zap}
          tone='success'
          value={loading ? '—' : readyCount}
          hint={`${trainingCount} training · ${failedCount} failed`}
        />
        <MetricCard
          label={best ? `Best ${best.label}` : 'Best score'}
          icon={ChartLine}
          className='[&>div:first-child>span]:bg-tile-teal-bg [&>div:first-child>span]:text-tile-teal'
          value={best ? formatMetric(best.value) : '—'}
          hint={best ? `${best.model.model_name} v${best.model.latest_version ?? 1}` : 'No scored model yet'}
        />
      </div>

      <SectionHeading
        title='Models'
        right={
          <>
            <Input
              type='search'
              aria-label='Search models'
              placeholder='Search models'
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className='h-[26px] w-[200px]'
            />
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
        <ListRows>
          {filtered.map((model) => {
            const metric = primaryMetric(model.latest_metrics)
            const served = servedVersions.get(model.model_id)
            const status = modelStatus(model.latest_status, !!served)
            const training = isTraining(model.latest_status)
            const version = served?.length ? Math.max(...served) : (model.latest_version ?? 1)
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
                description={`${modelTypeLabel(model.model_type)}${model.target_column ? ` · predicts ${model.target_column}` : ''}`}
                chip={
                  <ContextChip
                    label='Version'
                    value={`v${version} · ${training ? 'training' : algorithmLabel(model.algorithm).toLowerCase()}`}
                  />
                }
                stats={[
                  {
                    label: metric ? metricLabel(metric.key) : 'Score',
                    value: metric ? formatMetric(metric.value) : '—',
                  },
                  { label: 'Rows', value: compactNumber(model.training_rows) },
                  { label: 'Features', value: model.feature_columns?.length ?? '—' },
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
                        <DropdownMenuSeparator />
                        <DropdownMenuItem variant='destructive' onClick={() => setDeleteDialog(model)}>
                          <Trash2 />
                          Delete model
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

      <TrainModelDialog
        open={trainOpen}
        onOpenChange={setTrainOpen}
        models={models}
        onTrained={fetchModels}
      />

      <ModelDrawer
        model={openModel}
        aliases={aliases}
        onOpenChange={(open) => !open && setOpenModel(null)}
        onDeployed={fetchModels}
      />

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
