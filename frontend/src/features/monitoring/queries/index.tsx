import { lazy, Suspense } from 'react'
import { useQuery } from '@tanstack/react-query'
import { MessageSquare } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useAssistant } from '@/features/assistant/assistant-provider'
import type { QueryTab } from './tabs'
import {
  LakePage,
  PAGE_TABS_LIST,
  SkeletonRows,
  TabCount,
} from '../components/lake-kit'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { api } from '@/lib/api-client'
import { autopilot, groupCounts } from '../autopilot/api'

const MonitoringActiveQueries = lazy(() =>
  import('../active-queries').then((m) => ({ default: m.MonitoringActiveQueries })),
)
const MonitoringQueryHistory = lazy(() =>
  import('../query-history').then((m) => ({ default: m.MonitoringQueryHistory })),
)
const MonitoringQueryCost = lazy(() =>
  import('../query-cost').then((m) => ({ default: m.MonitoringQueryCost })),
)
const QueryAutopilot = lazy(() =>
  import('../autopilot').then((m) => ({ default: m.QueryAutopilot })),
)

export { QUERY_TABS, type QueryTab } from './tabs'

const TABS: { value: QueryTab; label: string }[] = [
  { value: 'running', label: 'Running now' },
  { value: 'history', label: 'History' },
  { value: 'cost', label: 'Cost' },
  { value: 'autopilot', label: 'Autopilot' },
]

/**
 * Every view of SQL queries in one place: what runs now, what ran, what it
 * cost, and what Autopilot suggests. Only the open tab mounts and fetches.
 */
export function MonitoringQueries({
  tab,
  table,
  suggestion,
  onTabChange,
  onTableClear,
}: {
  tab: QueryTab
  /** database.table: History keeps the statements naming it. */
  table?: string
  /** An Autopilot suggestion to open, e.g. from a notification. */
  suggestion?: string
  onTabChange: (tab: QueryTab) => void
  onTableClear?: () => void
}) {
  // The tab counts (frame 51): queries running now and open suggestions.
  // Running shares the Running now view's cache.
  const running = useQuery({
    queryKey: ['monitoring', 'active-queries'],
    queryFn: () => api.get<unknown[]>('/monitoring/queries/active'),
    staleTime: 30_000,
  })
  const advice = useQuery({
    queryKey: ['monitoring', 'queries-tab', 'autopilot-overview'],
    queryFn: ({ signal }) => autopilot.overview(signal),
    staleTime: 30_000,
    retry: false,
  })
  // The open tab registers its own Astro context, so the header opens Astro on it.
  const { setOpen } = useAssistant()
  const counts: Partial<Record<QueryTab, number>> = {
    running: Array.isArray(running.data) ? running.data.length : undefined,
    autopilot: advice.data?.opportunity_states
      ? groupCounts(advice.data.opportunity_states).open
      : undefined,
  }
  return (
    <Tabs
      value={tab}
      onValueChange={(value) => onTabChange(value as QueryTab)}
      className='flex min-w-0 flex-1 flex-col gap-0'
    >
      <LakePage
        title='Queries'
        description='Running queries, history, cost and Autopilot advice.'
        actions={
          <Button variant='outline' onClick={() => setOpen(true)}>
            <MessageSquare />
            Ask Astro
          </Button>
        }
        tabs={
          <TabsList className={PAGE_TABS_LIST}>
            {TABS.map((item) => (
              <TabsTrigger key={item.value} value={item.value}>
                {item.label}
                {typeof counts[item.value] === 'number' ? (
                  <TabCount>{counts[item.value]}</TabCount>
                ) : null}
              </TabsTrigger>
            ))}
          </TabsList>
        }
      >
        <Suspense fallback={<SkeletonRows rows={6} />}>
          <TabsContent value='running' className='mt-0 min-w-0'>
            <MonitoringActiveQueries embedded />
          </TabsContent>
          <TabsContent value='history' className='mt-0 min-w-0'>
            <MonitoringQueryHistory embedded table={table} onTableClear={onTableClear} />
          </TabsContent>
          <TabsContent value='cost' className='mt-0 min-w-0'>
            <MonitoringQueryCost embedded />
          </TabsContent>
          <TabsContent value='autopilot' className='mt-0 min-w-0'>
            <QueryAutopilot embedded suggestion={suggestion} />
          </TabsContent>
        </Suspense>
      </LakePage>
    </Tabs>
  )
}
