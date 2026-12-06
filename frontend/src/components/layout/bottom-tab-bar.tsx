import { Link, useLocation } from '@tanstack/react-router'
import { Activity, Database, House, Menu, Sparkles } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useAssistant } from '@/features/assistant/assistant-provider'
import { useSidebar } from '@/components/ui/sidebar'
import { activeNavLink } from './data/sidebar-data'

const focusRing =
  'focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none'

/**
 * mkit `tabBar` tab: 52 high, a 52 x 26 pill (radius 13) behind the 20 px icon,
 * lake on `accent/lake-subtle` when current, gap 3, then a 12/16 label.
 */
const tabClass = cn(
  'flex h-[52px] min-w-11 flex-1 flex-col items-center justify-center gap-[3px] rounded-lg text-muted-foreground',
  'data-[active=true]:text-foreground',
  focusRing
)

function TabBody({ icon: Icon, label, active }: { icon: React.ElementType; label: string; active: boolean }) {
  return (
    <>
      <span
        aria-hidden='true'
        className={cn(
          'flex h-[26px] w-[52px] items-center justify-center rounded-full',
          active ? 'bg-lake-subtle text-lake' : 'text-muted-foreground'
        )}
      >
        <Icon className='size-5' />
      </span>
      <span className={cn('text-[12px] leading-4', active ? 'font-medium' : 'font-normal')}>{label}</span>
    </>
  )
}

/** Section keys that the Data tab stands for. */
const dataSections = new Set(['develop'])
const monitorSections = new Set(['monitor'])

/**
 * The Compact (< 640 px) navigation (RULES §5b, frames P1 to P12): Home, Data,
 * Monitor, Astro and Menu. It is 56 px high above the home indicator; Menu
 * opens the full navigation as a sheet and Astro opens the full-screen panel.
 */
export function BottomTabBar() {
  const href = useLocation({ select: (location) => location.href })
  const { openMobile, setOpenMobile } = useSidebar()
  const { open: astroOpen, toggle: toggleAstro } = useAssistant()
  const active = activeNavLink(href)
  const section = active?.section?.key ?? null
  const overlay = openMobile || astroOpen
  const current = {
    home: !overlay && active?.link.url === '/',
    data: !overlay && !!section && dataSections.has(section),
    monitor: !overlay && !!section && monitorSections.has(section),
  }
  return (
    <nav
      aria-label='Main tabs'
      data-slot='bottom-tab-bar'
      // mkit: 56 px of tabs (padding 4 4 0 4) under a border/default hairline,
      // over the home-indicator safe area.
      className='fixed inset-x-0 bottom-0 z-40 flex box-content h-[52px] border-t border-border bg-surface px-1 pt-[3px] pb-[env(safe-area-inset-bottom)] sm:hidden'
    >
      <Link to='/' aria-current={current.home ? 'page' : undefined} data-active={current.home} className={tabClass}>
        <TabBody icon={House} label='Home' active={current.home} />
      </Link>
      <Link
        to='/database-explorer'
        aria-current={current.data ? 'page' : undefined}
        data-active={current.data}
        className={tabClass}
      >
        <TabBody icon={Database} label='Data' active={current.data} />
      </Link>
      <Link
        to='/monitoring'
        aria-current={current.monitor ? 'page' : undefined}
        data-active={current.monitor}
        className={tabClass}
      >
        <TabBody icon={Activity} label='Monitor' active={current.monitor} />
      </Link>
      <button
        type='button'
        aria-label='Astro'
        aria-expanded={astroOpen}
        aria-controls='assistant-panel'
        data-active={astroOpen}
        onClick={() => {
          setOpenMobile(false)
          toggleAstro()
        }}
        className={tabClass}
      >
        <TabBody icon={Sparkles} label='Astro' active={astroOpen} />
      </button>
      <button
        type='button'
        aria-label='Open menu'
        aria-expanded={openMobile}
        data-active={openMobile}
        onClick={() => setOpenMobile(!openMobile)}
        className={tabClass}
      >
        <TabBody icon={Menu} label='Menu' active={openMobile} />
      </button>
    </nav>
  )
}
