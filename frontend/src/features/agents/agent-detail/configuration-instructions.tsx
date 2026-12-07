import { useState } from 'react'
import { MessageSquare, Plus, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import type { AgentCreateInput } from '@/features/agents/api'
import { AgentModelPicker } from './model-select'

type Set = <K extends keyof AgentCreateInput>(key: K, value: AgentCreateInput[K]) => void

/** Answer length maps onto the stored response style the instruction compiler reads. */
const LENGTHS = [
  { value: 'tabular', label: 'Short with a table' },
  { value: 'concise', label: 'Short' },
  { value: 'detailed', label: 'Detailed' },
]

const MAX_STARTERS = 6

/** Frame 11, Configuration › Instructions: what the agent is told and which model answers. */
export function InstructionsConfig({ draft, set }: { draft: AgentCreateInput; set: Set }) {
  const [adding, setAdding] = useState<string | null>(null)
  const starters = draft.sample_questions ?? []
  const commit = () => {
    const text = (adding ?? '').trim()
    if (text) set('sample_questions', [...starters, text].slice(0, MAX_STARTERS))
    setAdding(null)
  }

  return (
    <div className='flex flex-col gap-4'>
      <Card>
        <CardHeader>
          <CardTitle>Instructions</CardTitle>
          <CardDescription>How the agent should think and answer. Plain language works best.</CardDescription>
        </CardHeader>
        <CardContent>
          <Textarea
            aria-label='Instructions'
            value={draft.instructions_response ?? ''}
            onChange={(e) => set('instructions_response', e.target.value)}
            placeholder='Answer questions about revenue by region. Always state the period you used.'
            className='h-[150px] min-h-[150px] resize-none px-3 py-2 leading-6 text-ink-secondary'
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Starter questions</CardTitle>
          <CardDescription>Shown to people the first time they open this agent.</CardDescription>
          <CardAction className='self-center'>
            <Button variant='ghost' size='sm' disabled={starters.length >= MAX_STARTERS} onClick={() => setAdding('')}>
              <Plus />
              Add question
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent className='flex flex-col gap-3.5'>
          {starters.map((question, index) => (
            <div key={`${index}-${question}`} className='flex h-9 items-center gap-2.5 rounded-lg bg-subtle ps-3 pe-2'>
              <MessageSquare aria-hidden='true' className='size-3.5 shrink-0 text-muted-foreground' />
              <span className='min-w-0 flex-1 truncate type-body'>{question}</span>
              <Button
                variant='ghost'
                size='icon-sm'
                aria-label={`Remove ${question}`}
                onClick={() => set('sample_questions', starters.filter((_, i) => i !== index))}
              >
                <X />
              </Button>
            </div>
          ))}
          {adding !== null ? (
            <form
              className='flex items-center gap-2'
              onSubmit={(event) => {
                event.preventDefault()
                commit()
              }}
            >
              <Input
                autoFocus
                aria-label='New starter question'
                value={adding}
                onChange={(e) => setAdding(e.target.value)}
                onBlur={commit}
                onKeyDown={(e) => e.key === 'Escape' && setAdding(null)}
                placeholder='Which region grew fastest last quarter?'
              />
            </form>
          ) : starters.length === 0 ? (
            <p className='type-caption text-muted-foreground'>No starter questions yet.</p>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Model</CardTitle>
        </CardHeader>
        <CardContent className='grid gap-3 sm:grid-cols-3'>
          <AgentModelPicker
            providerId={draft.model_provider_id ?? null}
            modelName={draft.model_name ?? null}
            onChange={(providerId, modelName) => {
              set('model_provider_id', providerId)
              set('model_name', modelName)
            }}
          />
          <div className='flex min-w-0 flex-col gap-1.5'>
            <Label htmlFor='c-length' className='type-caption text-ink-secondary'>Answer length</Label>
            <Select value={draft.response_style ?? 'tabular'} onValueChange={(value) => set('response_style', value)}>
              <SelectTrigger id='c-length' className='w-full'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {LENGTHS.map((item) => (
                  <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className='flex min-w-0 flex-col gap-1.5'>
            <Label htmlFor='c-runs-as' className='type-caption text-ink-secondary'>Runs as</Label>
            {/* Agents always read data as the person asking; there is no other choice yet. */}
            <Select value='caller' disabled>
              <SelectTrigger id='c-runs-as' className='w-full disabled:bg-surface disabled:text-foreground' title='Agents read data with the role of the person asking'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='caller'>Caller role</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
