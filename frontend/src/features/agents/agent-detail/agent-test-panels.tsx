import { formatDuration } from '@/lib/format'
import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { CircleCheck, CircleX, LoaderCircle, Play, Plus, RotateCcw, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { IconTile } from '@/features/intelligence/lake-kit'
import { useSwitchRole } from '@/hooks/use-switch-role'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import { qualityApi } from '../quality-api'
import {
  AnswerTable,
  PreviewAnswer,
  QuestionBubble,
  TestComposer,
  useAgentTestChat,
  type TestTurn,
  type TrialInstructions,
} from './agent-test-chat'

function PanelHeader({
  eyebrow,
  title,
  onReset,
  onClose,
  className,
}: {
  eyebrow: string
  title: string
  onReset: () => void
  onClose: () => void
  className?: string
}) {
  return (
    <div className={cn('flex shrink-0 items-center gap-2.5 border-b border-border px-4', className)}>
      <IconTile icon={Play} tone='lake' />
      <div className='flex min-w-0 flex-1 flex-col'>
        <span className='truncate type-caption text-muted-foreground'>{eyebrow}</span>
        <span className='truncate type-body-medium text-foreground'>{title}</span>
      </div>
      <Button variant='ghost' size='icon-sm' aria-label='Start over' onClick={onReset}>
        <RotateCcw />
      </Button>
      <Button variant='ghost' size='icon-sm' aria-label='Close' onClick={onClose}>
        <X />
      </Button>
    </div>
  )
}

/**
 * Frame 11: the Preview beside Configuration › Instructions. It asks the
 * agent with the unsaved instructions, as the person's active role.
 */
export function AgentPreviewPanel({
  agentId,
  trial,
  onClose,
}: {
  agentId: string
  trial: TrialInstructions | null
  onClose: () => void
}) {
  const role = useAuthStore((state) => state.auth.user?.activeRole ?? null)
  const chat = useAgentTestChat(agentId, trial)
  return (
    <aside aria-label='Preview' className='hidden w-[380px] shrink-0 flex-col border-s border-border xl:flex'>
      <PanelHeader className='h-[50px]' eyebrow={`Test as ${role ?? 'your role'}`} title='Preview'
        onReset={chat.reset} onClose={onClose} />
      <div className='flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto bg-subtle px-4 pt-4 pb-4'>
        {chat.turns.length === 0 && !chat.loading ? (
          <p className='type-caption text-muted-foreground'>Ask a question to see how the agent answers with these instructions.</p>
        ) : null}
        {chat.turns.map((turn) => (
          <div key={turn.key} className='flex flex-col gap-4'>
            <QuestionBubble>{turn.question}</QuestionBubble>
            <PreviewAnswer turn={turn} />
          </div>
        ))}
      </div>
      <div className='shrink-0 bg-subtle px-4 pb-4'>
        <TestComposer onAsk={(q) => void chat.ask(q)} busy={chat.busy} />
      </div>
    </aside>
  )
}

const DRAFT_KEY = (agentId: string) => `lakespace.agent-test.${agentId}`

/** Unsaved instructions kept across the reload a role switch makes. */
export function keepTrialForRoleSwitch(agentId: string, trial: TrialInstructions | null) {
  try {
    if (trial) sessionStorage.setItem(DRAFT_KEY(agentId), JSON.stringify(trial))
  } catch {
    // Without storage the drawer reopens with the saved instructions.
  }
}

export function takeKeptTrial(agentId: string): TrialInstructions | null {
  try {
    const raw = sessionStorage.getItem(DRAFT_KEY(agentId))
    sessionStorage.removeItem(DRAFT_KEY(agentId))
    return raw ? (JSON.parse(raw) as TrialInstructions) : null
  } catch {
    return null
  }
}

function StepRows({ turn }: { turn: TestTurn }) {
  const writing = !turn.done && !turn.error
  if (!turn.tools.length && !writing) return null
  return (
    <ul aria-label='Steps' className='overflow-hidden rounded-lg border border-border bg-surface'>
      {turn.tools.map((tool, index) => {
        const done = tool.status === 'done'
        const failed = tool.status === 'failed' || tool.status === 'error'
        return (
          <li key={`${tool.name}-${index}`} className='flex h-[34px] items-center gap-2 border-b border-divider px-2.5 last:border-b-0'>
            {failed ? (
              <CircleX aria-hidden='true' className='size-3.5 shrink-0 text-status-danger' />
            ) : done ? (
              <CircleCheck aria-hidden='true' className='size-3.5 shrink-0 text-status-success' />
            ) : (
              <LoaderCircle aria-hidden='true' className='size-3.5 shrink-0 animate-spin text-lake' />
            )}
            <span className='min-w-0 flex-1 truncate type-body'>
              {tool.label}
              {tool.durationMs ? ` · ${formatDuration(tool.durationMs)}` : ''}
            </span>
            {tool.detail ? <span className='max-w-[45%] truncate type-caption text-muted-foreground'>{tool.detail}</span> : null}
          </li>
        )
      })}
      {writing ? (
        <li className='flex h-[34px] items-center gap-2 px-2.5'>
          <LoaderCircle aria-hidden='true' className='size-3.5 shrink-0 animate-spin text-lake' />
          <span className='type-body'>Writing the answer</span>
        </li>
      ) : null}
    </ul>
  )
}

function DrawerAnswer({ agentId, turn }: { agentId: string; turn: TestTurn }) {
  const client = useQueryClient()
  const [saved, setSaved] = useState(false)
  const save = async () => {
    try {
      await qualityApi.createCase(agentId, {
        name: turn.question.slice(0, 256),
        prompt: turn.question,
        expected_answer: turn.text.slice(0, 2000) || null,
        mandatory: false,
        critical: false,
        source: 'manual',
        assertions: [
          { scorer: 'task_completeness', required: true, expected: { completed: true } },
          { scorer: 'numeric_consistency', required: true, expected: { accepted: true, unsupported_count: 0 } },
        ],
      })
      setSaved(true)
      void client.invalidateQueries({ queryKey: ['agents', agentId, 'evaluations'] })
      toast.success('Saved as a test question')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not save the test question')
    }
  }
  if (!turn.text && !turn.tables.length && !turn.error) return null
  return (
    <div className='flex flex-col gap-2 rounded-xl border border-border bg-surface px-4 py-3.5'>
      {turn.error ? <p className='type-body text-status-danger'>{turn.error}</p> : null}
      {turn.text ? <p className='type-body whitespace-pre-wrap text-foreground'>{turn.text}</p> : null}
      {turn.tables[0] ? <AnswerTable block={turn.tables[0]} rowClass='h-[30px]' /> : null}
      {turn.done && !turn.error ? (
        <div className='flex items-center gap-1.5'>
          <span className='flex-1 type-caption text-muted-foreground'>Was this right?</span>
          <Button variant='ghost' size='sm' disabled={saved} onClick={() => void save()}>
            <Plus />
            {saved ? 'Saved as test' : 'Save as test'}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

/**
 * Frame 11f: the Test agent drawer. It tests unsaved instructions; "Test as"
 * switches the session's role the normal way (a governed switch that reloads
 * the page), so the test reads data exactly as that role would.
 */
export function AgentTestDrawer({
  agentId,
  trial,
  dirty,
  onClose,
}: {
  agentId: string
  trial: TrialInstructions | null
  dirty: boolean
  onClose: () => void
}) {
  const user = useAuthStore((state) => state.auth.user)
  const switchRole = useSwitchRole()
  const chat = useAgentTestChat(agentId, trial)
  const role = user?.activeRole ?? ''
  const roles = user?.roles ?? []
  return (
    <div
      role='dialog'
      aria-label='Test agent'
      className='fixed inset-y-2 end-2 z-50 flex w-[min(420px,calc(100vw-16px))] flex-col overflow-hidden rounded-xl border border-border bg-surface shadow-[0_8px_24px_rgba(24,24,27,0.12)]'
      onKeyDown={(event) => event.key === 'Escape' && onClose()}
    >
      <PanelHeader className='h-[50px]' eyebrow={dirty ? 'Unsaved instructions' : 'Saved instructions'} title='Test agent'
        onReset={chat.reset} onClose={onClose} />
      <div className='flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pt-4 pb-4'>
        <div className='flex items-center gap-2 border-b border-divider pb-4'>
          <span className='type-caption text-ink-secondary'>Test as</span>
          <Select
            value={role}
            onValueChange={(next) => {
              keepTrialForRoleSwitch(agentId, trial)
              const url = new URL(window.location.href)
              url.searchParams.set('test', 'true')
              window.history.replaceState(window.history.state, '', url)
              void switchRole(next)
            }}
          >
            <SelectTrigger aria-label='Test as role' className='w-[150px]'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {roles.map((item) => <SelectItem key={item} value={item}>{item}</SelectItem>)}
            </SelectContent>
          </Select>
          <span className='flex-1' />
          <span className='type-caption text-muted-foreground'>You hold this role</span>
        </div>
        {chat.turns.map((turn) => (
          <div key={turn.key} className='flex flex-col gap-4'>
            <QuestionBubble>{turn.question}</QuestionBubble>
            <StepRows turn={turn} />
            <DrawerAnswer agentId={agentId} turn={turn} />
          </div>
        ))}
      </div>
      <div className='shrink-0 px-4 pb-4'>
        <TestComposer variant='drawer' onAsk={(q) => void chat.ask(q)} busy={chat.busy} />
      </div>
    </div>
  )
}
