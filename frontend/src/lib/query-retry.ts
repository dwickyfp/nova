import { AxiosError } from 'axios'
import { ApiError } from '@/lib/api-client'

/** Retries after the first failed attempt, for a failure worth retrying. */
export const QUERY_RETRIES = 3

/** The HTTP status of a failed request, `null` when no answer came back, or
 * `undefined` when the error is not a request at all. */
function answerStatus(error: unknown): number | null | undefined {
  if (error instanceof ApiError) return error.status
  if (error instanceof AxiosError) return error.response?.status ?? null
  // fetch rejects with a TypeError when the network or the connection fails.
  if (error instanceof TypeError) return null
  return undefined
}

/**
 * Whether a failed query is tried again.
 *
 * Only a failure that can pass on its own is retried: no answer (a network
 * error or a dropped connection), a server error (5xx), a timeout (408) or
 * a rate limit (429). Every other 4xx answer is the same on the next try,
 * so it is shown at once instead of repeated four times.
 */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= QUERY_RETRIES) return false
  const status = answerStatus(error)
  if (status === undefined) return false
  if (status === null) return true
  return status >= 500 || status === 408 || status === 429
}
