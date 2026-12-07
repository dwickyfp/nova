import { ChevronLeft, ChevronRight, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

/**
 * LakeSpace building blocks shared by the Intelligence pages (agents, skills,
 * tools, semantic views, AI search, entities, feature store, ML models). Each
 * one follows its measured part in docs/design/lakespace/SPEC.md and the list
 * row pattern of RULES.md 8.
 */

export type TileTone = 'lake' | 'green' | 'amber' | 'rose' | 'teal' | 'slate'

const TILE_TONES: Record<TileTone, string> = {
  lake: 'bg-tile-lake-bg text-tile-lake',
  green: 'bg-tile-green-bg text-tile-green',
  amber: 'bg-tile-amber-bg text-tile-amber',
  rose: 'bg-tile-rose-bg text-tile-rose',
  teal: 'bg-tile-teal-bg text-tile-teal',
  slate: 'bg-tile-slate-bg text-tile-slate',
}

const TONE_CYCLE: TileTone[] = ['lake', 'green', 'amber', 'teal', 'rose']

/** A stable tile tone for a name, so a row keeps its colour between visits. */
export function toneFor(key: string | null | undefined): TileTone {
  key = key ?? ''
  let hash = 0
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) | 0
  return TONE_CYCLE[Math.abs(hash) % TONE_CYCLE.length]
}

/** SPEC › Icon tile: 28 (radius 8, 16 px icon), 24 (radius 6, 14 px), 22 (radius 6, 13 px). */
export function IconTile({
  icon: Icon,
  tone = 'lake',
  size = 28,
  className,
}: {
  icon: LucideIcon
  tone?: TileTone
  size?: 22 | 24 | 28 | 36
  className?: string
}) {
  return (
    <span
      aria-hidden='true'
      data-slot='icon-tile'
      className={cn(
        'flex shrink-0 items-center justify-center',
        size === 28 && 'size-7 rounded-md [&>svg]:size-4',
        size === 24 && 'size-6 rounded-sm [&>svg]:size-3.5',
        size === 22 && 'size-[22px] rounded-sm [&>svg]:size-[13px]',
        size === 36 && 'size-9 rounded-lg [&>svg]:size-[18px]',
        TILE_TONES[tone],
        className
      )}
    >
      <Icon />
    </span>
  )
}

/** SPEC › Chip: 20 high, padding 0 8 0 6, gap 5, radius 6, 1 px border/default. */
export function ContextChip({
  icon: Icon,
  label,
  value,
  className,
}: {
  icon?: LucideIcon
  label: string
  value: React.ReactNode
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

/** SPEC › Inline stat: Caption label over a Figure/Small value. */
export function InlineStat({
  label,
  value,
  className,
  style,
}: {
  label: string
  value: React.ReactNode
  className?: string
  style?: React.CSSProperties
}) {
  const empty = value === null || value === undefined || value === '' || value === '—'
  return (
    <div data-slot='inline-stat' className={cn('flex min-w-0 flex-col', className)} style={style}>
      <span className='truncate type-caption text-muted-foreground'>{label}</span>
      <span
        className={cn(
          'truncate text-sm leading-4 font-medium tabular-nums',
          empty ? 'text-muted-foreground' : 'text-foreground'
        )}
      >
        {empty ? '—' : value}
      </span>
    </div>
  )
}

/** SPEC › Tag: 18 high, padding 0 6, radius 6, bg/muted, Caption in text/secondary. */
export function Tag({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <span
      data-slot='tag'
      className={cn(
        'inline-flex h-[18px] shrink-0 items-center rounded-sm bg-muted px-1.5 type-caption text-ink-secondary',
        className
      )}
    >
      {children}
    </span>
  )
}

/** A tile tone stored on a record (agent ``color``), else one from its name. */
export function storedTone(color: string | null | undefined, key: string): TileTone {
  return color && color in TILE_TONES ? (color as TileTone) : toneFor(key)
}

/** SPEC › Count: 16 high pill, padding 0 6, radius 9, Caption in text/secondary. */
export function CountPill({ value, className }: { value: number | string; className?: string }) {
  return (
    <span
      className={cn(
        'inline-flex h-4 items-center rounded-[9px] bg-muted px-1.5 type-caption text-ink-secondary tabular-nums',
        className
      )}
    >
      {value}
    </span>
  )
}

/**
 * RULES 8 list row: 52 high, radius 12, 1 px border, padding 0 10 0 12, gap 14.
 * Identity (tile, name, one-line description), a context chip, inline stats
 * and an end slot for the status pill, switch and ⋯ menu.
 */
export function ListRow({
  tile,
  name,
  description,
  nameWidth = 280,
  chip,
  chipWidth = 220,
  stats,
  statWidth = 72,
  end,
  selected,
  className,
  ...props
}: Omit<React.ComponentProps<'div'>, 'children'> & {
  tile?: React.ReactNode
  name: React.ReactNode
  description?: React.ReactNode
  nameWidth?: number
  chip?: React.ReactNode
  chipWidth?: number
  stats?: { label: string; value: React.ReactNode }[]
  statWidth?: number
  end?: React.ReactNode
  selected?: boolean
}) {
  return (
    <div
      data-slot='list-row'
      data-selected={selected ? 'true' : undefined}
      className={cn(
        'flex min-h-[52px] items-center gap-3.5 rounded-xl border bg-surface py-2 ps-3 pe-2.5 transition-colors max-md:flex-wrap max-md:gap-y-2',
        selected ? 'border-lake bg-selected' : 'border-border',
        props.onClick && 'cursor-pointer hover:bg-subtle',
        className
      )}
      {...props}
    >
      {tile}
      <div
        className='flex min-w-0 flex-col max-md:min-w-[8rem] max-md:flex-1'
        style={{ width: nameWidth, flexShrink: 1 }}
      >
        <div className='truncate type-body-medium text-foreground'>{name}</div>
        {description ? (
          <div className='truncate type-caption text-muted-foreground'>{description}</div>
        ) : null}
      </div>
      {chip !== undefined ? (
        <div className='hidden min-w-0 shrink items-center lg:flex' style={{ width: chipWidth }}>
          {chip}
        </div>
      ) : null}
      <div className='hidden min-w-0 flex-1 items-center gap-5 md:flex'>
        {(stats ?? []).map((stat) => (
          <InlineStat key={stat.label} label={stat.label} value={stat.value} style={{ width: statWidth }} />
        ))}
      </div>
      <div
        className='ms-auto flex shrink-0 items-center justify-end gap-3'
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {end}
      </div>
    </div>
  )
}

/** A list of rows 6 px apart (kit `list`). */
export function ListRows({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot='list-rows' className={cn('flex flex-col gap-1.5', className)} {...props} />
}

/** SPEC › Skeleton row: the loading shape of a list row. */
export function SkeletonListRows({ count = 4, label = 'Loading' }: { count?: number; label?: string }) {
  return (
    <div aria-busy='true' className='flex flex-col gap-1.5'>
      <span className='type-caption text-muted-foreground'>{label}</span>
      {Array.from({ length: count }).map((_, i) => (
        <div
          key={i}
          className='flex h-[52px] items-center gap-3 rounded-xl border border-border bg-surface px-3.5'
        >
          <span className='size-7 rounded-md bg-muted' />
          <span className='flex flex-col gap-2'>
            <span className='h-2.5 w-[140px] rounded-[5px] bg-emphasis' />
            <span className='h-2 w-[200px] rounded-xs bg-muted' />
          </span>
          <span className='flex-1' />
          <span className='h-[18px] w-14 rounded-[9px] bg-muted' />
        </div>
      ))}
    </div>
  )
}

export type SegmentItem<T extends string> = { value: T; label: string; count?: number; disabledReason?: string }

/** SPEC › Segment on a muted 26 px track: "All 6 · Active 4 · Paused 1". */
export function SegmentedFilter<T extends string>({
  items,
  value,
  onChange,
  label,
  className,
}: {
  items: SegmentItem<T>[]
  value: T
  onChange: (value: T) => void
  label: string
  className?: string
}) {
  return (
    <div
      role='radiogroup'
      aria-label={label}
      className={cn('inline-flex h-[26px] shrink-0 items-center gap-0.5 rounded-[7px] bg-muted p-0.5', className)}
    >
      {items.map((item) => {
        const active = item.value === value
        return (
          <button
            key={item.value}
            type='button'
            role='radio'
            aria-checked={active}
            disabled={Boolean(item.disabledReason)}
            title={item.disabledReason}
            onClick={() => onChange(item.value)}
            className={cn(
              'inline-flex h-[22px] items-center gap-[5px] rounded-sm px-2 outline-none disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1',
              active
                ? 'bg-surface type-caption-medium text-foreground shadow-[0_1px_2px_rgba(24,24,27,0.08)]'
                : 'type-caption text-ink-secondary hover:text-foreground'
            )}
          >
            {item.label}
            {item.count !== undefined ? (
              <span className='type-caption text-muted-foreground tabular-nums'>{item.count}</span>
            ) : null}
          </button>
        )
      })}
    </div>
  )
}

/** Kit `section`: Title/Section with an optional count and caption, right content. */
export function SectionHeading({
  title,
  description,
  count,
  right,
  className,
  as: Heading = 'h2',
}: {
  title: string
  description?: React.ReactNode
  count?: number
  right?: React.ReactNode
  className?: string
  as?: 'h2' | 'h3'
}) {
  return (
    <div
      className={cn(
        'flex flex-wrap gap-2',
        description ? 'items-end' : 'items-center',
        className
      )}
    >
      <div className='flex min-w-0 flex-1 flex-col gap-0.5'>
        <div className='flex items-center gap-1.5'>
          <Heading className='type-title-section text-foreground'>{title}</Heading>
          {count !== undefined ? <CountPill value={count} /> : null}
        </div>
        {description ? (
          <p className='type-caption text-muted-foreground'>{description}</p>
        ) : null}
      </div>
      {right ? <div className='flex flex-wrap items-center gap-2'>{right}</div> : null}
    </div>
  )
}

/**
 * Kit table footer: 36 high, top border, range on the left; rows per page,
 * "Page 1 of 5" and previous/next on the right (RULES 7).
 */
export function TablePager({
  summary,
  pageIndex,
  pageCount,
  pageSize,
  pageSizes = [10, 20, 50],
  onPageSize,
  onPrevious,
  onNext,
  showPage = true,
  className,
}: {
  summary: React.ReactNode
  /** Frame 15a's footer has no "Page 1 of 5". */
  showPage?: boolean
  pageIndex: number
  pageCount: number
  pageSize: number
  pageSizes?: number[]
  onPageSize: (size: number) => void
  onPrevious: () => void
  onNext: () => void
  className?: string
}) {
  const pages = Math.max(pageCount, 1)
  return (
    <div
      className={cn(
        'flex min-h-9 shrink-0 flex-wrap items-center gap-2 border-t border-border py-1.5 ps-3 pe-2.5',
        className
      )}
    >
      <span className='type-caption text-muted-foreground tabular-nums'>{summary}</span>
      <span className='flex-1' />
      <span className='type-caption text-muted-foreground'>Rows per page</span>
      <Select value={String(pageSize)} onValueChange={(value) => onPageSize(Number(value))}>
        <SelectTrigger size='sm' aria-label='Rows per page' className='w-[60px] type-caption'>
          <SelectValue />
        </SelectTrigger>
        <SelectContent side='top'>
          {pageSizes.map((size) => (
            <SelectItem key={size} value={String(size)}>
              {size}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {showPage ? (
        <span className='type-caption text-ink-secondary tabular-nums'>
          Page {Math.min(pageIndex + 1, pages)} of {pages}
        </span>
      ) : null}
      <button
        type='button'
        aria-label='Previous page'
        disabled={pageIndex <= 0}
        onClick={onPrevious}
        className='inline-flex size-[22px] items-center justify-center rounded-md border border-input bg-surface text-foreground outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50'
      >
        <ChevronLeft aria-hidden='true' className='size-[13px]' />
      </button>
      <button
        type='button'
        aria-label='Next page'
        disabled={pageIndex + 1 >= pages}
        onClick={onNext}
        className='inline-flex size-[22px] items-center justify-center rounded-md border border-input bg-surface text-foreground outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50'
      >
        <ChevronRight aria-hidden='true' className='size-[13px]' />
      </button>
    </div>
  )
}

/** Two initials for an avatar chip (Caption/Medium on a tinted circle). */
export function Initials({ name, className }: { name: string; className?: string }) {
  const parts = name.replace(/[^A-Za-z0-9 _.-]/g, '').split(/[\s._-]+/).filter(Boolean)
  const text = ((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? parts[0]?.[1] ?? '')).toUpperCase()
  return (
    <span
      aria-hidden='true'
      className={cn(
        'inline-flex size-5 shrink-0 items-center justify-center rounded-full type-caption-medium',
        TILE_TONES[toneFor(name)],
        className
      )}
    >
      {text}
    </span>
  )
}
