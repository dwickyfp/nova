import { cn } from '@/lib/utils'

type HeaderProps = React.HTMLAttributes<HTMLElement> & {
  /** Kept for existing callers; the header no longer sticks or floats. */
  fixed?: boolean
  ref?: React.Ref<HTMLElement>
}

/**
 * The page header inside the content surface (SPEC "Page header": padding
 * 16 20 14 20, gap 10). The breadcrumb, search, role and Astro live in the
 * shell's top bar, so a header without content renders nothing.
 */
export function Header({ className, fixed: _fixed, children, ...props }: HeaderProps) {
  if (children === undefined || children === null || children === false) return null
  return (
    <header
      className={cn(
        'flex min-h-0 shrink-0 items-center gap-2.5 px-5 pt-4 pb-3.5',
        // Compact (mkit `phone` content): 16 px inset and the 20/26 Medium page title.
        'max-sm:px-4 max-sm:pt-2 max-sm:[&_h1]:text-xl max-sm:[&_h1]:leading-[26px]',
        className
      )}
      {...props}
    >
      {children}
    </header>
  )
}
