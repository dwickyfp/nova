import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'
import { AgentBuilderPage } from '@/features/agents/agent-builder-page'

// `test` opens the Preview panel (frame 11f), e.g. from the Agents row menu.
const searchSchema = z.object({ test: z.boolean().optional().catch(undefined) })

export const Route = createFileRoute('/_authenticated/agents/$agentId')({
  validateSearch: searchSchema,
  component: AgentBuilderPage,
})
