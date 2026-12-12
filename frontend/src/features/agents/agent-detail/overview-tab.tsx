import { useQuery } from '@tanstack/react-query'
import { Coins, MessageSquare, Users } from 'lucide-react'
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { FigureCard } from '@/components/ui/figure-card'
import { Skeleton } from '@/components/ui/skeleton'
import { LakeCard } from '@/features/monitoring/components/lake-kit'
import { observabilityApi } from '@/features/agents/api'

/**
 * Agent Overview — usage over the last 7 days.
 *
 * Three headline stats (sessions, tokens, active users) and a daily session
 * chart. All figures come from the assistant message store, where each run
 * records its token usage; nothing is estimated.
 */
export function AgentOverviewTab({ agentId }: { agentId: string }) {
  const usageQuery = useQuery({
    queryKey: ['agents', 'observability', 'usage', agentId],
    queryFn: () => observabilityApi.usage(agentId, 7),
  })

  const usage = usageQuery.data
  const series = usage?.series ?? []
  const loading = usageQuery.isLoading
  const failed = usageQuery.isError
  // The shared metric card (SPEC "Metric card"), as on the Agents list.
  const figures = [
    { title: 'Sessions', icon: MessageSquare, tone: 'lake' as const, value: usage?.total_sessions },
    { title: 'Tokens', icon: Coins, tone: 'teal' as const, value: usage?.total_tokens },
    { title: 'Active users', icon: Users, tone: 'green' as const, value: usage?.total_active_users },
  ]

  return (
    <div className='flex flex-col gap-4'>
      <section aria-label='Usage figures' className='grid gap-3 sm:grid-cols-3'>
        {figures.map((figure) => (
          <FigureCard
            key={figure.title}
            title={figure.title}
            icon={figure.icon}
            tone={figure.tone}
            value={figure.value === undefined ? undefined : figure.value.toLocaleString('en-US')}
            footer='Last 7 days'
            loading={loading}
            failed={failed}
            menu={null}
          />
        ))}
      </section>

      <LakeCard title='Sessions per day' description='Last 7 days'>
        {loading ? (
          <Skeleton className='h-64 w-full' />
        ) : (
          <div className='h-64 w-full'>
            <ResponsiveContainer width='100%' height='100%'>
              <LineChart data={series} margin={{ top: 4, right: 12, bottom: 0, left: -20 }}>
                <CartesianGrid strokeDasharray='3 3' stroke='var(--border)' vertical={false} />
                <XAxis
                  dataKey='date'
                  tickFormatter={(value: string) => value.slice(5)}
                  tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
                  axisLine={false}
                  tickLine={false}
                />
                <YAxis
                  allowDecimals={false}
                  tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
                  axisLine={false}
                  tickLine={false}
                />
                <Tooltip
                  contentStyle={{
                    background: 'var(--popover)',
                    border: '1px solid var(--border)',
                    borderRadius: 10,
                    fontSize: 12,
                  }}
                />
                <Line
                  type='monotone'
                  dataKey='sessions'
                  stroke='var(--chart-1)'
                  strokeWidth={2}
                  dot={{ r: 2 }}
                />
              </LineChart>
            </ResponsiveContainer>
          </div>
        )}
      </LakeCard>
    </div>
  )
}
