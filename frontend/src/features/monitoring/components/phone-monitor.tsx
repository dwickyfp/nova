import type { ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { CircleAlert, CircleCheck, CircleX, TriangleAlert } from 'lucide-react'
import { PhoneLargeTitle } from '@/components/layout/phone-header'
import { api } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'

/*
 * Compact Monitor (RULES §5b, frames P10 and P10b, mob_space `mMonitor`). The
 * Monitor tab's root draws a large title and a scrolling tab strip, and each
 * section replaces its tables with KPI cards and touch rows. Everything here
 * renders below 640 px only; the desktop page hides its own header and body.
 */

const TABS = [
  ['Health', '/monitoring/health'],
  ['Queries', '/monitoring/queries'],
  ['AI usage', '/monitoring/ai'],
  ['Data loads', '/monitoring/loads'],
  ['Cluster', '/monitoring/cluster'],
] as const

export type PhoneMonitorSection = (typeof TABS)[number][0]

function useRunningQueries() {
  const identity = useAuthStore((state) => state.auth.user)
  return useQuery({
    queryKey: ['phone-monitor-running', identity?.username, identity?.activeRole, identity?.securityContextVersion],
    queryFn: () => api.get<unknown[]>('/monitoring/queries/active'),
    select: (data) => (Array.isArray(data) ? data.length : null),
    retry: false,
    staleTime: 30_000,
  })
}

export function PhoneMonitorHeader({
  subtitle,
  actions,
  active,
}: {
  subtitle: string
  /** One 44 px target, `phoneTapIconClass`, such as Refresh or Export. */
  actions?: ReactNode
  active: PhoneMonitorSection
}) {
  const running = useRunningQueries()
  return (
    <div className='flex flex-col gap-3 sm:hidden'>
      <PhoneLargeTitle
        title='Monitor'
        subtitle={subtitle}
        bell={false}
        actions={actions}
      />
      {/* mob_space `scrollTabs`: 44 high under a subtle hairline; the cut-off
          last tab shows there is more. */}
      <nav
        aria-label='Monitor sections'
        className='no-scrollbar -mx-4 flex h-11 shrink-0 overflow-x-auto px-4 shadow-[inset_0_-1px_0_var(--border-subtle)]'
      >
        {TABS.map(([label, to]) => {
          const on = label === active
          return (
            <Link
              key={label}
              to={to}
              aria-current={on ? 'page' : undefined}
              className={cn(
                'flex h-11 shrink-0 items-center gap-1.5 border-b-2 px-3 text-[14px] leading-5 whitespace-nowrap focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset',
                on ? 'border-lake font-medium text-foreground' : 'border-transparent text-ink-secondary'
              )}
            >
              {label}
              {label === 'Queries' && typeof running.data === 'number' ? (
                <span className='text-[12px] leading-4 font-normal text-muted-foreground tabular-nums'>
                  {running.data}
                </span>
              ) : null}
            </Link>
          )
        })}
      </nav>
    </div>
  )
}

const CALLOUT = {
  warning: ['bg-status-warning-bg', 'text-status-warning', TriangleAlert],
  danger: ['bg-status-danger-bg', 'text-status-danger', CircleX],
  success: ['bg-status-success-bg', 'text-status-success', CircleCheck],
  info: ['bg-status-info-bg', 'text-status-info', CircleAlert],
} as const

/** mob_space `callout`: padding 12, radius 10, an 18 px icon and 14/20 text. */
export function PhoneCallout({ tone, children }: { tone: keyof typeof CALLOUT; children: ReactNode }) {
  const [background, color, Icon] = CALLOUT[tone]
  return (
    <div role='status' className={cn('flex items-start gap-2.5 rounded-[10px] p-3', background)}>
      <Icon aria-hidden='true' className={cn('size-[18px] shrink-0', color)} />
      <p className='min-w-0 flex-1 text-[14px] leading-5 text-foreground'>{children}</p>
    </div>
  )
}

export type PhoneKpiItem = {
  label: string
  value: ReactNode
  delta?: ReactNode
  deltaTone?: 'success' | 'warning' | 'danger'
  note?: ReactNode
}

const DELTA_TONE = {
  success: 'text-status-success',
  warning: 'text-status-warning',
  danger: 'text-status-danger',
} as const

/** mob_space `grid2` of `kpi`: two columns, gap 8; padding 12, radius 12, gap 4. */
export function PhoneKpiGrid({ items, label }: { items: PhoneKpiItem[]; label: string }) {
  return (
    <section aria-label={label} className='grid grid-cols-2 gap-2'>
      {items.map((item) => (
        <div key={item.label} className='flex min-w-0 flex-col gap-1 rounded-xl border border-border p-3'>
          <span className='truncate text-[12px] leading-4 text-muted-foreground'>{item.label}</span>
          <span className='truncate text-[22px] leading-7 font-medium text-foreground tabular-nums'>{item.value}</span>
          <span className='flex min-h-4 min-w-0 items-center gap-1.5 text-[12px] leading-4'>
            {item.delta ? (
              <span className={cn('font-medium', DELTA_TONE[item.deltaTone ?? 'success'])}>{item.delta}</span>
            ) : null}
            {item.note ? <span className='min-w-0 flex-1 truncate text-muted-foreground'>{item.note}</span> : null}
          </span>
        </div>
      ))}
    </section>
  )
}

/** mob_space `sectionLabel`: Caption Medium muted, with a muted count, 8 above. */
export function PhoneSectionLabel({ label, count }: { label: string; count?: number }) {
  return (
    <h2 className='flex items-center gap-1.5 pt-2 text-[12px] leading-4 font-medium text-muted-foreground'>
      {label}
      {count !== undefined ? <span className='font-normal tabular-nums'>{count}</span> : null}
    </h2>
  )
}

/** mob_space `mrow`: 56 high, padding 0 4, gap 12, a subtle hairline under all but the last. */
export function PhoneRow({
  title,
  sub,
  value,
  end,
  onOpen,
}: {
  title: string
  sub?: string
  value?: ReactNode
  end?: ReactNode
  onOpen?: () => void
}) {
  const body = (
    <>
      <span className='flex min-w-0 flex-1 flex-col gap-px'>
        <span className='truncate text-[14px] leading-5 font-medium text-foreground'>{title}</span>
        {sub ? <span className='truncate text-[12px] leading-4 text-muted-foreground'>{sub}</span> : null}
      </span>
      {value !== undefined ? (
        <span className='shrink-0 text-[14px] leading-5 font-medium text-foreground tabular-nums'>{value}</span>
      ) : null}
      {end}
    </>
  )
  const className =
    'flex h-14 w-full items-center gap-3 px-1 text-left shadow-[inset_0_-1px_0_var(--border-subtle)] last:shadow-none'
  return onOpen ? (
    <li className='contents'>
      <button type='button' onClick={onOpen} className={cn(className, 'focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none')}>
        {body}
      </button>
    </li>
  ) : (
    <li className={className}>{body}</li>
  )
}

/** mob_space `card`: radius 12, padding 0 14 14, a 44 px header with a title and muted subtitle. */
export function PhoneCard({
  title,
  sub,
  right,
  children,
}: {
  title: string
  sub?: string
  right?: ReactNode
  children: ReactNode
}) {
  return (
    <section aria-label={title} className='flex flex-col gap-2 rounded-xl border border-border bg-surface px-3.5 pb-3.5'>
      <div className='flex min-h-11 items-center gap-2'>
        <div className='flex min-w-0 flex-1 flex-col'>
          <h2 className='text-[14px] leading-5 font-medium text-foreground'>{title}</h2>
          {sub ? <p className='truncate text-[12px] leading-4 text-muted-foreground'>{sub}</p> : null}
        </div>
        {right}
      </div>
      {children}
    </section>
  )
}

/** "checked 2 min ago" from an ISO time, against the current clock. */
export function checkedAgo(iso: string | null | undefined, now = Date.now()): string | null {
  if (!iso) return null
  const at = new Date(iso).getTime()
  if (Number.isNaN(at)) return null
  const minutes = Math.max(0, Math.round((now - at) / 60_000))
  if (minutes < 1) return 'checked just now'
  if (minutes < 60) return `checked ${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `checked ${hours} h ago` : `checked ${Math.round(hours / 24)} d ago`
}
