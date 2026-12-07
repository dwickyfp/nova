import { describe, expect, it } from 'vitest'
import { activeNavLink, sidebarData } from './sidebar-data'

function navUrls() {
  return [
    ...sidebarData.top,
    ...sidebarData.sections.flatMap((section) => section.items),
    ...sidebarData.bottom,
  ].map((item) => String(item.url))
}

describe('sidebar navigation', () => {
  it('has the seven LakeSpace sections in order (RULES §10c)', () => {
    expect(sidebarData.sections.map((section) => section.title)).toEqual([
      'Develop',
      'AI',
      'Semantics',
      'Machine learning',
      'Governance',
      'Monitor',
      'Admin',
    ])
    expect(sidebarData.top.map((item) => item.title)).toEqual(['Home', 'Studio'])
    expect(sidebarData.bottom.map((item) => item.title)).toEqual(['Docs'])
  })

  it('opens Develop and AI by default', () => {
    expect(
      sidebarData.sections.filter((section) => section.defaultOpen).map((section) => section.key),
    ).toEqual(['develop', 'ai'])
  })

  it('lists every page once, Audit only under Governance', () => {
    const urls = navUrls()
    expect(new Set(urls).size).toBe(urls.length)
    const governance = sidebarData.sections.find((section) => section.key === 'governance')!
    expect(governance.items.map((item) => item.url)).toContain('/monitoring/audit')
  })

  // The query pages are tabs of one Queries page; Stages, Functions, and
  // External Catalogs live inside Database Explorer (NOVA-138); Tasks and Task
  // Graphs are one Tasks page.
  it('has no entry for pages merged into another page', () => {
    const urls = navUrls()
    for (const merged of [
      '/query-history',
      '/active-query',
      '/query-cost',
      '/monitoring/autopilot',
      '/stages',
      '/functions',
      '/external-catalogs',
      '/tasks-manager',
      '/task-graphs',
      '/agents/semantic',
    ]) {
      expect(urls).not.toContain(merged)
    }
  })

  it('selects the longest matching link', () => {
    expect(activeNavLink('/agents/tools')?.link.title).toBe('Tools')
    expect(activeNavLink('/agents/abc')?.link.title).toBe('Agents')
    expect(activeNavLink('/agents/abc')?.section?.title).toBe('AI')
    expect(activeNavLink('/')?.link.title).toBe('Home')
    expect(activeNavLink('/workspaces?tab=1')?.link.title).toBe('Workspaces')
    expect(activeNavLink('/unknown')).toBeNull()
  })

  it('marks no item current on Profile, which sits under /settings', () => {
    expect(activeNavLink('/settings/profile')).toBeNull()
    expect(activeNavLink('/settings')?.link.title).toBe('Admin Settings')
  })
})
