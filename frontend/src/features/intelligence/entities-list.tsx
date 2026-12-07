import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Fingerprint, KeyRound, MoreHorizontal } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/confirm-dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { EmptyState } from '@/components/ui/empty-state'
import { StatusBadge } from '@/components/ui/status-badge'
import { api } from '@/lib/api-client'
import { ContextChip, IconTile, ListRow, ListRows, SkeletonListRows, toneFor } from './lake-kit'

export type EntityRow = {
  id: string
  name: string
  description?: string
  relation: string | null
  key_columns: string[]
}

/** Per entity: the Feature Views, features and models the caller's role can see. */
export type EntityUsage = { entity_id: string; views: number; features: number; models: number }

/**
 * Frame 18: each entity with what it describes, its key, how many features,
 * Feature Views and models use it, and whether it has features yet (Active)
 * or not (Draft).
 */
export function EntitiesList({ entities, loading, error, retry, busy, onDeprecate }: {
  entities: EntityRow[] | undefined
  loading: boolean
  error: boolean
  retry: () => void
  busy: boolean
  onDeprecate: (entity: EntityRow) => Promise<unknown>
}) {
  const usage = useQuery({
    queryKey: ['intelligence', 'entity-usage'],
    queryFn: () => api.get<EntityUsage[]>('/features/entity-usage'),
  })
  const [deprecating, setDeprecating] = useState<EntityRow | null>(null)
  const byEntity = new Map((usage.data ?? []).map((item) => [item.entity_id, item]))

  if (loading) return <SkeletonListRows count={4} label="Loading entities" />
  if (error) {
    return <EmptyState icon={Fingerprint} title='Could not load entities' description='Try again in a moment.'
      action={<Button variant='outline' size='sm' onClick={retry}>Try again</Button>} />
  }
  if (!entities?.length) {
    return <EmptyState icon={Fingerprint} title='No entities yet'
      description='Click New entity, then give it a name and the key columns that identify it.' />
  }
  return <>
    <ListRows role='list' aria-label='Entities'>
      {entities.map((entity) => {
        const used = byEntity.get(entity.id)
        const active = Boolean(used?.views)
        const figure = (value: number | undefined) => (active && value !== undefined ? value.toLocaleString('en-US') : '—')
        return <ListRow key={entity.id} role='listitem'
          tile={<IconTile icon={Fingerprint} tone={active ? toneFor(entity.id) : 'slate'} />}
          name={entity.name}
          description={entity.description || entity.relation || undefined}
          chip={<ContextChip icon={KeyRound} label='Key' value={entity.key_columns.join(', ')} />}
          stats={[
            { label: 'Features', value: figure(used?.features) },
            { label: 'Views', value: figure(used?.views) },
            { label: 'Models', value: figure(used?.models) },
          ]}
          end={<>
            <StatusBadge tone={active ? 'success' : 'neutral'}>{active ? 'Active' : 'Draft'}</StatusBadge>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size='icon-sm' variant='ghost' aria-label={`Actions for ${entity.name}`}><MoreHorizontal /></Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align='end'>
                <DropdownMenuItem onSelect={() => {
                  void navigator.clipboard?.writeText(entity.name).then(() => toast.success('Name copied'))
                }}>Copy name</DropdownMenuItem>
                <DropdownMenuItem variant='destructive' disabled={busy} onSelect={() => setDeprecating(entity)}>Deprecate</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>}
        />
      })}
    </ListRows>
    <ConfirmDialog open={Boolean(deprecating)} onOpenChange={(open) => { if (!open) setDeprecating(null) }}
      title='Deprecate entity' confirmText='Deprecate' destructive isLoading={busy}
      desc={`Deprecate ${deprecating?.name ?? ''}? Feature Views keep working, but no new view can use it.`}
      handleConfirm={() => {
        const entity = deprecating
        setDeprecating(null)
        if (entity) void onDeprecate(entity)
      }} />
  </>
}
