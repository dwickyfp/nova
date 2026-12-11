import type { CSSProperties, ReactNode } from 'react'
import { ArrowDownRight, ArrowUpRight, Minus, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

/**
 * LakeSpace kit parts that more than one feature draws (SPEC.md › Icon tile,
 * Chip, Inline stat and Trend). The feature kits in monitoring, intelligence
 * and native-dataviz re-export these, so each part is built once.
 */

export type TileTone = 'lake' | 'green' | 'amber' | 'rose' | 'teal' | 'slate'

/** Background and icon colour of each tile tone. */
export const TILE_TONES: Record<TileTone, string> = {
  lake: 'bg-tile-lake-bg text-tile-lake',
  green: 'bg-tile-green-bg text-tile-green',
  amber: 'bg-tile-amber-bg text-tile-amber',
  rose: 'bg-tile-rose-bg text-tile-rose',
  teal: 'bg-tile-teal-bg text-tile-teal',
  slate: 'bg-tile-slate-bg text-tile-slate',
}

export type IconTileSize = 22 | 24 | 28 | 32 | 36

const TILE_SIZES: Record<IconTileSize, string> = {
  22: 'size-[22px] rounded-sm [&>svg]:size-[13px]',
  24: 'size-6 rounded-sm [&>svg]:size-3.5',
  28: 'size-7 rounded-md [&>svg]:size-4',
  32: 'size-8 rounded-md [&>svg]:size-4',
  36: 'size-9 rounded-lg [&>svg]:size-[18px]',
}

/**
 * SPEC › Icon tile: 28 and 32 at radius 8 with a 16 icon, 24 and 22 at
 * radius 6 with a 14 and 13 icon, 36 at radius 10 with an 18 icon. Pass the
 * icon as `icon`, or an element as children.
 */
export function IconTile({
  icon: Icon,
  tone = 'lake',
  size = 28,
  className,
  children,
}: {
  icon?: LucideIcon
  tone?: TileTone
  size?: IconTileSize
  className?: string
  children?: ReactNode
}) {
  return (
    <span
      aria-hidden='true'
      data-slot='icon-tile'
      className={cn('inline-flex shrink-0 items-center justify-center', TILE_SIZES[size], TILE_TONES[tone], className)}
    >
      {Icon ? <Icon /> : children}
    </span>
  )
}

/** SPEC › Chip: 20 high, padding 0 8 0 6, gap 5, radius 6, 1 px border/default; key muted, value primary. */
export function ContextChip({
  icon: Icon,
  label,
  value,
  className,
}: {
  icon?: LucideIcon
  label: string
  value: ReactNode
  className?: string
}) {
  return (
    <span
      data-slot='context-chip'
      className={cn(
        'inline-flex h-5 max-w-full min-w-0 items-center gap-[5px] rounded-sm border border-border bg-surface ps-1.5 pe-2 type-caption',
        className
      )}
    >
      {Icon ? <Icon aria-hidden='true' className='size-3 shrink-0 text-muted-foreground' /> : null}
      <span className='shrink-0 text-muted-foreground'>{label}</span>
      <span className='truncate text-foreground'>{value}</span>
    </span>
  )
}

/** SPEC › Inline stat: Caption label in text/muted over a Figure/Small value; an empty value shows a muted dash. */
export function InlineStat({
  label,
  value,
  className,
  style,
}: {
  label: string
  value: ReactNode
  className?: string
  style?: CSSProperties
}) {
  const empty = value === null || value === undefined || value === '' || value === '—'
  return (
    <div data-slot='inline-stat' className={cn('flex min-w-0 flex-col', className)} style={style}>
      <span className='truncate type-caption text-muted-foreground'>{label}</span>
      <span className={cn('truncate type-figure-small', empty ? 'text-muted-foreground' : 'text-foreground')}>
        {empty ? '—' : value}
      </span>
    </div>
  )
}

export type TrendDirection = 'up' | 'down' | 'flat'

const TREND: Record<TrendDirection, [LucideIcon, string]> = {
  up: [ArrowUpRight, 'bg-status-success-bg text-status-success'],
  down: [ArrowDownRight, 'bg-status-danger-bg text-status-danger'],
  flat: [Minus, 'bg-status-neutral-bg text-status-neutral'],
}

/** SPEC › Trend: 18 high, padding 0 6 0 4, gap 2, radius 6, Caption/Medium. */
export function Trend({ direction, text, className }: { direction: TrendDirection; text: string; className?: string }) {
  const [Icon, tone] = TREND[direction]
  return (
    <span
      data-slot='trend'
      className={cn(
        'inline-flex h-[18px] w-fit shrink-0 items-center gap-0.5 rounded-sm ps-1 pe-1.5 type-caption-medium tabular-nums',
        tone,
        className
      )}
    >
      <Icon aria-hidden className='size-3' />
      {text}
    </span>
  )
}
