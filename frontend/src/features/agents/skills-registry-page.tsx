import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { BookOpen, Plus, Search, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { PageHeader } from '@/components/ui/page-header'
import { StatusBadge } from '@/components/ui/status-badge'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { ContextChip, IconTile, ListRow, ListRows, SegmentedFilter, SkeletonListRows, toneFor } from '@/features/intelligence/lake-kit'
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
import { Textarea } from '@/components/ui/textarea'
import { skillsApi, type Skill } from './api'

const SKILL_TEMPLATE = `---
name: my-skill
title: My Skill
summary: One line on when to use this skill.
triggers: keyword1, keyword2
---

# My Skill

Write the playbook here: what to do, the exact SQL shapes to use, and the
guardrails to respect. The model loads this when a task matches a trigger.
`

export function SkillsRegistryPage() {
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [scope, setScope] = useState<'all' | 'shared' | 'mine'>('all')
  const [pendingDelete, setPendingDelete] = useState<Skill | null>(null)
  const [draft, setDraft] = useState({
    name: '',
    description: '',
    body: SKILL_TEMPLATE,
  })

  const skillsQuery = useQuery({
    queryKey: ['skills'],
    queryFn: () => skillsApi.list(),
  })

  const create = useMutation({
    mutationFn: () =>
      skillsApi.create({
        name: draft.name.trim(),
        description: draft.description.trim(),
        body: draft.body,
      }),
    onSuccess: (skill) => {
      toast.success(`Skill "${skill.name}" created`)
      setOpen(false)
      setDraft({ name: '', description: '', body: SKILL_TEMPLATE })
      queryClient.invalidateQueries({ queryKey: ['skills'] })
    },
    onError: (e: Error) => toast.error(e.message),
  })

  const remove = useMutation({
    mutationFn: (id: string) => skillsApi.remove(id),
    onSuccess: () => {
      toast.success('Skill deleted')
      queryClient.invalidateQueries({ queryKey: ['skills'] })
    },
    onError: (e: Error) => toast.error(e.message),
  })

  const all = (skillsQuery.data?.skills ?? []).filter(
    (skill) => skill.source !== 'builtin'
  )
  const term = search.trim().toLowerCase()
  const skills = all.filter((skill) => {
    if (scope === 'shared' && skill.scope !== 'global') return false
    if (scope === 'mine' && skill.scope !== 'user') return false
    return !term || skill.name.toLowerCase().includes(term) || skill.description.toLowerCase().includes(term)
  })

  return (
    <>
      <Header fixed />
      <Main scroll className="gap-4">
        <PageHeader
          title="Skills"
          description="Playbooks an agent loads before answering a task it covers: steps, rules and examples."
          actions={
            <Button onClick={() => setOpen(true)}>
              <Plus />
              New skill
            </Button>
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
            { value: 'shared', label: 'Shared', count: all.filter((skill) => skill.scope === 'global').length },
            { value: 'mine', label: 'Mine', count: all.filter((skill) => skill.scope === 'user').length },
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
              description="Add a SKILL.md playbook to teach your agents a specific task."
              action={
                <Button variant="outline" onClick={() => setOpen(true)}>
                  <Plus />
                  New skill
                </Button>
              }
            />
          ) : skills.length === 0 ? (
            <EmptyState icon={Search} title="No skills match" description="Change the search or the filter to see more skills." />
          ) : (
            <ListRows role="list">
              {skills.map((skill) => (
                <ListRow
                  key={skill.skill_id}
                  role="listitem"
                  tile={<IconTile icon={BookOpen} tone={toneFor(skill.skill_id)} />}
                  name={<span className="font-mono">{skill.name}</span>}
                  description={skill.description || undefined}
                  chip={<ContextChip label="Owner" value={skill.owner_name} />}
                  stats={[
                    { label: 'Updated', value: new Date(skill.updated_at).toLocaleDateString(undefined, { month: 'short', day: '2-digit' }) },
                    { label: 'Created', value: new Date(skill.created_at).toLocaleDateString(undefined, { month: 'short', day: '2-digit' }) },
                  ]}
                  end={
                    <>
                      <StatusBadge tone={skill.scope === 'global' ? 'success' : 'neutral'}>
                        {skill.scope === 'global' ? 'Shared' : 'Private'}
                      </StatusBadge>
                      {!skill.read_only ? (
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          onClick={() => setPendingDelete(skill)}
                          aria-label={`Delete ${skill.name}`}
                        >
                          <Trash2 />
                        </Button>
                      ) : <span className="size-[22px]" aria-hidden="true" />}
                    </>
                  }
                />
              ))}
            </ListRows>
          )}
        </section>
      </Main>

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(next) => !next && setPendingDelete(null)}
        title={`Delete ${pendingDelete?.name ?? 'skill'}?`}
        desc="Agents that load this skill stop using it. This cannot be undone."
        confirmText="Delete skill"
        destructive
        isLoading={remove.isPending}
        handleConfirm={() => {
          if (pendingDelete) remove.mutate(pendingDelete.skill_id)
          setPendingDelete(null)
        }}
      />

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent placement="top" className="sm:max-w-[840px]">
          <DialogHeader>
            <DialogTitle>New skill</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="skill-name">Name</Label>
                <Input
                  id="skill-name"
                  value={draft.name}
                  onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                  placeholder="revenue-playbook"
                  className="font-mono"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="skill-desc">Description</Label>
                <Input
                  id="skill-desc"
                  value={draft.description}
                  onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
                  placeholder="How to answer revenue questions"
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="skill-body">SKILL.md</Label>
              <Textarea
                id="skill-body"
                value={draft.body}
                onChange={(e) => setDraft((d) => ({ ...d, body: e.target.value }))}
                className="min-h-72 font-mono text-xs"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              disabled={!draft.name.trim() || create.isPending}
              onClick={() => create.mutate()}
            >
              Save skill
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
