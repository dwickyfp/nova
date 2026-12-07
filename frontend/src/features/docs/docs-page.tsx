import { useEffect } from 'react'
import { Link, useLocation } from '@tanstack/react-router'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { cn } from '@/lib/utils'
import { docsLink, docsSections, neighbours, type DocsPage } from './content'
import { DocsMarkdown } from './docs-markdown'
import { DOCS_SCROLL_ID } from './docs-layout'

function scrollDocsToTop() {
  document.getElementById(DOCS_SCROLL_ID)?.scrollTo({ top: 0 })
}

// 70: "On this page" sits in the surface's right column (220, padding 36 16),
// Caption rows 8 apart; the first heading reads as the current one.
function OnThisPage({ page }: { page: DocsPage }) {
  if (page.headings.length < 2) return null
  return (
    <nav
      aria-label='On this page'
      className='sticky top-0 hidden max-h-full w-[220px] shrink-0 self-start overflow-y-auto px-4 py-9 xl:block'
    >
      <h2 className='mb-2 type-caption text-muted-foreground'>On this page</h2>
      <ul className='flex flex-col gap-2'>
        {page.headings.map((heading, index) => (
          <li key={heading.id}>
            <a
              href={`#${heading.id}`}
              className={cn(
                'block rounded-xs type-caption transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                index === 0 ? 'text-foreground' : 'text-ink-secondary',
                heading.depth === 3 && 'ps-3',
              )}
            >
              {heading.text}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  )
}

export function DocsPageView({ page }: { page: DocsPage }) {
  const { hash } = useLocation()
  const { previous, next } = neighbours(page)
  const section = docsSections.find((s) => s.id === page.section)

  useEffect(() => {
    const previousTitle = document.title
    document.title = `${page.title} · LakeSpace docs`
    if (hash) {
      document.getElementById(hash)?.scrollIntoView()
    } else {
      scrollDocsToTop()
    }
    return () => { document.title = previousTitle }
  }, [page, hash])

  return (
    <div className='flex min-h-full'>
      <div className='flex min-w-0 flex-1 justify-center px-5 py-9 sm:px-10'>
        <article className='flex w-full max-w-[680px] min-w-0 flex-col'>
          <p className='mb-1 type-caption text-muted-foreground md:hidden'>{section?.title}</p>
          <h1 className='type-title-page text-foreground'>{page.title}</h1>
          {page.description && (
            <p className='mt-3.5 type-body text-ink-secondary'>{page.description}</p>
          )}
          <div className='mt-3.5'>
            <DocsMarkdown>{page.body}</DocsMarkdown>
          </div>
          <nav
            aria-label='Previous and next page'
            className='mt-12 grid gap-2.5 border-t border-divider pt-5 sm:grid-cols-2'
          >
            {previous ? (
              <Link
                {...docsLink(previous)}
                className='flex flex-col gap-0.5 rounded-xl border border-border px-3.5 py-3 transition-colors hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
              >
                <span className='flex items-center gap-1 type-caption text-muted-foreground'>
                  <ChevronLeft className='size-3 rtl:rotate-180' aria-hidden /> Previous
                </span>
                <span className='type-body-medium text-foreground'>{previous.title}</span>
              </Link>
            ) : (
              <span />
            )}
            {next && (
              <Link
                {...docsLink(next)}
                className='flex flex-col items-end gap-0.5 rounded-xl border border-border px-3.5 py-3 text-end transition-colors hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
              >
                <span className='flex items-center gap-1 type-caption text-muted-foreground'>
                  Next <ChevronRight className='size-3 rtl:rotate-180' aria-hidden />
                </span>
                <span className='type-body-medium text-foreground'>{next.title}</span>
              </Link>
            )}
          </nav>
        </article>
      </div>
      <OnThisPage page={page} />
    </div>
  )
}

export function DocsHome() {
  useEffect(() => {
    const previousTitle = document.title
    document.title = 'LakeSpace docs'
    scrollDocsToTop()
    return () => { document.title = previousTitle }
  }, [])

  return (
    <div className='mx-auto w-full max-w-[1000px] px-5 py-9 sm:px-10'>
      <h1 className='type-title-page text-foreground'>LakeSpace documentation</h1>
      <p className='mt-1 max-w-[680px] type-body text-ink-secondary'>
        Step-by-step guides for everything you can do in LakeSpace, written for people who are new
        to data tools. Each guide explains the permissions and setup you need before you start.
      </p>
      <div className='mt-6 grid gap-3 sm:grid-cols-2 xl:grid-cols-3'>
        {docsSections.map((section) => (
          <section key={section.id} className='flex flex-col rounded-xl border border-border p-4'>
            <h2 className='type-title-section text-foreground'>
              <Link
                {...docsLink(section.pages[0])}
                className='rounded-xs hover:underline hover:underline-offset-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
              >
                {section.title}
              </Link>
            </h2>
            <p className='mt-1 type-caption text-muted-foreground'>{section.summary}</p>
            <ul className='mt-3 flex flex-col gap-1.5'>
              {section.pages.slice(0, 5).map((page) => (
                <li key={page.slug}>
                  <Link
                    {...docsLink(page)}
                    className='rounded-xs type-body text-lake hover:underline hover:underline-offset-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
                  >
                    {page.title}
                  </Link>
                </li>
              ))}
            </ul>
            {section.pages.length > 5 && (
              <p className='mt-2.5 type-caption text-muted-foreground'>
                and {section.pages.length - 5} more in the menu
              </p>
            )}
          </section>
        ))}
      </div>
    </div>
  )
}

export function DocsNotFound() {
  return (
    <div className='mx-auto w-full max-w-[680px] px-5 py-9 sm:px-10'>
      <h1 className='type-title-page text-foreground'>Page not found</h1>
      <p className='mt-1 type-body text-ink-secondary'>
        This documentation page does not exist or was renamed. Use the menu or search to find the
        topic, or go back to the docs home.
      </p>
      <Link
        to='/docs'
        className='mt-4 inline-block rounded-xs type-body-medium text-lake hover:underline hover:underline-offset-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
      >
        Go to the docs home
      </Link>
    </div>
  )
}
