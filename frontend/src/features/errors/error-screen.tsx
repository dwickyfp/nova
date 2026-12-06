import type { ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'
import { Wordmark } from '@/assets/wordmark'
import { cn } from '@/lib/utils'

type ErrorScreenProps = {
  icon: LucideIcon
  title: string
  description: ReactNode
  /** Danger tones the tile for failures; neutral is for pages that are simply absent. */
  tone?: 'neutral' | 'danger'
  actions?: ReactNode
  className?: string
}

/**
 * 83 States, full-screen: the empty pattern (36 px icon tile, radius 10,
 * Title/Section, Caption muted, one action row) centred on the canvas, with the
 * logo so a lost visitor still knows where they are.
 */
export function ErrorScreen({
  icon: Icon,
  title,
  description,
  tone = 'neutral',
  actions,
  className,
}: ErrorScreenProps) {
  return (
    <div className={cn('flex min-h-svh w-full flex-col bg-background p-4', className)}>
      <div className='ps-1.5 pt-1'>
        <Wordmark />
      </div>
      <main className='flex flex-1 flex-col items-center justify-center gap-1 px-4 pb-16 text-center'>
        <span
          aria-hidden='true'
          className={cn(
            'mb-2 grid size-9 place-items-center rounded-lg',
            tone === 'danger'
              ? 'bg-status-danger-bg text-status-danger'
              : 'border border-border bg-surface text-muted-foreground',
          )}
        >
          <Icon className='size-4' />
        </span>
        <h1 className='type-title-section text-foreground'>{title}</h1>
        <p className='max-w-[360px] type-caption text-muted-foreground'>{description}</p>
        {actions ? <div className='mt-3 flex flex-wrap justify-center gap-2'>{actions}</div> : null}
      </main>
    </div>
  )
}
