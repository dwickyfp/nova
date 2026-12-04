import { Fragment } from 'react'
import { useLocation } from '@tanstack/react-router'
import { ChevronDown, ChevronRight, LayoutGrid, Sparkle } from 'lucide-react'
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
    <nav aria-label='Breadcrumb' className='flex min-w-0 items-center gap-1.5'>
      <LayoutGrid aria-hidden='true' className='size-[13px] shrink-0 text-muted-foreground max-sm:hidden' />
      <ol className='flex min-w-0 items-center gap-1.5'>
        {crumbs.map((crumb, index) => {
          const last = index === crumbs.length - 1
          return (
            <Fragment key={`${crumb}-${index}`}>
              {index > 0 ? (
                <ChevronRight aria-hidden='true' className='size-[11px] shrink-0 text-muted-foreground rtl:rotate-180 max-sm:hidden' />
              ) : null}
              <li
                aria-current={last ? 'page' : undefined}
                className={cn(
                  'truncate',
                  last ? 'type-body-medium text-foreground max-sm:text-base max-sm:leading-[22px]' : 'type-body text-muted-foreground max-sm:hidden'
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
  return (
    <DropdownMenu>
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

/** SPEC "Ask Astro": a ghost control; white with a lake icon while the panel is open. */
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
        'flex h-[26px] shrink-0 items-center gap-[5px] rounded-(--radius-nav) border ps-1.5 pe-2 transition-colors',
        open
          ? 'border-shell bg-surface text-foreground [&>svg]:text-lake'
          : 'border-transparent text-ink-secondary hover:bg-emphasis [&>svg]:text-ink-secondary',
        focusRing
      )}
    >
      <Sparkle aria-hidden='true' className='size-[13px]' />
      <span className='type-caption'>Astro</span>
    </button>
  )
}

/**
 * SPEC "Top bar": 44 high on the canvas, padding 0 2 0 6, gap 6. On Compact
 * (RULES §5b) Menu and Astro live in the bottom tab bar, and Search and the
 * role pill take 44 px targets.
 */
export function TopBar() {
  return (
    <header className='flex h-11 shrink-0 items-center gap-1.5 ps-1.5 pe-0.5 max-sm:gap-2 max-sm:px-3'>
      <Breadcrumb />
      <span className='flex-1' />
      <Search className='max-md:w-[26px] max-md:justify-center max-md:px-0 max-md:[&>span]:sr-only max-sm:size-11 max-sm:border-transparent max-sm:bg-transparent max-sm:[&_svg]:size-5' />
      <RoleSwitcher />
      <div className='contents max-sm:hidden'>
        <AskAstro />
      </div>
    </header>
  )
}
