import { AxiosError, AxiosHeaders } from 'axios'
import { describe, expect, it } from 'vitest'
import { ApiError } from './api-client'
import { QUERY_RETRIES, shouldRetryQuery } from './query-retry'

function axiosAnswer(status: number) {
  return new AxiosError('failed', 'ERR_BAD_RESPONSE', undefined, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: {},
  })
}

const answered = (status: number) => new ApiError(status, 'failed', { detail: 'failed' })

describe('shouldRetryQuery', () => {
  it.each([400, 401, 403, 404, 409, 422])('shows a %i at once instead of repeating it', (status) => {
    // The Settings page asked for variables four times on each 400.
    expect(shouldRetryQuery(0, answered(status))).toBe(false)
    expect(shouldRetryQuery(0, axiosAnswer(status))).toBe(false)
  })

  it.each([408, 429, 500, 502, 503])('retries a %i, which can pass on its own', (status) => {
    expect(shouldRetryQuery(0, answered(status))).toBe(true)
    expect(shouldRetryQuery(0, axiosAnswer(status))).toBe(true)
  })

  it('retries a request that got no answer', () => {
    expect(shouldRetryQuery(0, new TypeError('Failed to fetch'))).toBe(true)
    expect(shouldRetryQuery(0, new AxiosError('Network Error', 'ERR_NETWORK'))).toBe(true)
  })

  it('stops after the last retry', () => {
    expect(shouldRetryQuery(QUERY_RETRIES - 1, answered(502))).toBe(true)
    expect(shouldRetryQuery(QUERY_RETRIES, answered(502))).toBe(false)
  })

  it('does not retry an error that is not a request', () => {
    expect(shouldRetryQuery(0, new Error('render failed'))).toBe(false)
  })
})
