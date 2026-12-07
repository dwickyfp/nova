/**
 * LakeSpace page parts shared by the Governance, Monitor and Admin pages
 * (SPEC.md › Page header, Tab, Segment, Filter chip, Table header cell,
 * Table cell, table footer, List row, Inline stat, Icon tile, Avatar,
 * Count, Empty state and the "Stats" strip of the generator kit).
 *
 * These compose the shared `components/ui` primitives; they add only the
 * page-level geometry the frames use.
 */
import type { ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'
import {
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  CircleX,
  Inbox,
  Info,
  TriangleAlert,
  Plus,
  Search as SearchIcon,
  X,
} from 'lucide-react'
import { useState } from 'react'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { PageHeader } from '@/components/ui/page-header'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { cn } from '@/lib/utils'

/* ---------------------------------------------------------------- header */

type PageTitleProps = {
  title: ReactNode
  description?: ReactNode
  badge?: ReactNode
  actions?: ReactNode
  /** Back button before the title (detail pages). */
  back?: ReactNode
  /** Icon tile before the title. */
  tile?: ReactNode
}

/**
 * The content of the in-surface page header row (layout `Header`): an
 * optional back button, Title/Page with an optional badge, a Caption
 * description and the actions on the right.
 */
export function PageTitle({
  title,
  description,
  badge,
  actions,
  back,
  tile,
}: PageTitleProps) {
  return (
    <PageHeader
      className='min-w-0 flex-1'
      title={title}
      description={description}
      badge={badge}
      actions={actions}
      back={back}
      leading={tile}
    />
  )
}

/**
 * A whole page in the content surface: the header row, optional underline
 * tabs that span the surface, then the body (padding 4 20 20 20, or 16 24
 * under tabs, sections 16 apart).
 */
export function LakePage({
  tabs,
  children,
  bodyClassName,
  headerClassName,
  ...title
}: PageTitleProps & {
  tabs?: ReactNode
  children: ReactNode
  bodyClassName?: string
  /** For example `max-sm:hidden` on a page that draws its own phone title. */
  headerClassName?: string
}) {
  return (
    <>
      <Header className={cn(tabs ? HEADER_WITH_TABS : undefined, headerClassName)}>
        <PageTitle {...title} />
      </Header>
      {tabs}
      <Main
        fluid
        className={cn('flex min-w-0 flex-col gap-4', tabs && 'px-6 pt-4', bodyClassName)}
      >
        {children}
      </Main>
    </>
  )
}

/** Header padding when underline tabs follow the header (16 20 10 20). */
export const HEADER_WITH_TABS = 'pb-2.5'

/**
 * Class names for an underline `TabsList` that spans the surface under the
 * page header: 32 high, gap 18, padding 0 20, a bottom border.
 */
export const PAGE_TABS_LIST =
  'w-full shrink-0 gap-[18px] overflow-x-auto px-5 no-scrollbar'

/** Count shown after a tab label (Caption, muted). */
export function TabCount({ children }: { children: ReactNode }) {
  return (
    <span className='min-w-3.5 type-caption font-normal text-muted-foreground tabular-nums'>
      {children}
    </span>
  )
}

/* --------------------------------------------------------------- toolbar */

export function Toolbar({
  className,
  children,
}: {
  className?: string
  children: ReactNode
}) {
  return (
    <div
      className={cn(
        'flex min-h-[26px] flex-wrap items-center gap-2',
        className
      )}
    >
      {children}
    </div>
  )
}

export function ToolbarSpacer() {
  return <div className='hidden flex-1 sm:block' />
}

/** SPEC Input (26 high, search icon 13, padding 0 8, gap 6). */
export function ToolbarSearch({
  value,
  onChange,
  placeholder,
  className,
  label,
}: {
  value: string
  onChange: (value: string) => void
  placeholder: string
  className?: string
  label?: string
}) {
  return (
    <div className={cn('relative w-full sm:w-[220px]', className)}>
      <SearchIcon
        aria-hidden='true'
        className='pointer-events-none absolute top-1/2 left-2 size-[13px] -translate-y-1/2 text-muted-foreground'
      />
      <Input
        type='search'
        aria-label={label ?? placeholder}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className='h-[26px] ps-[27px] pe-2'
      />
    </div>
  )
}

export type SegmentItem<T extends string> = {
  value: T
  label: string
  count?: number | string
}

/** Segmented filter with counts (SPEC Segment): muted track, white active. */
export function Segmented<T extends string>({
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
      className={cn(
        'inline-flex h-[26px] w-fit max-w-full shrink-0 items-center gap-0.5 overflow-x-auto rounded-(--radius-nav) bg-muted p-0.5 no-scrollbar',
        className
      )}
    >
      {items.map((item) => {
        const active = item.value === value
        return (
          <button
            key={item.value}
            type='button'
            role='radio'
            aria-checked={active}
            onClick={() => onChange(item.value)}
            className={cn(
              'inline-flex h-[22px] shrink-0 items-center gap-[5px] rounded-sm px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring',
              active
                ? 'bg-surface type-caption-medium text-foreground shadow-[0_1px_2px_rgba(24,24,27,0.08)]'
                : 'type-caption text-ink-secondary hover:text-foreground'
            )}
          >
            {item.label}
            {item.count !== undefined ? (
              <span className='min-w-3.5 type-caption font-normal text-muted-foreground tabular-nums'>
                {item.count}
              </span>
            ) : null}
          </button>
        )
      })}
    </div>
  )
}

/** Dashed filter chip that adds a filter (SPEC Filter chip). */
export function FilterChip({
  label,
  className,
  ...props
}: React.ComponentProps<'button'> & { label: string }) {
  return (
    <button
      type='button'
      className={cn(
        'inline-flex h-[22px] shrink-0 items-center gap-1 rounded-sm border border-dashed border-input bg-surface ps-1.5 pe-2 type-caption text-ink-secondary outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring',
        className
      )}
      {...props}
    >
      <Plus aria-hidden='true' className='size-3 text-muted-foreground' />
      {label}
    </button>
  )
}

/** Applied filter chip: key, value and a remove button (SPEC Filter chip / applied). */
export function AppliedFilterChip({
  name,
  value,
  onClear,
}: {
  name: string
  value: string
  onClear: () => void
}) {
  return (
    <span className='inline-flex h-[22px] shrink-0 items-center gap-1 rounded-sm border border-border bg-surface ps-2 pe-1 type-caption'>
      <span className='text-muted-foreground'>{name}</span>
      <span className='text-foreground'>{value}</span>
      <button
        type='button'
        aria-label={`Clear ${name} filter`}
        onClick={onClear}
        className='relative inline-flex size-3 items-center justify-center rounded-xs text-muted-foreground outline-none after:absolute after:-inset-1 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring'
      >
        <X aria-hidden='true' className='size-3' />
      </button>
    </span>
  )
}

/**
 * Filter popover (RULES 9a): a dashed chip that opens search, checkbox rows
 * with counts and a Clear / Apply footer. Applied values become a chip.
 */
export function FilterPopover({
  label,
  options,
  value,
  onChange,
  searchPlaceholder,
  mono,
  single,
  avatar,
  width = 250,
}: {
  label: string
  options: { value: string; label?: string; count?: number; group?: string }[]
  value: string[]
  onChange: (value: string[]) => void
  searchPlaceholder?: string
  mono?: boolean
  /** The API filters on one value: picking a row replaces the choice. */
  single?: boolean
  /** Rows are people: each shows a 20 px initials avatar. */
  avatar?: boolean
  width?: number
}) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<string[]>(value)
  const [query, setQuery] = useState('')
  const nameOf = (raw: string) =>
    options.find((option) => option.value === raw)?.label ?? raw
  const shown = options.filter((option) =>
    (option.label ?? option.value)
      .toLowerCase()
      .includes(query.trim().toLowerCase())
  )
  return (
    <>
      {value.length > 0 ? (
        <AppliedFilterChip
          name={label}
          value={value.length <= 2 ? value.map(nameOf).join(', ') : `${value.length} selected`}
          onClear={() => onChange([])}
        />
      ) : null}
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next)
          if (next) {
            setDraft(value)
            setQuery('')
          }
        }}
      >
        <PopoverTrigger asChild>
          <FilterChip label={label} aria-haspopup='dialog' />
        </PopoverTrigger>
        <PopoverContent
          align='start'
          sideOffset={4}
          className='rounded-lg p-0'
          style={{ width }}
        >
          <div className='flex h-[30px] items-center gap-1.5 border-b border-border px-2'>
            <SearchIcon aria-hidden='true' className='size-[13px] text-muted-foreground' />
            <input
              aria-label={searchPlaceholder ?? `Search ${label.toLowerCase()}`}
              placeholder={searchPlaceholder ?? 'Search'}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className='h-full min-w-0 flex-1 bg-transparent type-body text-foreground outline-none placeholder:text-muted-foreground'
            />
          </div>
          <div className='max-h-[240px] overflow-y-auto p-1'>
            {shown.length === 0 ? (
              <p className='px-2 py-2 type-caption text-muted-foreground'>No matches</p>
            ) : (
              shown.map((option, index) => {
                const checked = draft.includes(option.value)
                return (
                  <div key={option.value}>
                  {option.group && shown[index - 1]?.group !== option.group && (
                    <p className="px-2 py-1 type-caption text-muted-foreground">{option.group}</p>
                  )}
                  <label
                    className='flex h-7 cursor-pointer items-center gap-2 rounded-sm px-2 hover:bg-subtle'
                  >
                    <Checkbox
                      checked={checked}
                      onCheckedChange={(next) =>
                        setDraft((current) =>
                          next
                            ? single
                              ? [option.value]
                              : [...current, option.value]
                            : current.filter((item) => item !== option.value)
                        )
                      }
                    />
                    {avatar ? (
                      <InitialsAvatar name={option.label ?? option.value} />
                    ) : null}
                    <span
                      className={cn(
                        'min-w-0 flex-1 truncate text-foreground',
                        mono ? 'type-mono' : 'type-body'
                      )}
                    >
                      {option.label ?? option.value}
                    </span>
                    {option.count !== undefined ? (
                      <span className='type-caption text-muted-foreground tabular-nums'>
                        {option.count.toLocaleString()}
                      </span>
                    ) : null}
                  </label></div>
                )
              })
            )}
          </div>
          <div className='flex h-10 items-center justify-between border-t border-border px-2'>
            <Button variant='ghost' size='sm' onClick={() => setDraft([])}>
              Clear
            </Button>
            <Button
              size='sm'
              onClick={() => {
                onChange(draft)
                setOpen(false)
              }}
            >
              Apply
            </Button>
          </div>
        </PopoverContent>
      </Popover>
    </>
  )
}

/* ---------------------------------------------------------------- tables */

/** A table inside a card (RULES 7): r12, 1 px border, clipped. */
export function TableCard({
  className,
  children,
}: {
  className?: string
  children: ReactNode
}) {
  return (
    <div
      data-slot='table-card'
      className={cn(
        'overflow-hidden rounded-xl border border-border bg-surface [&_tbody_tr:last-child]:border-b-0',
        className
      )}
    >
      {children}
    </div>
  )
}

const PAGE_SIZES = [10, 25, 50]

/**
 * Table footer (SPEC Patterns › Table › Footer): 36 high, padding 0 10 0 12,
 * "Showing 1–6 of 42", rows per page and previous/next.
 */
export function TableFooterBar({
  page,
  pageSize,
  total,
  onPageChange,
  onPageSizeChange,
  pageSizes = PAGE_SIZES,
}: {
  page: number
  pageSize: number
  total: number
  onPageChange: (page: number) => void
  onPageSizeChange?: (pageSize: number) => void
  pageSizes?: number[]
}) {
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const current = Math.min(Math.max(page, 1), totalPages)
  const start = total === 0 ? 0 : (current - 1) * pageSize + 1
  const end = Math.min(current * pageSize, total)
  return (
    <div className='flex h-9 items-center gap-2 border-t border-border ps-3 pe-2.5'>
      <span className='type-caption text-muted-foreground tabular-nums'>
        Showing {start}–{end} of {total.toLocaleString()}
      </span>
      <div className='flex-1' />
      {onPageSizeChange ? (
        <>
          <span className='hidden type-caption text-muted-foreground sm:inline'>
            Rows per page
          </span>
          <Select
            value={String(pageSize)}
            onValueChange={(value) => onPageSizeChange(Number(value))}
          >
            <SelectTrigger
              size='sm'
              aria-label='Rows per page'
              className='w-[60px] type-caption'
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {pageSizes.map((size) => (
                <SelectItem key={size} value={String(size)}>
                  {size}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </>
      ) : null}
      {totalPages > 1 ? (
        <span className='type-caption text-ink-secondary tabular-nums'>
          Page {current.toLocaleString()} of {totalPages.toLocaleString()}
        </span>
      ) : null}
      <Button
        variant='outline'
        size='icon-sm'
        aria-label='Previous page'
        disabled={current <= 1}
        onClick={() => onPageChange(current - 1)}
      >
        <ChevronLeft />
      </Button>
      <Button
        variant='outline'
        size='icon-sm'
        aria-label='Next page'
        disabled={current >= totalPages}
        onClick={() => onPageChange(current + 1)}
      >
        <ChevronRight />
      </Button>
    </div>
  )
}

/* -------------------------------------------------------------- sections */

/** Count pill (SPEC Count): 16 high, radius 9, muted. */
export function CountPill({ children }: { children: ReactNode }) {
  return (
    <span className='inline-flex h-4 min-w-4 items-center justify-center rounded-[9px] bg-muted px-1.5 type-caption text-ink-secondary tabular-nums'>
      {children}
    </span>
  )
}

/** Section heading: Title/Section, optional count and caption, right content. */
export function SectionHeading({
  title,
  count,
  description,
  right,
  className,
  as: Tag = 'h2',
}: {
  title: ReactNode
  count?: ReactNode
  description?: ReactNode
  right?: ReactNode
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
          <Tag className='type-title-section text-foreground'>{title}</Tag>
          {count !== undefined ? <CountPill>{count}</CountPill> : null}
        </div>
        {description ? (
          <p className='type-caption text-muted-foreground'>{description}</p>
        ) : null}
      </div>
      {right ? <div className='flex items-center gap-2'>{right}</div> : null}
    </div>
  )
}

/** Card with an optional Title/Section header (RULES 5: r12, 1 px border). */
export function LakeCard({
  title,
  description,
  right,
  className,
  children,
}: {
  title?: ReactNode
  description?: ReactNode
  right?: ReactNode
  className?: string
  children?: ReactNode
}) {
  return (
    <section
      className={cn(
        'flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3.5',
        className
      )}
    >
      {title ? (
        <div className='flex items-center gap-2'>
          <div className='flex min-w-0 flex-1 flex-col gap-0.5'>
            <h2 className='type-title-section text-foreground'>{title}</h2>
            {description ? (
              <p className='type-caption text-muted-foreground'>
                {description}
              </p>
            ) : null}
          </div>
          {right}
        </div>
      ) : null}
      {children}
    </section>
  )
}

/* ----------------------------------------------------------- identities */

export type Tone = 'lake' | 'green' | 'amber' | 'rose' | 'teal' | 'slate'

const TILE: Record<Tone, string> = {
  lake: 'bg-tile-lake-bg text-tile-lake',
  green: 'bg-tile-green-bg text-tile-green',
  amber: 'bg-tile-amber-bg text-tile-amber',
  rose: 'bg-tile-rose-bg text-tile-rose',
  teal: 'bg-tile-teal-bg text-tile-teal',
  slate: 'bg-tile-slate-bg text-tile-slate',
}

/** Icon tile (SPEC Icon tile): 28 and 32 at radius 8 with a 16 icon, 24 at radius 6 with a 14 icon, 22 inside rows. */
export function IconTile({
  icon: Icon,
  tone = 'lake',
  size = 28,
  className,
}: {
  icon: LucideIcon
  tone?: Tone
  size?: 22 | 24 | 28 | 32
  className?: string
}) {
  return (
    <span
      aria-hidden='true'
      className={cn(
        'inline-flex shrink-0 items-center justify-center',
        size === 22 ? 'size-[22px] rounded-sm' : size === 24 ? 'size-6 rounded-sm' : size === 32 ? 'size-8 rounded-md' : 'size-7 rounded-md',
        TILE[tone],
        className
      )}
    >
      <Icon className={size === 22 ? 'size-[13px]' : size === 24 ? 'size-3.5' : 'size-4'} />
    </span>
  )
}

const AVATAR_TONES: Tone[] = ['lake', 'green', 'amber', 'rose', 'slate']

/** A stable tone for a name, so a person keeps the same avatar colour. */
export function toneFor(name: string): Tone {
  let hash = 0
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return AVATAR_TONES[hash % AVATAR_TONES.length]
}

export function initialsOf(name: string) {
  const parts = name
    .replace(/[_@.-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (parts.length === 0) return '?'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts[1][0]).toUpperCase()
}

/** Avatar with initials (SPEC Avatar): Caption/Medium on a soft tone. */
export function InitialsAvatar({
  name,
  size = 20,
  tone,
}: {
  name: string
  size?: 20 | 24 | 32
  tone?: Tone
}) {
  const t = tone ?? toneFor(name)
  return (
    <span
      aria-hidden='true'
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-full type-caption-medium',
        size === 20 ? 'size-5' : size === 24 ? 'size-6' : 'size-8',
        t === 'slate' ? 'bg-emphasis text-ink-secondary' : TILE[t]
      )}
    >
      {initialsOf(name)}
    </span>
  )
}

/* ------------------------------------------------------------ list rows */

/** Inline stat (SPEC Inline stat): Caption label over a Figure/Small value. */
export function InlineStat({
  label,
  value,
  className,
}: {
  label: string
  value: ReactNode
  className?: string
}) {
  const empty = value === '—' || value === null || value === undefined
  return (
    <div className={cn('flex h-9 w-[72px] shrink-0 flex-col', className)}>
      <span className='truncate type-caption text-muted-foreground'>{label}</span>
      <span
        className={cn(
          'truncate type-figure-small tabular-nums',
          empty ? 'text-muted-foreground' : 'text-foreground'
        )}
      >
        {empty ? '—' : value}
      </span>
    </div>
  )
}

/** Context chip (SPEC Chip): key muted, value primary, optional icon. */
export function ContextChip({
  name,
  value,
  icon: Icon,
}: {
  name: string
  value: ReactNode
  icon?: LucideIcon
}) {
  return (
    <span className='inline-flex h-5 max-w-full items-center gap-[5px] rounded-sm border border-border bg-surface ps-1.5 pe-2 type-caption'>
      {Icon ? <Icon aria-hidden='true' className='size-3 text-muted-foreground' /> : null}
      <span className='text-muted-foreground'>{name}</span>
      <span className='truncate text-foreground'>{value}</span>
    </span>
  )
}

/**
 * List row (RULES 8, SPEC Patterns › List): 52 high, padding 0 10 0 12,
 * gap 14, r12, an icon tile, the name and description, a context chip,
 * 2–3 inline stats, then status, optional switch and the overflow menu.
 */
export function ListRow({
  tile,
  name,
  description,
  context,
  stats,
  end,
  selected,
  onOpen,
  className,
  nameClassName,
}: {
  tile?: ReactNode
  name: ReactNode
  description?: ReactNode
  context?: ReactNode
  stats?: ReactNode
  end?: ReactNode
  selected?: boolean
  onOpen?: () => void
  className?: string
  nameClassName?: string
}) {
  return (
    <div
      data-slot='list-row'
      data-selected={selected ? 'true' : undefined}
      className={cn(
        'relative flex min-h-[52px] items-center gap-3.5 rounded-xl border py-[7px] ps-3 pe-2.5',
        selected ? 'border-lake bg-selected' : 'border-border bg-surface',
        onOpen && 'hover:bg-subtle',
        className
      )}
    >
      {tile}
      <div className={cn('flex min-w-0 flex-1 flex-col md:w-[280px] md:flex-none', nameClassName)}>
        {onOpen ? (
          <button
            type='button'
            onClick={onOpen}
            className='truncate text-start type-body-medium text-foreground outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-ring'
          >
            {name}
          </button>
        ) : (
          <span className='truncate type-body-medium text-foreground'>{name}</span>
        )}
        {description ? (
          <span className='truncate type-caption text-muted-foreground'>
            {description}
          </span>
        ) : null}
      </div>
      {context !== undefined ? (
        <div className='hidden w-[220px] shrink-0 items-center lg:flex'>{context}</div>
      ) : null}
      <div className='hidden min-w-0 flex-1 items-center gap-5 xl:flex'>{stats}</div>
      {end ? (
        <div className='relative z-10 flex shrink-0 items-center justify-end gap-3 md:w-[150px]'>
          {end}
        </div>
      ) : null}
    </div>
  )
}

/* ---------------------------------------------------------- stats strip */

export type StatItem = {
  label: string
  value: ReactNode
  note?: ReactNode
  tone?: 'warning' | 'danger' | 'success'
}

const TONE_TEXT = {
  warning: 'text-status-warning',
  danger: 'text-status-danger',
  success: 'text-status-success',
} as const

/** Dense stat strip: one bordered card, cells 12 16 apart by a left rule. */
export function StatsStrip({ items, className }: { items: StatItem[]; className?: string }) {
  return (
    <div
      className={cn(
        'grid grid-cols-2 overflow-hidden rounded-xl border border-border bg-surface sm:flex',
        className
      )}
    >
      {items.map((item, index) => (
        <div
          key={item.label}
          className={cn(
            'flex min-w-0 flex-1 flex-col gap-0.5 px-4 py-3',
            index > 0 && 'sm:border-l sm:border-divider'
          )}
        >
          <span className='truncate type-caption text-muted-foreground'>{item.label}</span>
          <span className='flex items-baseline gap-1.5'>
            <span
              className={cn(
                'type-title-page tabular-nums',
                item.tone && !item.note ? TONE_TEXT[item.tone] : 'text-foreground'
              )}
            >
              {item.value}
            </span>
            {item.note ? (
              <span
                className={cn(
                  'type-caption',
                  item.tone ? TONE_TEXT[item.tone] : 'text-muted-foreground'
                )}
              >
                {item.note}
              </span>
            ) : null}
          </span>
        </div>
      ))}
    </div>
  )
}

/* -------------------------------------------------------------- states */

/** Empty state (SPEC Empty state): muted tile, Title/Section, Caption, one action. */
export function LakeEmpty({
  icon: Icon = Inbox,
  title,
  description,
  action,
  className,
}: {
  icon?: LucideIcon
  title: string
  description?: string
  action?: ReactNode
  className?: string
}) {
  return (
    <div
      data-slot='empty-state'
      className={cn(
        'flex flex-col items-center gap-2.5 px-4 py-6 text-center',
        className
      )}
    >
      <span className='inline-flex size-9 items-center justify-center rounded-lg bg-muted text-ink-secondary'>
        <Icon aria-hidden='true' className='size-[18px]' />
      </span>
      <div className='flex flex-col items-center gap-0.5'>
        <p className='type-title-section text-foreground'>{title}</p>
        {description ? (
          <p className='max-w-[280px] type-caption text-muted-foreground'>
            {description}
          </p>
        ) : null}
      </div>
      {action}
    </div>
  )
}

/** Skeleton rows of the table's own row height (RULES 9: loading). */
export function SkeletonRows({
  rows = 5,
  height = 34,
  label = 'Loading',
  className,
}: {
  rows?: number
  height?: number
  label?: string
  className?: string
}) {
  return (
    <div
      role='status'
      aria-busy='true'
      aria-label={label}
      className={cn('flex flex-col', className)}
    >
      {Array.from({ length: rows }, (_, i) => (
        <div
          key={i}
          style={{ height }}
          className='flex items-center gap-3 border-b border-divider px-2.5 last:border-b-0'
        >
          <span className='h-2.5 w-36 rounded-[5px] bg-emphasis' />
          <span className='h-2 flex-1 rounded-xs bg-muted' />
          <span className='h-[18px] w-14 rounded-[9px] bg-muted' />
        </div>
      ))}
    </div>
  )
}

export type CalloutTone = 'info' | 'success' | 'warning' | 'danger'

const CALLOUT: Record<CalloutTone, { box: string; icon: LucideIcon; ink: string }> = {
  info: { box: 'bg-status-info-bg', icon: Info, ink: 'text-status-info' },
  success: { box: 'bg-status-success-bg', icon: CircleCheck, ink: 'text-status-success' },
  warning: { box: 'bg-status-warning-bg', icon: TriangleAlert, ink: 'text-status-warning' },
  danger: { box: 'bg-status-danger-bg', icon: CircleX, ink: 'text-status-danger' },
}

/** Callout (SPEC Callout): r10, padding 10 12, a 16 icon and Body text. */
export function Callout({
  tone = 'info',
  title,
  children,
  action,
  className,
  role,
}: {
  tone?: CalloutTone
  title?: ReactNode
  children?: ReactNode
  action?: ReactNode
  className?: string
  role?: string
}) {
  const style = CALLOUT[tone]
  const Icon = style.icon
  return (
    <div
      role={role ?? (tone === 'danger' ? 'alert' : undefined)}
      className={cn('flex items-start gap-2 rounded-lg px-3 py-2.5', style.box, className)}
    >
      <Icon aria-hidden='true' className={cn('mt-px size-4 shrink-0', style.ink)} />
      <div className='flex min-w-0 flex-1 flex-col gap-1'>
        {title ? <p className='type-body-medium text-foreground'>{title}</p> : null}
        {children ? <div className='type-body text-ink-secondary'>{children}</div> : null}
        {action ? <div className='mt-1 flex flex-wrap gap-2'>{action}</div> : null}
      </div>
    </div>
  )
}
