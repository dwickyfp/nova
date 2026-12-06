import { describe, expect, it } from 'vitest'
import { readersFact, syncChangeText } from './insight-format'

describe('syncChangeText', () => {
  it('writes the change the way frame 04i lists it', () => {
    expect(syncChangeText({ change: 'added', database: 'ANALYTICS', object: 'FCT_REFUNDS' })).toBe('ANALYTICS.FCT_REFUNDS added')
    expect(syncChangeText({ change: 'changed', database: 'ANALYTICS', object: 'DIM_ACCOUNT', columns_added: 1, columns_removed: 0 })).toBe(
      'ANALYTICS.DIM_ACCOUNT · 1 column added',
    )
    expect(syncChangeText({ change: 'changed', database: 'A', object: 'T', columns_added: 2, columns_removed: 1 })).toBe('A.T · 2 columns added, 1 column removed')
    expect(syncChangeText({ change: 'changed', database: 'A', object: 'T' })).toBe('A.T · columns changed')
  })
})

describe('readersFact', () => {
  const grants = [
    { role: 'ANALYST', privileges: ['SELECT'], read: true, write: false },
    { role: 'SALES_ETL', privileges: ['INSERT'], read: true, write: true },
  ]
  it('counts readers for a security admin', () => {
    expect(readersFact({ scope: 'all', grants }, 'ACCOUNTADMIN')).toBe('2 roles can read')
    expect(readersFact({ scope: 'all', grants: grants.slice(0, 1) }, null)).toBe('1 role can read')
  })
  it('names only the caller’s own role otherwise', () => {
    expect(readersFact({ scope: 'own', grants: grants.slice(0, 1) }, 'ANALYST')).toBe('ANALYST can read')
    expect(readersFact({ scope: 'own', grants: [] }, 'ANALYST')).toBeNull()
    expect(readersFact(undefined, 'ANALYST')).toBeNull()
  })
})
