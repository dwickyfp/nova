import { useCallback, useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowUp, CircleCheck, CircleX, LoaderCircle, Send } from 'lucide-react'
import type { TableBlock } from '@/features/assistant/types'
import { parseStudioRecord, type StudioEvent } from '@/features/studio/runtime/protocol'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { agentsApi, streamAgentTurn, type AgentMessage } from '../api'

/** Unsaved instructions a test turn uses (owner only; nothing is stored). */
export type TrialInstructions = {
  instructions_response?: string | null
  instructions_orchestration?: string | null
  response_style?: string | null
}

export type TestTool = { name: string; label: string; status: string; durationMs?: number; detail?: string }
export type TestTurn = {
  key: string
  question: string
  text: string
  tables: TableBlock[]
  tools: TestTool[]
  done: boolean
  error?: string
}

const TEST_TITLE = 'Test agent'

function emptyTurn(question: string, key: string): TestTurn {
  return { key, question, text: '', tables: [], tools: [], done: false }
}

/** Fold one stream event into the turn; parts are kept in arrival order. */
function apply(turn: TestTurn, event: StudioEvent, parts: Map<string, { kind: 'text' | 'tool'; index: number }>): TestTurn {
  switch (event.type) {
    case 'part.start': {
      const part = event.part
      if (part.type === 'text') {
        parts.set(event.partId, { kind: 'text', index: 0 })
        return turn
      }
      if (part.type === 'tool') {
        parts.set(event.partId, { kind: 'tool', index: turn.tools.length })
        return { ...turn, tools: [...turn.tools, { name: part.toolName, label: part.displayName ?? part.toolName, status: 'running' }] }
      }
      if (part.type === 'table') return { ...turn, tables: [...turn.tables, part.block] }
      return turn
    }
    case 'part.delta': {
      const part = parts.get(event.partId)
      if (part?.kind !== 'text') return turn
      return { ...turn, text: event.replace ? event.text : turn.text + event.text }
    }
    case 'part.end': {
      const part = parts.get(event.partId)
      if (part?.kind === 'text' && event.final !== undefined) return { ...turn, text: event.final }
      return turn
    }
    case 'tool.status': {
      const part = parts.get(event.partId)
      if (part?.kind !== 'tool') return turn
      const tools = turn.tools.slice()
      tools[part.index] = {
        ...tools[part.index],
        status: event.status,
        ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
        ...(event.preview ? { detail: event.preview } : {}),
      }
      return { ...turn, tools }
    }
    case 'run.finished':
      return { ...turn, done: true }
    case 'run.error':
      return { ...turn, done: true, error: event.message }
    default:
      return turn
  }
}

/** A stored turn, rebuilt from the stream journal it kept. */
function replay(question: string, answer: AgentMessage): TestTurn {
  let turn = emptyTurn(question, answer.message_id)
  const parts = new Map<string, { kind: 'text' | 'tool'; index: number }>()
  const journal = (answer.steps ?? []).find((step) => step.kind === 'event_journal')
  if (journal && journal.kind === 'event_journal') {
    for (const entry of journal.events) {
      const event = parseStudioRecord(entry.event, entry.data)
      if (event) turn = apply(turn, event, parts)
    }
  }
  if (!turn.text) turn = { ...turn, text: answer.content }
  return { ...turn, done: true }
}

/**
 * The owner's test conversation with an agent. It reopens the last test chat
 * from history, and a new question streams through the normal agent route as
 * the person's active role; `trial` sends unsaved instructions with it.
 */
export function useAgentTestChat(agentId: string, trial?: TrialInstructions | null) {
  const [threadId, setThreadId] = useState<string | null>(null)
  const [turns, setTurns] = useState<TestTurn[]>([])
  const [busy, setBusy] = useState(false)
  const abort = useRef<AbortController | null>(null)

  const history = useQuery({
    queryKey: ['agents', agentId, 'test-chat'],
    queryFn: async () => {
      const { threads } = await agentsApi.listThreads(agentId)
      const thread = threads.find((t) => t.title === TEST_TITLE)
      if (!thread) return { threadId: null, turns: [] as TestTurn[] }
      const { messages } = await agentsApi.getThread(agentId, thread.thread_id)
      const restored: TestTurn[] = []
      let question = ''
      for (const message of messages) {
        if (message.role === 'user') question = message.content
        else if (message.role === 'assistant') restored.push(replay(question, message))
      }
      return { threadId: thread.thread_id, turns: restored.slice(-3) }
    },
    staleTime: Infinity,
  })

  useEffect(() => {
    if (!history.data) return
    setThreadId(history.data.threadId)
    setTurns(history.data.turns)
  }, [history.data])

  useEffect(() => () => abort.current?.abort(), [])

  const ask = useCallback(async (question: string) => {
    const text = question.trim()
    if (!text || busy) return
    setBusy(true)
    const key = `t${Date.now()}`
    setTurns((current) => [...current, emptyTurn(text, key)])
    const controller = new AbortController()
    abort.current = controller
    const parts = new Map<string, { kind: 'text' | 'tool'; index: number }>()
    const update = (fn: (turn: TestTurn) => TestTurn) =>
      setTurns((current) => current.map((turn) => (turn.key === key ? fn(turn) : turn)))
    try {
      let id = threadId
      if (!id) {
        id = (await agentsApi.createThread(agentId, TEST_TITLE)).thread_id
        setThreadId(id)
      }
      await streamAgentTurn(agentId, id, text, {
        signal: controller.signal,
        onEvent: (event) => update((turn) => apply(turn, event, parts)),
        ...(trial ? { trialAgent: trial } : {}),
      })
      update((turn) => ({ ...turn, done: true }))
    } catch (error) {
      if (!controller.signal.aborted)
        update((turn) => ({ ...turn, done: true, error: error instanceof Error ? error.message : 'The test failed' }))
    } finally {
      setBusy(false)
    }
  }, [agentId, busy, threadId, trial])

  const reset = useCallback(() => {
    abort.current?.abort()
    setTurns([])
    setThreadId(null)
  }, [])

  return { turns, ask, reset, busy, loading: history.isLoading }
}

function seconds(ms: number) {
  const s = ms / 1000
  return s < 10 ? `${Math.round(s * 10) / 10} s` : `${Math.round(s)} s`
}

/** "Checked 2 queries · 4 s", or what is still running. */
export function turnSummary(turn: TestTurn) {
  const done = turn.tools.filter((tool) => tool.status === 'done')
  const ms = turn.tools.reduce((sum, tool) => sum + (tool.durationMs ?? 0), 0)
  const n = done.length
  return `Checked ${n} quer${n === 1 ? 'y' : 'ies'}${ms ? ` · ${seconds(ms).replace('.0 s', ' s')}` : ''}`
}

export function QuestionBubble({ children }: { children: React.ReactNode }) {
  return (
    <div className='flex justify-end'>
      <div className='max-w-[85%] rounded-xl bg-primary px-3 py-[7px] type-body text-primary-foreground'>{children}</div>
    </div>
  )
}

export function AnswerTable({ block, rowClass }: { block: TableBlock; rowClass?: string }) {
  return (
    <div className='overflow-hidden rounded-lg border border-border'>
      <table className='w-full type-body'>
        <thead>
          <tr className='h-[30px] border-b border-border'>
            {block.columns.map((column, index) => (
              <th key={column} scope='col'
                className={cn('px-2.5 type-caption font-normal text-muted-foreground', index === 0 ? 'text-start' : 'text-end')}>
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {block.rows.slice(0, 8).map((row, r) => (
            <tr key={r} className={cn('h-8 border-b border-border-subtle last:border-b-0', rowClass)}>
              {row.map((cell, index) => (
                <td key={index} className={cn('px-2.5', index === 0 ? 'type-body-medium text-foreground' : 'text-end tabular-nums')}>
                  {cell ?? '—'}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** One answer as the Preview shows it: what was checked, the text, the first table. */
export function PreviewAnswer({ turn }: { turn: TestTurn }) {
  return (
    <div className='flex flex-col gap-2.5 rounded-xl border border-border bg-surface px-4 py-3.5'>
      <div className='flex items-center gap-1.5 type-caption text-muted-foreground'>
        {turn.error ? (
          <CircleX aria-hidden='true' className='size-3.5 text-status-danger' />
        ) : turn.done ? (
          <CircleCheck aria-hidden='true' className='size-3.5 text-status-success' />
        ) : (
          <LoaderCircle aria-hidden='true' className='size-3.5 animate-spin text-lake' />
        )}
        {turn.error ? 'The test did not finish' : turn.done ? turnSummary(turn) : 'Working'}
      </div>
      {turn.error ? <p className='type-body text-status-danger'>{turn.error}</p> : null}
      {turn.text ? <p className='type-body whitespace-pre-wrap text-foreground'>{turn.text}</p> : null}
      {turn.tables[0] ? <AnswerTable block={turn.tables[0]} /> : null}
    </div>
  )
}

export function TestComposer({
  onAsk,
  busy,
  variant = 'preview',
}: {
  onAsk: (question: string) => void
  busy: boolean
  variant?: 'preview' | 'drawer'
}) {
  const [value, setValue] = useState('')
  const submit = () => {
    if (!value.trim() || busy) return
    onAsk(value)
    setValue('')
  }
  return (
    <form
      className={cn(
        'flex shrink-0 items-center gap-1.5 rounded-[10px] border border-input bg-surface ps-3 focus-within:border-lake',
        variant === 'preview' ? 'h-10 pe-1.5' : 'h-9 pe-1'
      )}
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
    >
      <input
        aria-label='Ask a test question'
        placeholder='Ask a test question'
        value={value}
        onChange={(event) => setValue(event.target.value)}
        className='min-w-0 flex-1 bg-transparent type-body outline-none placeholder:text-muted-foreground'
      />
      <Button type='submit' variant='secondary' size='icon-sm' aria-label='Send' disabled={!value.trim() || busy}>
        {variant === 'preview' ? <Send /> : <ArrowUp />}
      </Button>
    </form>
  )
}
