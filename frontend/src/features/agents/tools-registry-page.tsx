import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link2, Plug, Plus, RefreshCw, Server, Trash2, Wrench } from 'lucide-react'
import { toast } from 'sonner'
import { useAuthStore } from '@/stores/auth-store'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { PageHeader } from '@/components/ui/page-header'
import { Badge } from '@/components/ui/badge'
import { StateBadge, StatusBadge } from '@/components/ui/status-badge'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { ContextChip, IconTile, ListRow, ListRows, SectionHeading, SkeletonListRows, toneFor } from '@/features/intelligence/lake-kit'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { mcpApi, toolsApi, type McpServer, type Tool } from './api'

const TRANSPORT_LABEL: Record<string, string> = { http: 'HTTP', sse: 'SSE', stdio: 'Stdio' }

export function ToolsRegistryPage() {
  const [tab, setTab] = useState('tools')
  const [adding, setAdding] = useState(false)
  const canManage = useAuthStore((state) => state.auth.user?.activeRole === 'ACCOUNTADMIN')
  const toolsQuery = useQuery({ queryKey: ['tools'], queryFn: () => toolsApi.list() })
  const serversQuery = useQuery({ queryKey: ['mcp-servers'], queryFn: () => mcpApi.list() })
  const toolCount = (toolsQuery.data?.tools ?? []).filter((tool) => tool.source !== 'builtin').length

  return (
    <>
      <Header fixed />
      <Main fixed fluid className='p-0'>
        <PageHeader
          className='shrink-0 px-5 pt-4 pb-2.5'
          title='Tools'
          description='Tools agents get from connected MCP servers, and the servers that provide them.'
          actions={canManage ? (
            <Button
              onClick={() => {
                setTab('mcp')
                setAdding(true)
              }}
            >
              <Plus />
              Add MCP server
            </Button>
          ) : undefined}
        />

        <Tabs value={tab} onValueChange={setTab} className='flex min-h-0 flex-1 flex-col gap-0'>
          <TabsList className='h-8 w-full max-w-full shrink-0 justify-start gap-[18px] overflow-x-auto px-5 [scrollbar-width:none] [&>[role=tab]]:flex-none'>
            <TabsTrigger value='tools'>
              Tools
              {toolsQuery.data ? <span className='type-caption text-muted-foreground tabular-nums'>{toolCount}</span> : null}
            </TabsTrigger>
            <TabsTrigger value='mcp'>
              MCP servers
              {serversQuery.data ? (
                <span className='type-caption text-muted-foreground tabular-nums'>{serversQuery.data.servers.length}</span>
              ) : null}
            </TabsTrigger>
          </TabsList>
          <div className='min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-4'>
            <TabsContent value='tools'>
              <ToolsList />
            </TabsContent>
            <TabsContent value='mcp'>
              <McpServers open={adding} setOpen={setAdding} />
            </TabsContent>
          </div>
        </Tabs>
      </Main>
    </>
  )
}

function ToolsList() {
  const queryClient = useQueryClient()
  const user = useAuthStore((state) => state.auth.user)
  const toolsQuery = useQuery({ queryKey: ['tools'], queryFn: () => toolsApi.list() })

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      toolsApi.toggle(id, enabled),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['tools'] }),
    onError: (e: Error) => toast.error(e.message),
  })

  if (toolsQuery.isLoading) return <SkeletonListRows count={4} label='Loading tools' />
  if (toolsQuery.isError) return (
    <EmptyState variant='error' title='Could not load tools' description={toolsQuery.error.message}
      action={<Button variant='outline' onClick={() => toolsQuery.refetch()}>Retry</Button>} />
  )

  const tools = (toolsQuery.data?.tools ?? []).filter(
    (tool) => tool.source !== 'builtin'
  )
  if (tools.length === 0) {
    return (
      <EmptyState
        icon={Wrench}
        title='No tools registered'
        description='Connect an MCP server and discover its tools to add them here'
      />
    )
  }

  return (
    <div className='flex flex-col gap-3'>
      <SectionHeading
        title='Connected tools'
        count={tools.length}
        description='Choose which tools agents may call. What each tool does is what its server says.'
      />
      <div className='overflow-hidden rounded-xl border border-border'>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className='w-[220px]'>Tool</TableHead>
              <TableHead>What it does</TableHead>
              <TableHead className='w-[110px]'>Source</TableHead>
              <TableHead className='w-[220px]'>What the server says</TableHead>
              <TableHead className='w-[90px]'>Allowed</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {tools.map((tool) => (
              <TableRow key={tool.tool_id}>
                <TableCell className='font-mono text-xs font-medium'>{tool.name}</TableCell>
                <TableCell className='max-w-0 truncate whitespace-nowrap' title={tool.description}>
                  {tool.description}
                </TableCell>
                <TableCell>
                  <Badge variant='secondary'>{tool.source.startsWith('mcp:') ? 'MCP' : tool.source}</Badge>
                </TableCell>
                <TableCell>{tool.source.startsWith('mcp:') ? <ServerHints tool={tool} /> : null}</TableCell>
                <TableCell>
                  <Switch
                    checked={tool.is_enabled}
                    disabled={toggle.isPending || (tool.owner_name !== user?.username && user?.activeRole !== 'ACCOUNTADMIN')}
                    onCheckedChange={(v) => toggle.mutate({ id: tool.tool_id, enabled: v })}
                    aria-label={`Enable ${tool.name}`}
                  />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  )
}

/**
 * What the MCP server says about a tool. The hints are the server's own,
 * unverified claims: shown so an administrator can decide whether to keep the
 * tool on. They do not change how a call runs.
 */
function ServerHints({ tool }: { tool: Tool }) {
  const hints = tool.annotations ?? {}
  let label: string
  if (hints.destructiveHint === true) label = 'May delete or overwrite data'
  else if (hints.readOnlyHint === true) label = 'Only reads'
  else if (hints.readOnlyHint === false) label = 'Changes data'
  else label = 'Not described'
  return (
    <span className='flex flex-wrap items-center gap-x-1.5 gap-y-1 type-caption text-muted-foreground'>
      <span className='sr-only'>The server says:</span>
      <StatusBadge
        tone={hints.destructiveHint === true ? 'danger' : hints.readOnlyHint === true ? 'neutral' : hints.readOnlyHint === false ? 'warning' : 'neutral'}
      >
        {label}
      </StatusBadge>
    </span>
  )
}

type HeaderRow = { name: string; value: string }

function headerMap(rows: HeaderRow[]): Record<string, string> {
  return Object.fromEntries(
    rows.filter((row) => row.name.trim()).map((row) => [row.name.trim(), row.value]),
  )
}

/** Write-only header entry. Saved values are never read back. */
function AuthHeaderFields({
  rows,
  onChange,
}: {
  rows: HeaderRow[]
  onChange: (rows: HeaderRow[]) => void
}) {
  return (
    <div className='space-y-2'>
      {rows.map((row, index) => (
        <div key={index} className='flex gap-2'>
          <Input
            aria-label={`Header ${index + 1} name`}
            placeholder='Authorization'
            value={row.name}
            onChange={(e) =>
              onChange(rows.map((r, i) => (i === index ? { ...r, name: e.target.value } : r)))
            }
            className='w-2/5'
          />
          <Input
            aria-label={`Header ${index + 1} value`}
            type='password'
            autoComplete='off'
            placeholder='Value'
            value={row.value}
            onChange={(e) =>
              onChange(rows.map((r, i) => (i === index ? { ...r, value: e.target.value } : r)))
            }
          />
          <Button
            size='icon'
            variant='ghost'
            aria-label={`Remove header ${index + 1}`}
            onClick={() => onChange(rows.filter((_, i) => i !== index))}
          >
            <Trash2 className='size-4' />
          </Button>
        </div>
      ))}
      {rows.length < 8 ? (
        <Button
          size='sm'
          variant='outline'
          onClick={() => onChange([...rows, { name: '', value: '' }])}
        >
          <Plus className='size-3.5' />
          Add header
        </Button>
      ) : null}
    </div>
  )
}

function McpServers({ open, setOpen }: { open: boolean; setOpen: (open: boolean) => void }) {
  const queryClient = useQueryClient()
  const canManage = useAuthStore((state) => state.auth.user?.activeRole === 'ACCOUNTADMIN')
  const [draft, setDraft] = useState({
    name: '',
    description: '',
    transport: 'http' as 'http' | 'sse' | 'stdio',
    endpoint: '',
    command: '',
  })
  const [headers, setHeaders] = useState<HeaderRow[]>([])
  const [editing, setEditing] = useState<McpServer | null>(null)
  const [replacement, setReplacement] = useState<HeaderRow[]>([])

  const serversQuery = useQuery({
    queryKey: ['mcp-servers'],
    queryFn: () => mcpApi.list(),
  })

  const create = useMutation({
    mutationFn: () =>
      mcpApi.create({
        name: draft.name.trim(),
        description: draft.description.trim(),
        transport: draft.transport,
        ...(draft.transport === 'stdio'
          ? { endpoint: null, command: draft.command.trim() }
          : { endpoint: draft.endpoint.trim() || null }),
        ...(draft.transport !== 'stdio' && Object.keys(headerMap(headers)).length
          ? { auth_headers: headerMap(headers) }
          : {}),
      }),
    onSuccess: () => {
      toast.success('MCP server added')
      setOpen(false)
      setDraft({ name: '', description: '', transport: 'http', endpoint: '', command: '' })
      setHeaders([])
      queryClient.invalidateQueries({ queryKey: ['mcp-servers'] })
    },
    onError: (e: Error) => toast.error(e.message),
  })

  const discover = useMutation({
    mutationFn: (id: string) => mcpApi.discover(id),
    onSuccess: (result) => {
      if (result.ok) {
        toast.success(`Connected: ${result.tools_discovered} tool(s) discovered`)
        queryClient.invalidateQueries({ queryKey: ['tools'] })
      } else {
        toast.error(result.error || 'Discovery failed')
      }
      queryClient.invalidateQueries({ queryKey: ['mcp-servers'] })
    },
    onError: (e: Error) => toast.error(e.message),
  })

  const saveHeaders = useMutation({
    mutationFn: ({ id, values }: { id: string; values: Record<string, string> }) =>
      mcpApi.update(id, { auth_headers: values }),
    onSuccess: (server) => {
      toast.success(
        server.auth_header_names?.length ? 'Auth headers saved' : 'Auth headers removed',
      )
      setEditing(null)
      setReplacement([])
      queryClient.invalidateQueries({ queryKey: ['mcp-servers'] })
    },
    onError: (e: Error) => toast.error(e.message),
  })

  const remove = useMutation({
    mutationFn: (id: string) => mcpApi.remove(id),
    onSuccess: () => {
      toast.success('Server removed')
      queryClient.invalidateQueries({ queryKey: ['mcp-servers'] })
      queryClient.invalidateQueries({ queryKey: ['tools'] })
    },
    onError: (e: Error) => toast.error(e.message),
  })

  const servers = serversQuery.data?.servers ?? []

  return (
    <div className='flex flex-col gap-3'>
      <SectionHeading
        title='MCP servers'
        description={canManage ? 'Connections that supply tools to agents.' : 'Managing MCP connectors requires the active ACCOUNTADMIN role.'}
      />

      {serversQuery.isLoading ? (
        <SkeletonListRows count={3} label='Loading MCP servers' />
      ) : serversQuery.isError ? (
        <EmptyState variant='error' title='Could not load MCP servers' description={serversQuery.error.message}
          action={<Button variant='outline' onClick={() => serversQuery.refetch()}>Retry</Button>} />
      ) : servers.length === 0 ? (
        <EmptyState
          icon={Plug}
          title='No MCP servers'
          description='Internal connectors appear here after an administrator adds them.'
          action={
            canManage ? <Button variant='outline' onClick={() => setOpen(true)}>
              <Plus className='size-4' />
              Add MCP server
            </Button> : undefined
          }
        />
      ) : (
        <ListRows role='list' aria-label='MCP servers'>
          {servers.map((server) => (
            <ListRow
              key={server.server_id}
              role='listitem'
              tile={<IconTile icon={Server} tone={server.is_active ? toneFor(server.server_id) : 'slate'} />}
              name={server.name}
              description={
                [
                  canManage ? server.endpoint || server.command || server.description : server.description,
                  canManage && server.auth_header_names?.length
                    ? `Auth headers: ${server.auth_header_names.join(', ')} (values hidden)`
                    : '',
                ].filter(Boolean).join(' · ') || undefined
              }
              nameWidth={420}
              chip={<ContextChip icon={Link2} label='Transport' value={TRANSPORT_LABEL[server.transport] ?? server.transport} />}
              end={
                <>
                  {server.last_status ? <StateBadge status={server.last_status} /> : null}
                  {canManage ? (
                    <>
                      {server.transport !== 'stdio' ? (
                        <Button
                          size='sm'
                          variant='ghost'
                          onClick={() => {
                            setEditing(server)
                            setReplacement([{ name: '', value: '' }])
                          }}
                        >
                          Auth headers
                        </Button>
                      ) : null}
                      <Button
                        size='sm'
                        variant='outline'
                        disabled={discover.isPending}
                        onClick={() => discover.mutate(server.server_id)}
                      >
                        <RefreshCw />
                        Discover
                      </Button>
                      <Button
                        size='icon-sm'
                        variant='ghost'
                        onClick={() => remove.mutate(server.server_id)}
                        aria-label={`Remove ${server.name}`}
                      >
                        <Trash2 />
                      </Button>
                    </>
                  ) : null}
                </>
              }
            />
          ))}
        </ListRows>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent placement='top' className='top-16 sm:max-w-[560px]'>
          <DialogHeader>
            <DialogTitle>Add MCP server</DialogTitle>
          </DialogHeader>
          <div className='space-y-4'>
            <div className='space-y-2'>
              <Label htmlFor='mcp-name'>Name</Label>
              <Input
                id='mcp-name'
                value={draft.name}
                onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                placeholder='Internal tools'
              />
            </div>
            <div className='space-y-2'>
              <Label>Transport</Label>
              <Select
                value={draft.transport}
                onValueChange={(v) =>
                  setDraft((d) => ({ ...d, transport: v as typeof draft.transport }))
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value='http'>HTTP (Streamable)</SelectItem>
                  <SelectItem value='sse'>SSE (legacy)</SelectItem>
                  <SelectItem value='stdio'>stdio (not executed)</SelectItem>
                </SelectContent>
              </Select>
              {draft.transport === 'stdio' ? (
                <p className='text-xs text-warning-strong'>
                  stdio servers are stored for reference only. LakeSpace does not run local
                  commands; expose the server over HTTP to discover its tools.
                </p>
              ) : null}
            </div>
            {draft.transport === 'stdio' ? (
              <div className='space-y-2'>
                <Label htmlFor='mcp-command'>Command</Label>
                <Input
                  id='mcp-command'
                  value={draft.command}
                  onChange={(e) => setDraft((d) => ({ ...d, command: e.target.value }))}
                  placeholder='npx -y @example/mcp-server'
                />
              </div>
            ) : (
              <div className='space-y-2'>
                <Label htmlFor='mcp-endpoint'>Endpoint URL</Label>
                <Input
                  id='mcp-endpoint'
                  value={draft.endpoint}
                  onChange={(e) => setDraft((d) => ({ ...d, endpoint: e.target.value }))}
                  placeholder='https://tools.example.com/mcp'
                />
              </div>
            )}
            {draft.transport !== 'stdio' ? (
              <div className='space-y-2'>
                <Label>Auth headers (optional)</Label>
                <p className='text-xs text-muted-foreground'>
                  Sent only to this endpoint. Values are stored encrypted and never shown again.
                </p>
                <AuthHeaderFields rows={headers} onChange={setHeaders} />
              </div>
            ) : null}
            <div className='space-y-2'>
              <Label htmlFor='mcp-desc'>Description</Label>
              <Input
                id='mcp-desc'
                value={draft.description}
                onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant='outline' onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              disabled={
                !draft.name.trim() ||
                !(draft.transport === 'stdio' ? draft.command.trim() : draft.endpoint.trim()) ||
                create.isPending
              }
              onClick={() => create.mutate()}
            >
              Add server
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={editing !== null}
        onOpenChange={(value) => {
          if (!value) setEditing(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Auth headers for {editing?.name}</DialogTitle>
          </DialogHeader>
          <div className='space-y-3'>
            <p className='text-sm text-muted-foreground'>
              {editing?.auth_header_names?.length
                ? `Saved: ${editing.auth_header_names.join(', ')}. Saved values are never shown. Saving replaces every saved header.`
                : 'No headers are saved. Values are stored encrypted and sent only to this endpoint.'}
            </p>
            <AuthHeaderFields rows={replacement} onChange={setReplacement} />
          </div>
          <DialogFooter>
            {editing?.auth_header_names?.length ? (
              <Button
                variant='outline'
                disabled={saveHeaders.isPending}
                onClick={() => editing && saveHeaders.mutate({ id: editing.server_id, values: {} })}
              >
                Remove all headers
              </Button>
            ) : null}
            <Button
              disabled={saveHeaders.isPending || Object.keys(headerMap(replacement)).length === 0}
              onClick={() =>
                editing &&
                saveHeaders.mutate({ id: editing.server_id, values: headerMap(replacement) })
              }
            >
              Save headers
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
