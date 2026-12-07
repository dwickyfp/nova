import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { cleanup, render } from 'vitest-browser-react'
import { PublishDialog } from './publish-dialog'
import { VersionHistory } from './version-history'
import '@/styles/index.css'

const history = vi.fn()
vi.mock('../documents', () => ({
  nativeDocuments: () => ({ history: (...args: unknown[]) => history(...args), grants: async () => ({ grants: [] }) }),
}))

afterEach(async () => { await cleanup() })

const wrap = (node: ReactNode) => render(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>)
const revision = (n: number, author_kind: 'person' | 'astro') =>
  ({ revision: n, schema_version: 3, digest: 'a'.repeat(64), author_name: 'dwicky', author_kind, created_at: '2026-12-06T08:00:00Z', release_notes: '' })

describe('VersionHistory (D10b)', () => {
  it('lists the versions that saved a change by Astro under By Astro', async () => {
    history.mockResolvedValue([revision(3, 'person'), revision(2, 'astro'), revision(1, 'person')])
    await wrap(<VersionHistory open onOpenChange={() => {}} dashboardId='d1' epoch={1} current={3} title='Retail' canRestore={false} onRestore={async () => {}} />)
    const list = page.getByRole('list', { name: 'Versions' })
    await expect.poll(() => list.getByRole('button').all().length).toBe(3)
    await userEvent.click(page.getByRole('radio', { name: 'By Astro' }))
    await expect.poll(() => list.getByRole('button').all().length).toBe(1)
    const row = list.getByRole('button').element()
    expect(row.textContent).toContain('Version 2')
    expect(row.textContent).toContain('Drafted by Astro, saved by dwicky')
    expect(row.textContent).toContain('Astro · ')
  })
})

describe('PublishDialog (D10)', () => {
  it('shows Notify people and Preview as role turned off, with the reason', async () => {
    await wrap(<PublishDialog open onOpenChange={() => {}} onPublish={async () => {}} version={15} changes={[]} dashboardId='d1' epoch={1} />)
    const notify = page.getByRole('switch', { name: 'Notify people with access' })
    await expect.element(notify).toBeDisabled()
    await expect.element(notify).toHaveAccessibleDescription('Not available yet: LakeStudio can’t send this note.')
    const preview = page.getByRole('button', { name: 'Preview as role' })
    await expect.element(preview).toBeDisabled()
    await expect.element(preview).toHaveAccessibleDescription('Not available yet')
  })
})
