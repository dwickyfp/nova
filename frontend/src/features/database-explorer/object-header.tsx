import { Fragment, useState } from 'react'
import { Link } from '@tanstack/react-router'
import { toast } from 'sonner'
import { Check, Copy, Ellipsis, UserCog, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { qualifiedNameOf } from './helpers'
import { useObjectOwner, type ObjectOwnerResponse } from './object-owner'
import type { ExplorerNode } from './types'

export type Tone = 'lake' | 'green' | 'amber' | 'rose' | 'teal' | 'slate'

const tileClass: Record<Tone, string> = {
  lake: 'bg-tile-lake-bg text-tile-lake',
  green: 'bg-tile-green-bg text-tile-green',
  amber: 'bg-tile-amber-bg text-tile-amber',
  rose: 'bg-tile-rose-bg text-tile-rose',
  teal: 'bg-tile-teal-bg text-tile-teal',
  slate: 'bg-tile-slate-bg text-tile-slate',
}

/** One fact under the title: an icon (or a status dot) and a Caption value. */
export type Fact = {
  label: string
  icon?: LucideIcon
  /** A status dot in place of the icon. */
  dot?: 'success' | 'warning' | 'danger' | 'neutral' | 'info'
  mono?: boolean
  /** Drawn after the label, such as the Popularity bars. */
  after?: React.ReactNode
}

const dotClass = {
  success: 'bg-status-success',
  warning: 'bg-status-warning',
  danger: 'bg-status-danger',
  neutral: 'bg-status-neutral',
  info: 'bg-status-info',
}

export function IconTile({ icon: Icon, tone = 'lake', size = 28 }: { icon: LucideIcon; tone?: Tone; size?: 24 | 28 }) {
  return (
    <span
      aria-hidden='true'
      className={cn(
        'flex shrink-0 items-center justify-center rounded-md',
        size === 28 ? 'size-7 [&>svg]:size-4' : 'size-6 [&>svg]:size-3.5',
        tileClass[tone],
      )}
    >
      <Icon />
    </span>
  )
}

const factText = 'type-caption tabular-nums text-ink-secondary'

/**
 * The header's Owner fact: the role that owns the object, linked to its page
 * under Governance › Roles in the link colour (Lake), or a Semantic View's owning user. An owner
 * LakeSpace does not know is a dash.
 */
function OwnerFact({ owner }: { owner: ObjectOwnerResponse | null }) {
  return (
    <li className='flex h-5 items-center gap-[5px]'>
      <UserCog aria-hidden='true' className='size-[13px] text-muted-foreground' />
      <span className={factText}>Owner</span>
      {owner?.owner && owner.owner_type === 'role' ? (
        <Link
          to='/roles/$name'
          params={{ name: owner.owner }}
          title={`Open role ${owner.owner}`}
          className='rounded-sm type-caption text-lake underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
        >
          {owner.owner}
        </Link>
      ) : owner?.owner ? (
        <span className={factText}>{owner.owner}</span>
      ) : (
        <span className='type-caption text-muted-foreground' aria-label='No owner recorded'>
          —
        </span>
      )}
    </li>
  )
}

/**
 * The explorer's object header (design kit `exHeader`): padding 14 20 10 20,
 * a 28 px icon tile, the path in Title/Page with muted parents, the ⋯ menu and
 * at most two actions, then one row of facts indented 38 px under the title.
 * Every object's facts name its owner after the first fact (RULES: kind,
 * owner, size, freshness); a group of objects has none.
 */
export function ObjectHeader({
  node,
  icon,
  tone = 'lake',
  parents,
  name,
  badge,
  facts = [],
  actions,
  menuItems,
}: {
  node: ExplorerNode
  icon: LucideIcon
  tone?: Tone
  /** Path segments before the name; muted. */
  parents: string[]
  name: string
  badge?: React.ReactNode
  facts?: Fact[]
  /** At most two buttons, the last may be primary. */
  actions?: React.ReactNode
  /** Extra items for the ⋯ menu, after "Copy name". */
  menuItems?: React.ReactNode
}) {
  const qualified = qualifiedNameOf(node)
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    if (!qualified) return
    try {
      await navigator.clipboard.writeText(qualified)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
      toast.success(`Copied ${qualified}`)
    } catch {
      toast.error('Could not copy to the clipboard')
    }
  }
  const hasMenu = !!qualified || !!menuItems
  const owner = useObjectOwner(node)
  // A catalog SHOW DATABASES reports no owner for has none: it shows no Owner
  // fact rather than a dash that reads as "not loaded" (QA D11).
  const showsOwner = node.type !== 'group' && (node.type !== 'catalog' || !!owner)

  return (
    <div data-slot='object-header' className='flex flex-col gap-2 px-5 pt-3.5 pb-2.5'>
      <div className='flex min-h-7 flex-wrap items-center gap-2.5'>
        <IconTile icon={icon} tone={tone} />
        <h1 className='flex min-w-0 flex-1 flex-wrap items-center gap-1 type-title-page'>
          {parents.map((segment, index) => (
            <Fragment key={`${segment}-${index}`}>
              <span className='truncate text-muted-foreground'>{segment}</span>
              <span aria-hidden='true' className='text-disabled'>
                /
              </span>
            </Fragment>
          ))}
          <span className='truncate text-foreground'>{name}</span>
          {badge ? <span className='ms-1 flex items-center'>{badge}</span> : null}
        </h1>
        <div className='flex shrink-0 items-center gap-2'>
          {hasMenu ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant='outline' size='icon-sm' aria-label={`More actions for ${name}`}>
                  <Ellipsis />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align='end' className='w-56'>
                {qualified ? (
                  <DropdownMenuItem onSelect={copy}>
                    {copied ? <Check /> : <Copy />}
                    Copy name
                  </DropdownMenuItem>
                ) : null}
                {menuItems}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {actions}
        </div>
      </div>
      {facts.length > 0 || showsOwner ? (
        <ul aria-label='Facts' className='flex min-w-0 flex-wrap items-center gap-x-3.5 gap-y-1 ps-[38px]'>
          {facts.map((fact, index) => (
            <Fragment key={fact.label}>
              <li className='flex h-5 items-center gap-[5px]'>
                {fact.dot ? (
                  <span aria-hidden='true' className={cn('size-1.5 rounded-full', dotClass[fact.dot])} />
                ) : fact.icon ? (
                  <fact.icon aria-hidden='true' className='size-[13px] text-muted-foreground' />
                ) : null}
                <span className={cn('tabular-nums text-ink-secondary', fact.mono ? 'type-mono' : 'type-caption')}>
                  {fact.label}
                </span>
                {fact.after}
              </li>
              {showsOwner && index === 0 ? <OwnerFact owner={owner} /> : null}
            </Fragment>
          ))}
          {showsOwner && facts.length === 0 ? <OwnerFact owner={owner} /> : null}
        </ul>
      ) : null}
    </div>
  )
}

/**
 * Body under the header and tabs. Insights and object pages use the explorer
 * pageBody (padding 14 20 20 20); the table's other tabs (frames 04a–04e) use
 * the kit `body` with padding 16 24. Both have a 12 gap.
 */
export function ObjectBody({ className, tab, ...props }: React.ComponentProps<'div'> & { tab?: boolean }) {
  return <div className={cn('flex flex-col gap-3', tab ? 'px-6 pt-4 pb-5' : 'px-5 pt-3.5 pb-5', className)} {...props} />
}

/** A card inside an object page: r12, 1 px border, padding 14 16, Title/Section. */
export function DetailCard({
  title,
  count,
  description,
  right,
  className,
  children,
}: {
  title?: React.ReactNode
  count?: number
  description?: string
  right?: React.ReactNode
  className?: string
  children: React.ReactNode
}) {
  return (
    <section className={cn('flex flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3.5', className)}>
      {title ? (
        <div className='flex items-center gap-2'>
          <div className='flex min-w-0 flex-1 flex-col gap-0.5'>
            <h2 className='flex items-center gap-1.5 type-title-section text-foreground'>
              {title}
              {count !== undefined ? (
                <span className='rounded-full bg-muted px-1.5 type-caption text-ink-secondary tabular-nums'>{count}</span>
              ) : null}
            </h2>
            {description ? <p className='type-caption text-muted-foreground'>{description}</p> : null}
          </div>
          {right}
        </div>
      ) : null}
      {children}
    </section>
  )
}

/** Key/value pairs (SPEC "Property row": key 112 wide in text/muted, Body value). */
export function PropertyList({ items, className }: { items: Array<[string, React.ReactNode]>; className?: string }) {
  return (
    <dl className={cn('grid gap-x-8 gap-y-0 md:grid-cols-2', className)}>
      {items.map(([key, value]) => (
        <div key={key} className='flex min-h-7 items-center gap-3'>
          <dt className='w-28 shrink-0 type-body text-muted-foreground'>{key}</dt>
          <dd className='min-w-0 flex-1 truncate type-body text-foreground'>{value}</dd>
        </div>
      ))}
    </dl>
  )
}
