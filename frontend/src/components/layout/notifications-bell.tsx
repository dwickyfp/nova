import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import {
  AtSign,
  Bell,
  CircleX,
  Gauge,
  HardDrive,
  MessageSquare,
  RefreshCw,
  Settings,
  UserCog,
  Users,
  type LucideIcon,
} from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet'
import { phoneTapIconClass } from './phone-header'
import { isAdministrationRole } from './sidebar-layout'

export type NotificationKind = 'task' | 'share' | 'health' | 'access' | 'astro' | 'mention' | 'autopilot'
export type Notification = {
  id: string
  kind: NotificationKind
  title: string
  source: string
  at: string
  detail?: string | null
  read: boolean
  target_id?: string | null
}
type Feed = { items: Notification[]; unread: number }

export const notificationsApi = {
  feed: (signal?: AbortSignal) => api.get<Feed>('/notifications', signal),
  read: (body: { ids?: string[]; all?: boolean }) => api.post<Feed>('/notifications/read', body),
  retry: (graphId: string) =>
    api.post(`/task-orchestration/graphs/${encodeURIComponent(graphId)}/runs`, {}),
}

const focusRing =
  'focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'

/** SPEC Icon tile, size 24: radius 6 and a 14 px glyph in the tone's colours. */
const KIND: Record<NotificationKind, { icon: LucideIcon; tile: string }> = {
  task: { icon: CircleX, tile: 'bg-tile-rose-bg text-tile-rose' },
  share: { icon: Users, tile: 'bg-tile-lake-bg text-tile-lake' },
  health: { icon: HardDrive, tile: 'bg-tile-amber-bg text-tile-amber' },
  access: { icon: UserCog, tile: 'bg-tile-green-bg text-tile-green' },
  astro: { icon: MessageSquare, tile: 'bg-tile-slate-bg text-tile-slate' },
  mention: { icon: AtSign, tile: 'bg-tile-lake-bg text-tile-lake' },
  autopilot: { icon: Gauge, tile: 'bg-tile-teal-bg text-tile-teal' },
}

const SHOWN = 5
type Filter = 'all' | 'unread' | 'mentions'

function sameDay(a: Date, b: Date) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

function clock(date: Date) {
  return date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
}

/** "Task · 08:12 · runs as FINANCE" today; "Yesterday · 17:31" or the date before that. */
function meta(item: Notification, now: Date) {
  const at = new Date(item.at)
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  const lead = sameDay(at, now)
    ? item.source
    : sameDay(at, yesterday)
      ? 'Yesterday'
      : at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
  return [lead, clock(at), item.detail].filter(Boolean).join(' · ')
}

function useFeed() {
  const epoch = useAuthStore((state) => state.securityEpoch)
  return useQuery({
    queryKey: ['notifications', epoch],
    queryFn: ({ signal }) => notificationsApi.feed(signal),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
    retry: false,
  })
}

/**
 * LakeSpace S1: the notification list, its unread count, the All, Unread and
 * Mentions filter, Today and Earlier groups and "View all notifications".
 * Opening an item marks it read; a failed task offers View run and Retry.
 */
function NotificationList({ onClose }: { onClose: () => void }) {
  const client = useQueryClient()
  const navigate = useNavigate()
  const epoch = useAuthStore((state) => state.securityEpoch)
  // Autopilot opens only for roles that may read it; the item itself says what to change.
  const monitor = isAdministrationRole(useAuthStore((state) => state.auth.user?.activeRole))
  const feed = useFeed()
  const [filter, setFilter] = useState<Filter>('all')
  const [all, setAll] = useState(false)
  const read = useMutation({
    mutationFn: notificationsApi.read,
    onSuccess: (next) => client.setQueryData(['notifications', epoch], next),
    onError: () => toast.error('Could not mark notifications as read. Try again.'),
  })
  const retry = useMutation({
    mutationFn: notificationsApi.retry,
    onSuccess: () => toast.success('Run started'),
    onError: () => toast.error('The run could not be started.'),
  })
  const items = feed.data?.items ?? []
  const unread = feed.data?.unread ?? 0
  const filtered = items.filter((item) => (filter === 'unread' ? !item.read : filter === 'mentions' ? item.kind === 'mention' : true))
  const shown = all ? filtered : filtered.slice(0, SHOWN)
  const now = new Date()
  const today = shown.filter((item) => sameDay(new Date(item.at), now))
  const earlier = shown.filter((item) => !sameDay(new Date(item.at), now))
  const open = (item: Notification) => {
    if (!item.read) read.mutate({ ids: [item.id] })
  }

  const row = (item: Notification) => {
    const kind = KIND[item.kind] ?? KIND.astro
    return (
      <li key={item.id} className='group/notification relative flex gap-2.5 rounded-lg px-2.5 py-2 hover:bg-muted'>
        <span aria-hidden='true' className={cn('flex size-6 shrink-0 items-center justify-center rounded-[6px] [&_svg]:size-3.5', kind.tile)}>
          <kind.icon />
        </span>
        <div className='flex min-w-0 flex-1 flex-col gap-0.5'>
          <button
            type='button'
            onClick={() => open(item)}
            className={cn('text-start type-body text-foreground after:absolute after:inset-0 after:rounded-lg', focusRing)}
          >
            {item.title}
            {item.read ? null : <span className='sr-only'> (unread)</span>}
          </button>
          <p className='type-caption text-muted-foreground'>{meta(item, now)}</p>
          {item.kind === 'task' && item.target_id ? (
            <div className='relative z-10 flex items-center gap-1.5 pt-1'>
              <button
                type='button'
                onClick={() => {
                  open(item)
                  onClose()
                  void navigate({ to: '/tasks/$graphId', params: { graphId: item.target_id! } })
                }}
                className={cn('flex h-[22px] items-center rounded-lg border border-input bg-surface px-2 type-caption-medium text-foreground hover:bg-subtle', focusRing)}
              >
                View run
              </button>
              <button
                type='button'
                disabled={retry.isPending}
                onClick={() => {
                  open(item)
                  retry.mutate(item.target_id!)
                }}
                className={cn('flex h-[22px] items-center gap-[5px] rounded-lg px-2 type-caption-medium text-ink-secondary hover:bg-emphasis disabled:opacity-50 [&_svg]:size-3.5', focusRing)}
              >
                <RefreshCw aria-hidden='true' />
                Retry
              </button>
            </div>
          ) : null}
          {item.kind === 'autopilot' && item.target_id && monitor ? (
            <div className='relative z-10 flex items-center gap-1.5 pt-1'>
              <button
                type='button'
                onClick={() => {
                  open(item)
                  onClose()
                  void navigate({
                    to: '/monitoring/queries',
                    search: { tab: 'autopilot', suggestion: item.target_id! },
                  })
                }}
                className={cn('flex h-[22px] items-center rounded-lg border border-input bg-surface px-2 type-caption-medium text-foreground hover:bg-subtle', focusRing)}
              >
                View suggestion
              </button>
            </div>
          ) : null}
        </div>
        <span aria-hidden='true' className='flex h-4 w-2 shrink-0 items-center'>
          {item.read ? null : <span className='size-1.5 rounded-full bg-lake' />}
        </span>
      </li>
    )
  }
  const group = (label: string, list: Notification[]) =>
    list.length ? (
      <section aria-label={label} className='flex flex-col gap-px'>
        <h3 className='flex h-6 items-center px-2.5 type-caption text-muted-foreground'>{label}</h3>
        <ul className='flex flex-col gap-px'>{list.map(row)}</ul>
      </section>
    ) : null

  return (
    <div data-slot='notifications' className='flex flex-col'>
      <div className='flex h-10 items-center gap-2 ps-3.5 pe-2'>
        <h2 className='type-title-section text-foreground'>Notifications</h2>
        <span className='inline-flex h-4 items-center rounded-[9px] bg-muted px-1.5 type-caption text-muted-foreground tabular-nums'>
          {unread}
        </span>
        <span className='flex-1' />
        <button
          type='button'
          disabled={!unread || read.isPending}
          onClick={() => read.mutate({ all: true })}
          className={cn('rounded-sm type-caption text-lake hover:underline disabled:text-muted-foreground disabled:no-underline', focusRing)}
        >
          Mark all as read
        </button>
        <Link
          to='/settings'
          aria-label='Settings'
          onClick={onClose}
          className={cn('flex size-[22px] items-center justify-center rounded-lg text-ink-secondary hover:bg-emphasis [&_svg]:size-3.5', focusRing)}
        >
          <Settings aria-hidden='true' />
        </Link>
      </div>
      <div className='flex h-[34px] items-center border-b border-border px-3.5'>
        <div role='radiogroup' aria-label='Show' className='inline-flex h-[26px] items-center gap-0.5 rounded-(--radius-nav) bg-muted p-0.5'>
          {(
            [
              ['all', 'All', null],
              ['unread', 'Unread', unread],
              ['mentions', 'Mentions', null],
            ] as const
          ).map(([value, label, count]) => {
            const active = filter === value
            return (
              <button
                key={value}
                type='button'
                role='radio'
                aria-checked={active}
                onClick={() => setFilter(value)}
                className={cn(
                  'inline-flex h-[22px] items-center gap-[5px] rounded-sm px-2',
                  active ? 'bg-surface type-caption-medium text-foreground shadow-[0_1px_2px_rgba(27,42,69,0.08)]' : 'type-caption text-ink-secondary hover:text-foreground',
                  focusRing
                )}
              >
                {label}
                {count != null ? <span className='font-normal text-muted-foreground tabular-nums'>{count}</span> : null}
              </button>
            )
          })}
        </div>
      </div>
      <div className='flex max-h-[min(560px,70dvh)] flex-col gap-px overflow-y-auto p-1'>
        {feed.isError ? (
          <p role='alert' className='px-2.5 py-6 text-center type-caption text-muted-foreground'>
            Notifications could not be loaded.
          </p>
        ) : !feed.data ? (
          <p className='px-2.5 py-6 text-center type-caption text-muted-foreground'>Loading…</p>
        ) : shown.length === 0 ? (
          <p className='px-2.5 py-6 text-center type-caption text-muted-foreground'>
            {filter === 'mentions' ? 'No one has mentioned you yet.' : filter === 'unread' ? 'You have read everything.' : 'Nothing new.'}
          </p>
        ) : (
          <>
            {group('Today', today)}
            {group('Earlier', earlier)}
          </>
        )}
      </div>
      <button
        type='button'
        disabled={all || filtered.length <= SHOWN}
        onClick={() => setAll(true)}
        className={cn('flex h-9 items-center justify-center border-t border-border bg-subtle type-caption text-ink-secondary enabled:hover:text-foreground', focusRing)}
      >
        View all notifications
      </button>
    </div>
  )
}

/**
 * The bell (LakeSpace S1 on a wide screen, P1 on a phone). A 26 px ghost
 * control in the top bar opens the list in a popover; the 44 px phone control
 * opens it in a sheet from the bottom.
 */
export function NotificationsBell({ phone = false, className }: { phone?: boolean; className?: string }) {
  const [open, setOpen] = useState(false)
  const trigger = (
    <button
      type='button'
      aria-label='Notifications'
      aria-expanded={open}
      onClick={phone ? () => setOpen(true) : undefined}
      className={cn(
        phone
          ? phoneTapIconClass
          : 'flex size-[26px] shrink-0 items-center justify-center rounded-(--radius-nav) text-ink-secondary transition-colors hover:bg-emphasis data-[state=open]:bg-surface [&_svg]:size-3.5',
        !phone && focusRing,
        className
      )}
    >
      <Bell aria-hidden='true' />
    </button>
  )
  if (phone)
    return (
      <>
        {trigger}
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetContent side='bottom' className='max-h-[85dvh] gap-0 rounded-t-[20px] p-0 pb-[env(safe-area-inset-bottom)]'>
            <SheetTitle className='sr-only'>Notifications</SheetTitle>
            <SheetDescription className='sr-only'>What happened to your work, newest first</SheetDescription>
            <NotificationList onClose={() => setOpen(false)} />
          </SheetContent>
        </Sheet>
      </>
    )
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        align='end'
        alignOffset={-2}
        sideOffset={6}
        className='w-[388px] overflow-hidden rounded-xl border-border p-0 shadow-[0_8px_24px_rgba(24,24,27,0.10)]'
      >
        <NotificationList onClose={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  )
}
