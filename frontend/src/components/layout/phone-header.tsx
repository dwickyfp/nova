import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ChevronLeft } from 'lucide-react'
import { cn } from '@/lib/utils'
import { NotificationsBell } from './notifications-bell'

// Compact (RULES §5b, frames P1 to P12) has no shell top bar: the root of a
// tab draws a large title in its content, and a pushed page draws an app bar.
// A page that draws either one hides the shell's top bar while it is mounted.
let owners = 0
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** True while a mounted page draws its own phone header. */
export function usePhoneHeaderOwned(): boolean {
  return useSyncExternalStore(subscribe, () => owners > 0, () => false)
}

/** The calling page draws its own phone header; the shell top bar hides below 640 px. */
export function useOwnPhoneHeader(active = true): void {
  useEffect(() => {
    if (!active) return
    owners += 1
    emit()
    return () => {
      owners -= 1
      emit()
    }
  }, [active])
}

const focusRing =
  'focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none'

/** mkit `tapIcon`: a 44 × 44 touch target, radius 10, around a 20 px icon. */
export const phoneTapIconClass = cn(
  'flex size-11 shrink-0 items-center justify-center rounded-[10px] text-ink-secondary hover:bg-subtle [&_svg]:size-5',
  focusRing,
)

type PhoneAppBarProps = {
  title: string
  subtitle?: string
  /** Shows the back target; the label names where it goes. */
  onBack?: () => void
  backLabel?: string
  /** Trailing 44 px targets, such as the ⋯ menu. */
  actions?: React.ReactNode
  className?: string
}

/**
 * mkit `appBar` (P2 to P4): 52 high with a subtle bottom hairline, padding 0 8
 * 0 4 (16 on the left without a back target), gap 4. Title 16/22 Medium over a
 * 12/16 muted subtitle; the back chevron is 22 px in the primary colour.
 */
export function PhoneAppBar({ title, subtitle, onBack, backLabel = 'Back', actions, className }: PhoneAppBarProps) {
  return (
    <div
      data-slot='phone-app-bar'
      className={cn(
        'flex h-[52px] shrink-0 items-center gap-1 border-b border-divider pe-2 sm:hidden',
        onBack ? 'ps-1' : 'ps-4',
        className,
      )}
    >
      {onBack ? (
        <button type='button' aria-label={backLabel} onClick={onBack} className={cn(phoneTapIconClass, 'text-foreground [&_svg]:size-[22px]')}>
          <ChevronLeft aria-hidden='true' />
        </button>
      ) : null}
      <div className='flex min-w-0 flex-1 flex-col justify-center'>
        <h1 className='truncate text-[16px] leading-[22px] font-medium text-foreground'>{title}</h1>
        {subtitle ? <p className='truncate text-[12px] leading-4 text-muted-foreground'>{subtitle}</p> : null}
      </div>
      {actions}
    </div>
  )
}

type PhoneLargeTitleProps = {
  title: string
  subtitle?: string
  actions?: React.ReactNode
  /** Off where the frame draws only the page's own action (P10, P10b). */
  bell?: boolean
  className?: string
}

/**
 * mob_space `largeHeader` (P1): the root of a tab. Padding 4 0, gap 4; the
 * title is 20/26 Medium at -0.3 tracking over a 12/16 muted line, gap 2.
 */
export function PhoneLargeTitle({ title, subtitle, actions, bell = true, className }: PhoneLargeTitleProps) {
  const ref = useRef<HTMLDivElement>(null)
  const [collapsed, setCollapsed] = useState(false)
  useEffect(() => {
    const node = ref.current
    if (!node || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(([entry]) => setCollapsed(!entry.isIntersecting))
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  return (
    <>
      {/* mob_space `compactBar` (P1b): once the large title scrolls away, a
          44 px bar keeps the page name at the top of the phone screen. */}
      <div
        aria-hidden={!collapsed}
        className={cn(
          'fixed inset-x-0 top-0 z-30 flex h-11 items-center justify-center border-b border-divider bg-surface transition-opacity sm:hidden',
          collapsed ? 'opacity-100' : 'pointer-events-none opacity-0',
        )}
      >
        <span className='truncate text-[14px] leading-5 font-medium text-foreground'>{title}</span>
      </div>
      <div ref={ref} data-slot='phone-large-title' className={cn('flex items-center gap-1 py-1 sm:hidden', className)}>
        <div className='flex min-w-0 flex-1 flex-col gap-0.5'>
          <h1 className='truncate text-xl leading-[26px] font-medium tracking-[-0.3px] text-foreground'>{title}</h1>
          {subtitle ? <p className='truncate text-[12px] leading-4 text-muted-foreground'>{subtitle}</p> : null}
        </div>
        {actions}
        {bell ? <NotificationsBell phone /> : null}
      </div>
    </>
  )
}
