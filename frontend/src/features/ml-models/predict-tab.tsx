import { useCallback, useEffect, useMemo, useState } from 'react'
import { Loader2, Play } from 'lucide-react'
import { EmptyState } from '@/components/ui/empty-state'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { api } from '@/lib/api-client'
import {
  aliasKey,
  listScopedAliases,
  parseFeatureValue,
  type ScopedAlias as Alias,
} from './model-scope'

type ModelInfo = {
  model_id: string
  model_name: string
  feature_columns: string[] | null
  model_type: string
  database_name?: string | null
}

type PredictionResult = {
  model_alias: string
  model_name: string
  prediction: unknown
  probability: Record<string, number> | null
  model_version: number
} | null

export function PredictTab() {
  const [aliases, setAliases] = useState<Alias[]>([])
  const [models, setModels] = useState<ModelInfo[]>([])
  const [loading, setLoading] = useState(true)

  // Single predict
  const [selectedAlias, setSelectedAlias] = useState('')
  const [featureValues, setFeatureValues] = useState<Record<string, string>>({})
  const [predicting, setPredicting] = useState(false)
  const [result, setResult] = useState<PredictionResult>(null)

  // Batch predict
  const [batchAlias, setBatchAlias] = useState('')
  const [batchSql, setBatchSql] = useState('')
  const [batchDb, setBatchDb] = useState('')
  const [batchPredicting, setBatchPredicting] = useState(false)
  const [batchResult, setBatchResult] = useState<
    { predictions: unknown[]; total_rows: number } | null
  >(null)

  // Result dialog
  const [resultOpen, setResultOpen] = useState(false)

  const fetchAliases = useCallback(async (known: ModelInfo[]) => {
    try {
      const found = await listScopedAliases(known)
      setAliases(found)
      if (found.length > 0) {
        setSelectedAlias((current) => current || aliasKey(found[0]))
      }
    } catch {
      // silent
    }
  }, [])

  const fetchModels = useCallback(async () => {
    try {
      const res = await api.get<{ models: ModelInfo[]; count: number }>(
        '/ml/models'
      )
      setModels(res.models)
      return res.models
    } catch {
      return []
    }
  }, [])

  useEffect(() => {
    fetchModels()
      .then(fetchAliases)
      .finally(() => setLoading(false))
  }, [fetchAliases, fetchModels])

  const findAlias = (key: string) => aliases.find((a) => aliasKey(a) === key)

  // Get feature columns for selected alias
  const selectedModel = useMemo(() => {
    const alias = aliases.find((a) => aliasKey(a) === selectedAlias)
    if (!alias) return null
    return models.find((m) => m.model_id === alias.model_id) ?? null
  }, [selectedAlias, aliases, models])

  const featureColumns = selectedModel?.feature_columns ?? []

  const handlePredict = async () => {
    if (!selectedAlias) {
      toast.error('Please select a model alias')
      return
    }
    setPredicting(true)
    try {
      const alias = findAlias(selectedAlias)
      const features: Record<string, number | string> = {}
      for (const col of featureColumns) {
        const val = featureValues[col]
        if (val === undefined || val === '') {
          toast.error(`Missing value for feature: ${col}`)
          setPredicting(false)
          return
        }
        features[col] = parseFeatureValue(val)
      }
      const res = await api.post<PredictionResult>('/ml/predict', {
        model_alias: alias?.alias_name ?? selectedAlias,
        features,
        database_name: alias?.database_name ?? null,
      })
      setResult(res)
      setResultOpen(true)
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Prediction failed'
      )
    } finally {
      setPredicting(false)
    }
  }

  const handleBatchPredict = async () => {
    if (!batchAlias) {
      toast.error('Please select a model alias')
      return
    }
    if (!batchSql.trim()) {
      toast.error('Please enter a prediction SQL query')
      return
    }
    setBatchPredicting(true)
    try {
      const res = await api.post<{
        predictions: unknown[]
        total_rows: number
      }>('/ml/predict/batch', {
        model_alias: findAlias(batchAlias)?.alias_name ?? batchAlias,
        prediction_sql: batchSql,
        database_name:
          batchDb.trim() || findAlias(batchAlias)?.database_name || null,
      })
      setBatchResult(res)
      toast.success(`Batch prediction complete: ${res.total_rows} rows`)
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Batch prediction failed'
      )
    } finally {
      setBatchPredicting(false)
    }
  }

  if (loading) {
    return (
      <div className='flex items-center justify-center py-12'>
        <Loader2 aria-label='Loading aliases' className='size-4 animate-spin text-muted-foreground' />
      </div>
    )
  }

  if (aliases.length === 0) {
    return (
      <EmptyState
        icon={Play}
        title='Nothing to predict with yet'
        description='Train a model, then point an alias at a version to score rows with it.'
      />
    )
  }

  const aliasOptions = aliases.map((a) => (
    <SelectItem key={aliasKey(a)} value={aliasKey(a)}>
      {a.alias_name}
      <span className='ms-1.5 text-muted-foreground'>
        {a.model_name}
        {a.database_name ? ` · ${a.database_name}` : ''}
      </span>
    </SelectItem>
  ))

  return (
    <div className='grid items-start gap-3 lg:grid-cols-2'>
      <section className='flex flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3.5'>
        <div className='flex flex-col gap-0.5'>
          <h3 className='type-title-section text-foreground'>Single prediction</h3>
          <p className='type-caption text-muted-foreground'>Type feature values and score one row.</p>
        </div>
        <div className='flex flex-col gap-1.5'>
          <Label htmlFor='predict-alias'>Model alias</Label>
          <Select value={selectedAlias} onValueChange={setSelectedAlias}>
            <SelectTrigger id='predict-alias' className='w-full'>
              <SelectValue placeholder='Choose an alias' />
            </SelectTrigger>
            <SelectContent>{aliasOptions}</SelectContent>
          </Select>
        </div>

        {featureColumns.length > 0 && (
          <div className='grid gap-x-2 gap-y-3 sm:grid-cols-2'>
            {featureColumns.map((col) => (
              <div key={col} className='flex min-w-0 flex-col gap-1.5'>
                <Label htmlFor={`feature-${col}`} className='font-mono'>{col}</Label>
                <Input
                  id={`feature-${col}`}
                  placeholder={col}
                  value={featureValues[col] ?? ''}
                  onChange={(e) =>
                    setFeatureValues((prev) => ({
                      ...prev,
                      [col]: e.target.value,
                    }))
                  }
                />
              </div>
            ))}
          </div>
        )}

        <div className='flex justify-end border-t border-divider pt-3'>
          <Button variant='outline' onClick={handlePredict} disabled={predicting}>
            {predicting ? <Loader2 className='animate-spin' /> : <Play />}
            Run prediction
          </Button>
        </div>
      </section>

      <section className='flex flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3.5'>
        <div className='flex flex-col gap-0.5'>
          <h3 className='type-title-section text-foreground'>Batch prediction</h3>
          <p className='type-caption text-muted-foreground'>Score every row a query returns.</p>
        </div>
        <div className='flex flex-col gap-1.5'>
          <Label htmlFor='batch-alias'>Model alias</Label>
          <Select value={batchAlias} onValueChange={setBatchAlias}>
            <SelectTrigger id='batch-alias' className='w-full'>
              <SelectValue placeholder='Choose an alias' />
            </SelectTrigger>
            <SelectContent>{aliasOptions}</SelectContent>
          </Select>
        </div>
        <div className='flex flex-col gap-1.5'>
          <Label htmlFor='batch-sql'>Prediction query</Label>
          <Textarea
            id='batch-sql'
            rows={4}
            placeholder='SELECT total_amount FROM LAKESPACE_EXAMPLE.orders LIMIT 10'
            value={batchSql}
            onChange={(e) => setBatchSql(e.target.value)}
            className='font-mono text-xs'
          />
          <p className='type-caption text-muted-foreground'>Return the feature columns only.</p>
        </div>
        <div className='flex flex-col gap-1.5'>
          <Label htmlFor='batch-db'>Database</Label>
          <Input
            id='batch-db'
            placeholder='Database of the alias'
            value={batchDb}
            onChange={(e) => setBatchDb(e.target.value)}
          />
        </div>

        {batchResult && (
          <div className='flex flex-col gap-1.5'>
            <span className='type-caption text-ink-secondary'>
              {batchResult.total_rows.toLocaleString()} predictions
            </span>
            <pre className='max-h-48 overflow-auto rounded-md border border-border bg-subtle px-3 py-2 font-mono text-xs text-foreground'>
              {JSON.stringify(batchResult.predictions, null, 2)}
            </pre>
          </div>
        )}

        <div className='flex justify-end border-t border-divider pt-3'>
          <Button variant='outline' onClick={handleBatchPredict} disabled={batchPredicting}>
            {batchPredicting ? <Loader2 className='animate-spin' /> : <Play />}
            Run batch prediction
          </Button>
        </div>
      </section>

      <Dialog open={resultOpen} onOpenChange={setResultOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Prediction</DialogTitle>
            <DialogDescription>
              {result?.model_name} v{result?.model_version} through {result?.model_alias}
            </DialogDescription>
          </DialogHeader>
          <div className='flex flex-col gap-3.5'>
            <p className='type-figure-large text-foreground tabular-nums'>{String(result?.prediction)}</p>
            {result?.probability && (
              <dl className='flex flex-col gap-2 rounded-xl border border-border px-4 py-3'>
                {Object.entries(result.probability).map(([k, v]) => (
                  <div key={k} className='flex items-center gap-2'>
                    <dt className='flex-1 type-body text-ink-secondary'>{k}</dt>
                    <dd className='type-body-medium text-foreground tabular-nums'>{(v * 100).toFixed(1)}%</dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
