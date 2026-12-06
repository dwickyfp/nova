/**
 * Overlay parts shared by the Governance, Monitor and Admin pages (RULES 9a,
 * kit.mjs `dialog`, `drawer`, `panelHeader`, `props`, st_ops_admin `sqlBox`).
 * They compose the shared Dialog and Sheet; they add only the header row with
 * an icon tile, the property list and the SQL box the frames draw.
 */
import { Fragment, type ReactNode } from 'react'
import { Ellipsis } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { RadioGroupItem } from '@/components/ui/radio-group'
import { cn } from '@/lib/utils'

/** Dialog header with an optional 28 px icon tile (kit `dialog`: padding 16 12 14 20, gap 10). */
export function DialogTitleRow({
  tile,
  title,
  description,
}: {
  tile?: ReactNode
  title: ReactNode
  description?: ReactNode
}) {
  return (
    <DialogHeader className='flex-row items-center gap-2.5 pb-[5px]'>
      {tile}
      <div className='flex min-w-0 flex-1 flex-col gap-0.5'>
        <DialogTitle>{title}</DialogTitle>
        {description ? <DialogDescription>{description}</DialogDescription> : null}
      </div>
    </DialogHeader>
  )
}

/**
 * Drawer panel header (kit `panelHeader`): 50 high, padding 0 12 0 16, an
 * optional tile, a Caption eyebrow over the Body/Medium title, then icon
 * buttons before the Sheet's own close button.
 */
export function DrawerTitleRow({
  tile,
  eyebrow,
  title,
  actions,
  bordered = true,
}: {
  tile?: ReactNode
  eyebrow?: ReactNode
  title: ReactNode
  actions?: ReactNode
  /** Off when underline tabs follow the header and draw the line. */
  bordered?: boolean
}) {
  return (
    <SheetHeader
      className={cn(
        'flex min-h-[50px] flex-row items-center gap-2.5 py-2 ps-4 pe-11',
        bordered ? 'border-b border-border' : 'border-b-0'
      )}
    >
      {tile}
      <div className='flex min-w-0 flex-1 flex-col'>
        {eyebrow ? (
          <SheetDescription className='truncate'>{eyebrow}</SheetDescription>
        ) : null}
        <SheetTitle className='truncate'>{title}</SheetTitle>
      </div>
      {actions ? <div className='flex shrink-0 items-center gap-1'>{actions}</div> : null}
    </SheetHeader>
  )
}

export type Property = {
  label: string
  value: ReactNode
  mono?: boolean
}

/** Property list (kit `props`): 28 px rows, a muted key column, Body or Mono values. */
export function PropertyList({
  items,
  keyWidth = 112,
  className,
}: {
  items: Property[]
  keyWidth?: number
  className?: string
}) {
  return (
    <dl
      className={cn('grid items-center gap-x-3', className)}
      style={{ gridTemplateColumns: `${keyWidth}px minmax(0, 1fr)` }}
    >
      {items.map((item) => {
        const empty = item.value === null || item.value === undefined || item.value === ''
        return (
          <Fragment key={item.label}>
            <dt className='flex min-h-7 items-center type-body text-muted-foreground'>
              {item.label}
            </dt>
            <dd
              className={cn(
                'flex min-h-7 min-w-0 items-center gap-1.5 break-all',
                item.mono ? 'type-mono' : 'type-body',
                empty ? 'text-muted-foreground' : 'text-foreground'
              )}
            >
              {empty ? '—' : item.value}
            </dd>
          </Fragment>
        )
      })}
    </dl>
  )
}

const SQL_KEYWORDS =
  /\b(SELECT|FROM|WHERE|JOIN|LEFT|RIGHT|INNER|OUTER|FULL|CROSS|ON|AND|OR|NOT|IN|IS|NULL|AS|GROUP|BY|ORDER|HAVING|LIMIT|OFFSET|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|DROP|ALTER|TABLE|VIEW|MATERIALIZED|WITH|UNION|ALL|DISTINCT|CASE|WHEN|THEN|ELSE|END|EXPLAIN|GRANT|REVOKE|TO|USE|SHOW|DESC|ASC|BETWEEN|LIKE|EXISTS|REFRESH|ASYNC|EVERY|INTERVAL)\b/gi

function highlight(line: string): ReactNode[] {
  const parts: ReactNode[] = []
  // Strings first so keywords inside quotes stay plain.
  const tokens = line.split(/('(?:[^']|'')*')/g)
  tokens.forEach((token, index) => {
    if (index % 2 === 1) {
      parts.push(
        <span key={`s${index}`} className='text-status-success'>
          {token}
        </span>
      )
      return
    }
    let last = 0
    for (const match of token.matchAll(SQL_KEYWORDS)) {
      const at = match.index ?? 0
      if (at > last) parts.push(token.slice(last, at))
      parts.push(
        <span key={`k${index}-${at}`} className='text-lake'>
          {match[0]}
        </span>
      )
      last = at + match[0].length
    }
    if (last < token.length) parts.push(token.slice(last))
  })
  return parts
}

/**
 * SQL box (st_ops_admin `sqlBox`): r8, subtle fill, a subtle border, line
 * numbers and Mono text with keywords in lake.
 */
export function SqlBox({
  sql,
  maxLines,
  className,
}: {
  sql: string
  /** Shows only the first lines, ending the last one with an ellipsis. */
  maxLines?: number
  className?: string
}) {
  const all = sql.replace(/\r\n/g, '\n').trimEnd().split('\n')
  const lines = maxLines && all.length > maxLines ? all.slice(0, maxLines) : all
  const clipped = lines.length < all.length
  return (
    <pre
      data-slot='sql-box'
      className={cn(
        'max-h-72 overflow-auto rounded-md border border-divider bg-subtle py-1.5 type-mono text-foreground',
        className
      )}
    >
      <code className='grid' style={{ gridTemplateColumns: 'auto minmax(0, 1fr)' }}>
        {lines.map((line, index) => (
          <Fragment key={index}>
            <span
              aria-hidden='true'
              className='ps-3 pe-3 text-end text-muted-foreground tabular-nums select-none'
            >
              {index + 1}
            </span>
            <span className='pe-3 whitespace-pre-wrap wrap-anywhere'>
              {highlight(line)}
              {clipped && index === lines.length - 1 ? ' …' : null}
            </span>
          </Fragment>
        ))}
      </code>
    </pre>
  )
}

/**
 * Row overflow menu (RULES 9a): a 22 px ghost trigger, the menu aligned to
 * its right edge. Clicks do not reach the row, which opens the detail.
 */
export function RowMenu({
  label,
  children,
}: {
  label: string
  children: ReactNode
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant='ghost'
          size='icon-sm'
          aria-label={label}
          className='text-muted-foreground'
          onClick={(event) => event.stopPropagation()}
        >
          <Ellipsis />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align='end'
        className='w-[200px]'
        onClick={(event) => event.stopPropagation()}
      >
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Radio option card (kit `optionCard`): padding 10 12, radius 10, lake 1.5 stroke and selected fill when chosen. Use inside a RadioGroup. */
export function OptionCard({
  value,
  selected,
  disabled = false,
  title,
  description,
  children,
}: {
  value: string
  selected: boolean
  disabled?: boolean
  title: string
  description: string
  children?: ReactNode
}) {
  return (
    <div className='flex flex-col gap-1.5'>
      <label
        className={cn(
          'flex gap-2.5 rounded-lg border px-3 py-2.5',
          disabled ? 'cursor-not-allowed' : 'cursor-pointer',
          selected
            ? 'border-lake bg-selected outline outline-[0.5px] outline-lake'
            : 'border-border'
        )}
      >
        <RadioGroupItem disabled={disabled} value={value} className='mt-0.5' />
        <span className='flex min-w-0 flex-col'>
          <span className='type-body-medium text-foreground'>{title}</span>
          <span className='type-caption text-muted-foreground'>
            {description}
          </span>
        </span>
      </label>
      {children}
    </div>
  )
}
