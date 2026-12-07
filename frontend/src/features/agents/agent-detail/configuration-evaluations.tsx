import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CircleX, Ellipsis, MessageSquare, Play, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { StatusBadge } from '@/components/ui/status-badge'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useAstroSurface } from '@/features/assistant/astro-surface-hook'
import { SectionHeading } from '@/features/intelligence/lake-kit'
import {
  LakeEmpty,
  SkeletonRows,
  StatsStrip,
  TableCard,
  TableFooterBar,
} from '@/features/monitoring/components/lake-kit'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import { agentVersionsApi } from '../api'
import { qualityApi, type QualityCase, type QualityResult, type QualityRun } from '../quality-api'
import { QualityCaseEditor } from './quality-case-editor'

type Outcome = 'pass' | 'fail' | 'partly' | 'none'

const OUTCOME: Record<Outcome, { tone: 'success' | 'danger' | 'warning' | 'neutral'; label: string }> = {
  pass: { tone: 'success', label: 'Pass' },
  fail: { tone: 'danger', label: 'Fail' },
  partly: { tone: 'warning', label: 'Partly' },
  none: { tone: 'neutral', label: 'Not run' },
}

/** A required check that failed fails the question; an optional one makes it partly right. */
export function outcomeOf(result?: QualityResult): Outcome {
  if (!result || result.status === 'running') return 'none'
  const scores = result.scores ?? []
  if (result.status === 'fail' || scores.some((s) => s.required && s.status === 'fail')) return 'fail'
  if (scores.some((s) => s.status === 'fail')) return 'partly'
  if (result.status === 'pass' || scores.length) return 'pass'
  return 'none'
}

/** Why the question did not pass, in the scorer's own words. */
function reasonOf(result?: QualityResult) {
  const failed = (result?.scores ?? []).find((s) => s.status === 'fail' && s.required)
    ?? (result?.scores ?? []).find((s) => s.status === 'fail')
  return failed?.detail ?? ''
}

function passRate(run?: QualityRun) {
  const results = run?.results ?? []
  if (!results.length) return null
  const passed = results.filter((r) => outcomeOf(r) === 'pass').length
  return { passed, total: results.length, rate: Math.round((passed / results.length) * 100) }
}

function seconds(ms?: number | null) {
  return ms === null || ms === undefined ? '—' : `${(ms / 1000).toFixed(1)} s`
}

function lastRunLabel(iso?: string) {
  if (!iso) return { day: '—', time: undefined }
  const at = new Date(iso)
  const today = new Date()
  const day = at.toDateString() === today.toDateString()
    ? 'Today'
    : at.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  return { day, time: at.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false }) }
}

/**
 * Configuration › Evaluations (frame 11c): the agent's test questions, the
 * last run's result for each, and why a question failed.
 */
export function AgentEvaluations({ agentId }: { agentId: string }) {
  const epoch = useAuthStore((state) => state.securityEpoch)
  const role = useAuthStore((state) => state.auth.user?.activeRole ?? null)
  const client = useQueryClient()
  const key = ['agents', agentId, 'evaluations', epoch]
  const [page, setPage] = useState(1)
  // Five questions a page keeps the failure explanation in view (frame 11c).
  const [pageSize, setPageSize] = useState(5)
  const [selected, setSelected] = useState<string | null>(null)
  const [editor, setEditor] = useState<{ initial?: QualityCase } | null>(null)

  const cases = useQuery({
    queryKey: [...key, 'cases'],
    queryFn: ({ signal }) => qualityApi.cases(agentId, signal),
    retry: false,
  })
  const runs = useQuery({
    queryKey: [...key, 'runs'],
    queryFn: ({ signal }) => qualityApi.runs(agentId, signal),
    enabled: cases.isSuccess,
    retry: false,
  })
  const versions = useQuery({
    queryKey: [...key, 'versions'],
    queryFn: () => agentVersionsApi.list(agentId),
    enabled: cases.isSuccess,
    retry: false,
  })
  const ordered = [...(runs.data?.items ?? [])].sort((a, b) => b.created_at.localeCompare(a.created_at))
  const latestId = ordered[0]?.id
  const latest = useQuery({
    queryKey: [...key, 'run', latestId],
    queryFn: ({ signal }) => qualityApi.run(agentId, latestId!, signal),
    enabled: !!latestId,
    retry: false,
    refetchInterval: (query) => (query.state.data?.status === 'running' ? 2000 : false),
  })
  const run = latest.data ?? ordered[0]
  // The last run of a different version is the one this run is compared with.
  const previous = ordered.find((item) => item.version_id !== run?.version_id && item.status !== 'running')
  const versionLabel = versions.data?.versions.find((v) => v.version_id === previous?.version_id)?.label

  const activeVersion = versions.data?.versions.some((v) => v.version_id === versions.data?.active_version_id)
    ? versions.data?.active_version_id
    : undefined
  const runAll = useMutation({
    mutationFn: async () => {
      if (!activeVersion) throw new Error('Save a version of this agent before running its test questions.')
      await qualityApi.pinManifest(agentId, activeVersion)
      return qualityApi.evaluate(agentId, activeVersion)
    },
    onSuccess: () => void client.invalidateQueries({ queryKey: key }),
    onError: (error: Error) => toast.error(error.message),
  })

  const { askAstro } = useAstroSurface({
    id: 'agents.evaluations',
    route: `/agents/${agentId}`,
    title: 'Agent evaluations',
    context: () => ({}),
  })

  const items = cases.data?.items ?? []
  const results = new Map((run?.results ?? []).map((r) => [r.case_id, r]))
  const now = passRate(run)
  const before = passRate(previous)
  const delta = now && before ? now.rate - before.rate : null
  const timed = (run?.results ?? []).filter((r) => typeof r.duration_ms === 'number')
  const avgMs = timed.length ? timed.reduce((sum, r) => sum + (r.duration_ms ?? 0), 0) / timed.length : null
  const last = lastRunLabel(run?.created_at)
  const shown = items.slice((page - 1) * pageSize, page * pageSize)
  // The open explanation: the picked row, else the first question that failed.
  const focus = items.find((c) => c.id === selected)
    ?? items.find((c) => outcomeOf(results.get(c.id)) === 'fail')
  const focusResult = focus ? results.get(focus.id) : undefined
  const focusOutcome = outcomeOf(focusResult)

  return (
    <div className='flex flex-col gap-4'>
      <StatsStrip
        items={[
          { label: 'Pass rate', value: now ? `${now.rate}%` : '—', note: now ? `${now.passed} of ${now.total}` : undefined },
          { label: 'Last run', value: last.day, note: last.time },
          {
            label: versionLabel ? `Compared with ${versionLabel}` : 'Compared with the last version',
            value: delta === null ? '—' : `${delta > 0 ? '+' : ''}${delta}%`,
            tone: delta === null ? undefined : delta >= 0 ? 'success' : 'danger',
          },
          { label: 'Avg answer time', value: avgMs === null ? '—' : seconds(avgMs) },
        ]}
      />

      <SectionHeading
        title='Test questions'
        count={items.length}
        description={`Each question has an expected answer. Runs use the ${role ?? 'active'} role and the current instructions.`}
        right={<>
          <Button variant='outline' size='sm' onClick={() => setEditor({})}>
            <Plus />
            Add question
          </Button>
          <Button size='sm' disabled={!items.length || runAll.isPending || run?.status === 'running'} onClick={() => runAll.mutate()}>
            <Play />
            {runAll.isPending || run?.status === 'running' ? 'Running' : 'Run all'}
          </Button>
        </>}
      />

      {editor ? (
        <QualityCaseEditor
          agentId={agentId}
          epoch={epoch}
          initial={editor.initial}
          onCancel={() => setEditor(null)}
          onSaved={() => {
            setEditor(null)
            void client.invalidateQueries({ queryKey: key })
          }}
        />
      ) : null}

      <TableCard>
        {cases.isPending ? (
          <SkeletonRows rows={5} label='Loading test questions' />
        ) : cases.isError ? (
          <LakeEmpty title='Could not load test questions' description='Reopen this tab to try again.' />
        ) : !items.length ? (
          <LakeEmpty title='No test questions yet' description='Add a question and the answer you expect, then run it.' />
        ) : (
          <>
            <Table className='table-fixed'>
              <TableHeader>
                <TableRow>
                  <TableHead>Question</TableHead>
                  <TableHead className='w-[240px]'>Expected</TableHead>
                  <TableHead className='w-[110px]'>Result</TableHead>
                  <TableHead className='w-20 text-end'>Time</TableHead>
                  <TableHead className='w-12'><span className='sr-only'>Actions</span></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {shown.map((item) => {
                  const result = results.get(item.id)
                  const outcome = OUTCOME[outcomeOf(result)]
                  return (
                    <TableRow
                      key={item.id}
                      data-state={focus?.id === item.id && outcomeOf(result) !== 'pass' ? 'selected' : undefined}
                      onClick={() => setSelected(item.id)}
                      className='cursor-pointer'
                    >
                      <TableCell className='truncate type-body-medium'>{item.prompt}</TableCell>
                      <TableCell className='truncate'>{item.expected_answer || '—'}</TableCell>
                      <TableCell><StatusBadge tone={outcome.tone}>{outcome.label}</StatusBadge></TableCell>
                      <TableCell className='text-end tabular-nums'>{seconds(result?.duration_ms)}</TableCell>
                      <TableCell className='text-end'>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button variant='ghost' size='icon-sm' aria-label={`Actions for ${item.name}`}
                              onClick={(event) => event.stopPropagation()}>
                              <Ellipsis />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align='end'>
                            <DropdownMenuItem onSelect={() => setEditor({ initial: item })}>Edit question</DropdownMenuItem>
                            <DropdownMenuItem
                              disabled={!activeVersion || runAll.isPending}
                              onSelect={async () => {
                                try {
                                  await qualityApi.pinManifest(agentId, activeVersion!)
                                  await qualityApi.evaluate(agentId, activeVersion!, [item.id])
                                  void client.invalidateQueries({ queryKey: key })
                                } catch (error) {
                                  toast.error(error instanceof Error ? error.message : 'The run did not start')
                                }
                              }}
                            >
                              Run this question
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
            <TableFooterBar
              page={page}
              pageSize={pageSize}
              total={items.length}
              pageSizes={[5, 10, 25, 50]}
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPageSize(size)
                setPage(1)
              }}
            />
          </>
        )}
      </TableCard>

      {focus && (focusOutcome === 'fail' || focusOutcome === 'partly') ? (
        <div className='flex flex-col gap-1.5 rounded-xl border border-border bg-subtle px-4 py-3'>
          <div className='flex items-center gap-2'>
            <CircleX aria-hidden='true' className={cn('size-3.5 shrink-0', focusOutcome === 'fail' ? 'text-status-danger' : 'text-status-warning')} />
            <p className='min-w-0 flex-1 truncate type-body-medium'>{focus.prompt}</p>
            <Button
              variant='ghost'
              size='sm'
              onClick={() => void askAstro(`Why did the test question "${focus.prompt}" not pass for this agent, and what should change in its instructions?`)}
            >
              <MessageSquare />
              Ask Astro why
            </Button>
          </div>
          <p className='type-body text-ink-secondary'>{reasonOf(focusResult) || 'The run recorded no reason.'}</p>
        </div>
      ) : null}
    </div>
  )
}
