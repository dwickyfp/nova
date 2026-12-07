import * as React from 'react'
import { cn } from '@/lib/utils'

function Input({ className, type, ...props }: React.ComponentProps<'input'>) {
  return (
    <input
      type={type}
      data-slot='input'
      className={cn(
        // SPEC.md › Field control and Input: 28 high in forms, padding 0 10,
        // radius 8, white with a border/strong edge, Body text, muted placeholder.
        'flex h-7 w-full min-w-0 rounded-md border border-input bg-surface px-2.5 type-body text-foreground transition-[color,box-shadow,border-color] outline-none selection:bg-selected file:inline-flex file:h-6 file:border-0 file:bg-transparent file:type-body-medium file:text-foreground placeholder:text-muted-foreground',
        // Focus: lake border and a 3 px lake ring at 18% (SPEC.md › Input / State=Focus).
        'focus-visible:border-lake focus-visible:ring-[3px] focus-visible:ring-lake/18',
        'disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-muted disabled:text-disabled',
        'aria-invalid:border-destructive aria-invalid:ring-0',
        className
      )}
      {...props}
    />
  )
}

export { Input }
