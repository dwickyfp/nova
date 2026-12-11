import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { page } from 'vitest/browser'
import { AiSearchSection } from './ai-search-section'
import '@/styles/index.css'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const box = (text: string) => {
  const cell = Array.from(document.querySelectorAll('th')).find((th) => th.textContent?.trim() === text)
  if (!cell) throw new Error(`no ${text} header`)
  return cell.getBoundingClientRect()
}

// QA D13: at about 800 px the Index and Source headers were drawn on top of
// each other and the empty line ran into the header row.
describe('AI Search indexes table at tablet width', () => {
  it('keeps the headers apart and the empty line below them', async () => {
    await page.viewport(800, 900)
    await render(
      <QueryClientProvider client={new QueryClient()}>
        <div style={{ width: 520 }}>
          <AiSearchSection indexes={[]} loading={false} error={false} retry={vi.fn()} busy={false} run={vi.fn()} onDelete={vi.fn()} onCreate={vi.fn()} />
        </div>
      </QueryClientProvider>,
    )
    const empty = page.getByText('No search indexes yet. Click New index to create one from a table.')
    await expect.element(empty).toBeVisible()
    const index = box('Index')
    const source = box('Source')
    expect(index.width).toBeGreaterThanOrEqual(120)
    expect(index.right).toBeLessThanOrEqual(source.left + 0.5)
    expect(empty.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(index.bottom - 0.5)
  })
})
