import { expect, it } from 'vitest'
import { formatQueryDuration } from './query-format'

it('writes query run times as frame 51a does', () => {
  expect(formatQueryDuration(184)).toBe('184 ms')
  expect(formatQueryDuration(30_000)).toBe('30.0 s')
  expect(formatQueryDuration(1_234)).toBe('1.2 s')
  expect(formatQueryDuration(123_000)).toBe('2m 03s')
  expect(formatQueryDuration(3_900_000)).toBe('1h 05m')
  expect(formatQueryDuration(null)).toBe('—')
})
