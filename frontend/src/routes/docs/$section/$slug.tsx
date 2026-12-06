import { createFileRoute, notFound } from '@tanstack/react-router'
import { DocsNotFound, DocsPageView } from '@/features/docs'

export const Route = createFileRoute('/docs/$section/$slug')({
  // The loader stays in the app's first chunk, so it loads the docs text on
  // demand: a static import would ship every page with the first load.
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
