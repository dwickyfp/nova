import { describe, expect, it } from 'vitest'

import { stageUrl } from './stage-url'

const landing = { catalog: 'lake', database: 'sales', name: 'landing' }

describe('stageUrl', () => {
  it('names the catalog on every stage call', () => {
    expect(stageUrl(landing, 'files')).toBe('/explorer/databases/sales/stages/landing/files?catalog=lake')
    expect(stageUrl(landing, 'insights', { days: 30 })).toBe(
      '/explorer/databases/sales/stages/landing/insights?days=30&catalog=lake',
    )
    expect(stageUrl(landing, 'access')).toBe('/explorer/databases/sales/stages/landing/access?catalog=lake')
  })

  it('encodes folder prefixes, file paths and names', () => {
    expect(stageUrl(landing, 'files', { prefix: 'orders/2026 q4' })).toBe(
      '/explorer/databases/sales/stages/landing/files?prefix=orders%2F2026+q4&catalog=lake',
    )
    expect(stageUrl({ ...landing, name: 'raw stage' }, 'inspect', { path: 'a&b.csv' })).toBe(
      '/explorer/databases/sales/stages/raw%20stage/inspect?path=a%26b.csv&catalog=lake',
    )
  })

  it('leaves out empty values and a missing catalog', () => {
    expect(stageUrl({ database: 'sales', name: 'landing' }, 'files', { prefix: '' })).toBe(
      '/explorer/databases/sales/stages/landing/files',
    )
  })
})
