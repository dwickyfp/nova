import { Fragment, useEffect, useState } from 'react'
import { useLocation } from '@tanstack/react-router'
import { ChevronDown, ChevronRight, LayoutGrid, Sparkle, Sparkles } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import { useAssistant } from '@/features/assistant/assistant-provider'
import { Search } from '@/components/search'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { activeNavLink } from './data/sidebar-data'
import { usePageBreadcrumbTrail } from './page-breadcrumb'
import { RoleMenuItems } from './role-menu'
import { isRoleShortcut } from './role-shortcut'
import { setTopBarActionsTarget } from './top-bar-actions'
import { usePhoneHeaderOwned } from './phone-header'
import { NotificationsBell } from './notifications-bell'

const focusRing =
  'focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:outline-none'

function Breadcrumb() {
  const href = useLocation({ select: (location) => location.href })
  const active = activeNavLink(href)
  const trail = usePageBreadcrumbTrail()
  const crumbs =
    trail && trail.length > 0
      ? trail
      : active
        ? [active.section?.title ?? 'LakeSpace', active.link.title]
        : ['LakeSpace']
  return (
    <nav aria-label='Breadcrumb' className='flex min-w-0 items-center gap-1.5 sm:max-lg:flex-col sm:max-lg:items-start sm:max-lg:gap-0'>
      <LayoutGrid aria-hidden='true' className='size-[13px] shrink-0 text-muted-foreground max-lg:hidden' />
      {/* Medium (frame T3): the trail as one caption line over the page title. */}
      {crumbs.length > 1 ? (
        <span aria-hidden='true' className='hidden max-w-full truncate type-caption text-muted-foreground sm:max-lg:block'>
          {crumbs.slice(0, -1).join(' › ')}
        </span>
      ) : null}
      <ol className='flex min-w-0 max-w-full items-center gap-1.5'>
        {crumbs.map((crumb, index) => {
          const last = index === crumbs.length - 1
          return (
            <Fragment key={`${crumb}-${index}`}>
              {index > 0 ? (
                <ChevronRight aria-hidden='true' className='size-[11px] shrink-0 text-muted-foreground rtl:rotate-180 max-lg:hidden' />
              ) : null}
              <li
                aria-current={last ? 'page' : undefined}
                className={cn(
                  'truncate',
                  last
                    ? 'type-body-medium text-foreground max-sm:text-base max-sm:leading-[22px] sm:max-lg:type-title-section'
                    : 'type-body text-muted-foreground max-lg:sr-only'
                )}
              >
                {crumb}
              </li>
            </Fragment>
          )
        })}
      </ol>
    </nav>
  )
}

/** SPEC "Role switcher": white pill, green dot, role name, chevron. */
function RoleSwitcher() {
  const role = useAuthStore((state) => state.auth.user?.activeRole) ?? 'No role'
  const [open, setOpen] = useState(false)
  // ⌥⌘R (Ctrl+Alt+R off a Mac) opens the switcher; ⌘R stays the browser's reload (frame 82).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (isRoleShortcut(event)) {
        event.preventDefault()
        setOpen(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        aria-label={`Active role ${role}. Switch role`}
        className={cn(
          'flex h-[26px] min-w-0 shrink-0 items-center gap-[5px] rounded-(--radius-nav) border border-shell bg-surface ps-2 pe-1.5 transition-colors hover:bg-subtle max-sm:h-11 max-sm:rounded-lg max-sm:ps-3 max-sm:pe-2.5',
          focusRing
        )}
      >
        <span aria-hidden='true' className='size-1.5 shrink-0 rounded-full bg-status-success' />
        <span className='max-w-40 truncate type-caption text-ink-secondary'>{role}</span>
        <ChevronDown aria-hidden='true' className='size-[11px] shrink-0 text-muted-foreground' />
      </DropdownMenuTrigger>
      <DropdownMenuContent align='end' sideOffset={6} className='w-[218px]'>
        <RoleMenuItems />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * SPEC "Ask Astro": a ghost control; white with a lake icon while the panel is
 * open. The 1 px border is always there (transparent when closed), so the
 * padding is 5 and 7 to keep the frame's 6 and 8 to the content (S1).
 */
function AskAstro() {
  const { open, toggle } = useAssistant()
  return (
    <button
      type='button'
      aria-label='Ask Astro'
      aria-expanded={open}
      aria-controls='assistant-panel'
      onClick={toggle}
      className={cn(
        'flex h-[26px] shrink-0 items-center gap-[5px] rounded-(--radius-nav) border ps-[5px] pe-[7px] transition-colors sm:max-lg:size-11 sm:max-lg:justify-center sm:max-lg:rounded-[10px] sm:max-lg:p-0 sm:max-lg:[&>span]:sr-only sm:max-lg:[&>svg]:size-5',
        open
          ? 'border-shell bg-surface text-foreground [&>svg]:text-lake'
          : 'border-transparent text-ink-secondary hover:bg-emphasis [&>svg]:text-ink-secondary',
        focusRing
      )}
    >
      <Sparkle aria-hidden='true' className='size-[13px] sm:max-lg:hidden' />
      {/* Medium (mkit `tablet`): a 44 px target with the 20 px sparkles icon. */}
      <Sparkles aria-hidden='true' className='hidden size-[13px] sm:max-lg:block' />
      <span className='type-caption'>Astro</span>
    </button>
  )
}

/**
 * SPEC "Top bar": 44 high on the canvas, padding 0 2 0 6, gap 6. On Compact
 * (RULES §5b) Menu and Astro live in the bottom tab bar, and Search and the
 * role pill take 44 px targets. On Medium (frame T3) it is 52 high: the trail
 * over the page title, the page's own actions, then 44 px Search and Astro.
 * A page that draws its own phone header (P1 large title, P2 app bar) hides it
 * on Compact.
 */
export function TopBar() {
  const phoneOwned = usePhoneHeaderOwned()
  return (
    <header className={cn('flex h-11 shrink-0 items-center gap-1.5 ps-1.5 pe-0.5 max-sm:gap-2 max-sm:px-3 sm:max-lg:h-[52px] sm:max-lg:gap-2 sm:max-lg:ps-2 sm:max-lg:pe-1', phoneOwned && 'max-sm:hidden')}>
      <Breadcrumb />
      <span className='flex-1' />
      <div ref={setTopBarActionsTarget} className='contents' />
      <Search className='max-lg:size-11 max-lg:justify-center max-lg:rounded-[10px] max-lg:border-transparent max-lg:bg-transparent max-lg:px-0 max-lg:[&>kbd]:hidden max-lg:[&>span]:sr-only max-lg:[&_svg]:size-5' />
      <div className='contents sm:max-lg:hidden'>
        <RoleSwitcher />
      </div>
      <div className='contents max-sm:hidden'>
        <AskAstro />
      </div>
      <NotificationsBell className='max-lg:hidden' />
    </header>
  )
}
