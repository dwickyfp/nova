import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '@/lib/utils'
import { statusLabel, statusTone } from './status-tone'

export type StatusTone =
  | 'success'
  | 'warning'
  | 'info'
  | 'danger'
  | 'neutral'
  | 'primary'

// Badge (SPEC.md): 18 high, padding 0 8 0 7, gap 5, radius 10, a 6 px dot
// and a Caption label in the status colour on its soft background. Status is
// always dot plus label, never colour alone (RULES.md 9).
const statusBadgeVariants = cva(
  'inline-flex h-[18px] w-fit shrink-0 items-center gap-[5px] rounded-lg ps-[7px] pe-2 text-xs font-normal whitespace-nowrap [&>svg]:size-3 [&>svg]:pointer-events-none',
  {
    variants: {
      tone: {
        success: 'bg-status-success-bg text-status-success',
        warning: 'bg-status-warning-bg text-status-warning',
        info: 'bg-status-info-bg text-status-info',
        danger: 'bg-status-danger-bg text-status-danger',
        neutral: 'bg-status-neutral-bg text-status-neutral',
        primary: 'bg-selected text-accent-foreground',
      },
    },
    defaultVariants: {
      tone: 'neutral',
    },
  }
)

type StatusBadgeProps = React.ComponentProps<'span'> &
  VariantProps<typeof statusBadgeVariants> & {
    /** The 6 px dot in the status colour. On by default (RULES.md 9). */
    dot?: boolean
  }

function StatusBadge({
  className,
  tone,
  dot = true,
  children,
  ...props
}: StatusBadgeProps) {
  return (
    <span
      data-slot='status-badge'
      className={cn(statusBadgeVariants({ tone }), className)}
      {...props}
    >
      {dot ? (
        <span
          aria-hidden='true'
          data-slot='status-badge-dot'
          className='size-1.5 shrink-0 rounded-full bg-current'
        />
      ) : null}
      {children}
    </span>
  )
}

/**
 * A lifecycle state (`ACTIVE`, `verified`, `needs_verification`, …) in its
 * standard colour and sentence case. Use it for any state a record is in;
 * use `StatusBadge` directly only for a label that is not such a state.
 */
function StateBadge({
  status,
  tone,
  children,
  ...props
}: StatusBadgeProps & { status: string }) {
  return (
    <StatusBadge tone={tone ?? statusTone(status)} {...props}>
      {children ?? statusLabel(status)}
    </StatusBadge>
  )
}

export { StateBadge, StatusBadge }
