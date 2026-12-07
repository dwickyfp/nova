import { describe, expect, it } from 'vitest'
import { changeSummary, definitionToYaml, lineDiff } from './semantic-yaml'

const definition = {
  version: '0.1.1',
  name: 'sales_analytics',
  description: 'Orders, revenue and customers by region',
  datasets: [{ name: 'orders', source: 'default_catalog.sales_db.orders', primary_key: ['order_id'], unique_keys: [],
    fields: [{ name: 'channel', expression: 'channel', datatype: 'Text', synonyms: ['source'] }] }],
  metrics: [{ name: 'net_revenue', expression: 'SUM(orders.amount) - SUM(returns.amount)', additivity: 'additive', format: 'currency', synonyms: ['revenue', 'net sales'] }],
}

describe('semantic YAML', () => {
  it('writes a stored definition as importable Ossie YAML', () => {
    expect(definitionToYaml(definition)).toBe([
      'version: 0.1.1',
      'name: sales_analytics',
      "description: 'Orders, revenue and customers by region'",
      'datasets:',
      '  - name: orders',
      '    source: default_catalog.sales_db.orders',
      '    primary_key: [order_id]',
      '    fields:',
      '      - name: channel',
      '        expression:',
      '          dialects:',
      '            - dialect: ANSI_SQL',
      '              expression: channel',
      '        datatype: Text',
      '        synonyms: [source]',
      'metrics:',
      '  - name: net_revenue',
      '    expression:',
      '      dialects:',
      '        - dialect: ANSI_SQL',
      "          expression: 'SUM(orders.amount) - SUM(returns.amount)'",
      '    format: currency',
      '    synonyms: [revenue, net sales]',
      '',
    ].join('\n'))
  })

  it('diffs lines and summarises what a version changed', () => {
    expect(lineDiff('a\nb\nc', 'a\nc\nd')).toEqual([
      { kind: 'same', text: 'a' }, { kind: 'removed', text: 'b' }, { kind: 'same', text: 'c' }, { kind: 'added', text: 'd' }])
    const next = { ...definition, metrics: [{ ...definition.metrics[0], synonyms: ['revenue', 'net sales', 'sales', 'income'] }] }
    expect(changeSummary(definition, next)).toBe('+2 synonyms')
    expect(changeSummary(definition, { ...next, metrics: [{ ...next.metrics[0], expression: 'SUM(orders.amount)' }] }))
      .toBe('Changed 1 metric · +2 synonyms')
    expect(changeSummary(undefined, definition)).toBe('First version')
  })
})
