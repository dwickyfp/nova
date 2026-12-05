import { lazy, Suspense } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  LakePage,
  PAGE_TABS_LIST,
  SkeletonRows,
  TabCount,
} from '../components/lake-kit'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { api } from '@/lib/api-client'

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

export const QUERY_TABS = ['running', 'history', 'cost', 'autopilot'] as const
export type QueryTab = (typeof QUERY_TABS)[number]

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
  onTabChange,
  onTableClear,
}: {
  tab: QueryTab
  /** database.table: History keeps the statements naming it. */
  table?: string
  onTabChange: (tab: QueryTab) => void
  onTableClear?: () => void
}) {
  // Shares the Running now view's cache, so the count fetches only while that tab is open.
  const running = useQuery({
    queryKey: ['monitoring', 'active-queries'],
    queryFn: () => api.get<unknown[]>('/monitoring/queries/active'),
    enabled: tab === 'running',
  })
  const runningCount = Array.isArray(running.data) ? running.data.length : null
  return (
    <Tabs
      value={tab}
      onValueChange={(value) => onTabChange(value as QueryTab)}
      className='flex min-w-0 flex-1 flex-col gap-0'
    >
      <LakePage
        title='Queries'
        description='Running queries, history, cost and Autopilot advice.'
        tabs={
          <TabsList className={PAGE_TABS_LIST}>
            {TABS.map((item) => (
              <TabsTrigger key={item.value} value={item.value}>
                {item.label}
                {item.value === 'running' && runningCount !== null ? (
                  <TabCount>{runningCount}</TabCount>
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
            <QueryAutopilot embedded />
          </TabsContent>
        </Suspense>
      </LakePage>
    </Tabs>
  )
}
