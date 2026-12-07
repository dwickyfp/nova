import { Cloud, Database, Waypoints, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

/** Icon tile per source (design: lake for LakeSpace, teal for Snowflake, green for PostgreSQL). */
const sourceTile: Record<string, { icon: LucideIcon; className: string }> = {
  internal: { icon: Database, className: 'bg-tile-lake-bg text-tile-lake' },
  starrocks: { icon: Database, className: 'bg-tile-lake-bg text-tile-lake' },
  snowflake: { icon: Cloud, className: 'bg-tile-teal-bg text-tile-teal' },
  postgres: { icon: Database, className: 'bg-tile-green-bg text-tile-green' },
  iceberg: { icon: Database, className: 'bg-tile-amber-bg text-tile-amber' },
  kafka: { icon: Waypoints, className: 'bg-tile-rose-bg text-tile-rose' },
}

/** The 28 px tile (radius 8, 16 px icon) for a source type. */
export function SourceTile({ type, className }: { type: string; className?: string }) {
  const tile = sourceTile[type] ?? { icon: Database, className: 'bg-tile-slate-bg text-tile-slate' }
  const Icon = tile.icon
  return (
    <span
      aria-hidden='true'
      className={cn(
        'flex size-7 shrink-0 items-center justify-center rounded-md [&>svg]:size-4',
        tile.className,
        className
      )}
    >
      <Icon />
    </span>
  )
}
