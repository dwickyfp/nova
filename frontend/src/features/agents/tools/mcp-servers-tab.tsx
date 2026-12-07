import { useMemo, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Link2, MoreHorizontal, Plug, Plus, Server } from 'lucide-react'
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { EmptyState } from '@/components/ui/empty-state'
import { StatusBadge } from '@/components/ui/status-badge'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import {
  ContextChip,
  IconTile,
  ListRow,
  ListRows,
  SectionHeading,
  SkeletonListRows,
  toneFor,
} from '@/features/intelligence/lake-kit'
import { TableCard } from '@/features/monitoring/components/lake-kit'
import { mcpApi, type McpServer, type Tool, type ToolPolicyList } from '../api'
import { ServerToolRow, SignInFields } from './add-mcp-server-dialog'
import {
  EMPTY_SIGN_IN,
  signInBody,
  signInToServer,
  waitForSignIn,
  type SignInDraft,
} from './mcp-sign-in'
import { mcpRunName, usageOf } from './tool-model'

const TRANSPORT_LABEL: Record<string, string> = { http: 'HTTP', sse: 'SSE', stdio: 'Stdio' }

type Health = { tone: 'success' | 'warning' | 'danger' | 'neutral'; label: string }

function health(server: McpServer, errors: number | null): Health {
  if (!server.is_active) return { tone: 'neutral', label: 'Off' }
  if (server.last_status === 'error') return { tone: 'danger', label: 'Unreachable' }
  if (errors) return { tone: 'warning', label: 'Degraded' }
  if (server.last_status === 'connected') return { tone: 'success', label: 'Connected' }
  return { tone: 'neutral', label: 'Not tested' }
}

/**
 * Frame 13: the MCP servers that supply tools, each with its tools, calls and
 * errors over seven days and its state, then the tools of the chosen server.
 */
export function McpServersTab({
  servers,
  tools,
  policies,
  loading,
  error,
  retry,
  canManage,
  onAdd,
}: {
  servers: McpServer[]
  tools: Tool[]
  policies: ToolPolicyList | undefined
  loading: boolean
  error: Error | null
  retry: () => void
  canManage: boolean
  onAdd: () => void
}) {
  const client = useQueryClient()
  const [chosen, setChosen] = useState<string | null>(null)
  const [settings, setSettings] = useState<McpServer | null>(null)
  const usage = usageOf(policies?.stats)
  const policyOf = useMemo(
    () => new Map((policies?.policies ?? []).map((policy) => [policy.tool_key, policy])),
    [policies?.policies],
  )
  const toolsOf = (server: McpServer) => tools.filter((tool) => tool.source === `mcp:${server.server_id}`)
  const selected = servers.find((server) => server.server_id === chosen) ?? servers[0]

  const refresh = () => {
    void client.invalidateQueries({ queryKey: ['mcp-servers'] })
    void client.invalidateQueries({ queryKey: ['tools'] })
  }
  const toggle = useMutation({
    mutationFn: ({ id, on }: { id: string; on: boolean }) => mcpApi.update(id, { is_active: on }),
    onSuccess: refresh,
    onError: (e: Error) => toast.error(e.message),
  })
  const discover = useMutation({
    mutationFn: (id: string) => mcpApi.discover(id),
    onSuccess: (result) => {
      if (result.ok) toast.success(`Connected · ${result.tools_discovered} tools found`)
      else toast.error(result.error || 'The server could not be reached')
      refresh()
    },
    onError: (e: Error) => toast.error(e.message),
  })
  const remove = useMutation({
    mutationFn: (id: string) => mcpApi.remove(id),
    onSuccess: () => {
      toast.success('Server removed')
      refresh()
    },
    onError: (e: Error) => toast.error(e.message),
  })
  const signIn = useMutation({
    mutationFn: async (id: string) => {
      if ((await signInToServer(id)) === 'window' && (await waitForSignIn(id))) toast.success('Signed in')
    },
    onSettled: refresh,
    onError: (e: Error) => toast.error(e.message),
  })
  const signOut = useMutation({
    mutationFn: (id: string) => mcpApi.signOut(id),
    onSuccess: () => {
      toast.success('Signed out')
      refresh()
    },
    onError: (e: Error) => toast.error(e.message),
  })

  if (loading) return <SkeletonListRows count={3} label='Loading MCP servers' />
  if (error) {
    return (
      <EmptyState variant='error' title='Could not load MCP servers' description={error.message}
        action={<Button variant='outline' onClick={retry}>Retry</Button>} />
    )
  }
  if (!servers.length) {
    return (
      <EmptyState
        icon={Plug}
        title='No MCP servers'
        description={canManage ? 'Add a server to give agents its tools.' : 'Servers appear here after an administrator adds them.'}
        action={canManage ? <Button variant='outline' onClick={onAdd}><Plus />Add MCP server</Button> : undefined}
      />
    )
  }

  const selectedTools = selected ? toolsOf(selected) : []

  return (
    <div className='flex flex-col gap-5'>
      <ListRows role='list' aria-label='MCP servers'>
        {servers.map((server) => {
          const own = toolsOf(server)
          const calls = usage && server.is_active
            ? own.reduce((sum, tool) => sum + (usage.calls.get(mcpRunName(tool))?.calls ?? 0), 0)
            : null
          const errors = usage && server.is_active
            ? own.reduce((sum, tool) => sum + (usage.calls.get(mcpRunName(tool))?.errors ?? 0), 0)
            : null
          const state = health(server, errors)
          const oauth = server.auth_mode === 'oauth'
          return (
            <ListRow
              key={server.server_id}
              role='listitem'
              aria-current={server.server_id === selected?.server_id ? 'true' : undefined}
              onClick={() => setChosen(server.server_id)}
              tile={<IconTile icon={Server} tone={server.is_active ? toneFor(server.server_id) : 'slate'} />}
              name={server.name}
              description={server.description || undefined}
              nameWidth={280}
              chip={<ContextChip icon={Link2} label='Transport'
                value={TRANSPORT_LABEL[server.transport] ?? server.transport} />}
              statWidth={72}
              stats={[
                { label: 'Tools', value: own.length },
                { label: 'Calls · 7 d', value: calls ?? '—' },
                { label: 'Errors', value: errors ?? '—' },
              ]}
              end={
                <>
                  {oauth && server.is_active && server.signed_in === false ? (
                    <Button size='sm' variant='outline' disabled={signIn.isPending}
                      onClick={() => signIn.mutate(server.server_id)}>
                      Sign in
                    </Button>
                  ) : null}
                  <StatusBadge tone={state.tone}>{state.label}</StatusBadge>
                  <Switch
                    aria-label={`Use ${server.name}`}
                    checked={server.is_active}
                    disabled={!canManage || toggle.isPending}
                    onCheckedChange={(on) => toggle.mutate({ id: server.server_id, on })}
                  />
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button size='icon-sm' variant='ghost' aria-label={`More for ${server.name}`}>
                        <MoreHorizontal />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align='end'>
                      {canManage ? (
                        <DropdownMenuItem disabled={discover.isPending || server.transport === 'stdio'}
                          onSelect={() => discover.mutate(server.server_id)}>
                          Test connection
                        </DropdownMenuItem>
                      ) : null}
                      {canManage && server.transport !== 'stdio' ? (
                        <DropdownMenuItem onSelect={() => setSettings(server)}>Sign-in settings</DropdownMenuItem>
                      ) : null}
                      {oauth && server.signed_in ? (
                        <DropdownMenuItem onSelect={() => signOut.mutate(server.server_id)}>Sign out of {server.name}</DropdownMenuItem>
                      ) : oauth ? (
                        <DropdownMenuItem onSelect={() => signIn.mutate(server.server_id)}>Sign in to {server.name}</DropdownMenuItem>
                      ) : null}
                      {canManage ? (
                        <>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem variant='destructive' onSelect={() => remove.mutate(server.server_id)}>
                            Remove server
                          </DropdownMenuItem>
                        </>
                      ) : null}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </>
              }
            />
          )
        })}
      </ListRows>

      {selected ? (
        <div className='flex flex-col gap-3'>
          <SectionHeading
            title={`Tools on ${selected.name}`}
            count={selectedTools.length}
            description='Choose which tools agents may call and whether they ask first.'
          />
          <TableCard className='md:[&_[data-slot=table-container]]:max-h-[166px] md:[&_thead]:sticky md:[&_thead]:top-0 md:[&_thead]:z-10 md:[&_thead]:bg-surface'>
            <Table className='table-fixed'>
              <TableHeader>
                <TableRow>
                  <TableHead className='w-[220px]'>Tool</TableHead>
                  <TableHead>What it does</TableHead>
                  <TableHead className='w-[110px]'>Effect</TableHead>
                  <TableHead className='w-[100px]'>Ask first</TableHead>
                  <TableHead className='w-[80px]'>Allowed</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {selectedTools.length ? selectedTools.map((tool) => (
                  <ServerToolRow key={tool.tool_id} tool={tool} policy={policyOf.get(`mcp:${tool.tool_id}`)}
                    editable={canManage} />
                )) : (
                  <TableRow>
                    <TableCell colSpan={5} className='text-muted-foreground'>
                      {selected.transport === 'stdio'
                        ? 'LakeSpace does not run stdio servers, so their tools are not listed.'
                        : 'No tools yet. Test the connection to list them.'}
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </TableCard>
        </div>
      ) : null}

      {settings ? <SignInSettingsDialog server={settings} onClose={() => setSettings(null)} /> : null}
    </div>
  )
}

/** Change how an existing server is signed in to (administrators). */
function SignInSettingsDialog({ server, onClose }: { server: McpServer; onClose: () => void }) {
  const client = useQueryClient()
  const [draft, setDraft] = useState<SignInDraft>({
    ...EMPTY_SIGN_IN,
    mode: server.auth_mode === 'token' ? 'token' : 'oauth',
    clientId: server.oauth?.registration === 'manual' ? server.oauth.client_id ?? '' : '',
  })
  const save = useMutation({
    mutationFn: () => mcpApi.setSignIn(server.server_id, signInBody(draft)),
    onSuccess: () => {
      toast.success('Sign-in saved')
      void client.invalidateQueries({ queryKey: ['mcp-servers'] })
      onClose()
    },
    onError: (e: Error) => toast.error(e.message),
  })
  const saved = server.auth_mode === 'token' && server.auth_header_names?.length
    ? `Saved headers: ${server.auth_header_names.join(', ')}. Values are never shown; saving new ones replaces them.`
    : server.oauth?.issuer
      ? `Signs in at ${server.oauth.issuer}${server.oauth.registration === 'dynamic' ? ', registered automatically' : ''}.`
      : null
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent placement='top' className='top-16 sm:max-w-[560px]'>
        <DialogHeader>
          <DialogTitle>Sign-in for {server.name}</DialogTitle>
          <DialogDescription>{saved ?? 'Choose how LakeSpace signs in to this server.'}</DialogDescription>
        </DialogHeader>
        <SignInFields draft={draft} onChange={setDraft} needsClient={server.oauth?.registration === 'manual'} />
        <DialogFooter>
          <Button variant='ghost' onClick={onClose}>Cancel</Button>
          <Button disabled={save.isPending} onClick={() => save.mutate()}>Save sign-in</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
