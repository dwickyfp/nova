import { z } from 'zod'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { MonitoringQueries } from '@/features/monitoring/queries'
import { QUERY_TABS } from '@/features/monitoring/queries/tabs'

const searchSchema = z.object({
  tab: z.enum(QUERY_TABS).optional(),
  // database.table: History shows only statements naming it (Explorer "View all").
  table: z.string().regex(/^[A-Za-z0-9_]+\.[A-Za-z0-9_]+$/).optional().catch(undefined),
  // An Autopilot suggestion to open (a notification's "View suggestion").
  suggestion: z.string().min(1).max(128).optional().catch(undefined),
})

export const Route = createFileRoute('/_authenticated/monitoring/queries')({
  validateSearch: searchSchema,
  component: RouteComponent,
})

function RouteComponent() {
  const { tab, table, suggestion } = Route.useSearch()
  const navigate = useNavigate({ from: Route.fullPath })
  return (
    <MonitoringQueries
      tab={tab ?? 'running'}
      table={table}
      suggestion={suggestion}
      onTabChange={(next) => void navigate({ search: { tab: next, table }, replace: true })}
      onTableClear={() => void navigate({ search: { tab, table: undefined }, replace: true })}
    />
  )
}
