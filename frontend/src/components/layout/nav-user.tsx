import { useContext } from 'react'
import { QueryClient, QueryClientContext, useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import {
  BookOpen,
  Check,
  ChevronDown,
  KeyRound,
  LogOut,
  Monitor,
  Moon,
  Settings,
  Sun,
} from 'lucide-react'
import useDialogState from '@/hooks/use-dialog-state'
import { api } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import { type AuthUser } from '@/stores/auth-store'
import { useTheme } from '@/context/theme-provider'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useSidebar } from '@/components/ui/sidebar'
import { SignOutDialog } from '@/components/sign-out-dialog'
import { RoleMenuItems } from './role-menu'
import { ROLE_SHORTCUT_LABEL } from './role-shortcut'

type NavUserProps = {
  user: AuthUser | null
}

type Profile = { username: string; first_name: string; last_name: string }
const detached = new QueryClient()

/**
 * The name the account card shows (frame S4: "Dwicky F."): the first name and
 * the last name's initial from the person's profile, else the login name.
 */
export function useAccountName(username: string | undefined): string | null {
  const client = useContext(QueryClientContext)
  const profile = useQuery(
    {
      // The Profile page reads and updates the same entry.
      queryKey: ['account-profile', username],
      queryFn: () => api.get<Profile>('/auth/profile'),
      enabled: !!client && !!username,
      staleTime: 300_000,
      retry: false,
    },
    client ?? detached
  )
  const first = profile.data?.first_name?.trim() ?? ''
  const last = profile.data?.last_name?.trim() ?? ''
  if (!first) return null
  return last ? `${first} ${last[0].toUpperCase()}.` : first
}

/** SPEC "Avatar", Tone=Lake: initials in Caption/Medium on the lake tile. */
export function UserAvatar({
  name,
  className,
}: {
  name: string
  className?: string
}) {
  return (
    <span
      aria-hidden='true'
      className={cn(
        'inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-tile-lake-bg type-caption-medium text-lake-strong',
        className
      )}
    >
      {getInitials(name)}
    </span>
  )
}

/**
 * The account card at the bottom of the sidebar and its menu (frame 82):
 * the active role with Switch role, Appearance, Docs, Settings and Sign out.
 */
export function NavUser({ user, large = false }: NavUserProps & {
  /** The tablet's labelled rail (T3) shows a 32 px avatar. */
  large?: boolean
}) {
  const { isMobile, state, setOpenMobile } = useSidebar()
  const [open, setOpen] = useDialogState()
  const { theme, setTheme } = useTheme()
  const username = user?.username ?? 'Loading account'
  const name = useAccountName(user?.username) ?? username
  const activeRole = user?.activeRole ?? 'No role'
  const rail = state === 'collapsed' && !isMobile

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          {rail ? (
            <button
              type='button'
              aria-label={`Account: ${name}, role ${activeRole}`}
              className={cn(
                'flex items-center justify-center rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:outline-none',
                // A 44 px touch target round the 32 px avatar on the tablet rail (RULES §5b).
                large ? 'size-11' : 'size-6'
              )}
            >
              <UserAvatar name={name} className={large ? 'size-8' : undefined} />
            </button>
          ) : (
            <button
              type='button'
              className='flex h-[38px] w-full min-w-0 items-center gap-2 rounded-[9px] border border-shell px-2 text-start transition-colors hover:bg-emphasis focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:outline-none data-[state=open]:bg-surface'
            >
              <UserAvatar name={name} />
              <span className='flex min-w-0 flex-1 flex-col'>
                <span className='truncate type-body-medium text-foreground'>{name}</span>
                <span className='truncate type-caption text-muted-foreground'>{activeRole}</span>
              </span>
              <ChevronDown aria-hidden='true' className='size-3 shrink-0 text-muted-foreground' />
            </button>
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent
          className='w-[240px]'
          side={isMobile ? 'top' : rail ? 'right' : 'top'}
          align='start'
          sideOffset={6}
        >
          <DropdownMenuLabel className='flex h-auto items-center gap-2.5 p-2'>
            <UserAvatar name={name} className='size-8' />
            <span className='flex min-w-0 flex-col'>
              <span className='truncate type-body-medium text-foreground'>{name}</span>
              <span className='truncate type-caption text-muted-foreground'>Role {activeRole}</span>
            </span>
          </DropdownMenuLabel>
          <DropdownMenuSeparator className='my-0' />
          <DropdownMenuSub>
            <DropdownMenuSubTrigger className='[&>svg:last-child]:hidden'>
              <KeyRound />
              Switch role
              <DropdownMenuShortcut>{ROLE_SHORTCUT_LABEL}</DropdownMenuShortcut>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent sideOffset={11} alignOffset={-9} className='w-[220px]'>
              <RoleMenuItems />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuSub>
            {/* Frame 82 draws a sun and no submenu chevrons. */}
            <DropdownMenuSubTrigger className='[&>svg:last-child]:hidden'>
              <Sun />
              Appearance
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className='w-36'>
              {(['light', 'dark', 'system'] as const).map((t) => (
                <DropdownMenuItem key={t} onSelect={() => setTheme(t)}>
                  {t === 'light' && <Sun />}
                  {t === 'dark' && <Moon />}
                  {t === 'system' && <Monitor />}
                  <span className='flex-1 capitalize'>{t}</span>
                  {theme === t && <Check className='text-lake' />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuItem asChild>
            <a href='/docs' target='_blank' rel='noopener'>
              <BookOpen />
              Docs
              <span className='sr-only'>(opens in a new tab)</span>
            </a>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <Link to='/settings/profile' onClick={() => setOpenMobile(false)}>
              <Settings />
              Settings
            </Link>
          </DropdownMenuItem>
          <DropdownMenuSeparator className='my-0' />
          <DropdownMenuItem variant='destructive' onClick={() => setOpen(true)}>
            <LogOut />
            Sign out
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <SignOutDialog open={!!open} onOpenChange={setOpen} />
    </>
  )
}

export function getInitials(username: string): string {
  const parts = username.split(/[_\s.-]+/).filter(Boolean)
  if (parts.length > 1) {
    return parts
      .slice(0, 2)
      .map((part) => part[0])
      .join('')
      .toUpperCase()
  }
  return username.slice(0, 2).toUpperCase()
}
