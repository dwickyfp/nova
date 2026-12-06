import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import {
  ChartColumn,
  Globe,
  Layers,
  Plus,
  ScanSearch,
  Server,
  SquareFunction,
  Terminal,
  Wrench,
  type LucideIcon,
} from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { StatusBadge } from '@/components/ui/status-badge'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { WebSearchStatus } from '@/features/ai-providers/web-search-key-control'
import { SegmentedFilter } from '@/features/intelligence/lake-kit'
import { Callout, TableCard, ToolbarSearch } from '@/features/monitoring/components/lake-kit'
import { api } from '@/lib/api-client'
import {
  customToolsApi,
  mcpApi,
  toolPoliciesApi,
  toolsApi,
  type AgentCreateInput,
  type CustomTool,
  type ToolPolicy,
} from '../api'
import { CustomToolEditorDialog, type CustomToolDraft } from './custom-tool-editor'
import { mcpEffect } from '../tools/tool-model'

type SetDraft = <K extends keyof AgentCreateInput>(key: K, value: AgentCreateInput[K]) => void

/** Tools a user agent may bundle; authoring tools stay with Astro. */
const BUNDLEABLE = new Set([
  'semantic_query', 'semantic_search', 'data_to_chart', 'dashboard_build', 'diagnose_change',
  'ml_execute', 'ai_search', 'feature_lookup', 'semantic_view_query', 'web_search', 'knowledge_propose',
])

export type Effect = 'read' | 'write' | 'irreversible'

const EFFECT: Record<Effect, { tone: 'neutral' | 'warning' | 'danger'; label: string }> = {
  read: { tone: 'neutral', label: 'Read' },
  write: { tone: 'warning', label: 'Write' },
  irreversible: { tone: 'danger', label: 'Irreversible' },
}

const ICONS: Record<string, LucideIcon> = {
  semantic_query: Layers, semantic_view_query: Layers, semantic_search: Layers,
  data_to_chart: ChartColumn, dashboard_build: ChartColumn, ai_search: ScanSearch,
  web_search: Globe, ml_execute: Terminal, diagnose_change: Terminal, feature_lookup: Layers,
}

/** "Ask first" as the person reads it, from the admin's policy or the default. */
function askLabel(effect: Effect, policy?: ToolPolicy): string {
  if (policy?.allowed === false || (effect === 'irreversible' && !policy)) return 'Not allowed'
  // An irreversible tool an admin allowed always asks.
  if (effect === 'irreversible') return 'Every time'
  const mode = policy?.ask_mode ?? (effect === 'read' ? 'never' : 'every_time')
  return mode === 'never' ? 'No' : mode === 'once_per_chat' ? 'Once per chat' : 'Every time'
}

type Row = {
  key: string
  name: string
  from: string
  description: string
  effect: Effect
  ask: string
  blocked: boolean
  icon: LucideIcon
  custom?: CustomTool
}

/**
 * Configuration › Tools (frame 11b): every tool this agent could use, where it
 * comes from, what it changes and whether the person is asked first. "Ask
 * first" and "Not allowed" come from the admin's tool policy (Tools page).
 */
export function AgentToolsConfig({ draft, set }: { draft: AgentCreateInput; set: SetDraft }) {
  const client = useQueryClient()
  const [search, setSearch] = useState('')
  const [scope, setScope] = useState<'enabled' | 'all'>('enabled')
  const [editor, setEditor] = useState<{ initial: CustomTool | null } | null>(null)
  const tools = useQuery({ queryKey: ['tools'], queryFn: () => toolsApi.list() })
  const servers = useQuery({ queryKey: ['mcp-servers'], queryFn: () => mcpApi.list() })
  const custom = useQuery({ queryKey: ['custom-tools'], queryFn: () => customToolsApi.list() })
  const policies = useQuery({ queryKey: ['tool-policies'], queryFn: () => toolPoliciesApi.list() })
  const webSearch = useQuery({
    queryKey: ['ai', 'web-search'],
    queryFn: () => api.get<WebSearchStatus>('/ai/web-search'),
  })
  const selected = useMemo(() => new Set<string>(draft.default_tools ?? []), [draft.default_tools])

  const rows = useMemo<Row[]>(() => {
    const policyOf = new Map((policies.data?.policies ?? []).map((p) => [p.tool_key, p]))
    const builtinEffect = new Map((policies.data?.builtins ?? []).map((b) => [b.name, b.effect]))
    const serverName = new Map((servers.data?.servers ?? []).map((s) => [`mcp:${s.server_id}`, s.name]))
    const out: Row[] = []
    for (const tool of tools.data?.tools ?? []) {
      if (tool.source === 'builtin' && BUNDLEABLE.has(tool.name)) {
        const effect: Effect = builtinEffect.get(tool.name) === 'write' ? 'write' : 'read'
        const policy = policyOf.get(`builtin:${tool.name}`)
        out.push({
          key: tool.name, name: tool.name, from: 'Built-in', description: tool.description,
          effect, ask: askLabel(effect, policy), blocked: policy?.allowed === false,
          icon: ICONS[tool.name] ?? Wrench,
        })
      } else if (tool.source.startsWith('mcp:') && tool.is_enabled) {
        const effect = mcpEffect(tool.annotations)
        const policy = policyOf.get(`mcp:${tool.tool_id}`)
        out.push({
          key: `mcp:${tool.tool_id}`, name: tool.name, from: serverName.get(tool.source) ?? 'MCP',
          description: tool.description, effect, ask: askLabel(effect, policy),
          blocked: policy?.allowed === false || (effect === 'irreversible' && !policy),
          icon: Server,
        })
      }
    }
    if (!out.some((row) => row.key === 'web_search')) {
      out.push({
        key: 'web_search', name: 'web_search', from: 'Built-in',
        description: 'Search the public web for current facts, with sources',
        effect: 'read', ask: askLabel('read', policyOf.get('builtin:web_search')),
        blocked: policyOf.get('builtin:web_search')?.allowed === false, icon: Globe,
      })
    }
    for (const tool of custom.data?.tools ?? []) {
      out.push({
        key: `custom:${tool.name}`, name: tool.name, from: 'Custom', description: tool.description,
        effect: 'write', ask: 'Every time', blocked: false, icon: SquareFunction, custom: tool,
      })
    }
    return out
  }, [tools.data, servers.data, custom.data, policies.data])

  const enabled = rows.filter((row) => selected.has(row.key))
  const shown = (scope === 'enabled' ? enabled : rows).filter((row) =>
    !search || `${row.name} ${row.description}`.toLowerCase().includes(search.toLowerCase()))

  const toggle = (key: string, on: boolean) => {
    const next = new Set(selected)
    if (on) next.add(key)
    else next.delete(key)
    set('default_tools', Array.from(next) as AgentCreateInput['default_tools'])
  }

  const save = useMutation({
    mutationFn: (d: CustomToolDraft) => {
      const payload = {
        name: d.name.trim(),
        description: d.description.trim(),
        kind: 'procedure' as const,
        database_name: d.database_name.trim() || null,
        function_name: null,
        definition: {
          parameters: d.parameters,
          statements: d.statements.filter((s) => s.trim()),
          output_mode: d.output_mode,
        },
      }
      const editing = editor?.initial
      return editing ? customToolsApi.update(editing.tool_id, payload) : customToolsApi.create(payload)
    },
    onSuccess: (_saved, submitted) => {
      const editing = editor?.initial
      if (editing && editing.name !== submitted.name && selected.has(`custom:${editing.name}`)) {
        const next = new Set(selected)
        next.delete(`custom:${editing.name}`)
        next.add(`custom:${submitted.name}`)
        set('default_tools', Array.from(next) as AgentCreateInput['default_tools'])
      }
      toast.success(editing ? 'Custom tool updated' : 'Custom tool created')
      setEditor(null)
      void client.invalidateQueries({ queryKey: ['custom-tools'] })
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const remove = useMutation({
    mutationFn: (tool: CustomTool) => customToolsApi.remove(tool.tool_id),
    onSuccess: (_done, tool) => {
      if (selected.has(`custom:${tool.name}`)) toggle(`custom:${tool.name}`, false)
      setEditor(null)
      void client.invalidateQueries({ queryKey: ['custom-tools'] })
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const webSearchOn = selected.has('web_search')
  const loading = tools.isPending || policies.isPending

  return (
    <div className='flex flex-col gap-4'>
      <div className='flex flex-wrap items-center gap-2'>
        <ToolbarSearch value={search} onChange={setSearch} placeholder='Search tools' />
        <SegmentedFilter label='Show tools' value={scope} onChange={setScope} items={[
          { value: 'enabled', label: 'Enabled', count: enabled.length },
          { value: 'all', label: 'All', count: rows.length },
        ]} />
        <span className='flex-1' />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant='outline' size='sm'>
              <Plus />
              Add tool
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align='end'>
            <DropdownMenuItem onSelect={() => setEditor({ initial: null })}>New custom tool</DropdownMenuItem>
            <DropdownMenuItem asChild>
              <Link to='/agents/tools'>Connect an MCP server</Link>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <TableCard>
        <Table className='table-fixed'>
          <TableHeader>
            <TableRow>
              <TableHead className='w-[220px]'>Tool</TableHead>
              <TableHead className='w-[100px]'>From</TableHead>
              <TableHead>What it does</TableHead>
              <TableHead className='w-[110px]'>Effect</TableHead>
              <TableHead className='w-[110px]'>Ask first</TableHead>
              <TableHead className='w-16'>On</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow><TableCell colSpan={6} className='text-muted-foreground'>Loading tools…</TableCell></TableRow>
            ) : !shown.length ? (
              <TableRow>
                <TableCell colSpan={6} className='text-muted-foreground'>
                  {scope === 'enabled' && !search ? 'No tools turned on. Show All to choose some.' : 'No tools match.'}
                </TableCell>
              </TableRow>
            ) : shown.map((row) => {
              const Icon = row.icon
              const effect = EFFECT[row.effect]
              const on = selected.has(row.key) && !row.blocked
              return (
                <TableRow key={row.key}>
                  <TableCell>
                    <span className='flex min-w-0 items-center gap-2'>
                      <Icon aria-hidden='true' className='size-3.5 shrink-0 text-ink-secondary' />
                      {row.custom ? (
                        <button type='button' className='truncate type-body-medium hover:underline'
                          onClick={() => setEditor({ initial: row.custom ?? null })}>
                          {row.name}
                        </button>
                      ) : <span className='truncate type-body-medium'>{row.name}</span>}
                    </span>
                  </TableCell>
                  <TableCell className='truncate'>{row.from}</TableCell>
                  <TableCell className='truncate' title={row.description}>{row.description}</TableCell>
                  <TableCell><StatusBadge tone={effect.tone}>{effect.label}</StatusBadge></TableCell>
                  <TableCell>{row.ask}</TableCell>
                  <TableCell>
                    <Switch
                      aria-label={`Use ${row.name}`}
                      checked={on}
                      disabled={row.blocked}
                      onCheckedChange={(next) => toggle(row.key, next)}
                    />
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </TableCard>
      <p className='type-caption text-muted-foreground'>
        Write tools always ask the person before they run. Irreversible tools stay off until an admin allows them on the Tools page.
      </p>

      {webSearchOn && webSearch.data && !webSearch.data.configured ? (
        <Callout tone='warning'>
          Web search has no search key yet, so searches report that it is not set up.{' '}
          <Link to='/ai-providers' className='font-medium text-foreground underline underline-offset-2'>
            Add the key in AI providers
          </Link>
        </Callout>
      ) : null}

      {editor ? (
        <CustomToolEditorDialog
          open
          onOpenChange={(open) => !open && setEditor(null)}
          initial={editor.initial}
          submitting={save.isPending}
          onSubmit={(d) => save.mutate(d)}
          onDelete={editor.initial ? () => remove.mutate(editor.initial!) : undefined}
        />
      ) : null}
    </div>
  )
}
