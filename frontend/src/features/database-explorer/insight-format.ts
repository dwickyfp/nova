import type { SyncChange } from '@/features/external-catalogs/api'

/** Text helpers of the external catalog (04i) and stage (06) pages. */

export type StageAccess = {
  scope: string
  grants: { role: string; privileges: string[]; read: boolean; write: boolean; members?: number | null; granted_by?: string | null }[]
}

/** "ANALYTICS.DIM_ACCOUNT · 1 column added" (frame 04i, Sync). */
export function syncChangeText(change: SyncChange): string {
  const name = `${change.database}.${change.object}`
  if (change.change === 'added') return `${name} added`
  if (change.change === 'dropped') return `${name} dropped`
  const plural = (n: number) => `${n} column${n === 1 ? '' : 's'}`
  const parts = [
    change.columns_added ? `${plural(change.columns_added)} added` : null,
    change.columns_removed ? `${plural(change.columns_removed)} removed` : null,
  ].filter(Boolean)
  return `${name} · ${parts.length ? parts.join(', ') : 'columns changed'}`
}

/** "2 roles can read", or only the caller's own role when they may see no other. */
export function readersFact(access: StageAccess | undefined, role: string | null): string | null {
  if (!access) return null
  const readers = access.grants.filter((grant) => grant.read)
  if (access.scope === 'all') return `${readers.length} ${readers.length === 1 ? 'role can' : 'roles can'} read`
  return role && readers.some((grant) => grant.role === role) ? `${role} can read` : null
}
