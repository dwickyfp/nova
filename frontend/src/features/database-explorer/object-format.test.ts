import { describe, expect, it } from 'vitest'
import { agoParts, dayAndTime, describeSchedule, everyInterval, timeUntil } from './object-format'

describe('explorer object formatting', () => {
  it('reads task schedules in plain words', () => {
    expect(describeSchedule('cron', '0 6 * * *')).toBe('Every day at 06:00')
    expect(describeSchedule('cron', '30 8 * * 1')).toBe('Every Monday at 08:30')
    expect(describeSchedule('cron', '0 */2 * * *')).toBe('Cron 0 */2 * * *')
    expect(describeSchedule('interval', '5 MINUTE')).toBe('Every 5 min')
    expect(describeSchedule('interval', 'EVERY(INTERVAL 1 HOUR)')).toBe('Every 1 hour')
    expect(describeSchedule('interval', '2 hours')).toBe('Every 2 hours')
    expect(describeSchedule('manual', null)).toBe('Runs when started')
    expect(describeSchedule('stream', null)).toBe('When a stream has data')
  })

  it('reads a polling interval', () => {
    expect(everyInterval(60)).toBe('Every 1 minute')
    expect(everyInterval(300)).toBe('Every 5 minutes')
    expect(everyInterval(45)).toBe('Every 45 seconds')
    expect(everyInterval(7200)).toBe('Every 2 hours')
  })

  it('splits a relative time into a figure and its note', () => {
    expect(agoParts(null)).toEqual(['—', undefined])
    const [value, note] = agoParts(new Date(Date.now() - 4 * 60_000).toISOString())
    expect(note).toBe('ago')
    expect(value).toMatch(/4 min/)
  })

  it('names today and the time until the next run', () => {
    const now = new Date('2026-12-05T12:30:00')
    expect(dayAndTime('2026-12-05T06:00:00', now)).toBe('Today 06:00')
    expect(dayAndTime('2026-12-04T06:00:00', now)).toBe('Dec 4 06:00')
    expect(timeUntil(new Date(now.getTime() + 19 * 3_600_000).toISOString(), now.getTime())).toBe('in 19 h')
    expect(timeUntil(new Date(now.getTime() + 25 * 60_000).toISOString(), now.getTime())).toBe('in 25 min')
    expect(timeUntil(new Date(now.getTime() + 72 * 3_600_000).toISOString(), now.getTime())).toBe('in 3 days')
  })
})
