import type { LucideIcon } from 'lucide-react'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '@/lib/utils'

// SPEC "Metric card": 108 px, padding 12 14 10 14, gap 8, r12, 1 px border,
// a 22 px icon tile, a Figure/Large value and a caption footer under a divider.
const metricCardVariants = cva(
  'flex flex-col gap-2 rounded-xl border border-border bg-surface px-3.5 pt-3 pb-2.5 text-foreground',
  {
    variants: {
      /**
       * Hierarchy is deliberate: a metric that drives a decision reads larger
       * than a supporting count. Do not uniform every card to `standard`.
       */
      weight: {
        primary: 'min-h-[128px]',
        standard: 'min-h-[108px]',
        compact: 'min-h-[84px]',
      },
    },
    defaultVariants: {
      weight: 'standard',
    },
  }
)

const metricValueVariants = cva('min-w-0 flex-1 truncate tabular-nums', {
  variants: {
    weight: {
      primary: 'type-figure-large',
      standard: 'type-figure-large',
      compact: 'type-figure-small',
    },
  },
  defaultVariants: {
    weight: 'standard',
  },
})

type MetricCardProps = React.ComponentProps<'div'> &
  VariantProps<typeof metricCardVariants> & {
    label: string
    value: React.ReactNode
    icon?: LucideIcon
    /** Tone colours the icon tile, never the number: the figure stays neutral. */
    tone?: 'neutral' | 'success' | 'warning' | 'info' | 'danger' | 'primary' | 'teal'
    /** A comparison the value is measured against, e.g. "vs previous 24h". */
    hint?: string
    /** A trend badge shown beside the value. */
    trend?: React.ReactNode
    /** A menu button at the end of the title row. */
    action?: React.ReactNode
  }

const toneIcon = {
  neutral: 'bg-muted text-ink-secondary',
  success: 'bg-status-success-bg text-status-success',
  warning: 'bg-status-warning-bg text-status-warning',
  info: 'bg-status-info-bg text-status-info',
  danger: 'bg-status-danger-bg text-destructive',
  primary: 'bg-tile-lake-bg text-lake',
  teal: 'bg-tile-teal-bg text-tile-teal',
} as const

function MetricCard({
  label,
  value,
  icon: Icon,
  tone = 'neutral',
  hint,
  trend,
  action,
  weight,
  className,
  ...props
}: MetricCardProps) {
  return (
    <div
      data-slot='metric-card'
      data-weight={weight ?? 'standard'}
      className={cn(metricCardVariants({ weight }), className)}
      {...props}
    >
      <div className='flex min-h-[22px] items-center gap-2'>
        {Icon ? (
          <span
            aria-hidden='true'
            className={cn(
              'flex size-[22px] shrink-0 items-center justify-center rounded-sm',
              toneIcon[tone]
            )}
          >
            <Icon className='size-[13px]' />
          </span>
        ) : null}
        <p className='min-w-0 flex-1 truncate type-body-medium text-foreground'>
          {label}
        </p>
        {action}
      </div>
      <div className='flex items-center gap-2'>
        <p className={cn('text-foreground', metricValueVariants({ weight }))}>
          {value}
        </p>
        {trend}
      </div>
      {hint ? (
        <p className='mt-auto border-t border-divider pt-2 type-caption text-muted-foreground'>
          {hint}
        </p>
      ) : null}
    </div>
  )
}

export { MetricCard }
