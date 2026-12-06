import { useId } from 'react'
import { AlertCircle, ChevronDown, ChevronRight } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'

/**
 * The monitoring pages list records that open into a detail panel. These
 * pieces keep that pattern identical on every page: the same table frame,
 * the same keyboard-reachable toggle, and the same "label: value" metadata.
 */

/**
 * `SimpleTableViewport` scrolls the table, so the inner table container must
 * not open a second scroll box; otherwise the sticky header would stick to it.
 */
export function MonitoringTableViewport({
  className,
  children,
}: {
  className?: string
  children: React.ReactNode
}) {
  return (
    <div
      data-slot='table-card'
      className={cn(
        'relative overflow-hidden rounded-xl border border-border bg-surface [&_tbody_tr:last-child]:border-b-0',
        className
      )}
    >
      {children}
    </div>
  )
}

/** Sticky column header row with the monitoring column style. */
export function MonitoringTableHeader({
  children,
  expandable = true,
}: {
  children: React.ReactNode
  /** Adds the leading column that holds each row's details toggle. */
  expandable?: boolean
}) {
  return (
    <TableHeader>
      <TableRow className='hover:bg-transparent'>
        {expandable ? (
          <TableHead className='w-9 ps-2.5 pe-0'>
            <span className='sr-only'>Details</span>
          </TableHead>
        ) : null}
        {children}
      </TableRow>
    </TableHeader>
  )
}

/** A full-width row for loading, error and empty states. */
export function TableMessageRow({
  colSpan,
  children,
}: {
  colSpan: number
  children: React.ReactNode
}) {
  return (
    <TableRow className='hover:bg-transparent'>
      <TableCell colSpan={colSpan} className='h-auto px-2.5 py-0 whitespace-normal'>
        {children}
      </TableCell>
    </TableRow>
  )
}

type ExpandableRowProps = {
  expanded: boolean
  onToggle: () => void
  /** Names the record for the toggle's accessible name. */
  label: string
  /** Total columns, including the toggle column. */
  colSpan: number
  detail: React.ReactNode
  /** The data cells, after the toggle cell. */
  children: React.ReactNode
}

export function ExpandableRow({
  expanded,
  onToggle,
  label,
  colSpan,
  detail,
  children,
}: ExpandableRowProps) {
  const detailId = useId()

  return (
    <>
      <TableRow
        onClick={onToggle}
        data-state={expanded ? 'selected' : undefined}
        className='cursor-pointer'
      >
        <TableCell className='w-9 ps-2.5 pe-0'>
          <Button
            type='button'
            variant='ghost'
            size='icon-sm'
            className='text-muted-foreground'
            aria-expanded={expanded}
            aria-controls={expanded ? detailId : undefined}
            aria-label={`Details for ${label}`}
            onClick={(event) => {
              event.stopPropagation()
              onToggle()
            }}
          >
            {expanded ? (
              <ChevronDown />
            ) : (
              <ChevronRight />
            )}
          </Button>
        </TableCell>
        {children}
      </TableRow>
      {expanded ? (
        <TableRow id={detailId} className='bg-subtle hover:bg-subtle'>
          <TableCell colSpan={colSpan} className='h-auto px-3 py-3 whitespace-normal'>
            <div className='space-y-3'>{detail}</div>
          </TableCell>
        </TableRow>
      ) : null}
    </>
  )
}

export type DetailField = {
  label: string
  value: React.ReactNode
  mono?: boolean
}

/** The "label: value" metadata line under an expanded row. */
export function DetailFields({ fields }: { fields: DetailField[] }) {
  return (
    <dl className='flex flex-wrap gap-x-4 gap-y-1.5 type-caption text-muted-foreground'>
      {fields.map((field) => (
        <div key={field.label} className='flex gap-1'>
          <dt>{field.label}:</dt>
          <dd className={cn('break-all text-foreground', field.mono && 'type-mono')}>
            {field.value === null ||
            field.value === undefined ||
            field.value === ''
              ? '—'
              : field.value}
          </dd>
        </div>
      ))}
    </dl>
  )
}

/** A labelled block of code or message text inside an expanded row. */
export function DetailBlock({
  label,
  children,
  tone = 'default',
}: {
  label: string
  children: React.ReactNode
  tone?: 'default' | 'error'
}) {
  const isError = tone === 'error'

  return (
    <div>
      <p
        className={cn(
          'mb-1.5 flex items-center gap-1.5 type-caption',
          isError ? 'text-destructive' : 'text-muted-foreground'
        )}
      >
        {isError ? <AlertCircle className='size-3' aria-hidden='true' /> : null}
        {label}
      </p>
      <pre
        className={cn(
          'max-h-64 overflow-auto rounded-md border border-border p-2.5 type-mono whitespace-pre-wrap break-all',
          isError ? 'border-transparent bg-status-danger-bg text-status-danger' : 'bg-surface text-foreground'
        )}
      >
        {children}
      </pre>
    </div>
  )
}
