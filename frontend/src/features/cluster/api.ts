import { api } from '@/lib/api-client'

export type FeMetrics = {
  query_total?: number
  query_success?: number
  query_err?: number
  slow_query?: number
  connection_total?: number
  query_latency_ms?: number
  query_latency_99th_ms?: number
  query_latency_95th_ms?: number
  query_begin_failed?: number
  query_internal_error?: number
}

export type FeMetricsResponse = {
  metrics: FeMetrics
}

export function fetchFeMetrics() {
  return api.get<FeMetricsResponse>('/monitoring/metrics/fe')
}

export type RuntimeHealthStatus = 'healthy' | 'unhealthy' | 'unknown'

export type RuntimeServiceHealth = {
  status: RuntimeHealthStatus
  message: string
  instances?: number | null
}

export type RuntimeHealthResponse = {
  checked_at: string
  gateway: RuntimeServiceHealth
  redis: RuntimeServiceHealth
  scheduler: RuntimeServiceHealth
  worker: RuntimeServiceHealth
}

export function fetchRuntimeHealth() {
  return api.get<RuntimeHealthResponse>('/monitoring/runtime-health')
}

/** FE metric keys the cluster health view reads, in display order. */
export const FE_METRIC_KEYS: Array<keyof FeMetrics> = [
  'query_total',
  'query_success',
  'query_err',
  'slow_query',
  'connection_total',
  'query_latency_ms',
  'query_latency_95th_ms',
  'query_latency_99th_ms',
  'query_begin_failed',
  'query_internal_error',
]

export function hasAnyMetric(metrics: FeMetrics | undefined): boolean {
  if (!metrics) return false
  return FE_METRIC_KEYS.some((key) => typeof metrics[key] === 'number')
}

/** Success rate as a 0-1 ratio, or null when the totals are unusable. */
export function successRate(metrics: FeMetrics | undefined): number | null {
  const total = metrics?.query_total
  const success = metrics?.query_success
  if (typeof total !== 'number' || typeof success !== 'number' || total <= 0) {
    return null
  }
  return Math.min(1, Math.max(0, success / total))
}

/**
 * A counter that the query engine does not report reads as absent, not
 * zero. Returning null keeps "no data" distinct from a real zero in the UI.
 */
export function metricValue(
  metrics: FeMetrics | undefined,
  key: keyof FeMetrics,
): number | null {
  const value = metrics?.[key]
  return typeof value === 'number' ? value : null
}

export function isHealthy(metrics: FeMetrics | undefined): boolean {
  return hasAnyMetric(metrics)
}
