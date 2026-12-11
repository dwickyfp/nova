import { formatSeconds } from '@/lib/format'
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Download } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { SectionHeading, SegmentedFilter } from '@/features/intelligence/lake-kit'
import {
  LakeEmpty,
  SkeletonRows,
  StatsStrip,
  TableCard,
} from '@/features/monitoring/components/lake-kit'
import { agentsApi, type AgentUsageDetail } from '../api'

type Window = '7' | '30' | '90'

const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 })
const money = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' })

function percent(part: number, whole: number) {
  return whole ? `${Math.round((part / whole) * 100)}%` : '—'
}

/** "12 min ago", "1 h ago", "Today", "Nov 20". */
export function lastAsked(iso: string | null, now = new Date()) {
  if (!iso) return '—'
  const at = new Date(iso)
  const minutes = Math.round((now.getTime() - at.getTime()) / 60000)
  if (minutes < 1) return 'Just now'
  if (minutes < 60) return `${minutes} min ago`
  if (minutes < 180) return `${Math.round(minutes / 60)} h ago`
  if (at.toDateString() === now.toDateString()) return 'Today'
  return at.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

function dayLabel(date: string) {
  return new Date(`${date}T00:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

/** Answered and unanswered questions per day, two lines on four rules. */
function QuestionsChart({ days }: { days: AgentUsageDetail['per_day'] }) {
  const W = 760
  const H = 140
  const max = Math.max(1, ...days.flatMap((d) => [d.answered, d.unanswered])) * 1.15
  const line = (pick: (d: AgentUsageDetail['per_day'][number]) => number) =>
    days.map((d, i) => `${i ? 'L' : 'M'}${((i * W) / Math.max(days.length - 1, 1)).toFixed(1)} ${(H - (pick(d) / max) * H).toFixed(1)}`).join('')
  const labels = days.length ? [days[0], days[Math.floor(days.length / 2)], days[days.length - 1]] : []
  return (
    <figure className='flex flex-col gap-1'>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio='none'
        className='h-[140px] w-full overflow-visible'
        role='img'
        aria-label={`Questions per day: ${days.reduce((s, d) => s + d.answered, 0)} answered, ${days.reduce((s, d) => s + d.unanswered, 0)} not answered`}
      >
        {[0, 1, 2, 3].map((i) => (
          <line key={i} x1={0} x2={W} y1={Math.round(H - (H * i) / 3)} y2={Math.round(H - (H * i) / 3)}
            className={i === 0 ? 'stroke-border' : 'stroke-divider'} strokeWidth={1} vectorEffect='non-scaling-stroke' />
        ))}
        {days.length > 1 ? (
          <>
            <path d={line((d) => d.answered)} fill='none' stroke='var(--chart-1)' strokeWidth={1.75} vectorEffect='non-scaling-stroke' />
            <path d={line((d) => d.unanswered)} fill='none' stroke='var(--chart-6)' strokeWidth={1.75} vectorEffect='non-scaling-stroke' />
          </>
        ) : null}
      </svg>
      <figcaption className='flex justify-between type-caption text-muted-foreground'>
        {labels.map((d, i) => <span key={`${d.date}-${i}`}>{dayLabel(d.date)}</span>)}
      </figcaption>
    </figure>
  )
}

function Legend() {
  return (
    <div className='flex items-center gap-3'>
      {[['Answered', 'var(--chart-1)'], ['Not answered', 'var(--chart-6)']].map(([label, color]) => (
        <span key={label} className='flex items-center gap-1.5 type-caption text-ink-secondary'>
          <span aria-hidden='true' className='size-2 rounded-[2px]' style={{ background: color }} />
          {label}
        </span>
      ))}
    </div>
  )
}

/** The window's figures as a CSV the owner can keep. */
function exportCsv(agentName: string, data: AgentUsageDetail) {
  const quote = (value: unknown) => `"${String(value ?? '').replace(/"/g, '""')}"`
  const lines = [
    ['Date', 'Answered', 'Not answered'].join(','),
    ...data.per_day.map((d) => [d.date, d.answered, d.unanswered].join(',')),
    '',
    ['Question', 'Times', 'Helpful', 'Last asked'].join(','),
    ...data.most_asked.map((q) => [quote(q.question), q.times, q.rated ? percent(q.helpful, q.rated) : '', q.last_asked ?? ''].join(',')),
  ]
  const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }))
  const link = document.createElement('a')
  link.href = url
  link.download = `${agentName.replace(/[^\w-]+/g, '_')}_usage_${data.days}d.csv`
  link.click()
  URL.revokeObjectURL(url)
}

/**
 * Configuration › Usage (frame 11d): how often the agent is asked, by whom
 * (as roles, never people), what it costs and what people ask most.
 */
export function AgentUsage({ agentId, agentName = 'agent' }: { agentId: string; agentName?: string }) {
  const [window, setWindow] = useState<Window>('30')
  const usage = useQuery({
    queryKey: ['agents', agentId, 'usage', window],
    queryFn: () => agentsApi.usageDetail(agentId, Number(window)),
    retry: false,
  })
  const data = usage.data
  const growth = data && data.questions_prior
    ? Math.round(((data.questions - data.questions_prior) / data.questions_prior) * 100)
    : null
  const topRole = Math.max(1, ...(data?.by_role ?? []).map((r) => r.questions))
  const roles = data ? [
    ...data.by_role.slice(0, 3),
    ...(data.by_role.length > 3
      ? [{ role: 'Others', questions: data.by_role.slice(3).reduce((s, r) => s + r.questions, 0) }]
      : []),
  ] : []

  return (
    <div className='flex flex-col gap-4'>
      <div className='flex items-center gap-2'>
        <SegmentedFilter
          label='Window'
          value={window}
          onChange={setWindow}
          items={[{ value: '7', label: '7 days' }, { value: '30', label: '30 days' }, { value: '90', label: '90 days' }]}
        />
        <span className='flex-1' />
        <Button variant='outline' size='sm' disabled={!data} onClick={() => data && exportCsv(agentName, data)}>
          <Download />
          Export
        </Button>
      </div>

      {usage.isError ? (
        <LakeEmpty title='Usage is not available' description='Only the agent’s owner or a security admin can see how it is used.' />
      ) : (
        <>
          <StatsStrip
            items={[
              {
                label: 'Questions',
                value: data ? data.questions.toLocaleString() : '—',
                note: growth === null ? undefined : `${growth > 0 ? '+' : ''}${growth}%`,
                tone: growth === null ? undefined : growth >= 0 ? 'success' : 'danger',
              },
              { label: 'People', value: data ? data.people.toLocaleString() : '—' },
              { label: 'Helpful', value: data ? percent(data.helpful, data.rated) : '—' },
              { label: 'Avg time', value: formatSeconds(data?.avg_seconds) },
              {
                label: 'Tokens',
                value: data ? compact.format(data.tokens) : '—',
                note: data?.cost != null ? money.format(data.cost) : undefined,
              },
            ]}
          />

          <div className='flex flex-col gap-4 lg:flex-row'>
            <section className='flex min-w-0 flex-1 flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3.5'>
              <div className='flex items-center gap-2'>
                <h3 className='flex-1 type-title-section'>Questions per day</h3>
                <Legend />
              </div>
              {data ? <QuestionsChart days={data.per_day} /> : <div className='h-[160px]' aria-busy='true' />}
            </section>
            <section className='flex shrink-0 flex-col gap-3 self-start rounded-xl border border-border bg-surface px-4 py-3.5 lg:w-80'>
              <h3 className='type-title-section'>By role</h3>
              {roles.length ? roles.map((r) => (
                <div key={r.role} className='flex items-center gap-2.5'>
                  <span className='w-24 truncate type-mono text-foreground'>{r.role}</span>
                  <span className='h-1.5 flex-1 rounded-[3px] bg-muted'>
                    <span className='block h-1.5 rounded-[3px] bg-lake'
                      style={{ width: `${Math.max(3, Math.round((r.questions / topRole) * 87))}%` }} />
                  </span>
                  <span className='w-8 text-end type-caption text-ink-secondary tabular-nums'>{r.questions.toLocaleString()}</span>
                </div>
              )) : <p className='type-caption text-muted-foreground'>No questions in this window.</p>}
            </section>
          </div>

          <SectionHeading title='Most asked' description='The same question asked more than once. Low ratings are worth a test question.' />
          <TableCard>
            {usage.isPending ? (
              <SkeletonRows rows={3} label='Loading questions' />
            ) : !data?.most_asked.length ? (
              <LakeEmpty title='No questions yet' description='Questions people ask this agent appear here.' />
            ) : (
              <Table className='table-fixed'>
                <TableHeader>
                  <TableRow>
                    <TableHead>Question</TableHead>
                    <TableHead className='w-[90px] text-end'>Times</TableHead>
                    <TableHead className='w-[100px] text-end'>Helpful</TableHead>
                    <TableHead className='w-[120px] ps-4'>Last asked</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.most_asked.map((q) => (
                    <TableRow key={q.question}>
                      <TableCell className='truncate type-body-medium'>{q.question}</TableCell>
                      <TableCell className='text-end tabular-nums'>{q.times.toLocaleString()}</TableCell>
                      <TableCell className='text-end tabular-nums'>{q.rated ? percent(q.helpful, q.rated) : '—'}</TableCell>
                      <TableCell className='ps-4'>{lastAsked(q.last_asked)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </TableCard>
        </>
      )}
    </div>
  )
}
