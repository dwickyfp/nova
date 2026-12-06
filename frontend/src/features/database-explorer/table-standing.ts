import { useQuery } from '@tanstack/react-query'
import { api } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { resolveSecurable } from './catalog-metadata-api'
import type { DatabaseUsageResponse } from './types'

/**
 * The header's Owner and Popularity facts (frame 04): the owner from the
 * catalog, and popularity as this table's quartile by queries among the
 * schema's tables over the last 30 days (1–4 of 4 bars).
 */
export function useTableStanding(catalog: string, database: string, table: string, enabled = true) {
  const epoch = useAuthStore((state) => state.securityEpoch)
  const securable = useQuery({
    queryKey: ['explorer', 'securable', epoch, catalog, database, table],
    queryFn: () => resolveSecurable(catalog, database, table),
    enabled,
    staleTime: 60_000,
    retry: false,
  })
  const usage = useQuery<DatabaseUsageResponse>({
    queryKey: ['explorer', 'database-usage', epoch, database],
    queryFn: () => api.get<DatabaseUsageResponse>(`/explorer/databases/${encodeURIComponent(database)}/usage?days=30`),
    enabled,
    staleTime: 60_000,
    retry: false,
  })
  const tables = usage.data?.tables ?? []
  const own = tables.find((row) => row.name === table)
  const owner = securable.data?.owner_name ?? own?.owner ?? null
  let popularity: number | null = null
  if (own && tables.length > 0) {
    const atOrBelow = tables.filter((row) => row.queries <= own.queries).length
    popularity = own.queries > 0 ? Math.max(1, Math.ceil((atOrBelow / tables.length) * 4)) : 0
  }
  return { owner, popularity }
}
