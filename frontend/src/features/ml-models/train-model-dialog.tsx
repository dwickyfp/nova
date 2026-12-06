import { useEffect, useMemo, useState } from 'react'
import { Brain, ChartLine, Check, CircleCheck, Hash, Loader2 } from 'lucide-react'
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
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { api } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import { IconTile } from '@/features/intelligence/lake-kit'
import {
  algorithmLabel,
  formatMetric,
  metricLabel,
  primaryMetric,
  type ModelInfo,
} from './model-format'

type ModelType = 'classification' | 'regression' | 'forecast'

type TrainResponse = {
  model_id: string
  model_name: string
  model_type: string
  algorithm: string
  version: number
  status: string
  training_rows: number
  feature_columns: string[]
  metrics: Record<string, unknown>
  message: string | null
}

// The algorithms the training engine accepts; anything else fails training.
const ALGORITHMS: { value: string; label: string; only?: ModelType }[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'gradient_boost', label: 'Gradient boosting' },
  { value: 'random_forest', label: 'Random forest' },
  { value: 'extra_trees', label: 'Extra trees' },
  { value: 'logistic', label: 'Logistic', only: 'classification' },
  { value: 'linear', label: 'Linear', only: 'regression' },
]

const METRICS = { classification: ['roc_auc', 'accuracy', 'f1'], regression: ['rmse', 'mae', 'r2'] }

const STEPS = ['Data', 'Model', 'Review'] as const

const emptyForm = {
  model_name: '',
  model_type: 'classification' as ModelType,
  algorithm: 'auto',
  training_sql: '',
  target_column: '',
  feature_columns: '',
  test_size: '0.15',
  group_column: '', metric: 'roc_auc', timestamp_column: '', horizon: '7', frequency: '', compare: true,
  hyperparameters: '',
  database_name: '',
}

type Form = typeof emptyForm

function parseHyperparameters(raw: string): Record<string, unknown> | null | 'invalid' {
  if (!raw.trim()) return null
  try {
    const value = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : 'invalid'
  } catch {
    return 'invalid'
  }
}

function splitColumns(raw: string): string[] {
  return raw
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean)
}

/**
 * 20a "Train a model": a three-step dialog (Data, Model, Review) that posts
 * the same request as before to `/ml/train`.
 */
export function TrainModelDialog({
  open,
  onOpenChange,
  models,
  onTrained,
  servingVersions,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  models: ModelInfo[]
  onTrained: (compare?: ModelInfo) => void | Promise<void>
  servingVersions: Map<string, number[]>
}) {
  const [step, setStep] = useState(0)
  const [form, setForm] = useState<Form>({ ...emptyForm })
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (open) {
      setStep(0)
      setForm({ ...emptyForm })
    }
  }, [open])

  const set = <K extends keyof Form>(key: K, value: Form[K]) =>
    setForm((f) => ({ ...f, [key]: value }))

  // Training under an existing name in the same database adds a version.
  const existing = useMemo(() => {
    const name = form.model_name.trim()
    if (!name) return null
    const db = form.database_name.trim() || null
    return models.find((m) => m.model_name === name && (m.database_name || null) === db) ?? null
  }, [models, form.model_name, form.database_name])

  const nextVersion = existing ? (existing.latest_version ?? 0) + 1 : 1
  const versionLabel = existing ? `v${nextVersion} · new version` : 'v1 · new model'
  const servingVersion = existing ? servingVersions.get(existing.model_id)?.[0] : null
  const existingMetric = existing && existing.latest_version === servingVersion ? primaryMetric(existing.latest_metrics) : null

  const duration = existing?.latest_training_duration_ms
  const estimate = duration && duration > 0
    ? `About ${Math.max(1, Math.round(duration / 60000))} min on CPU`
    : 'No estimate yet'
  const testShare = Math.round((parseFloat(form.test_size) || 0.2) * 100)
  const features = splitColumns(form.feature_columns)
  const hyper = parseHyperparameters(form.hyperparameters)

  const validate = (index: number): string | null => {
    if (index === 0) {
      if (!form.training_sql.trim()) return 'Training SQL query is required'
      if (!form.target_column.trim()) return 'Target column is required'
    }
    if (index === 1) {
      if (!form.model_name.trim()) return 'Model name is required'
      if (form.model_type === 'forecast' && (!form.timestamp_column.trim() || !Number.isInteger(Number(form.horizon)) || Number(form.horizon) < 1)) return 'Choose a timestamp column and a positive forecast horizon'
      if (hyper === 'invalid') return 'Hyperparameters must be a JSON object'
    }
    return null
  }

  const next = () => {
    const error = validate(step)
    if (error) {
      toast.error(error)
      return
    }
    setStep((s) => Math.min(s + 1, STEPS.length - 1))
  }

  const train = async () => {
    const error = validate(0) ?? validate(1)
    if (error) {
      toast.error(error)
      return
    }
    setSubmitting(true)
    try {
      const body: Record<string, unknown> = {
        model_name: form.model_name.trim(),
        model_type: form.model_type,
        algorithm: form.algorithm,
        training_sql: form.training_sql.trim(),
        target_column: form.target_column.trim(),
        test_size: parseFloat(form.test_size) || 0.2,
      }
      if (form.model_type === 'forecast') {
        body.timestamp_column = form.timestamp_column.trim()
        body.horizon = Number(form.horizon)
        if (form.frequency.trim()) body.frequency = form.frequency.trim()
      } else {
        body.validation_size = 0.15
        body.metric = form.metric
        if (form.group_column.trim()) body.group_column = form.group_column.trim()
      }
      if (features.length) body.feature_columns = features
      if (hyper && hyper !== 'invalid') body.hyperparameters = hyper
      if (form.database_name.trim()) body.database_name = form.database_name.trim()

      const result = await api.post<TrainResponse>('/ml/train', body)
      const metric = primaryMetric(result.metrics)
      toast.success(
        `Trained ${result.model_name} v${result.version} on ${result.training_rows.toLocaleString()} rows` +
          (metric ? `, ${metricLabel(metric.key)} ${formatMetric(metric.value)}` : '')
      )
      onOpenChange(false)
      await onTrained(form.compare && existing && servingVersion ? existing : undefined)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to train model')
    } finally {
      setSubmitting(false)
    }
  }

  const algorithms = form.model_type === 'forecast' ? [{ value: 'auto', label: 'Auto' }] : ALGORITHMS.filter((a) => !a.only || a.only === form.model_type)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent placement='top' className='sm:top-14 max-h-[calc(100dvh-72px)] grid-rows-[auto_auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0 sm:max-w-[640px]'>
        <DialogHeader className='flex-row items-center gap-2.5 px-5 pt-4 pr-12 pb-2.5'>
          <IconTile icon={Brain} tone='lake' />
          <div className='flex min-w-0 flex-col gap-0.5'>
            <DialogTitle>Train a model</DialogTitle>
            <DialogDescription>
              Trains as your role from a SQL query. Nothing serves until an alias points at it.
            </DialogDescription>
          </div>
        </DialogHeader>

        <ol aria-label='Steps' className='flex h-7 items-center gap-1.5 px-5 pb-2'>
          {STEPS.map((label, i) => {
            const on = i === step
            const done = i < step
            return (
              <li key={label} className='flex items-center gap-1.5' aria-current={on ? 'step' : undefined}>
                <span
                  className={cn(
                    'flex size-[18px] items-center justify-center rounded-full type-caption',
                    on && 'bg-lake text-primary-foreground',
                    done && 'bg-lake-subtle text-lake',
                    !on && !done && 'bg-muted text-muted-foreground'
                  )}
                >
                  {done ? <Check aria-hidden='true' className='size-[11px]' /> : i + 1}
                </span>
                <span className={cn('type-caption', on ? 'text-foreground' : 'text-muted-foreground')}>
                  {label}
                </span>
                {i < STEPS.length - 1 ? <span aria-hidden='true' className='h-px w-4 bg-border' /> : null}
              </li>
            )
          })}
        </ol>

        <div className='flex min-h-0 flex-col gap-3.5 overflow-y-auto px-5 pt-1 pb-[18px]'>
          {step === 0 ? (
            <>
              <div className='flex flex-col gap-1.5'>
                <Label htmlFor='training-sql'>Training query</Label>
                <Textarea
                  id='training-sql'
                  placeholder='SELECT tenure, plan, seats, churned FROM customers'
                  value={form.training_sql}
                  onChange={(e) => set('training_sql', e.target.value)}
                  rows={6}
                  className='min-h-32 font-mono text-xs leading-relaxed'
                />
                <p className='type-caption text-muted-foreground'>
                  Returns the target column and every feature column.
                </p>
              </div>
              <div className='grid gap-2 sm:grid-cols-2'>
                <div className='flex min-w-0 flex-col gap-1.5'>
                  <Label htmlFor='target-column'>Target column</Label>
                  <Input
                    id='target-column'
                    placeholder='churned'
                    value={form.target_column}
                    onChange={(e) => set('target_column', e.target.value)}
                  />
                </div>
                <div className='flex min-w-0 flex-col gap-1.5'>
                  <Label htmlFor='database-name'>Database</Label>
                  <Input
                    id='database-name'
                    placeholder='Current database'
                    value={form.database_name}
                    onChange={(e) => set('database_name', e.target.value)}
                  />
                </div>
              </div>
              <div className='flex flex-col gap-1.5'>
                <Label htmlFor='feature-columns'>Feature columns</Label>
                <Input
                  id='feature-columns'
                  placeholder='tenure, plan, seats'
                  value={form.feature_columns}
                  onChange={(e) => set('feature_columns', e.target.value)}
                />
                <p className='type-caption text-muted-foreground'>
                  Comma-separated. Leave empty to use every column except the target.
                </p>
              </div>
              <div className='space-y-1.5'>
                <Label htmlFor='group-column'>Group rows by</Label>
                <Input id='group-column' value={form.group_column} onChange={e => set('group_column',e.target.value)} placeholder='Optional column, such as customer_id' />
              </div>
            </>
          ) : null}

          {step === 1 ? (
            <>
              <div className='grid gap-2 sm:grid-cols-2'>
                <div className='flex min-w-0 flex-col gap-1.5'>
                  <Label htmlFor='model-name'>Model name</Label>
                  <Input
                    id='model-name'
                    placeholder='churn_model'
                    value={form.model_name}
                    onChange={(e) => set('model_name', e.target.value)}
                  />
                </div>
                <div className='flex min-w-0 flex-col gap-1.5'>
                  <Label htmlFor='model-version'>Version</Label>
                  <Input id='model-version' value={versionLabel} readOnly tabIndex={-1} className='text-ink-secondary' />
                </div>
              </div>

              <fieldset className='flex flex-col gap-1.5'>
                <legend className='mb-1.5 type-caption text-ink-secondary'>What to predict</legend>
                <div role='radiogroup' aria-label='What to predict' className='grid gap-2 sm:grid-cols-3'>
                  <PredictChoice
                    selected={form.model_type === 'classification'}
                    onSelect={() =>
                      setForm((f) => ({
                        ...f,
                        model_type: 'classification', metric: 'roc_auc',
                        algorithm: f.algorithm === 'linear' ? 'auto' : f.algorithm,
                      }))
                    }
                    icon={CircleCheck}
                    tone='lake'
                    title='Yes or no'
                    description={form.target_column.trim() || 'A category, such as churned'}
                  />
                  <PredictChoice
                    selected={form.model_type === 'regression'}
                    onSelect={() =>
                      setForm((f) => ({
                        ...f,
                        model_type: 'regression', metric: 'rmse',
                        algorithm: f.algorithm === 'logistic' ? 'auto' : f.algorithm,
                      }))
                    }
                    icon={Hash}
                    tone='green'
                    title='A number'
                    description='Revenue, demand'
                  />
                  <PredictChoice selected={form.model_type === 'forecast'}
                    onSelect={() => setForm(f => ({...f, model_type: 'forecast', algorithm: 'auto'}))}
                    icon={ChartLine} tone='amber' title='Over time' description='Forecast by date' />
                </div>
              </fieldset>

              <div className='grid gap-2 sm:grid-cols-2'>
                <div className='flex min-w-0 flex-col gap-1.5'>
                  <Label htmlFor='algorithm'>Algorithm</Label>
                  <Select value={form.algorithm} onValueChange={(v) => set('algorithm', v)}>
                    <SelectTrigger id='algorithm' className='w-full'>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {algorithms.map((a) => (
                        <SelectItem key={a.value} value={a.value}>
                          {a.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {form.model_type !== 'forecast' && <div className='flex min-w-0 flex-col gap-1.5'>
                  <Label htmlFor='training-metric'>Optimise for</Label>
                  <Select value={form.metric} onValueChange={v => set('metric', v)}>
                    <SelectTrigger id='training-metric'><SelectValue /></SelectTrigger>
                    <SelectContent>{METRICS[form.model_type].map(m => <SelectItem key={m} value={m}>{metricLabel(m)}</SelectItem>)}</SelectContent>
                  </Select>
                </div>}
              </div>
              {form.model_type === 'forecast' ? <div className='grid gap-3 sm:grid-cols-3'>
                <div><Label htmlFor='train-timestamp'>Timestamp column</Label><Input id='train-timestamp' value={form.timestamp_column} onChange={e => set('timestamp_column', e.target.value)} /></div>
                <div><Label htmlFor='train-horizon'>Forecast periods</Label><Input id='train-horizon' type='number' min={1} value={form.horizon} onChange={e => set('horizon', e.target.value)} /></div>
                <div><Label htmlFor='train-frequency'>Frequency</Label><Input id='train-frequency' value={form.frequency} onChange={e => set('frequency', e.target.value)} placeholder='Infer from dates' /></div>
              </div> : <div className='space-y-1.5'>
                <span className='type-caption text-ink-secondary'>Validation split</span>
                <div className='flex h-2 gap-0.5 overflow-hidden rounded-xs' aria-hidden='true'>
                  <span className='w-[70%] bg-chart-1' /><span className='w-[15%] bg-chart-2' /><span className='w-[15%] bg-chart-3' />
                </div>
                <div className='flex gap-3 type-caption text-ink-secondary'>
                  {[['Train 70%','bg-chart-1'],['Validate 15%','bg-chart-2'],['Test 15%','bg-chart-3']].map(([label,color]) =>
                    <span key={label} className='flex items-center gap-1'><i className={cn('size-2 rounded-xs',color)} />{label}</span>)}
                </div>
                <p className='type-caption text-muted-foreground'>{form.group_column.trim()
                  ? `Split by ${form.group_column.trim()}, so the same group never appears in two sets.`
                  : 'Validation selects the model. The test set scores it after training.'}</p>
              </div>}
              {existing && servingVersion && <div className='flex items-center justify-between gap-3'>
                <div><Label htmlFor='train-compare'>Compare with the serving version</Label>
                  <p className='type-caption text-muted-foreground'>{existing.model_name} v{servingVersion}{existingMetric && ` · ${metricLabel(existingMetric.key)} ${formatMetric(existingMetric.value)}`}</p>
                </div><Switch id='train-compare' checked={form.compare} onCheckedChange={v => set('compare',v)} />
              </div>}
              <details>
                <summary className='cursor-pointer type-caption text-muted-foreground'>Advanced settings</summary>
              <div className='flex flex-col gap-1.5'>
                <Label htmlFor='hyperparameters'>Hyperparameters</Label>
                <Textarea
                  id='hyperparameters'
                  placeholder='{"n_estimators": 100, "max_depth": 5}'
                  value={form.hyperparameters}
                  onChange={(e) => set('hyperparameters', e.target.value)}
                  rows={2}
                  aria-invalid={hyper === 'invalid' || undefined}
                  className='min-h-14 font-mono text-xs leading-relaxed'
                />
                <p className='type-caption text-muted-foreground'>Optional JSON. Leave empty for the defaults.</p>
              </div>
              </details>
            </>
          ) : null}

          {step === 2 ? (
            <>
              <dl className='grid grid-cols-[132px_minmax(0,1fr)] gap-x-3 gap-y-2 rounded-xl border border-border px-4 py-3'>
                {[
                  ['Model', `${form.model_name.trim()} · ${versionLabel}`],
                  ['Predicts', `${{classification: 'Yes or no', regression: 'A number', forecast: 'Over time'}[form.model_type]} · ${form.target_column.trim()}`],
                  ['Algorithm', algorithmLabel(form.algorithm)],
                  ['Features', features.length ? features.join(', ') : 'Every column except the target'],
                  ...(form.model_type === 'forecast'
                    ? [['Forecast periods', form.horizon], ['Timestamp column', form.timestamp_column]]
                    : [['Validation split', `Train ${85 - testShare}% · Validate 15% · Test ${testShare}%`]]),
                  ['Database', form.database_name.trim() || 'Current database'],
                  ['Hyperparameters', hyper && hyper !== 'invalid' ? JSON.stringify(hyper) : 'Defaults'],
                ].map(([k, v]) => (
                  <div key={k} className='contents'>
                    <dt className='type-body text-ink-secondary'>{k}</dt>
                    <dd className='min-w-0 truncate type-body text-foreground'>{v}</dd>
                  </div>
                ))}
              </dl>
              <div className='flex flex-col gap-1.5'>
                <span className='type-caption text-ink-secondary'>Training query</span>
                <pre className='max-h-40 overflow-auto rounded-md border border-border bg-subtle px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground'>
                  {form.training_sql.trim()}
                </pre>
              </div>
              {existing && existingMetric ? (
                <p className='type-caption text-muted-foreground'>
                  {existing.model_name} v{existing.latest_version} scores {metricLabel(existingMetric.key)}{' '}
                  {formatMetric(existingMetric.value)}. The new version keeps it until an alias moves.
                </p>
              ) : null}
            </>
          ) : null}
        </div>

        <DialogFooter className='mt-0 sm:justify-between'>
          <span className='type-caption text-muted-foreground'>
            {step === 1 ? estimate : `Step ${step + 1} of ${STEPS.length}`}
          </span>
          <div className='flex flex-col-reverse gap-2 sm:flex-row sm:items-center'>
            {step > 0 ? (
              <Button variant='ghost' onClick={() => setStep((s) => s - 1)} disabled={submitting}>
                Back
              </Button>
            ) : (
              <Button variant='ghost' onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
            )}
            {step < STEPS.length - 1 ? (
              <Button onClick={next}>Next</Button>
            ) : (
              <Button onClick={train} disabled={submitting}>
                {submitting ? <Loader2 className='animate-spin' /> : null}
                Train model
              </Button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function PredictChoice({
  selected,
  onSelect,
  icon,
  tone,
  title,
  description,
}: {
  selected: boolean
  onSelect: () => void
  icon: typeof Hash
  tone: 'lake' | 'green' | 'amber'
  title: string
  description: string
}) {
  return (
    <button
      type='button'
      role='radio'
      aria-checked={selected}
      onClick={onSelect}
      className={cn(
        'flex min-h-[52px] items-center gap-2.5 rounded-lg px-3 py-2.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring',
        selected
          ? 'border-[1.5px] border-lake bg-selected'
          : 'border border-border hover:bg-subtle'
      )}
    >
      <IconTile icon={icon} tone={tone} />
      <span className='flex min-w-0 flex-col gap-0.5'>
        <span className='type-body-medium text-foreground'>{title}</span>
        <span className='truncate type-caption text-muted-foreground'>{description}</span>
      </span>
    </button>
  )
}
