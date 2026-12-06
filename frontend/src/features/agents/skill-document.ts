import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { agentsApi, type Skill } from './api'

// ── SKILL.md helpers ───────────────────────────────────────────

const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?([\s\S]*)$/

/** The frontmatter fields (one line each) and the Markdown below them. */
export function splitDocument(document: string): { meta: Record<string, string>; content: string } {
  const match = FRONTMATTER.exec(document)
  if (!match) return { meta: {}, content: document }
  const meta: Record<string, string> = {}
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line)
    if (field) meta[field[1]] = field[2].replace(/^["']|["']$/g, '').trim()
  }
  return { meta, content: match[2] }
}

/** The name people read: the frontmatter title, else the name in words. */
export function skillTitle(skill: Pick<Skill, 'name' | 'body'>): string {
  const title = splitDocument(skill.body ?? '').meta.title
  if (title) return title
  const words = skill.name.replace(/_/g, ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

const STEP = /^\s*\d+[.)]\s+\S/gm
const RULE = /^\s*[-*•]\s+\S/gm
const EXAMPLE = /^#{1,6}\s*examples?\b/gim

/** "12 rules · 2 examples", the same count the Skills list shows. */
export function describeShape(content: string): string {
  const steps = content.match(STEP)?.length ?? 0
  const rules = content.match(RULE)?.length ?? 0
  const examples = content.match(EXAMPLE)?.length ?? 0
  const parts = [steps ? `${steps} step${steps === 1 ? '' : 's'}` : rules ? `${rules} rule${rules === 1 ? '' : 's'}` : 'No steps yet']
  if (examples) parts.push(`${examples} example${examples === 1 ? '' : 's'}`)
  return parts.join(' · ')
}

function yamlValue(value: string) {
  return /^[\w .,()/&'-]*$/.test(value) && !/^\s|\s$/.test(value) ? value : JSON.stringify(value)
}

export function buildDocument(name: string, description: string, content: string, title?: string) {
  const lines = [`name: ${name}`, `description: ${yamlValue(description)}`]
  if (title) lines.push(`title: ${yamlValue(title)}`)
  return `---\n${lines.join('\n')}\n---\n\n${content.trim()}\n`
}

export function useOwnAgents(username: string) {
  const query = useQuery({ queryKey: ['agents', 'own-for-skills'], queryFn: () => agentsApi.list() })
  return useMemo(
    () => (query.data?.agents ?? []).filter((a) => a.owner_name === username),
    [query.data, username]
  )
}
