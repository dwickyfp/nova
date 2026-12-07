import { createFileRoute } from '@tanstack/react-router'
import { McpOAuthCallback } from '@/features/agents/tools/mcp-oauth-callback'

export const Route = createFileRoute('/_authenticated/agents/tools_/oauth/callback')({
  component: McpOAuthCallback,
})
