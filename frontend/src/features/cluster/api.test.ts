import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  FE_METRIC_KEYS,
  fetchFeMetrics,
  fetchRuntimeHealth,
  hasAnyMetric,
  metricValue,
  successRate,
} from './api'

const fetchMock = vi.fn()

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => ({}),
  })
})

afterEach(() => {
  fetchMock.mockReset()
  vi.unstubAllGlobals()
})

describe('cluster monitor API', () => {
  it('fetches FE metrics from the monitoring endpoint', async () => {
    await fetchFeMetrics()

    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/monitoring/metrics/fe')
    expect(fetchMock.mock.calls[0][1]?.method ?? 'GET').toBe('GET')
  })

  it('fetches gateway, Redis, scheduler and worker health from the monitoring endpoint', async () => {
    await fetchRuntimeHealth()

    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/monitoring/runtime-health')
    expect(fetchMock.mock.calls[0][1]?.method ?? 'GET').toBe('GET')
  })
})

describe('cluster health derivation', () => {
  it('reports no metrics when the summary is empty', () => {
    expect(hasAnyMetric({})).toBe(false)
    expect(hasAnyMetric(undefined)).toBe(false)
  })

  it('reports metrics present when any key is numeric', () => {
    expect(hasAnyMetric({ query_total: 0 })).toBe(true)
  })

  it('computes success rate from total and success', () => {
    expect(successRate({ query_total: 100, query_success: 95 })).toBe(0.95)
  })

  it('returns null success rate when the total is zero or missing', () => {
    expect(successRate({ query_total: 0, query_success: 0 })).toBeNull()
    expect(successRate({ query_success: 5 })).toBeNull()
  })

  it('clamps a success count that exceeds the total', () => {
    expect(successRate({ query_total: 10, query_success: 15 })).toBe(1)
  })

  it('distinguishes an absent counter from a real zero', () => {
    expect(metricValue({ slow_query: 0 }, 'slow_query')).toBe(0)
    expect(metricValue({}, 'slow_query')).toBeNull()
    expect(metricValue({}, 'query_err')).toBeNull()
  })

  it('covers only the metric keys the UI is allowed to render', () => {
    expect(FE_METRIC_KEYS).toContain('query_total')
    expect(FE_METRIC_KEYS).toContain('query_latency_95th_ms')
  })
})
