import { type ComponentProps } from 'react'
import { cn } from '@/lib/utils'

/**
 * The LakeSpace logo mark: two waves on an ink tile (SPEC "Logo mark", 24 x 24,
 * radius 7). The tile follows the `ink` token, so dark mode inverts it without
 * a second asset. The wave colours are part of the mark and stay fixed.
 */
export function Logo({
  className,
  title,
  ...props
}: Omit<ComponentProps<'svg'>, 'viewBox' | 'children'> & { title?: string }) {
  return (
    <svg
      data-slot='logo-mark'
      viewBox='0 0 24 24'
      fill='none'
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
      className={cn('size-6 shrink-0', className)}
      {...props}
    >
      <rect width='24' height='24' rx='7' fill='var(--ink)' />
      <path
        d='M5.5 10C7.2 8.7 8.8 8.7 10.5 10C12.2 11.3 13.8 11.3 15.5 10C17.2 8.7 18.5 8.7 18.5 8.7'
        stroke='var(--logo-wave-top)'
        strokeWidth='1.75'
        strokeLinecap='round'
      />
      <path
        d='M5.5 15C7.2 13.7 8.8 13.7 10.5 15C12.2 16.3 13.8 16.3 15.5 15C17.2 13.7 18.5 13.7 18.5 13.7'
        stroke='var(--logo-wave-bottom)'
        strokeWidth='1.75'
        strokeLinecap='round'
      />
    </svg>
  )
}
