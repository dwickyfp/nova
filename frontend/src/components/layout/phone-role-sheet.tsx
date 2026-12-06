import { useContext, useState } from 'react'
import { QueryClient, QueryClientContext, useQuery } from '@tanstack/react-query'
import { Check, Search, Shield, X } from 'lucide-react'
import { api } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet'

type RoleSummary = { name: string; description: string }
type Me = { default_role?: string | null; signed_in_at?: string | null }

const focusRing = 'focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none'
const detached = new QueryClient()
/** Rows shown before searching (frames P12b and M25). */
const FIRST_ROLES = 6

/** The caller's roles with their descriptions, and the session's default role and sign-in time. */
export function useMyRoles(enabled = true) {
  const client = useContext(QueryClientContext) ?? detached
  const epoch = useAuthStore((state) => state.securityEpoch)
  const roles = useQuery(
    {
      queryKey: ['my-roles', epoch],
      queryFn: ({ signal }) => api.get<{ roles: RoleSummary[] }>('/auth/roles', signal),
      enabled,
      staleTime: 300_000,
      retry: false,
    },
    client
  )
  const me = useQuery(
    {
      queryKey: ['session-info', epoch],
      queryFn: ({ signal }) => api.get<Me>('/auth/me', signal),
      enabled,
      staleTime: 60_000,
      retry: false,
    },
    client
  )
  return {
    descriptions: new Map((roles.data?.roles ?? []).map((role) => [role.name, role.description])),
    defaultRole: me.data?.default_role ?? null,
    signedInAt: me.data?.signed_in_at ?? null,
  }
}

/**
 * The Compact role switch (RULES §5b "Menus and popovers: bottom sheet"):
 * frame P12b in LakeSpace and M25 in LakeStudio. Six roles show first; search
 * finds the rest. A pick switches the session's role.
 */
export function PhoneRoleSheet({
  open,
  onOpenChange,
  onSwitch,
  app = 'space',
  identity,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSwitch: (role: string) => void | Promise<void>
  app?: 'space' | 'studio'
  /** LakeStudio reads its identity from its own settings, not the global store. */
  identity?: { roles: string[]; activeRole: string | null }
}) {
  const stored = useAuthStore((state) => state.auth.user)
  const user = identity ?? stored
  const { descriptions, defaultRole } = useMyRoles(open)
  const [query, setQuery] = useState('')
  const studio = app === 'studio'
  const all = user?.roles ?? []
  const matches = all.filter((role) => role.toLowerCase().includes(query.trim().toLowerCase()))
  const shown = query.trim() ? matches : matches.slice(0, FIRST_ROLES)
  const hidden = all.length - shown.length
  const describe = (role: string) => {
    const text = descriptions.get(role) ?? ''
    return role === defaultRole ? (text ? `Default · ${text}` : 'Default') : text
  }

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) setQuery('')
        onOpenChange(next)
      }}
    >
      <SheetContent
        side='bottom'
        className={cn(
          'flex flex-col gap-0 rounded-t-[20px] border-0 p-0 shadow-[0_-4px_24px_rgb(24_24_27/0.16)] [&>button]:hidden',
          // The frame's sheet includes the 34 px home indicator (the safe area).
          studio ? 'h-[min(calc(606px+env(safe-area-inset-bottom)),92dvh)]' : 'h-[min(calc(586px+env(safe-area-inset-bottom)),92dvh)]'
        )}
      >
        <div aria-hidden='true' className='flex h-5 shrink-0 items-center justify-center'>
          <span className='h-[5px] w-9 rounded-[3px] bg-input' />
        </div>
        <div className='flex h-11 shrink-0 items-center ps-5 pe-2'>
          <SheetTitle className='flex-1 text-[16px] leading-[22px] font-medium'>Switch role</SheetTitle>
          <SheetDescription className='sr-only'>Pick the role whose data you work with.</SheetDescription>
          <button
            type='button'
            aria-label='Close'
            onClick={() => onOpenChange(false)}
            className={cn('flex size-11 items-center justify-center rounded-[10px] text-ink-secondary [&_svg]:size-5', focusRing)}
          >
            <X />
          </button>
        </div>
        <div
          className={cn(
            'flex min-h-0 flex-1 flex-col overflow-y-auto pt-1 pb-[max(12px,env(safe-area-inset-bottom))]',
            studio ? 'gap-0.5 px-3' : 'gap-1.5 px-4'
          )}
        >
          <label
            className={cn(
              'flex h-11 shrink-0 items-center gap-2 px-3 focus-within:ring-[3px] focus-within:ring-lake/18',
              studio ? 'rounded-xl bg-muted' : 'rounded-[10px] border border-input bg-surface'
            )}
          >
            <Search aria-hidden='true' className='size-[18px] shrink-0 text-muted-foreground' />
            <input
              type='search'
              aria-label='Search roles'
              placeholder='Search roles...'
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className={cn(
                'min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground',
                studio ? 'text-[16px] leading-[22px]' : 'text-[14px] leading-5'
              )}
            />
          </label>
          <ul aria-label='Your roles' className={cn('flex flex-col', studio && 'gap-0.5')}>
            {shown.length === 0 ? (
              <li className='flex h-[52px] items-center px-1 text-[14px] leading-5 text-muted-foreground'>No roles found</li>
            ) : (
              shown.map((role, index) => {
                const active = role === user?.activeRole
                const sub = describe(role)
                return (
                  <li key={role}>
                    <button
                      type='button'
                      aria-current={active ? 'true' : undefined}
                      onClick={() => void onSwitch(role)}
                      className={cn(
                        'flex w-full items-center gap-3 px-1 text-start',
                        studio ? 'h-14' : 'h-[52px]',
                        index < shown.length - 1 && 'border-b border-divider',
                        focusRing
                      )}
                    >
                      {studio ? (
                        <span
                          aria-hidden='true'
                          className={cn(
                            'flex size-8 shrink-0 items-center justify-center rounded-lg [&_svg]:size-4',
                            active ? 'bg-tile-lake-bg text-lake' : 'bg-tile-slate-bg text-tile-slate'
                          )}
                        >
                          <Shield />
                        </span>
                      ) : null}
                      <span className='flex min-w-0 flex-1 flex-col gap-px'>
                        <span className='truncate text-[14px] leading-5 font-medium text-foreground'>{role}</span>
                        {sub ? <span className='truncate text-[12px] leading-4 text-muted-foreground'>{sub}</span> : null}
                      </span>
                      {active ? (
                        <Check aria-label='Active role' className={cn('shrink-0 text-lake', studio ? 'size-5' : 'size-[18px]')} />
                      ) : null}
                    </button>
                  </li>
                )
              })
            )}
          </ul>
          {hidden > 0 ? (
            <p className='text-[12px] leading-4 text-muted-foreground'>
              {studio ? `${hidden} more roles. Search to find one.` : `${hidden} more roles · search to find them`}
            </p>
          ) : null}
          <p className={cn('text-[12px] leading-4', studio ? 'text-muted-foreground' : 'text-ink-secondary')}>
            {studio
              ? 'New answers use the role you pick. Open chats keep the role they started with.'
              : 'Switching changes which rows and columns you can see. Running queries keep the role they started with.'}
          </p>
        </div>
      </SheetContent>
    </Sheet>
  )
}
