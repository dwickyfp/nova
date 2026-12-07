import { z } from 'zod'
import { createFileRoute, redirect } from '@tanstack/react-router'
import { StudioApp } from '@/features/studio'
import { useAuthStore } from '@/stores/auth-store'

/**
 * LakeStudio — a **standalone** surface.
 *
 * This route lives outside `/_authenticated` on purpose: Studio does not inherit
 * LakeSpace's sidebar, header, or content frame, so it renders its own full-page
 * layout like Snowflake CoWork. It still requires a session, checked here with
 * the same store the rest of the app uses; an anonymous visitor is redirected to
 * sign-in and returned to the same Studio URL afterwards.
 */
const searchSchema = z.object({
  agent: z.string().optional(),
  thread: z.string().optional(),
  view: z.enum(['chat', 'artifacts', 'files', 'dashboards', 'capabilities', 'news']).optional().catch(undefined),
  item: z.string().max(64).optional(),
  story: z.string().max(64).optional(),
  edition: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  desk: z.enum(['alerts']).optional(),
  // Top-level workspace. Independent of `view`, which stays the Agent tab's
  // sidebar view, so every older Studio URL keeps its meaning.
  tab: z.enum(['agent', 'dataviz']).optional().catch(undefined),
  // A shared dashboard link (D11 Copy link): the Dataviz tab opens this
  // dashboard in this workspace when the viewer's role can open it.
  dashboard: z.string().uuid().optional().catch(undefined),
  space: z.string().max(128).optional().catch(undefined),
  // The Studio artifact open beside the chat, or full width in Artifacts.
  artifact: z.string().uuid().optional().catch(undefined),
  // "Edit with AI" (AR10b): the new chat starts with the artifact mentioned.
  mention: z.boolean().optional().catch(undefined),
})

export const Route = createFileRoute('/studio')({
  beforeLoad: () => {
    const { accessToken } = useAuthStore.getState().auth
    if (!accessToken) {
      throw redirect({
        to: '/sign-in',
        search: { redirect: window.location.pathname + window.location.search },
      })
    }
  },
  validateSearch: searchSchema,
  component: StudioApp,
})
