import {
  CalendarClock,
  ChartColumn,
  Globe,
  Layers,
  Mail,
  Save,
  ScanSearch,
  Table2,
  Terminal,
  Wrench,
  type LucideIcon,
} from 'lucide-react'
import type { Tool, ToolPolicy, ToolPolicyList } from '../api'
import type { AskMode } from './ask-first-popover'

export type Effect = 'read' | 'write' | 'irreversible'

export const EFFECT: Record<Effect, { tone: 'neutral' | 'warning' | 'danger'; label: string }> = {
  read: { tone: 'neutral', label: 'Read' },
  write: { tone: 'warning', label: 'Write' },
  irreversible: { tone: 'danger', label: 'Irreversible' },
}

/** What the server's hints say an MCP tool does; a destructive hint is never ignored. */
export function mcpEffect(annotations?: Record<string, unknown>): Effect {
  if (annotations?.destructiveHint === true) return 'irreversible'
  return annotations?.readOnlyHint === true ? 'read' : 'write'
}

export function defaultAsk(effect: Effect): AskMode {
  return effect === 'read' ? 'never' : 'every_time'
}

/**
 * "Ask first" on the Tools page. Irreversible tools always ask. Built-in rows
 * say "Every time" (frame 13a); MCP rows say "Yes" (frame 13).
 */
export function askText(effect: Effect, policy: ToolPolicy | undefined, kind: 'builtin' | 'mcp'): string {
  if (effect === 'irreversible') return 'Always'
  const mode = policy?.ask_mode ?? defaultAsk(effect)
  if (mode === 'never') return 'No'
  if (mode === 'once_per_chat') return 'Once per chat'
  return kind === 'mcp' ? 'Yes' : 'Every time'
}

/** An icon for a built-in tool, from what its name says it does. */
export function builtinIcon(name: string): LucideIcon {
  const n = name.toLowerCase()
  if (n.includes('semantic') || n.includes('feature')) return Layers
  if (n.includes('chart') || n.includes('dashboard')) return ChartColumn
  if (n.includes('web')) return Globe
  if (n.includes('search') || n.includes('index')) return ScanSearch
  if (n.includes('table') || n.includes('describe')) return Table2
  if (n.includes('workspace') || n.includes('save')) return Save
  if (n.includes('mail')) return Mail
  if (n.includes('schedule') || n.includes('task') || n.includes('automation')) return CalendarClock
  if (n.includes('query') || n.includes('sql') || n.includes('execute')) return Terminal
  return Wrench
}

/** The model-facing name of an MCP tool, which the run journal records. */
export function mcpRunName(tool: Pick<Tool, 'tool_id'>): string {
  return `mcp_${tool.tool_id.replace(/-/g, '')}`
}

export type Usage = {
  calls: Map<string, { calls: number; errors: number }>
  agents: Map<string, number>
} | null

export function usageOf(stats: ToolPolicyList['stats'] | undefined): Usage {
  if (!stats) return null
  return {
    calls: new Map(stats.calls.map((row) => [row.tool, { calls: row.calls, errors: row.errors }])),
    agents: new Map(stats.agents.map((row) => [row.tool, row.agents])),
  }
}
