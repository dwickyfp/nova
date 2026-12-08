import { useQuery } from '@tanstack/react-query'
import { api } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import type { ExplorerNode } from './types'

/** `GET /explorer/owner`: the role that owns an object, or a Semantic View's owning user. */
export type ObjectOwnerResponse = {
  owner: string | null
  owner_type: 'role' | 'user' | null
}

/** What the owner read needs for one node; `null` for a node without an owner (a group). */
export function ownerQueryOf(node: ExplorerNode): Record<string, string> | null {
  if (node.type === 'group') return null
  if (node.type === 'catalog') {
    const catalog = node.id.replace(/^catalog-/, '')
    return { kind: 'catalog', catalog, name: catalog }
  }
  if (!node.catalog) return null
  if (node.type === 'database') {
    return { kind: 'database', catalog: node.catalog, name: node.database ?? node.label }
  }
  if (!node.database) return null
  return { kind: node.type, catalog: node.catalog, database: node.database, name: node.label }
}

/**
 * The owner the object header shows, read on the caller's own session: the
 * gateway answers only for an object the active role sees. Unknown, refused
 * or failed reads are `null`, never an error.
 */
export function useObjectOwner(node: ExplorerNode): ObjectOwnerResponse | null {
  const epoch = useAuthStore((state) => state.securityEpoch)
  const params = ownerQueryOf(node)
  const query = useQuery<ObjectOwnerResponse>({
    queryKey: ['explorer', 'owner', epoch, params],
    queryFn: () => api.get<ObjectOwnerResponse>(`/explorer/owner?${new URLSearchParams(params ?? {})}`),
    enabled: !!params,
    staleTime: 60_000,
    retry: false,
  })
  return query.data?.owner ? query.data : null
}
