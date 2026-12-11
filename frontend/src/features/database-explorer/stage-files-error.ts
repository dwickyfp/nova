import { ApiError } from '@/lib/api-client'

/** Answers that a moment's wait may change; any other refusal is the server's to explain. */
const TRANSIENT = new Set([408, 429, 502, 503, 504])

/** Why the files could not be listed: the server's reason, unless waiting may help. */
export function filesErrorMessage(error: unknown): string {
  if (error instanceof ApiError && !TRANSIENT.has(error.status) && error.message.trim()) {
    return error.message
  }
  return 'The files could not be listed right now. Try again in a moment.'
}
