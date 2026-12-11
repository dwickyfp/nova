import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Star } from 'lucide-react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import type { FavoriteDashboards } from '../contracts'
import { nativeDocuments } from '../documents'

const key = (epoch: number) => ['native-dataviz', 'favorite-dashboards', epoch]

/**
 * The person's own starred dashboards (RULES §10b: only they see them). A star
 * changes at once and goes back if the server refuses it.
 */
export function useFavorites() {
  const epoch = useAuthStore(state => state.securityEpoch)
  const client = useQueryClient()
  const list = useQuery({
    queryKey: key(epoch),
    queryFn: ({ signal }) => nativeDocuments(epoch).favoriteDashboards({ signal }),
    staleTime: 60_000, retry: false,
  })
  const change = useMutation({
    mutationFn: ({ id, favorite }: { id: string; favorite: boolean }) => nativeDocuments(epoch).setFavoriteDashboard(id, favorite),
    onMutate: async ({ id, favorite }) => {
      await client.cancelQueries({ queryKey: key(epoch) })
      const before = client.getQueryData<FavoriteDashboards>(key(epoch))
      const ids = (before?.dashboard_ids ?? []).filter(item => item !== id)
      client.setQueryData<FavoriteDashboards>(key(epoch), { dashboard_ids: favorite ? [id, ...ids] : ids })
      return { before }
    },
    onError: (error, _change, context) => {
      client.setQueryData(key(epoch), context?.before)
      toast.error(error instanceof ApiError && error.message ? error.message : 'The favorite could not be saved. Try again.')
    },
    onSuccess: result => client.setQueryData(key(epoch), result),
  })
  const ids = list.data?.dashboard_ids ?? []
  return {
    ids,
    /** False until the list loads, and when it cannot be read: then no Favorites section is drawn. */
    ready: list.isSuccess,
    has: (id: string) => ids.includes(id.toLowerCase()) || ids.includes(id),
    toggle: (id: string, favorite: boolean) => change.mutate({ id, favorite }),
  }
}

/** SPEC Favorite: a 24 px toggle with a 14 px star, yellow when on (the only yellow in LakeSpace), grey outline when off. */
export function FavoriteStar({ on, onChange, title, className, size = 'default' }: {
  on: boolean; onChange: (favorite: boolean) => void; title: string; className?: string
  /** `tap`: the phone list's 44 px target with a 20 px star (M10). The default is 22, the size of the ghost icon buttons beside it (the frame draws 24). */
  size?: 'default' | 'tap'
}) {
  return <button type='button' aria-pressed={on} aria-label={on ? `Remove ${title} from favorites` : `Add ${title} to favorites`}
    title={on ? 'Remove from favorites' : 'Add to favorites'}
    onClick={event => { event.stopPropagation(); onChange(!on) }}
    className={cn('inline-flex shrink-0 items-center justify-center outline-none', size === 'tap' ? 'size-11 rounded-[10px]' : 'size-[22px] rounded-(--radius-control)', ' hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring', className)}>
    {/* The favourite star colour (RULES §4). */}
    <Star aria-hidden strokeWidth={on ? 1.5 : 1.6}
      className={cn(size === 'tap' ? 'size-5' : 'size-3.5', on ? cn('text-star', size === 'default' && 'fill-star') : size === 'tap' ? 'text-muted-foreground' : 'text-disabled')} />
  </button>
}
