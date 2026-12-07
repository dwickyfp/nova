import { afterEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AssistantProvider } from '@/features/assistant'
import { MonitoringQueryHistory } from './index'

describe('Query History Astro action', () => {
  afterEach(() => vi.restoreAllMocks())

  it('maps the copilot failed status action to the history API ERROR filter', async () => {
    const historyUrls: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/monitoring/queries/history')) {
        historyUrls.push(url)
        return new Response(JSON.stringify({ items: [], total: 0 }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.endsWith('/assistant/threads') && init?.method === 'POST') {
        return new Response(JSON.stringify({ thread_id: 'history-thread' }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.endsWith('/assistant/threads/history-thread/messages') && init?.method === 'POST') {
        return new Response(
          'event: client_action\ndata: {"capability":"surface.set_filter","args":{"filter":"status","value":"FAILED"},"correlation_id":"filter-1","surface_id":"monitoring.query_history"}\n\nevent: done\ndata: {"message_id":"answer-1","finish_reason":"stop"}\n\n',
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        )
      }
      if (url.endsWith('/assistant/threads/history-thread/application-events')) {
        return new Response(JSON.stringify({ recorded: true, verification: 'verified' }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(null, { status: 204 })
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const screen = await render(
      <QueryClientProvider client={client}>
        <AssistantProvider loadWorkspaceDefaults={false}>
          <MonitoringQueryHistory />
        </AssistantProvider>
      </QueryClientProvider>,
    )
    await screen.getByRole('button', { name: 'Ask Astro' }).click()
    await vi.waitFor(() => expect(historyUrls.some((url) => url.includes('status=ERROR'))).toBe(true))
  })

  it('filters on one status, drops the filter for both, and exports the filtered history', async () => {
    const historyUrls: string[] = []
    const item = {
      log_id: 'l1', event_time: '2026-12-06T09:14:02Z', user_name: 'dwicky', sql_text: '=SUM(1)',
      status: 'ERROR', error_message: 'boom', duration_ms: 184, rows_affected: 0, query_id: 'q-1',
      file_id: null, database_name: 'sales_db', schema_name: '', session_id: 's',
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/monitoring/queries/history')) {
        historyUrls.push(url)
        return new Response(JSON.stringify({ items: [item], total: 1 }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(null, { status: 204 })
    })
    const blobs: Blob[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      blobs.push(blob as Blob)
      return 'blob:history'
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const screen = await render(
      <QueryClientProvider client={client}>
        <AssistantProvider loadWorkspaceDefaults={false}>
          <MonitoringQueryHistory embedded />
        </AssistantProvider>
      </QueryClientProvider>,
    )
    await expect.element(screen.getByText('=SUM(1)').first()).toBeVisible()
    await expect.element(screen.getByRole('button', { name: 'Ask Astro' })).not.toBeInTheDocument()

    const pick = async (labels: string[]) => {
      await screen.getByRole('button', { name: 'Status', exact: true }).click()
      for (const label of labels) await screen.getByRole('checkbox', { name: label }).click()
      await screen.getByRole('button', { name: 'Apply' }).click()
    }
    await pick(['Failed'])
    await vi.waitFor(() => expect(historyUrls[historyUrls.length - 1]).toContain('status=ERROR'))
    await pick(['Finished'])
    await expect.element(screen.getByText('Failed, Finished')).toBeVisible()
    await vi.waitFor(() => expect(historyUrls[historyUrls.length - 1]).not.toContain('status='))

    await screen.getByRole('button', { name: 'Export' }).click()
    await vi.waitFor(() => expect(blobs).toHaveLength(1))
    expect(historyUrls[historyUrls.length - 1]).toContain('limit=500')
    const csv = await blobs[0].text()
    expect(csv.split('\n')[0]).toBe('started,user,database,query,status,duration_ms,rows,query_id')
    expect(csv).toContain(`"'=SUM(1)","Failed","184"`)
  })
})
