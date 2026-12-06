import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Plus, X } from 'lucide-react'
import { toast } from 'sonner'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { api } from '@/lib/api-client'
import { toolPoliciesApi, type ToolPolicy } from '../api'

export type AskMode = ToolPolicy['ask_mode']

const OPTIONS: { mode: AskMode; label: string; hint: string }[] = [
  { mode: 'every_time', label: 'Ask every time', hint: 'The person approves each call' },
  { mode: 'once_per_chat', label: 'Ask once per chat', hint: 'Approval lasts until the chat ends' },
  { mode: 'never', label: "Don't ask", hint: 'Not allowed for write tools on shared agents' },
]

/**
 * Frame 13c: how a call to one tool is approved, and which roles may approve
 * it. Security admins change it; everyone else reads the cell.
 */
export function AskFirstCell({
  toolKey,
  name,
  description,
  label,
  policy,
  defaultMode,
  allowed,
  editable,
  locked,
}: {
  toolKey: string
  name: string
  description: string
  label: string
  policy?: ToolPolicy
  defaultMode: AskMode
  allowed: boolean
  editable: boolean
  /** Irreversible tools always ask; the mode cannot change. */
  locked?: boolean
}) {
  const [open, setOpen] = useState(false)
  if (!editable || locked) return <span>{label}</span>
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type='button'
          aria-label={`Ask first for ${name}: ${label}`}
          className={cn(
            '-mx-2.5 flex h-[33px] w-[calc(100%+20px)] items-center rounded-sm border border-transparent px-2.5 text-start outline-none',
            'hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring',
            open && 'border-lake bg-surface hover:bg-surface'
          )}
        >
          {label}
        </button>
      </PopoverTrigger>
      <PopoverContent align='end' alignOffset={-88} sideOffset={2} className='w-[298px] p-1'>
        <AskFirstMenu
          toolKey={toolKey}
          name={name}
          description={description}
          policy={policy}
          defaultMode={defaultMode}
          allowed={allowed}
        />
      </PopoverContent>
    </Popover>
  )
}

function AskFirstMenu({
  toolKey,
  name,
  description,
  policy,
  defaultMode,
  allowed,
}: {
  toolKey: string
  name: string
  description: string
  policy?: ToolPolicy
  defaultMode: AskMode
  allowed: boolean
}) {
  const client = useQueryClient()
  const mode = policy?.ask_mode ?? defaultMode
  const roles = policy?.approver_roles ?? []
  const [adding, setAdding] = useState(false)
  const save = useMutation({
    mutationFn: (next: Partial<Pick<ToolPolicy, 'ask_mode' | 'approver_roles'>>) =>
      toolPoliciesApi.set(toolKey, {
        allowed,
        ask_mode: next.ask_mode ?? mode,
        approver_roles: next.approver_roles ?? roles,
      }),
    onSuccess: () => void client.invalidateQueries({ queryKey: ['tool-policies'] }),
    onError: (error: Error) => toast.error(error.message),
  })
  return (
    <div className='flex flex-col'>
      <div className='flex flex-col gap-0.5 px-2 pt-1.5 pb-1'>
        <span className='truncate font-mono text-xs text-foreground'>{name}</span>
        {description ? <span className='truncate type-caption text-muted-foreground'>{description}</span> : null}
      </div>
      <div role='radiogroup' aria-label={`How calls to ${name} are approved`} className='flex flex-col'>
        {OPTIONS.map((option) => {
          const checked = option.mode === mode
          return (
            <button
              key={option.mode}
              type='button'
              role='radio'
              aria-checked={checked}
              disabled={save.isPending}
              onClick={() => save.mutate({ ask_mode: option.mode })}
              className={cn(
                'flex items-center gap-2 rounded-md px-2 py-1.5 text-start outline-none',
                'hover:bg-subtle focus-visible:bg-subtle',
                checked && 'bg-subtle'
              )}
            >
              <span className='flex min-w-0 flex-1 flex-col'>
                <span className='type-body text-foreground'>{option.label}</span>
                <span className='type-caption text-muted-foreground'>{option.hint}</span>
              </span>
              {checked ? <Check aria-hidden='true' className='size-3.5 shrink-0 text-lake' /> : null}
            </button>
          )
        })}
      </div>
      <div className='mx-2 my-1 border-t border-border' />
      <div className='flex flex-col gap-1.5 px-2 pt-1 pb-2'>
        <span className='type-caption text-muted-foreground'>Roles that may approve</span>
        <div className='flex flex-wrap items-center gap-1'>
          {roles.length === 0 ? <span className='type-caption text-ink-secondary'>Anyone who uses the agent</span> : null}
          {roles.map((role) => (
            <span key={role} className='inline-flex h-[22px] items-center gap-1 rounded-sm bg-muted ps-1.5 pe-1 type-caption text-ink-secondary'>
              {role}
              <button
                type='button'
                aria-label={`Remove ${role}`}
                className='rounded-xs text-muted-foreground hover:text-foreground'
                onClick={() => save.mutate({ approver_roles: roles.filter((r) => r !== role) })}
              >
                <X aria-hidden='true' className='size-3' />
              </button>
            </span>
          ))}
          {adding ? (
            <RolePicker
              exclude={roles}
              onPick={(role) => {
                setAdding(false)
                save.mutate({ approver_roles: [...roles, role] })
              }}
              onCancel={() => setAdding(false)}
            />
          ) : roles.length < 16 ? (
            <button
              type='button'
              onClick={() => setAdding(true)}
              className='inline-flex h-[22px] items-center gap-1 rounded-sm border border-dashed border-border-strong px-1.5 type-caption text-ink-secondary hover:text-foreground'
            >
              <Plus aria-hidden='true' className='size-3' />
              Role
            </button>
          ) : null}
        </div>
      </div>
    </div>
  )
}

function RolePicker({
  exclude,
  onPick,
  onCancel,
}: {
  exclude: string[]
  onPick: (role: string) => void
  onCancel: () => void
}) {
  const roles = useQuery({
    queryKey: ['agents', 'roles'],
    queryFn: () => api.get<{ roles: string[] }>('/agents/roles'),
  })
  const options = (roles.data?.roles ?? []).filter((role) => !exclude.includes(role))
  return (
    <select
      autoFocus
      aria-label='Add a role that may approve'
      className='h-[22px] rounded-sm border border-border bg-surface px-1 type-caption'
      defaultValue=''
      onChange={(event) => event.target.value && onPick(event.target.value)}
      onBlur={onCancel}
      onKeyDown={(event) => event.key === 'Escape' && onCancel()}
    >
      <option value='' disabled>{roles.isPending ? 'Loading roles…' : 'Choose a role'}</option>
      {options.map((role) => <option key={role} value={role}>{role}</option>)}
    </select>
  )
}
