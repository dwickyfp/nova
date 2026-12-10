import { describe, expect, it } from 'vitest'

import { ApiError } from '@/lib/api-client'
import { filesErrorMessage } from './stage-files-error'

const WAIT = 'The files could not be listed right now. Try again in a moment.'

describe('filesErrorMessage', () => {
  it("shows the server's reason when waiting would not help", () => {
    const reason = 'the files of stage recheck_1210.public.drop are not served: its database has no stage credentials configured'
    expect(filesErrorMessage(new ApiError(400, reason))).toBe(reason)
    expect(filesErrorMessage(new ApiError(403, 'READ on the stage is required'))).toBe('READ on the stage is required')
  })

  it('asks to try again for an outage or a network failure', () => {
    for (const status of [408, 429, 502, 503, 504]) {
      expect(filesErrorMessage(new ApiError(status, 'storage is unavailable'))).toBe(WAIT)
    }
    expect(filesErrorMessage(new TypeError('Failed to fetch'))).toBe(WAIT)
    expect(filesErrorMessage(new ApiError(400, ' '))).toBe(WAIT)
  })
})
