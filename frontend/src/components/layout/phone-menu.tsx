import { useEffect, useState } from 'react'
import { Link } from '@tanstack/react-router'
import {
  Activity,
  BookOpen,
  Boxes,
  BrainCircuit,
  ChevronDown,
  ChevronRight,
  Clock,
  Database,
  FileCode,
  Layers,
  LogOut,
  Plug,
  Settings,
  Shield,
} from 'lucide-react'
import { useSwitchRole } from '@/hooks/use-switch-role'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import { useSidebar } from '@/components/ui/sidebar'
import { SignOutDialog } from '@/components/sign-out-dialog'
import { UserAvatar, useAccountName } from './nav-user'
import { PhoneRoleSheet, useMyRoles } from './phone-role-sheet'
import { useNavSections } from './sidebar-layout'
import { type NavSection } from './types'

const focusRing = 'focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none'
/** Frame P12 draws these icons on the phone; the desktop sidebar keeps its own. */
const PAGE_ICONS: Record<string, React.ElementType> = {
  '/workspaces': FileCode,
  '/database-explorer': Database,
  '/tasks': Clock,
  '/connections': Plug,
}
const SECTION_ICONS: Record<string, React.ElementType> = {
  ai: BrainCircuit,
  semantics: Layers,
  ml: Boxes,
  governance: Shield,
  monitor: Activity,
  admin: Settings,
}
const rowClass = cn(
  'flex w-full items-center gap-3 border-b border-divider px-1 text-start text-[14px] leading-5 font-medium text-foreground group-last/row:border-b-0 [&>svg:first-child]:size-5 [&>svg:first-child]:shrink-0 [&>svg:first-child]:text-ink-secondary',
  focusRing
)

/** "Agents, Skills, Tools, AI Search" or "Queries, Data Loads, AI Monitoring and 2 more". */
export function sectionSummary(section: NavSection): string {
  const names = section.items.map((item) => item.title)
  if (names.length <= 4) return names.join(', ')
  return `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`
}

export function signedInAgo(at: string | null, now = Date.now()): string | null {
  if (!at) return null
  const seconds = Math.max(0, (now - new Date(at).getTime()) / 1000)
  if (!Number.isFinite(seconds)) return null
  if (seconds < 60) return 'signed in just now'
  if (seconds < 3600) return `signed in ${Math.floor(seconds / 60)} min ago`
  if (seconds < 86_400) return `signed in ${Math.floor(seconds / 3600)} h ago`
  return `signed in ${Math.floor(seconds / 86_400)} d ago`
}

function SectionRows({ section, onNavigate }: { section: NavSection; onNavigate: () => void }) {
  const [open, setOpen] = useState(false)
  const Icon = SECTION_ICONS[section.key] ?? section.icon
  const id = `phone-menu-${section.key}`
  return (
    <li className='group/row'>
      <button
        type='button'
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
        className={cn(rowClass, 'h-[52px]')}
      >
        <Icon aria-hidden='true' />
        <span className='flex min-w-0 flex-1 flex-col gap-px'>
          <span className='truncate'>{section.title}</span>
          <span className='truncate text-[12px] leading-4 font-normal text-muted-foreground'>{sectionSummary(section)}</span>
        </span>
        <ChevronDown aria-hidden='true' className={cn('size-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-180')} />
      </button>
      {open ? (
        <ul id={id} className='flex flex-col pb-1 ps-8'>
          {section.items.map((item) => (
            <li key={String(item.url)} className='group/row'>
              <Link to={item.url} onClick={onNavigate} className={cn(rowClass, 'h-11 font-normal')}>
                <span className='min-w-0 flex-1 truncate'>{item.title}</span>
                <ChevronRight aria-hidden='true' className='size-4 shrink-0 text-muted-foreground rtl:rotate-180' />
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  )
}

/**
 * The Compact Menu tab (RULES §5b, frame P12): a full page above the tab bar
 * with the account and active role, the first section's pages as rows and
 * every other section the role can use, collapsed with a summary of its pages.
 * The role pill opens the Switch role sheet (P12b).
 */
export function PhoneMenu() {
  const { openMobile, setOpenMobile } = useSidebar()
  const user = useAuthStore((state) => state.auth.user)
  const name = useAccountName(user?.username) ?? user?.username ?? 'Loading account'
  const { signedInAt } = useMyRoles(openMobile)
  const sections = useNavSections()
  const switchRole = useSwitchRole()
  const [roles, setRoles] = useState(false)
  const [signOut, setSignOut] = useState(false)
  const close = () => setOpenMobile(false)

  useEffect(() => {
    if (!openMobile) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !roles && !signOut) setOpenMobile(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [openMobile, roles, signOut, setOpenMobile])

  if (!openMobile) return <SignOutDialog open={signOut} onOpenChange={setSignOut} />
  const [first, ...more] = sections
  const since = signedInAgo(signedInAt)

  return (
    <>
      <nav
        aria-label='Menu'
        data-slot='phone-menu'
        className='fixed inset-x-0 top-0 bottom-[calc(55px+env(safe-area-inset-bottom))] z-30 flex flex-col gap-3 overflow-y-auto bg-surface px-4 pt-[calc(12px+env(safe-area-inset-top))] pb-4'
      >
        <h1 className='py-1 text-[20px] leading-[26px] font-medium tracking-[-0.3px] text-foreground'>Menu</h1>
        <div className='flex items-center gap-3 rounded-xl border border-border p-3'>
          <UserAvatar name={name} className='size-8' />
          <span className='flex min-w-0 flex-1 flex-col'>
            <span className='truncate text-[14px] leading-5 font-medium text-foreground'>{name}</span>
            <span className='truncate text-[12px] leading-4 text-muted-foreground'>
              {[user?.username, since].filter(Boolean).join(' · ')}
            </span>
          </span>
          <button
            type='button'
            aria-haspopup='dialog'
            aria-label={`Active role ${user?.activeRole ?? 'none'}. Switch role`}
            onClick={() => setRoles(true)}
            className={cn('flex h-11 shrink-0 items-center gap-1.5 rounded-[10px] bg-muted px-2.5', focusRing)}
          >
            <span aria-hidden='true' className='size-1.5 rounded-full bg-status-success' />
            <span className='max-w-32 truncate text-[12px] leading-4 font-medium text-foreground'>{user?.activeRole ?? 'No role'}</span>
            <ChevronDown aria-hidden='true' className='size-3.5 text-muted-foreground' />
          </button>
        </div>
        {first ? (
          <section aria-labelledby='phone-menu-first' className='flex flex-col gap-3'>
            <h2 id='phone-menu-first' className='pt-2 text-[12px] leading-4 font-medium text-muted-foreground'>
              {first.title}
            </h2>
            <ul className='flex flex-col'>
              {first.items.map((item) => {
                const Icon = PAGE_ICONS[String(item.url)] ?? item.icon
                return (
                  <li key={String(item.url)} className='group/row'>
                    <Link to={item.url} onClick={close} className={cn(rowClass, 'h-12')}>
                      {Icon ? <Icon aria-hidden='true' /> : null}
                      <span className='min-w-0 flex-1 truncate'>{item.title}</span>
                      <ChevronRight aria-hidden='true' className='size-4 shrink-0 text-muted-foreground rtl:rotate-180' />
                    </Link>
                  </li>
                )
              })}
            </ul>
          </section>
        ) : null}
        {more.length ? (
          <section aria-labelledby='phone-menu-more' className='flex flex-col gap-3'>
            <h2 id='phone-menu-more' className='pt-2 text-[12px] leading-4 font-medium text-muted-foreground'>
              More sections
            </h2>
            <ul className='flex flex-col'>
              {more.map((section) => (
                <SectionRows key={section.key} section={section} onNavigate={close} />
              ))}
            </ul>
          </section>
        ) : null}
        <ul className='flex flex-col'>
          <li className='group/row'>
            <a href='/docs' target='_blank' rel='noopener' className={cn(rowClass, 'h-12')}>
              <BookOpen aria-hidden='true' />
              <span className='min-w-0 flex-1'>
                Docs<span className='sr-only'> (opens in a new tab)</span>
              </span>
              <ChevronRight aria-hidden='true' className='size-4 shrink-0 text-muted-foreground rtl:rotate-180' />
            </a>
          </li>
          <li className='group/row'>
            <button type='button' onClick={() => setSignOut(true)} className={cn(rowClass, 'h-12 text-danger [&>svg:first-child]:text-danger')}>
              <LogOut aria-hidden='true' />
              Sign out
            </button>
          </li>
        </ul>
      </nav>
      <PhoneRoleSheet
        open={roles}
        onOpenChange={setRoles}
        onSwitch={async (role) => {
          await switchRole(role)
          setRoles(false)
        }}
      />
      <SignOutDialog open={signOut} onOpenChange={setSignOut} />
    </>
  )
}
