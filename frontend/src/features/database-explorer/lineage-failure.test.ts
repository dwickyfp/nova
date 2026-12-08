import { describe, expect, it } from 'vitest'
import { ApiError } from '@/lib/api-client'
import { lineageFailure } from './table-insights'

describe('lineageFailure', () => {
  it('does not blame the role when the catalog has no record of the table', () => {
    // An administrator saw "Lineage could not be read for your role" when the
    // catalog had not recorded lake.sales.orders yet (resolve answered 404).
    const text = lineageFailure(new ApiError(404, 'Object not found'))
    expect(text).toContain('no record of this table yet')
    expect(text).not.toMatch(/role/i)
  })

  it("shows the server's reason for a refusal", () => {
    expect(lineageFailure(new ApiError(403, 'Lineage needs SELECT on lake.sales.orders'))).toBe(
      'Lineage could not be read: Lineage needs SELECT on lake.sales.orders',
    )
  })

  it('says to try again when the server failed or did not answer', () => {
    expect(lineageFailure(new ApiError(502, 'Bad Gateway'))).toMatch(/right now/)
    expect(lineageFailure(new TypeError('Failed to fetch'))).toMatch(/right now/)
  })
})
