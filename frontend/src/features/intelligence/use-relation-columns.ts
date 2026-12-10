import { useQuery } from '@tanstack/react-query'
import { metadataApi } from '@/features/agents/metadata-api'

/** The columns of a relation named `catalog.database.relation` (or `database.relation`). */
export function useRelationColumns(relation: string) {
  const parts = relation.split('.')
  const name = parts.length > 1 ? parts[parts.length - 1] : ''
  const database = parts.slice(0, -1).join('.')
  return useQuery({
    queryKey: ['intelligence', 'columns', relation],
    queryFn: () => metadataApi.getTableDetail(database, name),
    enabled: Boolean(database && name),
  })
}
