import { Link } from '@tanstack/react-router'
import { CircleX, Gauge, RefreshCw } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'

/**
 * Frame 83 "Error": a page's data could not load. A danger-tinted card
 * (padding 14 16, radius 12, gap 8, no border) with a 16 px circle-x and a
 * Body/Medium title, a text/secondary explanation up to 300 px wide, then
 * Try again and a link to Production Health.
 */
export function LoadErrorCard({
  title,
  children,
  onRetry,
  retrying = false,
  healthLink = true,
  className,
}: {
  /** What failed, e.g. "Agents could not load". */
  title: string
  /** Why, and what is safe: plain words, no internal names. */
  children: React.ReactNode
  onRetry?: () => void
  retrying?: boolean
  /** Production Health is where people check whether a service is down. */
  healthLink?: boolean
  className?: string
}) {
  return (
    <div
      role='alert'
      data-slot='load-error-card'
      className={cn('flex flex-col gap-2 rounded-xl bg-status-danger-bg px-4 py-3.5', className)}
    >
      <div className='flex items-center gap-2'>
        <CircleX aria-hidden='true' className='size-4 shrink-0 text-status-danger' />
        <p className='type-body-medium text-foreground'>{title}</p>
      </div>
      <div className='max-w-[300px] type-body text-ink-secondary'>{children}</div>
      {onRetry || healthLink ? (
        <div className='flex flex-wrap gap-2'>
          {onRetry ? (
            <Button type='button' variant='outline' size='sm' onClick={onRetry} disabled={retrying}>
              <RefreshCw aria-hidden='true' className={cn(retrying && 'animate-spin motion-reduce:animate-none')} />
              Try again
            </Button>
          ) : null}
          {healthLink ? (
            <Button asChild variant='ghost' size='sm'>
              <Link to='/monitoring/health'>
                <Gauge aria-hidden='true' />
                Production Health
              </Link>
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
