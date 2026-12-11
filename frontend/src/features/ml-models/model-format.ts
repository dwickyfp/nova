import type { StatusTone } from '@/components/ui/status-badge'

/** A model as `GET /ml/models` returns it. */
export type ModelInfo = {
  /** How the caller reaches the model: their own, USAGE granted to their role, or seen as ACCOUNTADMIN. */
  access?: 'owner' | 'usage' | 'administrator'
  description?: string | null
  metadata_revision?: number | null
  training_version?: number | null
  training_percent?: number | null
  latest_training_duration_ms?: number | null
  predictions_7d?: number
  previous_predictions_7d?: number
  endpoint_calls_7d?: number
  batch_calls_7d?: number
  latency_ms?: number | null
  model_id: string
  model_name: string
  model_type: string
  algorithm: string | null
  target_column: string | null
  feature_columns: string[] | null
  hyperparameters: Record<string, unknown> | null
  training_sql: string | null
  database_name: string | null
  created_at: string | null
  created_by: string | null
  latest_version: number | null
  latest_status: string | null
  previous_metrics?: Record<string, unknown> | null
  latest_metrics: Record<string, unknown> | null
  training_rows: number | null
}

/** One row of `versions` in `GET /ml/models/{id}`. */
export type ModelVersion = {
  artifact_sha256?: string | null
  version: number
  status: string | null
  training_rows: number | null
  metrics: Record<string, unknown> | null
  algorithm: string | null
  framework?: string | null
  created_at: string | null
  created_by: string | null
}

export const ALGORITHM_LABELS: Record<string, string> = {
  auto: 'Auto',
  linear: 'Linear',
  logistic: 'Logistic',
  random_forest: 'Random forest',
  extra_trees: 'Extra trees',
  gradient_boost: 'Gradient boosting',
}

export function algorithmLabel(algorithm: string | null | undefined): string {
  if (!algorithm) return 'Auto'
  return ALGORITHM_LABELS[algorithm] ?? algorithm.replace(/_/g, ' ')
}

export function modelTypeLabel(type: string): string {
  const labels: Record<string, string> = {
    classification: 'Classification',
    regression: 'Regression',
    clustering: 'Clustering',
    anomaly_detection: 'Anomaly detection',
    forecast: 'Forecasting',
  }
  return labels[type] ?? type
}

const METRIC_LABELS: Record<string, string> = {
  roc_auc: 'AUC',
  auc: 'AUC',
  accuracy: 'Accuracy',
  f1: 'F1',
  f1_macro: 'F1',
  f1_weighted: 'F1',
  precision: 'Precision',
  recall: 'Recall',
  precision_at_top_10_percent: 'Precision at top 10%',
  p50_latency_ms: 'p50 latency',
  r2: 'R²',
  rmse: 'RMSE',
  mae: 'MAE',
  mse: 'MSE',
  mape: 'MAPE',
  silhouette: 'Silhouette',
}

/** The order a single headline metric is picked in. */
const METRIC_PRIORITY = [
  'roc_auc',
  'auc',
  'accuracy',
  'f1',
  'f1_macro',
  'f1_weighted',
  'r2',
  'mape',
  'rmse',
  'mae',
  'mse',
  'silhouette',
]

export function metricLabel(key: string): string {
  return METRIC_LABELS[key] ?? key.replace(/_/g, ' ')
}

/** Error metrics improve as they fall. */
export function lowerIsBetter(key: string): boolean {
  return /(rmse|mae|mse|mape|error|loss|latency)/.test(key)
}

export function formatMetric(value: unknown, key?: string): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return value == null ? '—' : String(value)
  if (key === 'p50_latency_ms') return `${value.toLocaleString()} ms`
  if (Math.abs(value) < 10) return value.toFixed(2)
  return value.toLocaleString(undefined, { maximumFractionDigits: 1 })
}

/** Numeric metrics only, in priority order. */
export function numericMetrics(
  metrics: Record<string, unknown> | null | undefined
): { key: string; value: number }[] {
  if (!metrics) return []
  const entries = Object.entries(metrics).filter(
    (entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1])
  )
  const rank = (key: string) => {
    const i = METRIC_PRIORITY.indexOf(key)
    return i === -1 ? METRIC_PRIORITY.length : i
  }
  return entries
    .sort((a, b) => rank(a[0]) - rank(b[0]))
    .map(([key, value]) => ({ key, value }))
}

export function primaryMetric(
  metrics: Record<string, unknown> | null | undefined
): { key: string; value: number } | null {
  return numericMetrics(metrics)[0] ?? null
}

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumSignificantDigits: 3 })

export function compactNumber(value: number | null | undefined): string {
  return value == null ? '—' : compact.format(value)
}

export function modelStatus(
  status: string | null | undefined,
  serving: boolean
): { tone: StatusTone; label: string } {
  if (serving) return { tone: 'success', label: 'Serving' }
  const s = status?.toLowerCase() ?? ''
  if (s === 'ready') return { tone: 'info', label: 'Ready' }
  if (s === 'training' || s === 'running' || s === 'queued') return { tone: 'info', label: 'Training' }
  if (s === 'failed') return { tone: 'danger', label: 'Failed' }
  if (!s) return { tone: 'neutral', label: 'Unknown' }
  return { tone: 'neutral', label: s.charAt(0).toUpperCase() + s.slice(1) }
}

export function isTraining(status: string | null | undefined): boolean {
  const s = status?.toLowerCase() ?? ''
  return s === 'training' || s === 'running' || s === 'queued'
}

/** "Today 09:20", "Oct 30" or "Oct 30, 2024" for a version timestamp. */
export function trainedAt(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const now = new Date()
  if (date.toDateString() === now.toDateString()) {
    return `Today ${date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })}`
  }
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  })
}
