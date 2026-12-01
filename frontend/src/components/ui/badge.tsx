import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '@/lib/utils'

const badgeVariants = cva(
  // SPEC.md › Tag: 18 high, padding 0 6, radius 6, Caption. Status pills use StatusBadge.
  'inline-flex h-[18px] w-fit shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-sm border border-transparent px-1.5 type-caption [&>svg]:pointer-events-none [&>svg]:size-3 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 transition-colors overflow-hidden',
  {
    variants: {
      variant: {
        default:
          'bg-selected text-lake [a&]:hover:bg-selected/80',
        secondary:
          'bg-muted text-ink-secondary [a&]:hover:bg-emphasis',
        destructive:
          'bg-status-danger-bg text-status-danger',
        outline:
          'border-border bg-surface text-ink-secondary [a&]:hover:bg-subtle',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  }
)

function Badge({
  className,
  variant,
  asChild = false,
  ...props
}: React.ComponentProps<'span'> &
  VariantProps<typeof badgeVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot : 'span'

  return (
    <Comp
      data-slot='badge'
      className={cn(badgeVariants({ variant }), className)}
      {...props}
    />
  )
}

export { Badge, badgeVariants }
