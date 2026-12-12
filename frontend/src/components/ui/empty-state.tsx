import type { LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

type EmptyStateProps = React.ComponentProps<'div'> & {
  icon?: LucideIcon
  title: string
  /** Why the view is empty. A cause, not a restatement of "no data". */
  description?: string
  /** The next step. Omit only when no action genuinely exists. */
  action?: React.ReactNode
  /** `error` keeps the same structure but signals a failed load. */
  variant?: 'default' | 'error'
}

// SPEC "Empty state": padding 24 16, gap 10, a 36 px r10 icon tile, a
// Title/Section heading and a caption, then the action. No box around it.
function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  variant = 'default',
  className,
  ...props
}: EmptyStateProps) {
  return (
    <div
      data-slot='empty-state'
      data-variant={variant}
      role={variant === 'error' ? 'alert' : undefined}
      className={cn(
        'flex flex-col items-center justify-center gap-2.5 px-4 py-6 text-center',
        className
      )}
      {...props}
    >
      {Icon ? (
        <span
          aria-hidden='true'
          className={cn(
            'flex size-9 shrink-0 items-center justify-center rounded-lg',
            variant === 'error'
              ? 'bg-status-danger-bg text-destructive'
              : 'bg-muted text-ink-secondary'
          )}
        >
          <Icon className='size-[18px]' />
        </span>
      ) : null}
      {/* The frame's 360 wide state less its 16 px sides. A one-line cause
          stays one line; a longer one wraps into even lines, not a ragged
          third word on its own. */}
      <div className='flex max-w-[328px] flex-col items-center gap-0.5'>
        <p className='type-title-section text-balance text-foreground'>{title}</p>
        {description ? (
          <p className='type-caption text-balance text-muted-foreground'>
            {description}
          </p>
        ) : null}
      </div>
      {action ? <div className='flex items-center gap-2'>{action}</div> : null}
    </div>
  )
}

export { EmptyState }
