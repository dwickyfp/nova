import { ChevronLeft, ChevronRight } from 'lucide-react'
import { type Table } from '@tanstack/react-table'
import { cn } from '@/lib/utils'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'

type DataTablePaginationProps<TData> = {
  table: Table<TData>
  className?: string
}

const pagerButton =
  'inline-flex size-[22px] items-center justify-center rounded-md border border-input bg-surface text-ink-secondary outline-none hover:bg-subtle hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 max-sm:size-11'

/**
 * The LakeSpace table footer (SPEC Patterns › Table › Footer): a 36 px row
 * under the table with "Showing 1–3 of 41",
 * rows per page, "Page x of y" and 22 px previous and next buttons.
 */
export function DataTablePagination<TData>({
  table,
  className,
}: DataTablePaginationProps<TData>) {
  const { pageIndex, pageSize } = table.getState().pagination
  const totalPages = Math.max(table.getPageCount(), 1)
  const total = table.getFilteredRowModel().rows.length
  const first = total === 0 ? 0 : pageIndex * pageSize + 1
  const last = Math.min(total, (pageIndex + 1) * pageSize)

  return (
    <div
      data-slot='data-table-pagination'
      className={cn(
        'flex min-h-9 flex-wrap items-center gap-2 py-1.5 ps-3 pe-2.5',
        className
      )}
    >
      <span className='type-caption text-muted-foreground tabular-nums'>
        Showing {first}–{last} of {total}
      </span>
      <span className='flex-1' />
      <span className='type-caption text-muted-foreground max-sm:hidden'>
        Rows per page
      </span>
      <Select
        value={`${pageSize}`}
        onValueChange={(value) => table.setPageSize(Number(value))}
      >
        <SelectTrigger
          size='sm'
          aria-label='Rows per page'
          className='w-[60px] type-caption'
        >
          <SelectValue placeholder={pageSize} />
        </SelectTrigger>
        <SelectContent side='top'>
          {[10, 20, 30, 40, 50].map((size) => (
            <SelectItem key={size} value={`${size}`}>
              {size}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <span className='type-caption text-ink-secondary tabular-nums'>
        Page {Math.min(pageIndex + 1, totalPages)} of {totalPages}
      </span>
      <button
        type='button'
        className={pagerButton}
        onClick={() => table.previousPage()}
        disabled={!table.getCanPreviousPage()}
      >
        <span className='sr-only'>Go to previous page</span>
        <ChevronLeft aria-hidden='true' className='size-[13px]' />
      </button>
      <button
        type='button'
        className={pagerButton}
        onClick={() => table.nextPage()}
        disabled={!table.getCanNextPage()}
      >
        <span className='sr-only'>Go to next page</span>
        <ChevronRight aria-hidden='true' className='size-[13px]' />
      </button>
    </div>
  )
}
