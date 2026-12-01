import { cn } from '@/lib/utils'
import { Logo } from './logo'

type WordmarkProps = {
  /** Product name beside the mark: "LakeSpace" or "LakeStudio". */
  name?: string
  /** Hide the mark and show only the name. */
  hideMark?: boolean
  className?: string
  nameClassName?: string
}

/**
 * The LakeSpace logo (SPEC "Logo"): the 24 px mark and the product name in
 * Title/Section, 8 px apart.
 */
export function Wordmark({
  name = 'LakeSpace',
  hideMark = false,
  className,
  nameClassName,
}: WordmarkProps) {
  return (
    <span
      data-slot='wordmark'
      className={cn('inline-flex min-w-0 items-center gap-2', className)}
    >
      {hideMark ? null : <Logo />}
      <span
        className={cn(
          'truncate type-title-section text-foreground',
          nameClassName
        )}
      >
        {name}
      </span>
    </span>
  )
}
