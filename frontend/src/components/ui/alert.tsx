import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '@/lib/utils'

// SPEC "Callout": radius 10, padding 10 12, gap 8, no border, the tone's soft
// background, a 16 px icon in the tone colour and Body text in text/secondary.
const alertVariants = cva(
  'relative grid w-full grid-cols-[0_1fr] items-start gap-y-0.5 rounded-lg px-3 py-2.5 type-body text-ink-secondary has-[>svg]:grid-cols-[16px_1fr] has-[>svg]:gap-x-2 [&>svg]:size-4 [&>svg]:translate-y-px',
  {
    variants: {
      variant: {
        default: 'bg-status-info-bg [&>svg]:text-status-info',
        info: 'bg-status-info-bg [&>svg]:text-status-info',
        success: 'bg-status-success-bg [&>svg]:text-status-success',
        warning: 'bg-status-warning-bg [&>svg]:text-status-warning',
        destructive: 'bg-status-danger-bg [&>svg]:text-status-danger',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  }
)

function Alert({
  className,
  variant,
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof alertVariants>) {
  return (
    <div
      data-slot='alert'
      role='alert'
      className={cn(alertVariants({ variant }), className)}
      {...props}
    />
  )
}

function AlertTitle({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot='alert-title'
      className={cn(
        'col-start-2 line-clamp-1 type-body-medium text-foreground',
        className
      )}
      {...props}
    />
  )
}

function AlertDescription({
  className,
  ...props
}: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot='alert-description'
      className={cn(
        'col-start-2 grid justify-items-start gap-1 type-body text-ink-secondary',
        className
      )}
      {...props}
    />
  )
}

export { Alert, AlertTitle, AlertDescription }
