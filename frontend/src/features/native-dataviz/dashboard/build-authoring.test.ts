import { describe, expect, it } from 'vitest'
import type { ChartDefinition, DashboardDefinition } from '../contracts'
import { withCalculations } from '../charts/calculation-scope'
import { chartContext, crossFilters, shownOn, syncsTo, type FilterDefinition } from './filter-model'

const DS = '00000000-0000-4000-8000-000000000900'
const [P1, P2, P3] = ['p1', 'p2', 'p3'].map((_, i) => `00000000-0000-4000-8000-00000000010${i}`)
const [A, B, C] = [1, 2, 3].map(i => `00000000-0000-4000-8000-00000000001${i}`)
const city: FilterDefinition = {
  filter_id: '00000000-0000-4000-8000-000000000201', title: 'City', kind: 'multi_value',
  field: { dataset_id: DS, dataset_revision: 1, field_id: 'city' }, scope: { kind: 'global' },
}
const chart = { chart_id: 'c', dataset_id: DS, dataset_revision: 1 } as ChartDefinition
const base = { dashboard_id: 'd', title: 'D', pages: [], filters: [city], actions: [] } as unknown as DashboardDefinition

describe('D15 sync across pages', () => {
  it('applies everywhere until pages are listed', () => {
    expect(syncsTo(city, P3)).toBe(true)
    expect(shownOn(city, P3)).toBe(true)
  })

  it('applies only where synced, and shows only where shown', () => {
    const synced = { ...city, pages: [{ page_id: P1, sync: true, show: true }, { page_id: P2, sync: true, show: false }] }
    expect([P1, P2, P3].map(page => syncsTo(synced, page))).toEqual([true, true, false])
    expect([P1, P2, P3].map(page => shownOn(synced, page))).toEqual([true, false, false])
    const definition = { ...base, filters: [synced] }
    const values = { [city.filter_id]: { kind: 'members' as const, values: [{ type: 'string' as const, value: 'Surabaya' }] } }
    expect(chartContext({ definition, chart, widgetId: A, pageId: P2, values, crossFilters: [] })).toBeDefined()
    expect(chartContext({ definition, chart, widgetId: A, pageId: P3, values, crossFilters: [] })).toBeUndefined()
  })
})

describe('D15 when you select', () => {
  const mapping = { source: { dataset_id: DS, dataset_revision: 1, field_id: 'city' }, target: { dataset_id: DS, dataset_revision: 1, field_id: 'city' } }
  it('filters every chart on the dataset until the source has interactions', () => {
    expect(crossFilters(base, A, B)).toBe(true)
  })

  it('filters only the Filter targets once it has some', () => {
    const definition = { ...base, actions: [
      { action_id: 'f', kind: 'filter', source_widget_id: A, target_widget_ids: [B], mappings: [mapping] },
      { action_id: 'h', kind: 'highlight', source_widget_id: A, target_widget_ids: [C], mappings: [mapping] },
    ] } as DashboardDefinition
    expect(crossFilters(definition, A, B)).toBe(true)
    expect(crossFilters(definition, A, C)).toBe(false)
    const cross = [{ source_widget_id: A, field: mapping.source, value: { type: 'string' as const, value: 'Jakarta' }, label: 'Jakarta' }]
    expect(chartContext({ definition, chart, widgetId: C, pageId: P1, values: {}, crossFilters: cross })).toBeUndefined()
    expect(chartContext({ definition, chart, widgetId: B, pageId: P1, values: {}, crossFilters: cross })).toBeDefined()
  })
})

describe('D5 calculated fields in queries', () => {
  const context = { dashboard_id: 'd', revision: 4, draft: true }
  it('adds the dashboard only when a calculated field is read', () => {
    expect(withCalculations({ measures: [{ field_id: 'net_revenue', aggregation: 'sum' as const }] }, context)).not.toHaveProperty('context')
    expect(withCalculations({ measures: [{ field_id: 'calc:basket', aggregation: 'agg' as const }] }, context)).toMatchObject({ context })
    expect(withCalculations({ measures: [{ field_id: 'calc:basket', aggregation: 'agg' as const }] }, undefined)).not.toHaveProperty('context')
  })
})
