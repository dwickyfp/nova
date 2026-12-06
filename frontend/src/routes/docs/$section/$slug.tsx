import { createFileRoute, notFound } from '@tanstack/react-router'
import { DocsNotFound, DocsPageView } from '@/features/docs'

export const Route = createFileRoute('/docs/$section/$slug')({
  // The page index is the whole docs content: load it with the page, not with
  // the router, so it stays out of the app's first load (bundle budget).
  loader: async ({ params }) => {
    const { findPage } = await import('@/features/docs/content')
    const page = findPage(params.section, params.slug)
    if (!page) throw notFound()
    return page
  },
  component: function DocsRoute() {
    const page = Route.useLoaderData()
    return <DocsPageView page={page} />
  },
  notFoundComponent: DocsNotFound,
})
