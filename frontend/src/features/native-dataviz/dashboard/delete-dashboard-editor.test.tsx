import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { DashboardEditor } from './editor'
import { calls, clients, DASHBOARD, fetchMock, installQaEditor, json, route, server } from './qa-editor-harness'
import '@/styles/index.css'

/* QA D7: the owner deletes a dashboard from the view-mode … menu and returns to the list. */

installQaEditor()

function summary(owner: string) {
  return { resource_id: DASHBOARD, kind: 'dashboard', owner_name: owner, workspace_id: 'personal', title: 'Sales overview',
    updated_at: '2026-12-11T10:00:00Z', metadata_revision: server.revision, grants_revision: 1,
    current_publication_id: null, revision: server.revision }
}

async function open(owner: string) {
  server.permissionList = ['view', 'interact', 'comment', 'edit', 'publish', 'manage']
  fetchMock.mockImplementation(async (url: string, options: RequestInit = {}) => {
    if (url.includes('/viz/dashboards?') && url.includes('draft=true')) {
      calls.push({ url, method: 'GET', body: null })
      return json([summary(owner)])
    }
    if (url.endsWith(`/viz/dashboards/${DASHBOARD}`) && options.method === 'DELETE') {
      const body = JSON.parse(String(options.body)) as { operation_id: string; expected_revision: number }
      calls.push({ url, method: 'DELETE', body })
      return json({ operation_id: body.operation_id, resource_id: DASHBOARD, base_revision: server.revision,
        new_revision: server.revision, event_sequence: server.revision, committed_at: '2026-12-11T10:00:00Z' })
    }
    return route(url, options)
  })
  const onBack = vi.fn()
  const client = new QueryClient()
  clients.push(client)
  // A phone-width frame shows the reading actions in the … menu (M11).
  const screen = await render(<QueryClientProvider client={client}><TooltipProvider>
    <div style={{ height: 720, width: 400, display: 'flex' }}>
      <DashboardEditor dashboardId={DASHBOARD} workspaceId='personal' onBack={onBack} />
    </div>
  </TooltipProvider></QueryClientProvider>)
  await expect.element(screen.getByRole('heading', { name: 'Sales overview' })).toBeVisible()
  await expect.poll(() => calls.some(call => call.url.includes('draft=true'))).toBe(true)
  return { screen, onBack }
}

describe('Delete from the dashboard', { timeout: 30_000 }, () => {
  it('deletes after confirming and goes back to the list', async () => {
    const { screen, onBack } = await open('alice')
    await screen.getByRole('button', { name: 'More actions' }).click()
    await screen.getByRole('menuitem', { name: 'Delete' }).click()
    await expect.element(screen.getByRole('heading', { name: 'Delete Sales overview' })).toBeVisible()
    await screen.getByRole('button', { name: 'Delete dashboard' }).click()
    await expect.poll(() => onBack.mock.calls.length).toBe(1)
    const deleted = calls.find(call => call.method === 'DELETE')!
    expect(deleted.body).toMatchObject({ expected_revision: server.revision })
  })

  it('offers no Delete to someone who only edits it', async () => {
    const { screen } = await open('bob')
    await screen.getByRole('button', { name: 'More actions' }).click()
    await expect.element(screen.getByRole('menuitem', { name: 'Add to favorites' })).toBeVisible()
    await expect.element(screen.getByRole('menuitem', { name: 'Delete' })).not.toBeInTheDocument()
  })
})
