import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '@/lib/utils'

// LakeSpace Button and Icon button (SPEC.md › Button, Icon button).
// md: 26 high, padding 0 10 0 8 with an icon, gap 5, 14 px icon, Body/Medium.
// sm: 22 high, padding 0 8 0 6 with an icon, gap 4, 16 px icon (12 px plus), Caption/Medium.
// Primary is Lake, Secondary is white with a border/strong edge and a
// text/secondary icon, Ghost has no border, Danger is red. Focus is a 2 px lake ring with a 2 px offset (RULES 9).
const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-md transition-colors outline-none disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background aria-invalid:ring-2 aria-invalid:ring-destructive",
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground hover:bg-primary-hover',
        destructive: 'bg-destructive text-primary-foreground hover:bg-destructive/90',
        outline:
          "border border-input bg-surface text-foreground hover:bg-subtle [&_svg:not([class*='text-'])]:text-ink-secondary",
        secondary:
          "border border-input bg-surface text-foreground hover:bg-subtle [&_svg:not([class*='text-'])]:text-ink-secondary",
        ghost: 'text-ink-secondary hover:bg-muted hover:text-foreground',
        link: 'h-auto px-0 text-lake underline-offset-4 hover:underline',
      },
      size: {
        // Spec "Button" pads 8 left and 10 right whether or not an icon shows
        // (02b Cancel, 01b Cancel and Save), so a label-only button is too.
        default: "h-[26px] gap-[5px] pr-2.5 pl-2 type-body-medium [&_svg:not([class*='size-'])]:size-3.5",
        // The frames draw a swapped icon at 16 px in a small button (03 Run all,
        // 02b Accept all, C1 Create with chat, D2 Edit); only the component's
        // own plus stays 12 px (02 Add new, C3 Add connector).
        sm: "h-[22px] gap-1 pr-2 pl-1.5 type-caption-medium [&_svg:not([class*='size-'])]:size-4 [&_svg.lucide-plus:not([class*='size-'])]:size-3 [&_svg[data-design-icon=plus]:not([class*='size-'])]:size-3",
        lg: "h-7 gap-1.5 px-3 has-[>svg]:pl-2.5 type-body-medium [&_svg:not([class*='size-'])]:size-3.5",
        icon: "size-[26px] [&_svg:not([class*='size-'])]:size-3.5",
        'icon-sm': "size-[22px] [&_svg:not([class*='size-'])]:size-[13px]",
      },
    },
    compoundVariants: [{ variant: 'link', className: 'h-auto px-0 has-[>svg]:pl-0' }],
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  }
)

function Button({
  className,
  variant,
  size,
  asChild = false,
  ...props
}: React.ComponentProps<'button'> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
  }) {
  const Comp = asChild ? Slot : 'button'

  return (
    <Comp
      data-slot='button'
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
