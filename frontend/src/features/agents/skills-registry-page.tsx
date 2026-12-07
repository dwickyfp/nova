import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Book, BookOpen, Copy, Download, Ellipsis, Pencil, Plus, Search, Trash2, Upload, Users } from 'lucide-react'
import { toast } from 'sonner'
import { useAuthStore } from '@/stores/auth-store'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { PageHeader } from '@/components/ui/page-header'
import { StatusBadge } from '@/components/ui/status-badge'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { ContextChip, IconTile, ListRow, ListRows, SegmentedFilter, SkeletonListRows, toneFor } from '@/features/intelligence/lake-kit'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { skillsApi, type Skill } from './api'
import { ImportSkillsDialog, SkillEditorDialog } from './skill-dialogs'
import { skillTitle, useOwnAgents } from './skill-document'

type SkillStatus = 'shared' | 'private' | 'draft'

const STATUS = {
  shared: { tone: 'success', label: 'Shared' },
  private: { tone: 'neutral', label: 'Private' },
  draft: { tone: 'neutral', label: 'Draft' },
} as const

/** Shared: someone else's, or yours shared with a role. Draft: yours, private and used by no agent. */
function statusOf(skill: Skill, username: string): SkillStatus {
  if (skill.owner_name !== username || skill.scope === 'global' || (skill.shared_roles ?? []).length) return 'shared'
  return skill.used_by === 0 ? 'draft' : 'private'
}

function usedBy(count: number | null | undefined) {
  if (count == null) return '—'
  if (count === 0) return 'None'
  return `${count} agent${count === 1 ? '' : 's'}`
}

function updatedLabel(iso: string) {
  const at = new Date(iso)
  const now = new Date()
  if (at.toDateString() === now.toDateString()) return 'Today'
  return at.toLocaleDateString('en-US', { month: 'short', day: '2-digit' })
}

function download(skill: Skill) {
  const url = URL.createObjectURL(new Blob([skill.body], { type: 'text/markdown' }))
  const link = document.createElement('a')
  link.href = url
  link.download = `${skill.name}.SKILL.md`
  link.click()
  URL.revokeObjectURL(url)
}

export function SkillsRegistryPage() {
  const queryClient = useQueryClient()
  const user = useAuthStore((state) => state.auth.user)
  const username = user?.username ?? ''
  const roles = useMemo(() => [...new Set(user?.roles ?? [])].sort(), [user?.roles])
  const agents = useOwnAgents(username)
  const [editorOpen, setEditorOpen] = useState(false)
  const [editing, setEditing] = useState<Skill | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [scope, setScope] = useState<'all' | 'shared' | 'mine'>('all')
  const [pendingDelete, setPendingDelete] = useState<Skill | null>(null)

  const skillsQuery = useQuery({
    queryKey: ['skills'],
    queryFn: () => skillsApi.list(),
  })

  const remove = useMutation({
    mutationFn: (id: string) => skillsApi.remove(id),
    onSuccess: () => {
      toast.success('Skill deleted')
      queryClient.invalidateQueries({ queryKey: ['skills'] })
    },
    onError: (e: Error) => toast.error(e.message),
  })

  const all = (skillsQuery.data?.skills ?? []).filter((skill) => skill.source !== 'builtin')
  const mine = all.filter((skill) => skill.owner_name === username)
  const term = search.trim().toLowerCase()
  const skills = all.filter((skill) => {
    if (scope === 'shared' && skill.owner_name === username) return false
    if (scope === 'mine' && skill.owner_name !== username) return false
    return !term || skillTitle(skill).toLowerCase().includes(term) || skill.name.includes(term)
      || skill.description.toLowerCase().includes(term)
  })

  const openEditor = (skill: Skill | null) => {
    setEditing(skill)
    setEditorOpen(true)
  }

  const copyName = async (skill: Skill) => {
    try {
      await navigator.clipboard.writeText(skill.name)
      toast.success('Name copied')
    } catch {
      toast.error('Could not copy the name')
    }
  }

  return (
    <>
      <Header fixed />
      <Main scroll className="gap-4">
        <PageHeader
          title="Skills"
          description="Reusable know-how agents can load: steps, rules and examples."
          actions={
            <>
              <Button variant="secondary" onClick={() => setImportOpen(true)}>
                <Upload />
                Import
              </Button>
              <Button onClick={() => openEditor(null)}>
                <Plus />
                New skill
              </Button>
            </>
          }
        />

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search aria-hidden="true" className="pointer-events-none absolute start-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input aria-label="Search skills" placeholder="Search skills" className="h-[26px] w-[220px] ps-7"
              value={search} onChange={(event) => setSearch(event.target.value)} />
          </div>
          <SegmentedFilter label="Show skills" value={scope} onChange={setScope} items={[
            { value: 'all', label: 'All', count: all.length },
            { value: 'shared', label: 'Shared', count: all.length - mine.length },
            { value: 'mine', label: 'Mine', count: mine.length },
          ]} />
          <span className="ms-auto type-caption text-muted-foreground tabular-nums">
            {skills.length} skill{skills.length === 1 ? '' : 's'}
          </span>
        </div>

        <section aria-label="Skills">
          {skillsQuery.isLoading ? (
            <SkeletonListRows count={4} />
          ) : skillsQuery.isError ? (
            <EmptyState
              variant="error"
              icon={BookOpen}
              title="Could not load skills"
              description="Check your connection, then try again."
              action={<Button variant="outline" onClick={() => skillsQuery.refetch()}>Try again</Button>}
            />
          ) : all.length === 0 ? (
            <EmptyState
              icon={BookOpen}
              title="No skills yet"
              description="Write down how your team answers a kind of question, and agents load it when they need it."
              action={
                <Button variant="outline" onClick={() => openEditor(null)}>
                  <Plus />
                  New skill
                </Button>
              }
            />
          ) : skills.length === 0 ? (
            <EmptyState icon={Search} title="No skills match" description="Change the search or the filter to see more skills." />
          ) : (
            <ListRows role="list" aria-label="Skills" className="md:max-h-[284px] md:overflow-y-auto">
              {skills.map((skill) => {
                const status = statusOf(skill, username)
                const owned = skill.owner_name === username && !skill.read_only
                const title = skillTitle(skill)
                return (
                  <ListRow
                    key={skill.skill_id}
                    role="listitem"
                    onClick={owned ? () => openEditor(skill) : undefined}
                    tile={<IconTile icon={Book} tone={status === 'draft' ? 'slate' : toneFor(skill.skill_id)} />}
                    name={owned ? (
                      <button type="button" title={title}
                        className="max-w-full truncate rounded-xs text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                        onClick={(event) => {
                          event.stopPropagation()
                          openEditor(skill)
                        }}>
                        {title}
                      </button>
                    ) : title}
                    description={status === 'draft' && !skill.used_by ? 'Draft, not used yet' : skill.description || undefined}
                    chip={<ContextChip label="Used by" value={usedBy(skill.used_by)} />}
                    stats={[
                      { label: skill.body_kind === 'steps' ? 'Steps' : 'Rules', value: skill.body_count ? String(skill.body_count) : '—' },
                      { label: 'Uses', value: skill.uses_30d ? skill.uses_30d.toLocaleString('en-US') : '—' },
                      { label: 'Updated', value: updatedLabel(skill.updated_at) },
                    ]}
                    end={
                      <>
                        <StatusBadge tone={STATUS[status].tone}>{STATUS[status].label}</StatusBadge>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${title}`}>
                              <Ellipsis />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" sideOffset={6} className="w-[200px]">
                            {owned ? (
                              <>
                                <DropdownMenuItem onSelect={() => openEditor(skill)}>
                                  <Pencil />
                                  Edit
                                </DropdownMenuItem>
                                <DropdownMenuItem onSelect={() => openEditor(skill)}>
                                  <Users />
                                  Share with roles
                                </DropdownMenuItem>
                              </>
                            ) : null}
                            <DropdownMenuItem onSelect={() => void copyName(skill)}>
                              <Copy />
                              Copy name
                            </DropdownMenuItem>
                            <DropdownMenuItem onSelect={() => download(skill)}>
                              <Download />
                              Download SKILL.md
                            </DropdownMenuItem>
                            {owned ? (
                              <>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem variant="destructive" onSelect={() => setPendingDelete(skill)}>
                                  <Trash2 />
                                  Delete skill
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
          )}
        </section>
      </Main>

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(next) => !next && setPendingDelete(null)}
        title={`Delete ${pendingDelete ? skillTitle(pendingDelete) : 'skill'}?`}
        desc="Agents that load this skill stop using it. This cannot be undone."
        confirmText="Delete skill"
        destructive
        isLoading={remove.isPending}
        handleConfirm={() => {
          if (pendingDelete) remove.mutate(pendingDelete.skill_id)
          setPendingDelete(null)
        }}
      />

      <SkillEditorDialog open={editorOpen} onOpenChange={setEditorOpen} skill={editing} agents={agents} roles={roles} />
      <ImportSkillsDialog open={importOpen} onOpenChange={setImportOpen} mine={mine} roles={roles} />
    </>
  )
}
