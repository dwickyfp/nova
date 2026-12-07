import * as React from 'react'
import { cn } from '@/lib/utils'

function Textarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return (
    <textarea
      data-slot='textarea'
      className={cn(
        'flex field-sizing-content min-h-[68px] w-full rounded-md border border-input bg-surface px-2.5 py-2 type-body text-foreground transition-[color,box-shadow,border-color] outline-none placeholder:text-muted-foreground focus-visible:border-lake focus-visible:ring-[3px] focus-visible:ring-lake/18 disabled:cursor-not-allowed disabled:bg-muted disabled:text-disabled aria-invalid:border-destructive',
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
