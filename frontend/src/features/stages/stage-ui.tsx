import { ChevronLeft, ChevronRight, type LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { cn } from '@/lib/utils'

import { PAGE_SIZES } from './stage-format'

/** Icon tile, 28 px, radius 8, 16 px icon (SPEC "Icon tile"). */
export function IconTile({
  icon: Icon,
  tone = 'green',
}: {
  icon: LucideIcon
  tone?: 'green' | 'lake' | 'slate'
}) {
  return (
    <span
      aria-hidden='true'
      className={cn(
        'flex size-7 shrink-0 items-center justify-center rounded-md [&>svg]:size-4',
        tone === 'green' && 'bg-tile-green-bg text-tile-green',
        tone === 'lake' && 'bg-tile-lake-bg text-tile-lake',
        tone === 'slate' && 'bg-tile-slate-bg text-tile-slate'
      )}
    >
      <Icon />
    </span>
  )
}

/** One fact under the object title: a 13 px muted icon and a caption (gap 5). */
export function Fact({
  icon: Icon,
  dot,
  children,
}: {
  icon?: LucideIcon
  dot?: boolean
  children: React.ReactNode
}) {
  return (
    <span className='flex h-5 items-center gap-[5px] type-caption text-ink-secondary tabular-nums'>
      {dot ? (
        <span aria-hidden='true' className='size-1.5 rounded-full bg-status-success' />
      ) : Icon ? (
        <Icon aria-hidden='true' className='size-[13px] text-muted-foreground' />
      ) : null}
      {children}
    </span>
  )
}

/** Table footer inside the card (36 high): range, rows per page and paging. */
export function TableFooterBar({
  page,
  pageSize,
  total,
  onPageChange,
  onPageSizeChange,
}: {
  page: number
  pageSize: number
  total: number
  onPageChange: (page: number) => void
  onPageSizeChange: (size: number) => void
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize))
  const current = Math.min(Math.max(page, 1), pages)
  const start = total === 0 ? 0 : (current - 1) * pageSize + 1
  const end = Math.min(current * pageSize, total)
  return (
    <div className='flex h-9 items-center gap-2 border-t border-border pr-2.5 pl-3'>
      <span className='me-auto type-caption text-muted-foreground tabular-nums'>
        Showing {start}–{end} of {total}
      </span>
      <span className='hidden type-caption text-muted-foreground sm:inline'>Rows per page</span>
      <Select value={String(pageSize)} onValueChange={(value) => onPageSizeChange(Number(value))}>
        <SelectTrigger aria-label='Rows per page' className='hidden !h-[22px] w-[60px] sm:flex'>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {PAGE_SIZES.map((size) => (
            <SelectItem key={size} value={String(size)}>
              {size}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Button
        variant='outline'
        size='icon-sm'
        aria-label='Go to previous page'
        disabled={current === 1}
        onClick={() => onPageChange(current - 1)}
      >
        <ChevronLeft />
      </Button>
      <Button
        variant='outline'
        size='icon-sm'
        aria-label='Go to next page'
        disabled={current === pages}
        onClick={() => onPageChange(current + 1)}
      >
        <ChevronRight />
      </Button>
    </div>
  )
}

