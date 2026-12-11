import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { page } from 'vitest/browser'
import { AiSearchSection, type SearchIndex } from './ai-search-section'
import '@/styles/index.css'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const box = (text: string) => {
  const cell = Array.from(document.querySelectorAll('th')).find((th) => th.textContent?.trim() === text)
  if (!cell) throw new Error(`no ${text} header`)
  return cell.getBoundingClientRect()
}

const ORDERS: SearchIndex = {
  name: 'orders_notes',
  source_relation: 'sales.public.orders',
  model_alias: null,
  active_version: 1,
  status: 'READY',
  indexed_rows: 1200,
}

function renderSection(indexes: SearchIndex[]) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <div style={{ width: 520 }}>
        <AiSearchSection indexes={indexes} loading={false} error={false} retry={vi.fn()} busy={false} run={vi.fn()} onDelete={vi.fn()} onCreate={vi.fn()} />
      </div>
    </QueryClientProvider>,
  )
}

// QA D13: at about 800 px the Index and Source headers were drawn on top of
// each other and the first row ran into the header row.
describe('AI Search indexes table at tablet width', () => {
  it('keeps the headers apart and the first row below them', async () => {
    await page.viewport(800, 900)
    await renderSection([ORDERS])
    const row = page.getByRole('cell', { name: 'orders_notes', exact: true })
    await expect.element(row).toBeVisible()
    const index = box('Index')
    const source = box('Source')
    expect(index.width).toBeGreaterThanOrEqual(120)
    expect(index.right).toBeLessThanOrEqual(source.left + 0.5)
    expect(row.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(index.bottom - 0.5)
  })

  // RULES §9: with nothing to list, the empty pattern replaces the headed table.
  it('shows the empty state without table headers when there are no indexes', async () => {
    await renderSection([])
    await expect.element(page.getByText('No indexes yet', { exact: true })).toBeVisible()
    await expect.element(page.getByText('New index builds one from a table or a stage.')).toBeVisible()
    expect(document.querySelectorAll('th')).toHaveLength(0)
  })
})
