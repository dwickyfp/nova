import { useContext } from 'react'
import { QueryClient, QueryClientContext, useMutation, useQuery } from '@tanstack/react-query'
import { api } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { sidebarData } from './data/sidebar-data'
import { type NavSection } from './types'

export type SectionKey = 'develop' | 'ai' | 'semantics' | 'ml' | 'governance' | 'monitor' | 'admin'
export type SidebarLayout = { order: SectionKey[]; hidden: SectionKey[]; hidden_pages: string[] }
export type SidebarState = { layout: SidebarLayout; available: SectionKey[]; role?: string | null }

export const SECTION_KEYS = sidebarData.sections.map((section) => section.key as SectionKey)
export const DEFAULT_SIDEBAR: SidebarLayout = { order: SECTION_KEYS, hidden: [], hidden_pages: [] }
/** Pages a person cannot hide; Customize sidebar does not list them (S5). */
export const REQUIRED_PAGES = new Set(['/monitoring/cluster', '/monitoring/health'])

/**
 * Governance and Admin hold pages only an administration role works in
 * (RULES §10c, frames S2 to S4; OPS_ADMIN by coordinator decision). The server applies the same rule; this copy only
 * draws the sidebar before its answer arrives.
 */
const ADMINISTRATION_ROLES = new Set(['ACCOUNTADMIN', 'SECURITYADMIN', 'OPS_ADMIN', 'user_admin', 'security_admin'])
const ADMINISTRATION_SECTIONS = new Set<SectionKey>(['governance', 'admin'])

/** Whether a role works in the administration pages (Governance, Admin, Autopilot). */
export function isAdministrationRole(role: string | null | undefined): boolean {
  return !!role && (ADMINISTRATION_ROLES.has(role) || ADMINISTRATION_ROLES.has(role.toUpperCase()))
}

export function availableFor(role: string | null | undefined): SectionKey[] {
  const administrator = isAdministrationRole(role)
  return SECTION_KEYS.filter((key) => administrator || !ADMINISTRATION_SECTIONS.has(key))
}

export const sidebarApi = {
  read: (signal?: AbortSignal) => api.get<SidebarState>('/navigation/sidebar', signal),
  save: (layout: SidebarLayout) => api.put<SidebarState>('/navigation/sidebar', layout),
}

// The sidebar also renders in isolated previews without a query client.
const detached = new QueryClient()

/** The caller's sidebar: the sections their active role may use and what they chose to hide. */
export function useSidebarState(): SidebarState {
  const client = useContext(QueryClientContext)
  const epoch = useAuthStore((state) => state.securityEpoch)
  const role = useAuthStore((state) => state.auth.user?.activeRole ?? null)
  const query = useQuery(
    {
      queryKey: ['sidebar', epoch, role],
      queryFn: ({ signal }) => sidebarApi.read(signal),
      enabled: !!client,
      staleTime: 60_000,
      retry: false,
    },
    client ?? detached
  )
  return query.data ?? { layout: DEFAULT_SIDEBAR, available: availableFor(role), role }
}

export function useSaveSidebar() {
  const client = useContext(QueryClientContext) ?? detached
  return useMutation(
    {
      mutationFn: sidebarApi.save,
      onSuccess: () => client.invalidateQueries({ queryKey: ['sidebar'] }),
    },
    client
  )
}

/** Sections in the person's order, without the ones their role cannot use or they hid. */
export function visibleSections(state: SidebarState): NavSection[] {
  const byKey = new Map(sidebarData.sections.map((section) => [section.key as SectionKey, section]))
  const order = [...state.layout.order, ...SECTION_KEYS.filter((key) => !state.layout.order.includes(key))]
  const hiddenPages = new Set(state.layout.hidden_pages.filter((url) => !REQUIRED_PAGES.has(url)))
  return order
    .filter((key) => state.available.includes(key) && !state.layout.hidden.includes(key))
    .map((key) => byKey.get(key)!)
    .filter(Boolean)
    .map((section) => ({ ...section, items: section.items.filter((item) => !hiddenPages.has(String(item.url))) }))
    .filter((section) => section.items.length > 0)
}

export function useNavSections(): NavSection[] {
  return visibleSections(useSidebarState())
}
