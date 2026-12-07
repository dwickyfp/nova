import { describe, expect, it } from 'vitest'
import type { DashboardDefinition } from '../contracts'
import { publishChanges, releaseNotes } from './publish-changes'

const geometry = { x: 0, y: 0, w: 100, h: 80, rotation: 0 }
const visual = (id: string, name: string, x = 0) => ({ element_id: id, name, kind: 'visual' as const, geometry: { ...geometry, x },
  chart_ref: { chart_id: `c-${id}`, revision: 1 } })
const page = (page_id: string, title: string, elements: ReturnType<typeof visual>[]) => ({ page_id, title, elements })
const dashboard = (pages: ReturnType<typeof page>[], extra: Partial<DashboardDefinition> = {}) =>
  ({ dashboard_id: 'd', title: 'Retail performance', pages, ...extra }) as unknown as DashboardDefinition

describe('publishChanges', () => {
  it('describes a first publication by its pages and items', () => {
    expect(publishChanges(undefined, dashboard([page('p1', 'Overview', [visual('a', 'Net revenue')])])))
      .toEqual([{ kind: 'added', text: 'First version: 1 page with 1 item' }])
  })

  it('lists new pages, moved and restyled items, removed items and new calculated fields', () => {
    const before = dashboard([page('p1', 'Overview', [visual('a', 'Combo chart'), visual('b', 'Old table')])])
    const moved = { ...visual('a', 'Combo chart', 40), style: { radius: 10 } }
    const after = dashboard([
      page('p1', 'Overview', [moved as ReturnType<typeof visual>]),
      page('p2', 'Refunds · Surabaya vs Jakarta', [visual('c', 'Gap'), visual('d', 'Reasons by city')]),
    ], { calculations: [{ calculation_id: 'k', name: 'avg_basket_members', dataset_id: 'x', formula: '1' }] })
    expect(publishChanges(before, after).map(change => change.text)).toEqual([
      'Overview: chart “Combo chart” moved and restyled',
      'Overview: removed chart “Old table”',
      'New page “Refunds · Surabaya vs Jakarta” with 2 items',
      'New calculated field avg_basket_members',
    ])
  })

  it('reports nothing when the draft equals the published version', () => {
    const same = dashboard([page('p1', 'Overview', [visual('a', 'Net revenue')])])
    expect(publishChanges(same, structuredClone(same))).toEqual([])
  })

  it('keeps release notes within the contract limit', () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ kind: 'changed' as const, text: `Overview: chart “Visual number ${i}” moved` }))
    const notes = releaseNotes(many)
    expect(notes.length).toBeLessThanOrEqual(2000)
    expect(notes).toMatch(/and \d+ more changes$/)
  })
})
