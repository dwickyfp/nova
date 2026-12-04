import { useEffect, useMemo, useState } from 'react'
import { Brain, Check, CircleCheck, Hash, Loader2 } from 'lucide-react'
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

type ModelType = 'classification' | 'regression'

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

const TEST_SIZES = ['0.1', '0.15', '0.2', '0.25', '0.3']

const STEPS = ['Data', 'Model', 'Review'] as const

const emptyForm = {
  model_name: '',
  model_type: 'classification' as ModelType,
  algorithm: 'auto',
  training_sql: '',
  target_column: '',
  feature_columns: '',
  test_size: '0.2',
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
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  models: ModelInfo[]
  onTrained: () => void | Promise<void>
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
  const existingMetric = existing ? primaryMetric(existing.latest_metrics) : null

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
      await onTrained()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to train model')
    } finally {
      setSubmitting(false)
    }
  }

  const algorithms = ALGORITHMS.filter((a) => !a.only || a.only === form.model_type)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent placement='top' className='max-h-[calc(100dvh-72px)] grid-rows-[auto_auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0 sm:max-w-[640px]'>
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
                <div role='radiogroup' aria-label='What to predict' className='grid gap-2 sm:grid-cols-2'>
                  <PredictChoice
                    selected={form.model_type === 'classification'}
                    onSelect={() =>
                      setForm((f) => ({
                        ...f,
                        model_type: 'classification',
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
                        model_type: 'regression',
                        algorithm: f.algorithm === 'logistic' ? 'auto' : f.algorithm,
                      }))
                    }
                    icon={Hash}
                    tone='green'
                    title='A number'
                    description='Revenue, demand'
                  />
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
                <div className='flex min-w-0 flex-col gap-1.5'>
                  <Label htmlFor='test-size'>Held out for testing</Label>
                  <Select value={form.test_size} onValueChange={(v) => set('test_size', v)}>
                    <SelectTrigger id='test-size' className='w-full'>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {TEST_SIZES.map((v) => (
                        <SelectItem key={v} value={v}>
                          {Math.round(parseFloat(v) * 100)}%
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className='flex flex-col gap-1.5'>
                <span className='type-caption text-ink-secondary'>Validation split</span>
                <div className='flex h-2 w-full gap-0.5 overflow-hidden rounded-xs' aria-hidden='true'>
                  <span className='h-full bg-chart-1' style={{ width: `${100 - testShare}%` }} />
                  <span className='h-full bg-chart-3' style={{ width: `${testShare}%` }} />
                </div>
                <div className='flex items-center gap-3'>
                  <span className='flex items-center gap-1.5 type-caption text-ink-secondary'>
                    <span className='size-2 rounded-[2px] bg-chart-1' />
                    Train {100 - testShare}%
                  </span>
                  <span className='flex items-center gap-1.5 type-caption text-ink-secondary'>
                    <span className='size-2 rounded-[2px] bg-chart-3' />
                    Test {testShare}%
                  </span>
                </div>
                <p className='type-caption text-muted-foreground'>
                  The test rows score the model and never train it.
                </p>
              </div>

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
            </>
          ) : null}

          {step === 2 ? (
            <>
              <dl className='grid grid-cols-[132px_minmax(0,1fr)] gap-x-3 gap-y-2 rounded-xl border border-border px-4 py-3'>
                {[
                  ['Model', `${form.model_name.trim()} · ${versionLabel}`],
                  ['Predicts', `${form.model_type === 'classification' ? 'Yes or no' : 'A number'} · ${form.target_column.trim()}`],
                  ['Algorithm', algorithmLabel(form.algorithm)],
                  ['Features', features.length ? features.join(', ') : 'Every column except the target'],
                  ['Validation split', `Train ${100 - testShare}% · Test ${testShare}%`],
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
            Step {step + 1} of {STEPS.length}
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
  tone: 'lake' | 'green'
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
