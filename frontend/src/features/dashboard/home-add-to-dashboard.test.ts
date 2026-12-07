import { afterEach, describe, expect, it, vi } from 'vitest'

const read = vi.fn()
const apply = vi.fn()
vi.mock('@/features/native-dataviz/documents', () => ({ nativeDocuments: () => ({ read, apply }) }))

import { addFigureToDashboard, figureText } from './home-add-to-dashboard'

const figure = { title: 'Queries today', value: '12,480', change: '+3.1% vs yesterday', window: 'Since 00:00' }
const now = new Date(2026, 11, 5, 6, 10)

afterEach(() => vi.clearAllMocks())

describe('figureText', () => {
  it('writes the value, change, window and time taken', () => {
    expect(figureText(figure, now)).toBe('12,480 · +3.1% vs yesterday\nSince 00:00 · as of Dec 5, 06:10')
    expect(figureText({ ...figure, change: undefined }, now)).toBe('12,480\nSince 00:00 · as of Dec 5, 06:10')
  })
})

describe('addFigureToDashboard', () => {
  it('adds a text widget to the first page of the draft at its revision', async () => {
    read.mockResolvedValue({
      revision: 7,
      definition: { schema_version: 3, dashboard_id: 'd', title: 'Ops', pages: [{ page_id: 'p1', title: 'Page 1', elements: [] }] },
    })
    apply.mockResolvedValue({ new_revision: 8 })
    await addFigureToDashboard(1, 'd', figure, now)
    expect(read).toHaveBeenCalledWith('dashboards', 'd', { draft: true })
    const body = apply.mock.calls[0][1]
    expect(body.expected_revision).toBe(7)
    expect(body.changes).toHaveLength(1)
    const change = body.changes[0]
    expect(change.op).toBe('widget.add')
    expect(change.page_id).toBe('p1')
    expect(change.widget).toMatchObject({ kind: 'text', title: 'Queries today', style: 'body', layout: { w: 3, h: 2 } })
  })

  it('refuses a dashboard without a page', async () => {
    read.mockResolvedValue({ revision: 1, definition: { pages: [] } })
    await expect(addFigureToDashboard(1, 'd', figure, now)).rejects.toThrow('no page')
    expect(apply).not.toHaveBeenCalled()
  })
})
