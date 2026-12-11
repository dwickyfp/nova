import { type ComponentProps } from 'react'
import { cn } from '@/lib/utils'

/**
 * The LakeSpace logo mark "Horizon": a moon over a lake (24 x 24). The solid
 * upper half is the one version of the data that every person and agent
 * reads; the lines below are its reflection, the layered tables underneath.
 * It is filled with `--logo-mark` (Lake, lighter in dark mode), so it needs no
 * tile and stays visible on both themes. Rasters and favicons are in
 * `public/images` (see BRAND.md there).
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
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
      className={cn('size-6 shrink-0', className)}
      {...props}
    >
      <g fill='var(--logo-mark)'>
        <path d='M2.08 10.75A10 10 0 0 1 21.92 10.75Z' />
        <rect x='2.32' y='12.5' width='19.36' height='2' rx='1' />
        <rect x='3.715' y='16' width='16.57' height='1.6' rx='0.8' />
        <rect x='6.57' y='19.2' width='10.86' height='1.2' rx='0.6' />
      </g>
    </svg>
  )
}
