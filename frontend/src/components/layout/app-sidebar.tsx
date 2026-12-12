import { useState } from 'react'
import { Link, useLocation } from '@tanstack/react-router'
import { Check, ChevronDown, ChevronRight, PanelLeft, PanelLeftOpen } from 'lucide-react'
import { Logo } from '@/assets/logo'
import { Wordmark } from '@/assets/wordmark'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import { Button } from '@/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/components/ui/context-menu'
import { Sidebar, useSidebar } from '@/components/ui/sidebar'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useMediaQuery } from '@/hooks/use-mobile'
import { activeNavLink, sidebarData, tabletRail } from './data/sidebar-data'
import { NavUser } from './nav-user'
import { PhoneMenu } from './phone-menu'
import { openShellDialog } from './shell-dialogs'
import { useNavSections } from './sidebar-layout'
import { type NavLink, type NavSection } from './types'

const focusRing =
  'focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:outline-none'

/** SPEC "Nav item": 26 high, padding 0 8, gap 8, radius 7, 14 px icon. */
const navItemClass = cn(
  'relative flex h-[26px] w-full min-w-0 items-center gap-2 rounded-(--radius-nav) px-2 type-body text-ink-secondary transition-colors hover:bg-emphasis hover:text-foreground',
  '[&>svg]:size-3.5 [&>svg]:shrink-0 [&>svg]:text-muted-foreground',
  // The current page: a lake bar at the left edge on a quiet fill, no raised white pill (owner, 12 Dec).
  'data-[active=true]:bg-emphasis data-[active=true]:type-body-medium data-[active=true]:text-foreground data-[active=true]:[&>svg]:text-lake',
  "data-[active=true]:before:pointer-events-none data-[active=true]:before:absolute data-[active=true]:before:top-1/2 data-[active=true]:before:w-[3px] data-[active=true]:before:-translate-y-1/2 data-[active=true]:before:rounded-full data-[active=true]:before:bg-lake data-[active=true]:before:content-[''] data-[active=true]:before:left-0 data-[active=true]:before:h-3.5",
  focusRing
)

function NavItem({ item, active }: { item: NavLink; active: boolean }) {
  const { setOpenMobile } = useSidebar()
  const body = (
    <>
      <item.icon aria-hidden='true' />
      <span className='min-w-0 flex-1 truncate text-start'>{item.title}</span>
      {item.badge ? (
        <span className='shrink-0 type-caption text-muted-foreground'>{item.badge}</span>
      ) : null}
    </>
  )
  return item.newTab ? (
    <a
      href={String(item.url)}
      target='_blank'
      rel='noopener noreferrer'
      className={navItemClass}
      onClick={() => setOpenMobile(false)}
    >
      {body}
      <span className='sr-only'>(opens in a new tab)</span>
    </a>
  ) : (
    <Link
      to={item.url}
      activeOptions={{ exact: true, includeSearch: false }}
      aria-current={active ? 'page' : undefined}
      data-active={active}
      className={navItemClass}
      onClick={() => setOpenMobile(false)}
    >
      {body}
    </Link>
  )
}

function NavSectionGroup({
  section,
  activeUrl,
  defaultOpen,
}: {
  section: NavSection
  activeUrl: string | null
  defaultOpen: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  // RULES 10c: the current page's section is open. Navigating within the
  // app (command menu, back button) makes another section current, so open
  // it then too; a section the person closed stays closed until it is
  // current again.
  const [wasDefaultOpen, setWasDefaultOpen] = useState(defaultOpen)
  if (defaultOpen !== wasDefaultOpen) {
    setWasDefaultOpen(defaultOpen)
    if (defaultOpen) setOpen(true)
  }
  return (
    <Collapsible open={open} onOpenChange={setOpen} className='flex flex-col gap-px pt-[7px]'>
      <CollapsibleTrigger
        className={cn(
          'flex h-[22px] w-full items-center gap-1 rounded-(--radius-nav) px-2 text-start type-caption text-muted-foreground hover:text-foreground',
          focusRing
        )}
      >
        <span className='min-w-0 flex-1 truncate'>{section.title}</span>
        {/* SPEC "Section": chevron-down when open, chevron-right when closed. */}
        {open ? (
          <ChevronDown aria-hidden='true' data-slot='nav-group-chevron' className='size-[11px] text-disabled' />
        ) : (
          <ChevronRight aria-hidden='true' data-slot='nav-group-chevron' className='size-[11px] text-disabled rtl:rotate-180' />
        )}
      </CollapsibleTrigger>
      {/* SPEC "Sidebar": the group's rows sit flush under its label, 1 px apart. */}
      <CollapsibleContent data-slot='nav-group-items' className='flex flex-col gap-px'>
        {section.items.map((item) => (
          <NavItem key={String(item.url)} item={item} active={String(item.url) === activeUrl} />
        ))}
      </CollapsibleContent>
    </Collapsible>
  )
}

/** SPEC "Sidebar": 212 wide on the canvas, padding 10 4 4 4, gap 1. */
function ExpandedSidebar({ activeUrl, activeSection }: { activeUrl: string | null; activeSection: string | null }) {
  const { toggleSidebar, isMobile } = useSidebar()
  const user = useAuthStore((state) => state.auth.user)
  const sections = useNavSections()
  return (
    <nav aria-label='Main' className='flex h-full min-h-0 flex-col gap-px px-1 pt-2.5 pb-1'>
      <div className='flex h-7 shrink-0 items-center ps-1.5'>
        <Link to='/' activeOptions={{ exact: true }} className={cn('flex rounded-md', focusRing)} aria-label='LakeSpace home'>
          <Wordmark />
        </Link>
        <span className='flex-1' />
        {isMobile ? null : (
          <Button variant='ghost' size='icon-sm' onClick={toggleSidebar} aria-label='Collapse sidebar'>
            <PanelLeft />
          </Button>
        )}
      </div>
      <div className='h-2 shrink-0' />
      <div className='flex min-h-0 flex-1 flex-col gap-px overflow-y-auto'>
        {sidebarData.top.map((item) => (
          <NavItem key={String(item.url)} item={item} active={String(item.url) === activeUrl} />
        ))}
        {sections.map((section) => (
          <NavSectionGroup
            key={section.key}
            section={section}
            activeUrl={activeUrl}
            defaultOpen={!!section.defaultOpen || section.key === activeSection}
          />
        ))}
        <div className='min-h-1.5 flex-1' />
        {sidebarData.bottom.map((item) => (
          <NavItem key={String(item.url)} item={item} active={String(item.url) === activeUrl} />
        ))}
      </div>
      <div className='h-1.5 shrink-0' />
      <div className='shrink-0'>
        <NavUser user={user} />
      </div>
    </nav>
  )
}

/**
 * A 32 x 28 rail button with an ink tooltip (RULES §9, collapsed sidebar).
 * A touch pointer gets the 44 px target of RULES §5b.
 */
const railItemClass = cn(
  'relative flex h-7 w-8 shrink-0 items-center justify-center rounded-(--radius-nav) text-ink-secondary transition-colors hover:bg-emphasis hover:text-foreground [&>svg]:size-[15px]',
  'pointer-coarse:h-11 pointer-coarse:w-11',
  'data-[active=true]:bg-emphasis data-[active=true]:text-lake',
  "data-[active=true]:before:pointer-events-none data-[active=true]:before:absolute data-[active=true]:before:top-1/2 data-[active=true]:before:w-[3px] data-[active=true]:before:-translate-y-1/2 data-[active=true]:before:rounded-full data-[active=true]:before:bg-lake data-[active=true]:before:content-[''] data-[active=true]:before:-left-1.5 data-[active=true]:before:h-4 pointer-coarse:data-[active=true]:before:-left-0.5",
  focusRing
)

/**
 * Medium (640 to 1023) rail item (RULES §5b, frames T1 to T4, mkit `tablet`):
 * 72 × 56 in a 76 px rail, a 32 px square around a 20 px icon over a
 * caption label. The current item shows a lake bar at the rail's left edge
 * and a quiet fill behind a lake icon.
 */
const labelledRailItemClass = cn(
  'group/rail relative flex h-14 w-[72px] shrink-0 flex-col items-center justify-center gap-1 rounded-(--radius-nav) text-muted-foreground transition-colors hover:text-foreground',
  '[&>span:first-child]:flex [&>span:first-child]:size-8 [&>span:first-child]:items-center [&>span:first-child]:justify-center [&>span:first-child]:rounded-(--radius-control) [&_svg]:size-5 [&_svg]:text-ink-secondary',
  'data-[active=true]:text-foreground data-[active=true]:[&>span:first-child]:bg-emphasis data-[active=true]:[&>span:last-child]:type-caption-medium data-[active=true]:[&_svg]:text-lake',
  "data-[active=true]:before:pointer-events-none data-[active=true]:before:absolute data-[active=true]:before:top-1/2 data-[active=true]:before:w-[3px] data-[active=true]:before:-translate-y-1/2 data-[active=true]:before:rounded-full data-[active=true]:before:bg-lake data-[active=true]:before:content-[''] data-[active=true]:before:left-[calc(50%-23px)] data-[active=true]:before:top-[19px] data-[active=true]:before:h-5",
  focusRing
)

const MEDIUM_QUERY = '(min-width: 640px) and (max-width: 1023px)'
const sectionPages = new Set(sidebarData.sections.flatMap((section) => section.items.map((item) => String(item.url))))
const WIDE_QUERY = '(min-width: 1280px)'

function RailBody({ icon: Icon, label, labelled }: { icon: React.ElementType; label: string; labelled: boolean }) {
  if (!labelled) return <Icon aria-hidden='true' />
  return (
    <>
      <span aria-hidden='true'>
        <Icon />
      </span>
      <span className='max-w-full truncate px-0.5 type-caption'>{label}</span>
    </>
  )
}

function RailTip({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side='right' sideOffset={7}>{label}</TooltipContent>
    </Tooltip>
  )
}

function RailLink({ item, active, labelled }: { item: NavLink; active: boolean; labelled: boolean }) {
  const className = labelled ? labelledRailItemClass : railItemClass
  return (
    <RailTip label={item.title}>
      {item.newTab ? (
        <a href={String(item.url)} target='_blank' rel='noopener noreferrer' aria-label={`${item.title} (opens in a new tab)`} className={className}>
          <RailBody icon={item.icon} label={item.title} labelled={labelled} />
        </a>
      ) : (
        <Link
          to={item.url}
          activeOptions={{ exact: true, includeSearch: false }}
          aria-label={item.title}
          aria-current={active ? 'page' : undefined}
          data-active={active}
          className={className}
        >
          <RailBody icon={item.icon} label={item.title} labelled={labelled} />
        </Link>
      )}
    </RailTip>
  )
}

function RailSection({ section, activeUrl, labelled }: { section: NavSection; activeUrl: string | null; labelled: boolean }) {
  const current = section.items.some((item) => String(item.url) === activeUrl)
  return (
    <DropdownMenu>
      <RailTip label={section.title}>
        <DropdownMenuTrigger aria-label={section.title} data-active={current} className={labelled ? labelledRailItemClass : railItemClass}>
          <RailBody icon={section.icon} label={section.title} labelled={labelled} />
        </DropdownMenuTrigger>
      </RailTip>
      <DropdownMenuContent side='right' align='start' sideOffset={8} alignOffset={-4} className='w-[212px]'>
        <DropdownMenuLabel>{section.title}</DropdownMenuLabel>
        {section.items.map((item) => {
          const active = String(item.url) === activeUrl
          return (
            <DropdownMenuItem key={String(item.url)} asChild>
              {item.newTab ? (
                <a href={String(item.url)} target='_blank' rel='noopener noreferrer' aria-label={`${item.title} (opens in a new tab)`}>
                  <item.icon />
                  <span className='min-w-0 flex-1 truncate'>{item.title}</span>
                </a>
              ) : (
                <Link to={item.url} activeOptions={{ exact: true, includeSearch: false }} aria-current={active ? 'page' : undefined}>
                  <item.icon />
                  <span className='min-w-0 flex-1 truncate'>{item.title}</span>
                  {active ? <Check className='text-lake' /> : null}
                </Link>
              )}
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Collapsed: a 44 px icon rail, one icon per section (S2, S3). */
function RailSidebar({ activeUrl }: { activeUrl: string | null }) {
  const { toggleSidebar } = useSidebar()
  const user = useAuthStore((state) => state.auth.user)
  // Medium labels every rail item; below Wide the full sidebar does not open.
  const labelled = useMediaQuery(MEDIUM_QUERY)
  const wide = useMediaQuery(WIDE_QUERY)
  const sections = useNavSections()
  // A tablet destination keeps only the pages the person can see in the sidebar.
  const shown = new Set(sections.flatMap((section) => section.items.map((item) => String(item.url))))
  const rail = tabletRail
    .map((entry) =>
      'link' in entry
        ? entry
        : { section: { ...entry.section, items: entry.section.items.filter((item) => item.newTab || shown.has(String(item.url))) } }
    )
    .filter((entry) =>
      'link' in entry
        ? !sectionPages.has(String(entry.link.url)) || shown.has(String(entry.link.url))
        : entry.section.items.some((item) => !item.newTab)
    )
  return (
    <nav
      aria-label='Main'
      className={cn(
        'flex h-full min-h-0 flex-col items-center pt-2.5 pb-1',
        labelled ? 'gap-1 overflow-y-auto pt-2 pb-3' : 'gap-0.5'
      )}
    >
      <Link to='/' activeOptions={{ exact: true }} aria-label='LakeSpace home' className={cn('flex h-7 w-8 shrink-0 items-center justify-center rounded-md', labelled && 'size-11', focusRing)}>
        <Logo />
      </Link>
      {wide ? (
        <RailTip label='Expand sidebar'>
          <button type='button' onClick={toggleSidebar} aria-label='Expand sidebar' className={railItemClass}>
            <PanelLeftOpen aria-hidden='true' />
          </button>
        </RailTip>
      ) : null}
      <div className='h-2 shrink-0' />
      {labelled ? (
        rail.map((entry) =>
          'link' in entry ? (
            <RailLink key={entry.link.title} item={entry.link} active={String(entry.link.url) === activeUrl} labelled />
          ) : (
            <RailSection key={entry.section.key} section={entry.section} activeUrl={activeUrl} labelled />
          )
        )
      ) : (
        <>
          {sidebarData.top.map((item) => (
            <RailLink key={String(item.url)} item={item} active={String(item.url) === activeUrl} labelled={labelled} />
          ))}
          <div aria-hidden='true' className='my-1.5 h-px w-5 shrink-0 bg-input' />
          {sections.map((section) => (
            <RailSection key={section.key} section={section} activeUrl={activeUrl} labelled={labelled} />
          ))}
          <div className='flex-1' />
          {sidebarData.bottom.map((item) => (
            <RailLink key={String(item.url)} item={item} active={String(item.url) === activeUrl} labelled={labelled} />
          ))}
        </>
      )}
      {labelled ? <div className='flex-1' /> : null}
      <div className='h-1.5 shrink-0' />
      <NavUser user={user} large={labelled} />
    </nav>
  )
}

export function AppSidebar() {
  const { state, isMobile } = useSidebar()
  const href = useLocation({ select: (location) => location.href })
  const active = activeNavLink(href)
  const activeUrl = active ? String(active.link.url) : null
  // Compact (< 640 px): the Menu tab opens a full page, not a side sheet (P12).
  if (isMobile) return <PhoneMenu />
  return (
    <Sidebar collapsible='icon' className='py-2 ps-2 sm:max-lg:py-0 sm:max-lg:ps-0'>
      {/* Right-click the sidebar for Customize sidebar (S5); the frames draw no button for it. */}
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div className='contents'>
            {state === 'collapsed' && !isMobile ? (
              <RailSidebar activeUrl={activeUrl} />
            ) : (
              <ExpandedSidebar activeUrl={activeUrl} activeSection={active?.section?.key ?? null} />
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className='w-48'>
          <ContextMenuItem onSelect={() => openShellDialog('customize-sidebar')}>
            <PanelLeft />
            Customize sidebar
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    </Sidebar>
  )
}
