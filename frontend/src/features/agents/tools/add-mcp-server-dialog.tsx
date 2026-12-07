import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CircleCheck, CircleX, Plus, RefreshCw, Server, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { StatusBadge } from '@/components/ui/status-badge'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { IconTile, SegmentedFilter } from '@/features/intelligence/lake-kit'
import { TableCard } from '@/features/monitoring/components/lake-kit'
import { cn } from '@/lib/utils'
import {
  mcpApi,
  toolPoliciesApi,
  toolsApi,
  type McpAuthMode,
  type McpServer,
  type Tool,
} from '../api'
import { AskFirstCell } from './ask-first-popover'
import {
  EMPTY_SIGN_IN,
  signInBody,
  signInToServer,
  waitForSignIn,
  type SignInDraft,
} from './mcp-sign-in'
import { EFFECT, askText, defaultAsk, mcpEffect } from './tool-model'

import type { HeaderRow } from './mcp-sign-in'
type Tested = { ok: true; tools: Tool[] } | { ok: false; error: string }


/** One of the two "Sign in" cards (frame 13b). */
function SignInCard({
  value,
  checked,
  title,
  hint,
  onSelect,
}: {
  value: McpAuthMode
  checked: boolean
  title: string
  hint: string
  onSelect: (value: McpAuthMode) => void
}) {
  return (
    <button
      type='button'
      role='radio'
      aria-checked={checked}
      onClick={() => onSelect(value)}
      className={cn(
        'flex min-w-0 flex-1 items-start gap-2.5 rounded-lg border px-3 py-2.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring',
        checked ? 'border-lake bg-selected' : 'border-border bg-surface hover:bg-subtle',
      )}
    >
      <span
        aria-hidden='true'
        className={cn(
          'mt-px flex size-3.5 shrink-0 items-center justify-center rounded-full border',
          checked ? 'border-lake bg-lake' : 'border-border-strong bg-surface',
        )}
      >
        {checked ? <span className='size-1.5 rounded-full bg-surface' /> : null}
      </span>
      <span className='flex min-w-0 flex-col gap-0.5'>
        <span className='type-body-medium text-foreground'>{title}</span>
        <span className='truncate type-caption text-ink-secondary'>{hint}</span>
      </span>
    </button>
  )
}

/** Write-only header entry. Saved values are never read back. */
export function AuthHeaderFields({ rows, onChange }: { rows: HeaderRow[]; onChange: (rows: HeaderRow[]) => void }) {
  return (
    <div className='flex flex-col gap-2'>
      {rows.map((row, index) => (
        <div key={index} className='flex gap-2'>
          <Input
            aria-label={`Header ${index + 1} name`}
            placeholder='Authorization'
            value={row.name}
            onChange={(e) => onChange(rows.map((r, i) => (i === index ? { ...r, name: e.target.value } : r)))}
            className='w-2/5'
          />
          <Input
            aria-label={`Header ${index + 1} value`}
            type='password'
            autoComplete='off'
            placeholder='Value'
            value={row.value}
            onChange={(e) => onChange(rows.map((r, i) => (i === index ? { ...r, value: e.target.value } : r)))}
          />
          <Button size='icon-sm' variant='ghost' aria-label={`Remove header ${index + 1}`}
            onClick={() => onChange(rows.filter((_, i) => i !== index))}>
            <Trash2 />
          </Button>
        </div>
      ))}
      {rows.length < 8 ? (
        <Button size='sm' variant='outline' className='self-start'
          onClick={() => onChange([...rows, { name: '', value: '' }])}>
          <Plus />
          Add header
        </Button>
      ) : null}
    </div>
  )
}

/** The "Sign in" choice: OAuth for each person, or one shared token. */
export function SignInFields({
  draft,
  onChange,
  needsClient,
}: {
  draft: SignInDraft
  onChange: (draft: SignInDraft) => void
  needsClient: boolean
}) {
  return (
    <div className='flex flex-col gap-1.5'>
      <Label id='mcp-sign-in'>Sign in</Label>
      <div role='radiogroup' aria-labelledby='mcp-sign-in' className='flex gap-2'>
        <SignInCard value='oauth' checked={draft.mode === 'oauth'} title='OAuth' hint='Each person signs in'
          onSelect={(mode) => onChange({ ...draft, mode })} />
        <SignInCard value='token' checked={draft.mode === 'token'} title='Token' hint='One shared token, stored encrypted'
          onSelect={(mode) => onChange({ ...draft, mode })} />
      </div>
      {draft.mode === 'oauth' ? (
        <>
          <p className='type-caption text-muted-foreground'>With OAuth, a tool acts as the person who approved the call.</p>
          {needsClient ? (
            <div className='mt-1.5 grid grid-cols-2 gap-2'>
              <div className='flex flex-col gap-1.5'>
                <Label htmlFor='mcp-client-id'>Client ID</Label>
                <Input id='mcp-client-id' value={draft.clientId} autoComplete='off'
                  onChange={(e) => onChange({ ...draft, clientId: e.target.value })} />
              </div>
              <div className='flex flex-col gap-1.5'>
                <Label htmlFor='mcp-client-secret'>Client secret (optional)</Label>
                <Input id='mcp-client-secret' type='password' autoComplete='off' value={draft.clientSecret}
                  onChange={(e) => onChange({ ...draft, clientSecret: e.target.value })} />
              </div>
            </div>
          ) : null}
        </>
      ) : (
        <>
          <p className='type-caption text-muted-foreground'>Sent only to this server. Values are stored encrypted and never shown again.</p>
          <AuthHeaderFields rows={draft.headers} onChange={(headers) => onChange({ ...draft, headers })} />
        </>
      )}
    </div>
  )
}

function summary(tools: Tool[]): string {
  const count = { read: 0, write: 0, irreversible: 0 }
  for (const tool of tools) count[mcpEffect(tool.annotations)] += 1
  return `${count.read} read · ${count.write} write · ${count.irreversible} irreversible`
}

/**
 * Frame 13b: add an MCP server in two steps. Connect saves the server, sets
 * how it is signed in to and lists its tools; Choose tools sets which tools
 * agents may call and how they ask. Cancelling removes a half-added server.
 */
export function AddMcpServerDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const client = useQueryClient()
  const [step, setStep] = useState<1 | 2>(1)
  const [name, setName] = useState('')
  const [transport, setTransport] = useState<'http' | 'stdio'>('http')
  const [endpoint, setEndpoint] = useState('')
  const [command, setCommand] = useState('')
  const [signIn, setSignIn] = useState<SignInDraft>(EMPTY_SIGN_IN)
  const [needsClient, setNeedsClient] = useState(false)
  const [server, setServer] = useState<McpServer | null>(null)
  const [tested, setTested] = useState<Tested | null>(null)

  useEffect(() => {
    if (!open) {
      setStep(1); setName(''); setTransport('http'); setEndpoint(''); setCommand('')
      setSignIn(EMPTY_SIGN_IN); setNeedsClient(false); setServer(null); setTested(null)
    }
  }, [open])

  const policies = useQuery({ queryKey: ['tool-policies'], queryFn: () => toolPoliciesApi.list(), enabled: open })
  const policyOf = useMemo(
    () => new Map((policies.data?.policies ?? []).map((policy) => [policy.tool_key, policy])),
    [policies.data?.policies],
  )

  const refresh = () => {
    void client.invalidateQueries({ queryKey: ['mcp-servers'] })
    void client.invalidateQueries({ queryKey: ['tools'] })
  }

  const test = useMutation({
    mutationFn: async (): Promise<Tested> => {
      const fields = {
        name: name.trim(),
        transport,
        ...(transport === 'stdio' ? { endpoint: null, command: command.trim() } : { endpoint: endpoint.trim(), command: null }),
      }
      let saved = server
      saved = saved ? await mcpApi.update(saved.server_id, fields) : await mcpApi.create(fields)
      setServer(saved)
      if (transport === 'http') {
        if (signIn.mode === 'oauth') {
          const probe = await mcpApi.probeOAuth(endpoint.trim())
          if (probe.ok && !probe.dynamic_registration && !signIn.clientId.trim()) {
            setNeedsClient(true)
            return { ok: false, error: 'This server does not let LakeSpace register itself. Enter the client ID its administrator gave you.' }
          }
          if (!probe.ok && !signIn.clientId.trim()) setNeedsClient(true)
        }
        saved = await mcpApi.setSignIn(saved.server_id, signInBody(signIn))
        setServer(saved)
        if (saved.auth_mode === 'oauth' && !saved.signed_in) {
          const how = await signInToServer(saved.server_id)
          if (how === 'redirect' || !(await waitForSignIn(saved.server_id))) {
            return { ok: false, error: 'Sign in to the server to see its tools.' }
          }
        }
      }
      const result = await mcpApi.discover(saved.server_id)
      if (!result.ok) return { ok: false, error: result.error || 'The server could not be reached.' }
      const all = await toolsApi.list()
      return { ok: true, tools: all.tools.filter((tool) => tool.source === `mcp:${saved.server_id}`) }
    },
    onSuccess: (result) => {
      setTested(result)
      refresh()
    },
    onError: (error: Error) => setTested({ ok: false, error: error.message }),
  })

  const cancel = useMutation({
    mutationFn: async () => {
      if (server) await mcpApi.remove(server.server_id)
    },
    onSettled: () => {
      refresh()
      onOpenChange(false)
    },
  })

  const finish = useMutation({
    mutationFn: async () => {
      if (!server) {
        const created = await mcpApi.create({ name: name.trim(), transport, endpoint: null, command: command.trim() })
        return created
      }
      return server
    },
    onSuccess: (saved) => {
      toast.success(`${saved.name} added`)
      refresh()
      onOpenChange(false)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const ready = Boolean(name.trim() && (transport === 'stdio' ? command.trim() : endpoint.trim()))
  const tools = tested?.ok ? tested.tools : []

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : cancel.mutate())}>
      <DialogContent placement='top' className='top-16 gap-0 p-0 sm:max-w-[560px]'>
        <DialogHeader className='flex-row items-center gap-2.5'>
          <IconTile icon={Server} tone='lake' />
          <div className='flex flex-col gap-0.5'>
            <DialogTitle>Add MCP server</DialogTitle>
            <DialogDescription>Agents can call its tools after you choose which ones and how they ask.</DialogDescription>
          </div>
        </DialogHeader>
        <ol aria-label='Steps' className='flex items-center gap-2 px-5 pt-3'>
          <StepMark index={1} label='Connect' current={step === 1} done={step > 1} />
          <span aria-hidden='true' className='h-px w-4 bg-border' />
          <StepMark index={2} label='Choose tools' current={step === 2} done={false} />
        </ol>

        {step === 1 ? (
          <div className='flex flex-col gap-3.5 px-5 pt-3.5 pb-4'>
            <div className='flex flex-col gap-1.5'>
              <Label htmlFor='mcp-name'>Name</Label>
              <Input id='mcp-name' value={name} onChange={(e) => setName(e.target.value)} placeholder='team_tickets' />
            </div>
            <div className='flex flex-col gap-1.5'>
              <Label id='mcp-transport'>Transport</Label>
              <SegmentedFilter label='Transport' value={transport} onChange={setTransport} className='self-start'
                items={[{ value: 'http', label: 'HTTP' }, { value: 'stdio', label: 'Stdio' }]} />
            </div>
            {transport === 'http' ? (
              <div className='flex flex-col gap-1.5'>
                <Label htmlFor='mcp-endpoint'>Server URL</Label>
                <Input id='mcp-endpoint' value={endpoint} onChange={(e) => setEndpoint(e.target.value)}
                  placeholder='https://tools.example.com/mcp' />
              </div>
            ) : (
              <div className='flex flex-col gap-1.5'>
                <Label htmlFor='mcp-command'>Command</Label>
                <Input id='mcp-command' value={command} onChange={(e) => setCommand(e.target.value)}
                  placeholder='npx -y @example/mcp-server' />
                <p className='type-caption text-muted-foreground'>
                  LakeSpace stores a stdio server for reference and does not run it. Serve it over HTTP to use its tools.
                </p>
              </div>
            )}
            {transport === 'http' ? <SignInFields draft={signIn} onChange={setSignIn} needsClient={needsClient} /> : null}
            {transport === 'http' ? (
              tested ? (
                <div
                  role={tested.ok ? 'status' : 'alert'}
                  className={cn('flex items-center gap-2 rounded-lg px-3 py-2.5',
                    tested.ok ? 'bg-status-success-bg' : 'bg-status-danger-bg')}
                >
                  {tested.ok
                    ? <CircleCheck aria-hidden='true' className='size-4 shrink-0 text-status-success' />
                    : <CircleX aria-hidden='true' className='size-4 shrink-0 text-status-danger' />}
                  <div className='flex min-w-0 flex-1 flex-col'>
                    <span className='type-body-medium text-foreground'>
                      {tested.ok ? `Connected · ${tested.tools.length} tools found` : 'Could not connect'}
                    </span>
                    <span className='type-caption text-ink-secondary'>{tested.ok ? summary(tested.tools) : tested.error}</span>
                  </div>
                  <Button size='sm' variant='ghost' disabled={!ready || test.isPending} onClick={() => test.mutate()}>
                    <RefreshCw />
                    Test again
                  </Button>
                </div>
              ) : (
                <div className='flex items-center gap-2 rounded-lg border border-dashed border-border px-3 py-2.5'>
                  <span className='flex-1 type-caption text-muted-foreground'>
                    Test the connection to see the tools this server offers.
                  </span>
                  <Button size='sm' variant='outline' disabled={!ready || test.isPending} onClick={() => test.mutate()}>
                    {test.isPending ? 'Testing…' : 'Test connection'}
                  </Button>
                </div>
              )
            ) : null}
          </div>
        ) : (
          <div className='flex flex-col gap-2 px-5 pt-4 pb-5'>
            <p className='type-caption text-muted-foreground'>
              Choose which tools agents may call and whether they ask first. Irreversible tools stay off until you allow them.
            </p>
            <TableCard>
              <Table className='table-fixed'>
                <TableHeader>
                  <TableRow>
                    <TableHead>Tool</TableHead>
                    <TableHead className='w-[110px]'>Effect</TableHead>
                    <TableHead className='w-[110px]'>Ask first</TableHead>
                    <TableHead className='w-[70px]'>Allowed</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {tools.map((tool) => (
                    <ServerToolRow key={tool.tool_id} tool={tool} policy={policyOf.get(`mcp:${tool.tool_id}`)} compact editable />
                  ))}
                </TableBody>
              </Table>
            </TableCard>
          </div>
        )}

        <DialogFooter>
          {step === 2 ? <Button variant='ghost' onClick={() => setStep(1)}>Back</Button> : null}
          <Button variant='ghost' onClick={() => cancel.mutate()} disabled={cancel.isPending}>Cancel</Button>
          {step === 1 && transport === 'http' ? (
            <Button disabled={!tested?.ok} onClick={() => setStep(2)}>Next</Button>
          ) : (
            <Button disabled={!ready || finish.isPending} onClick={() => finish.mutate()}>Add server</Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function StepMark({ index, label, current, done }: { index: number; label: string; current: boolean; done: boolean }) {
  const active = current || done
  return (
    <li className='flex items-center gap-1.5' aria-current={current ? 'step' : undefined}>
      <span
        className={cn(
          'flex size-4 items-center justify-center rounded-full type-caption tabular-nums',
          active ? 'bg-lake text-white' : 'bg-muted text-ink-secondary',
        )}
      >
        {index}
      </span>
      <span className={cn('type-caption', active ? 'text-foreground' : 'text-ink-secondary')}>{label}</span>
    </li>
  )
}

/**
 * One MCP tool: what it does, its effect, how calls are approved and whether
 * agents may call it. An irreversible tool always asks and starts off.
 */
export function ServerToolRow({
  tool,
  policy,
  editable,
  compact,
}: {
  tool: Tool
  policy?: import('../api').ToolPolicy
  editable: boolean
  compact?: boolean
}) {
  const client = useQueryClient()
  const effect = mcpEffect(tool.annotations)
  const key = `mcp:${tool.tool_id}`
  const allowed = tool.is_enabled && (effect === 'irreversible' ? policy?.allowed === true : policy?.allowed !== false)
  const allow = useMutation({
    mutationFn: (next: boolean) =>
      toolPoliciesApi.set(key, {
        allowed: next,
        ask_mode: effect === 'irreversible' ? 'every_time' : policy?.ask_mode ?? defaultAsk(effect),
        approver_roles: policy?.approver_roles ?? [],
      }),
    onSuccess: () => void client.invalidateQueries({ queryKey: ['tool-policies'] }),
    onError: (error: Error) => toast.error(error.message),
  })
  return (
    <TableRow>
      <TableCell className='truncate type-body-medium' title={tool.name}>{tool.name}</TableCell>
      {compact ? null : <TableCell className='truncate' title={tool.description}>{tool.description}</TableCell>}
      <TableCell><StatusBadge tone={EFFECT[effect].tone}>{EFFECT[effect].label}</StatusBadge></TableCell>
      <TableCell>
        <AskFirstCell
          toolKey={key}
          name={tool.name}
          description={tool.description}
          label={askText(effect, policy, 'mcp')}
          policy={policy}
          defaultMode={defaultAsk(effect)}
          allowed={allowed}
          editable={editable}
          locked={effect === 'irreversible'}
        />
      </TableCell>
      <TableCell>
        <Switch
          aria-label={`Allow ${tool.name}`}
          checked={allowed}
          disabled={!editable || !tool.is_enabled || allow.isPending}
          title={tool.is_enabled ? undefined : 'The server no longer offers this tool'}
          onCheckedChange={(next) => allow.mutate(next)}
        />
      </TableCell>
    </TableRow>
  )
}
