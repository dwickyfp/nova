import type { ReactNode } from 'react'
import { Plus, X } from 'lucide-react'
import { cn } from '@/lib/utils'

/**
 * LakeSpace pieces the dashboards area shares (docs/design/lakespace/SPEC.md):
 * Segment, Filter chip, Count, Avatar and the editor's small toolbar items.
 */

/** `short` replaces the label on a phone (M10 "Shared" for "Shared with me"). */
export type SegmentItem<T extends string> = { value: T; label: string; count?: number; short?: string }

/** SPEC Segmented: a muted 26 px track (radius 7, padding 2, gap 2) with 22 px segments; the active one is white. */
export function Segmented<T extends string>({ items, value, onChange, label, className, role = 'radiogroup', disabled }: {
  items: SegmentItem<T>[]; value: T; onChange: (value: T) => void; label: string; className?: string
  /** Shown as set but not changeable (D15 interactions in view mode). */
  disabled?: boolean
  /** `tablist` when the segments switch views (Canvas and Data). */
  role?: 'radiogroup' | 'tablist'
}) {
  const tabs = role === 'tablist'
  // Tabs and radio groups take one Tab stop; the arrow keys, Home and End move and choose.
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return
    const index = items.findIndex(item => item.value === value)
    const last = items.length - 1
    const next = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? (index >= last ? 0 : index + 1)
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? (index <= 0 ? last : index - 1)
        : event.key === 'Home' ? 0 : event.key === 'End' ? last : -1
    if (next < 0 || !items[next]) return
    event.preventDefault()
    onChange(items[next].value)
    ;(event.currentTarget.children[next] as HTMLElement | undefined)?.focus()
  }
  return <div role={role} aria-label={label} onKeyDown={onKeyDown}
    className={cn('inline-flex h-[26px] w-fit max-w-full shrink-0 items-center gap-0.5 overflow-x-auto rounded-(--radius-nav) bg-muted p-0.5 no-scrollbar', className)}>
    {items.map(item => {
      const active = item.value === value
      return <button key={item.value} type='button' role={tabs ? 'tab' : 'radio'} aria-disabled={disabled || undefined}
        aria-checked={tabs ? undefined : active} aria-selected={tabs ? active : undefined}
        tabIndex={active || (!items.some(other => other.value === value) && item === items[0]) ? 0 : -1}
        onClick={() => { if (!disabled) onChange(item.value) }}
        className={cn('inline-flex h-[22px] shrink-0 items-center gap-[5px] rounded-sm px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring',
          active ? 'bg-surface type-caption-medium text-foreground shadow-[0_1px_2px_rgb(24_24_27/0.08)]' : 'type-caption text-ink-secondary hover:text-foreground')}>
        {item.short ? <><span className='max-sm:hidden'>{item.label}</span><span className='sm:hidden'>{item.short}</span></> : item.label}
        {item.count !== undefined && <span className='type-caption text-muted-foreground tabular-nums'>{item.count}</span>}
      </button>
    })}
  </div>
}

/** SPEC Filter chip: dashed, 22 high, a plus and a Caption label. */
export function FilterChip({ label, active, className, children, ...props }: React.ComponentProps<'button'> & { label: string; active?: string }) {
  return <button type='button'
    className={cn('inline-flex h-[22px] shrink-0 items-center gap-1 rounded-sm border bg-surface ps-1.5 pe-2 type-caption text-ink-secondary outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring',
      active ? 'border-border' : 'border-dashed border-input', className)} {...props}>
    {active ? null : <Plus aria-hidden className='size-3' />}
    {active ? <><span className='text-muted-foreground'>{label}</span><span className='text-foreground'>{active}</span></> : label}
    {children}
  </button>
}

/** SPEC Filter chip / applied: key, value and a remove button. */
export function AppliedFilterChip({ name, value, onClear, clearLabel, tone = 'default', icon, onClick }: {
  name?: string; value: string; onClear?: () => void; clearLabel?: string
  /** `selected` is a cross-filter picked on a chart: lake text on the lake tint. */
  tone?: 'default' | 'selected'; icon?: ReactNode; onClick?: () => void
}) {
  const selected = tone === 'selected'
  const Label = onClick ? 'button' : 'span'
  return <span className={cn('inline-flex h-[22px] max-w-full shrink-0 items-center gap-1 rounded-sm border ps-2 pe-1 type-caption',
    selected ? 'border-transparent bg-selected text-lake' : 'border-border bg-surface')}>
    {icon}
    <Label {...(onClick ? { type: 'button' as const, onClick } : {})} className={cn('inline-flex min-w-0 items-center gap-1 outline-none focus-visible:ring-2 focus-visible:ring-ring', onClick && 'rounded-xs')}>
      {name && <span className={selected ? '' : 'text-muted-foreground'}>{name}</span>}
      <span className={cn('truncate', selected ? '' : 'text-foreground')}>{value}</span>
    </Label>
    {onClear && <button type='button' aria-label={clearLabel ?? `Clear ${name ?? value}`} onClick={onClear}
      // SPEC: a 12 px x icon; the after-element keeps a 20 px hit area without widening the chip.
      className={cn('relative inline-flex size-3 shrink-0 items-center justify-center rounded-xs outline-none after:absolute after:-inset-1 focus-visible:ring-2 focus-visible:ring-ring',
        selected ? 'text-lake' : 'text-muted-foreground hover:text-foreground')}>
      <X aria-hidden className='size-3' />
    </button>}
  </span>
}

/** SPEC Count: 16 high, radius 9, muted. */
export function CountPill({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn('inline-flex h-4 min-w-4 items-center justify-center rounded-[9px] bg-muted px-1.5 type-caption text-ink-secondary tabular-nums', className)}>
    {children}
  </span>
}

/** SPEC Section heading in a body: Title/Section, a count and a caption on the right. */
export function SectionHead({ title, count, note, id }: { title: string; count?: number; note?: string; id?: string }) {
  return <div className='flex min-h-[18px] items-center gap-2'>
    <h2 id={id} className='type-title-section text-foreground'>{title}</h2>
    {count !== undefined && <CountPill>{count}</CountPill>}
    {note && <span className='ms-auto type-caption text-muted-foreground'>{note}</span>}
  </div>
}

type Tone = 'lake' | 'green' | 'amber' | 'rose' | 'slate'
const TONES: Tone[] = ['lake', 'green', 'amber', 'rose', 'slate']
const TONE_CLASS: Record<Tone, string> = {
  lake: 'bg-tile-lake-bg text-tile-lake', green: 'bg-tile-green-bg text-tile-green', amber: 'bg-tile-amber-bg text-tile-amber',
  rose: 'bg-tile-rose-bg text-tile-rose', slate: 'bg-emphasis text-ink-secondary',
}

/** A stable tone for a name, so a person keeps the same avatar colour. */
export function toneFor(name: string): Tone {
  let hash = 0
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return TONES[hash % TONES.length]
}

export function initialsOf(name: string) {
  const parts = name.replace(/[_@.-]+/g, ' ').trim().split(/\s+/).filter(Boolean)
  if (!parts.length) return '?'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts[1][0]).toUpperCase()
}

/** SPEC Avatar: initials in Caption/Medium on a soft tone, inside a 2 px surface ring when stacked. */
export function InitialsAvatar({ name, size = 20, ring = false, className }: { name: string; size?: 20 | 24; ring?: boolean; className?: string }) {
  return <span aria-hidden className={cn('inline-flex shrink-0 items-center justify-center rounded-full type-caption-medium',
    size === 20 ? 'size-5' : 'size-6', ring && 'ring-2 ring-surface', TONE_CLASS[toneFor(name)], className)}>
    {initialsOf(name)}
  </span>
}

/** A 1 px vertical separator, 18 high, as in the insert bar. */
export function BarSeparator({ className }: { className?: string }) {
  return <span aria-hidden className={cn('mx-1 h-[18px] w-px shrink-0 bg-input', className)} />
}

/** SPEC Icon tile, 28: a 16 px icon on the lake tint, radius 8. */
export function IconTile({ children, className }: { children: ReactNode; className?: string }) {
  return <span aria-hidden className={cn('inline-flex size-7 shrink-0 items-center justify-center rounded-md bg-tile-lake-bg text-tile-lake [&_svg]:size-4', className)}>
    {children}
  </span>
}

/** SPEC Callout, Info: a 16 px info icon and Body text on the info tint, radius 10, padding 10 12. */
export function InfoCallout({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return <div className='flex items-start gap-2 rounded-lg bg-status-info-bg px-3 py-2.5 type-body text-ink-secondary [&>svg]:mt-px [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-status-info'>
    {icon}<div className='min-w-0'>{children}</div>
  </div>
}

/** A dialog header with an icon tile beside the title (LakeSpace dialogs D10, D11). */
export function TileHeader({ tile, children }: { tile: ReactNode; children: ReactNode }) {
  return <div className='-mx-5 flex items-center gap-2.5 pt-4 pr-10 pb-1 pl-5'>
    <IconTile>{tile}</IconTile>
    <div className='flex min-w-0 flex-col gap-0.5'>{children}</div>
  </div>
}
