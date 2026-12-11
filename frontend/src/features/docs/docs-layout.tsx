import { useState, type ReactNode } from 'react'
import { Link, useRouterState } from '@tanstack/react-router'
import { ArrowLeftRight, ChevronRight, Menu } from 'lucide-react'
import { Wordmark } from '@/assets/wordmark'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet'
import { cn } from '@/lib/utils'
import { docsLink, docsPath, docsSections, findPage } from './content'
import { DocsSearch } from './docs-search'

/** The scrolling article surface; pages reset and jump within it. */
export const DOCS_SCROLL_ID = 'docs-content'

const navItem =
  'flex min-h-7 items-center rounded-md px-2.5 transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-lg:min-h-11'

function navItemClass(active: boolean) {
  return cn(
    navItem,
    active
      ? 'bg-emphasis type-body-medium text-foreground'
      : 'type-body text-ink-secondary hover:bg-muted hover:text-foreground',
  )
}

function usePathname() {
  return useRouterState({ select: (state) => state.location.pathname })
}

// 70 Docs nav: section captions (12 above, 6 below) over 28 px items with
// 10 px padding and radius 8; the open page is bg/emphasis in Body/Medium.
function DocsNav({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname()
  const home = pathname === '/docs' || pathname === '/docs/'
  return (
    <nav aria-label='Documentation' className='flex flex-col gap-px pt-px pb-6'>
      {docsSections.map((section, index) => (
        <div key={section.id} className='flex flex-col gap-px'>
          <h2 className='mt-[11px] mb-[5px] type-caption text-muted-foreground'>{section.title}</h2>
          <ul className='flex flex-col gap-px'>
            {index === 0 ? (
              <li>
                <Link
                  to='/docs'
                  onClick={onNavigate}
                  aria-current={home ? 'page' : undefined}
                  className={navItemClass(home)}
                >
                  Docs home
                </Link>
              </li>
            ) : null}
            {section.pages.map((page) => {
              const path = docsPath(page)
              const active = pathname === path
              return (
                <li key={path}>
                  <Link
                    {...docsLink(page)}
                    onClick={onNavigate}
                    aria-current={active ? 'page' : undefined}
                    className={navItemClass(active)}
                  >
                    {page.title}
                  </Link>
                </li>
              )
            })}
          </ul>
        </div>
      ))}
    </nav>
  )
}

function DocsLogo() {
  return (
    <Link
      to='/docs'
      className='flex shrink-0 items-center gap-2.5 rounded-md focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-lg:min-h-11'
    >
      <Wordmark />
      <Badge variant='secondary'>Docs</Badge>
    </Link>
  )
}

/** Section › page, from the open route; the docs home has no trail. */
function DocsBreadcrumb() {
  const pathname = usePathname()
  const [, , sectionId, slug] = pathname.split('/')
  const page = sectionId && slug ? findPage(sectionId, slug) : undefined
  if (!page) return null
  const section = docsSections.find((s) => s.id === page.section)
  return (
    <nav aria-label='Breadcrumb' className='flex min-w-0 items-center gap-1.5 max-md:hidden'>
      <ol className='flex min-w-0 items-center gap-1.5'>
        {section ? (
          <li className='flex shrink-0 items-center gap-1.5'>
            <Link
              {...docsLink(section.pages[0])}
              className='rounded-xs type-body text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
            >
              {section.title}
            </Link>
            <ChevronRight aria-hidden='true' className='size-3 text-muted-foreground rtl:rotate-180' />
          </li>
        ) : null}
        <li className='min-w-0'>
          <span aria-current='page' className='block truncate type-body-medium text-foreground'>
            {page.title}
          </span>
        </li>
      </ol>
    </nav>
  )
}

/**
 * 70 Docs · Article: the docs nav (260) on the canvas, a 52 px top bar with the
 * breadcrumb, "Search docs" and "Back to LakeSpace", and one white surface that
 * holds the article and its "On this page" list.
 */
export function DocsLayout({ children }: { children: ReactNode }) {
  const [menuOpen, setMenuOpen] = useState(false)
  return (
    <div className='flex h-svh overflow-hidden bg-background text-foreground'>
      <aside className='hidden w-[260px] shrink-0 flex-col overflow-y-auto px-3 py-3.5 lg:flex'>
        <div className='ps-1.5 pb-2.5'>
          <DocsLogo />
        </div>
        <DocsNav />
      </aside>
      <div className='flex min-w-0 flex-1 flex-col px-2.5 pb-2.5 lg:ps-0'>
        <header className='flex h-[52px] shrink-0 items-center gap-2'>
          <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
            <SheetTrigger asChild>
              <Button
                variant='ghost'
                size='icon'
                className='size-11 lg:hidden'
                aria-label='Open documentation menu'
              >
                <Menu className='size-5 text-ink-secondary' />
              </Button>
            </SheetTrigger>
            <SheetContent side='left' className='w-[280px] overflow-y-auto p-0'>
              <SheetHeader className='border-b border-border'>
                <SheetTitle>LakeSpace docs</SheetTitle>
                <SheetDescription className='sr-only'>All documentation pages</SheetDescription>
              </SheetHeader>
              <div className='px-3 pt-2'>
                <Link to='/' className={cn(navItemClass(false), 'mb-1 gap-2 sm:hidden')}>
                  <ArrowLeftRight aria-hidden='true' className='size-3.5' />
                  Back to LakeSpace
                </Link>
                <DocsNav onNavigate={() => setMenuOpen(false)} />
              </div>
            </SheetContent>
          </Sheet>
          <div className='lg:hidden'>
            <DocsLogo />
          </div>
          <DocsBreadcrumb />
          <span className='flex-1' />
          {/* Compact: a 44 px icon button like the app's top-bar search, not a boxed field. */}
          <DocsSearch className='max-sm:size-11 max-sm:justify-center max-sm:rounded-[10px] max-sm:border-transparent max-sm:bg-transparent max-sm:px-0 max-sm:[&_svg]:size-5 max-sm:[&_svg]:text-ink-secondary' />
          <Button variant='secondary' asChild className='max-sm:hidden'>
            <Link to='/'>
              <ArrowLeftRight aria-hidden='true' />
              Back to LakeSpace
            </Link>
          </Button>
        </header>
        <main
          id={DOCS_SCROLL_ID}
          className='min-h-0 flex-1 overflow-y-auto rounded-xl border border-shell bg-surface'
        >
          {children}
        </main>
      </div>
    </div>
  )
}
