import { useMemo, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { StatusBadge } from '@/components/ui/status-badge'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { SegmentedFilter } from '@/features/intelligence/lake-kit'
import { TableCard, ToolbarSearch } from '@/features/monitoring/components/lake-kit'
import { toolPoliciesApi, type ToolPolicyList } from '../api'
import { AskFirstCell } from './ask-first-popover'
import { EFFECT, askText, builtinIcon, defaultAsk, usageOf, type Effect } from './tool-model'

/**
 * Frame 13a: the tools inside LakeSpace. A security admin turns a tool off for
 * every agent and sets how its calls are approved; everyone else reads it.
 */
export function BuiltinToolsTab({
  data,
  loading,
  editable,
}: {
  data: ToolPolicyList | undefined
  loading: boolean
  editable: boolean
}) {
  const client = useQueryClient()
  const [search, setSearch] = useState('')
  const [effect, setEffect] = useState<'all' | 'read' | 'write'>('all')
  const policyOf = useMemo(
    () => new Map((data?.policies ?? []).map((policy) => [policy.tool_key, policy])),
    [data?.policies],
  )
  const usage = usageOf(data?.stats)
  const builtins = data?.builtins ?? []
  const reads = builtins.filter((tool) => tool.effect === 'read').length
  const shown = builtins.filter(
    (tool) =>
      (effect === 'all' || tool.effect === effect) &&
      (!search || `${tool.name} ${tool.description}`.toLowerCase().includes(search.toLowerCase())),
  )

  const allow = useMutation({
    mutationFn: ({ name, allowed, tool }: { name: string; allowed: boolean; tool: Effect }) => {
      const current = policyOf.get(`builtin:${name}`)
      return toolPoliciesApi.set(`builtin:${name}`, {
        allowed,
        ask_mode: current?.ask_mode ?? defaultAsk(tool),
        approver_roles: current?.approver_roles ?? [],
      })
    },
    onSuccess: () => void client.invalidateQueries({ queryKey: ['tool-policies'] }),
    onError: (error: Error) => toast.error(error.message),
  })

  return (
    <div className='flex flex-col gap-4'>
      <div className='flex flex-wrap items-center gap-2'>
        <ToolbarSearch value={search} onChange={setSearch} placeholder='Search tools' />
        <SegmentedFilter
          label='Show tools'
          value={effect}
          onChange={setEffect}
          items={[
            { value: 'all', label: 'All', count: builtins.length },
            { value: 'read', label: 'Read', count: reads },
            { value: 'write', label: 'Write', count: builtins.length - reads },
          ]}
        />
      </div>
      <TableCard>
        <Table className='table-fixed'>
          <TableHeader>
            <TableRow>
              <TableHead className='w-[220px]'>Tool</TableHead>
              <TableHead>What it does</TableHead>
              <TableHead className='w-[110px]'>Effect</TableHead>
              <TableHead className='w-[110px]'>Ask first</TableHead>
              <TableHead className='w-[110px] text-end'>Agents using</TableHead>
              <TableHead className='w-[68px]'>Allowed</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow><TableCell colSpan={6} className='text-muted-foreground'>Loading tools…</TableCell></TableRow>
            ) : !shown.length ? (
              <TableRow><TableCell colSpan={6} className='text-muted-foreground'>No tools match.</TableCell></TableRow>
            ) : shown.map((tool) => {
              const Icon = builtinIcon(tool.name)
              const key = `builtin:${tool.name}`
              const policy = policyOf.get(key)
              const kind: Effect = tool.effect === 'write' ? 'write' : 'read'
              const allowed = policy?.allowed !== false
              return (
                <TableRow key={tool.name}>
                  <TableCell>
                    <span className='flex min-w-0 items-center gap-2'>
                      <Icon aria-hidden='true' className='size-3.5 shrink-0 text-ink-secondary' />
                      <span className='truncate type-body-medium'>{tool.name}</span>
                    </span>
                  </TableCell>
                  <TableCell className='truncate' title={tool.description}>{tool.description}</TableCell>
                  <TableCell><StatusBadge tone={EFFECT[kind].tone}>{EFFECT[kind].label}</StatusBadge></TableCell>
                  <TableCell>
                    <AskFirstCell
                      toolKey={key}
                      name={tool.name}
                      description={tool.description}
                      label={askText(kind, policy, 'builtin')}
                      policy={policy}
                      defaultMode={defaultAsk(kind)}
                      allowed={allowed}
                      editable={editable}
                    />
                  </TableCell>
                  <TableCell className='text-end tabular-nums'>
                    {usage ? usage.agents.get(tool.name) ?? 0 : '—'}
                  </TableCell>
                  <TableCell>
                    <Switch
                      aria-label={`Allow ${tool.name}`}
                      checked={allowed}
                      disabled={!editable || allow.isPending}
                      onCheckedChange={(next) => allow.mutate({ name: tool.name, allowed: next, tool: kind })}
                    />
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </TableCard>
      <p className='type-caption text-muted-foreground'>
        Built-in tools run inside LakeSpace with the caller&apos;s role. Turning one off removes it from every agent.
      </p>
    </div>
  )
}
