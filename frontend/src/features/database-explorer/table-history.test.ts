import { describe, expect, it } from 'vitest'
import { growthLabel, rowsGrowth } from './table-history'
import type { TableSnapshot } from './types'

const snap = (committed_at: string, total_records: number | null): TableSnapshot => ({
  committed_at, operation: 'append', added_records: null, deleted_records: null, total_records,
})
const now = new Date('2026-12-05T12:00:00Z')

describe('rowsGrowth', () => {
  it('compares the newest total with the newest one at least 30 days old', () => {
    const history = [
      snap('2026-12-05T06:00:00Z', 48_200_000),
      snap('2026-11-20T06:00:00Z', 47_900_000),
      snap('2026-11-04T06:00:00Z', 47_200_000),
      snap('2026-10-01T06:00:00Z', 40_000_000),
    ]
    expect(rowsGrowth(history, now)).toBeCloseTo(2.1186, 3)
    expect(growthLabel(rowsGrowth(history, now))).toBe('+2.1%')
  })

  it('has no growth without history that old or without totals', () => {
    expect(rowsGrowth([snap('2026-12-01T00:00:00Z', 10)], now)).toBeNull()
    expect(rowsGrowth([snap('2026-12-01T00:00:00Z', 10), snap('2026-10-01T00:00:00Z', null)], now)).toBeNull()
    expect(rowsGrowth([snap('2026-12-01T00:00:00Z', 10), snap('2026-10-01T00:00:00Z', 0)], now)).toBeNull()
    expect(rowsGrowth([], now)).toBeNull()
  })

  it('labels a fall with a minus sign and no change as 0%', () => {
    expect(growthLabel(-3.04)).toBe('−3.0%')
    expect(growthLabel(0.01)).toBe('0%')
    expect(growthLabel(null)).toBeUndefined()
  })
})
