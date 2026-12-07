import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { Book, Check, ChevronDown, FileText, FolderOpen, Play, Plus, Upload, X } from 'lucide-react'
import { toast } from 'sonner'
import { fetchStageFiles, fetchStages, stageFileDownloadHeaders, stageFileDownloadUrl } from '@/features/stages/api'
import { ContextChip, IconTile, SegmentedFilter } from '@/features/intelligence/lake-kit'
import { cn } from '@/lib/utils'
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
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { StatusBadge } from '@/components/ui/status-badge'
import { Textarea } from '@/components/ui/textarea'
import { agentsApi, skillsApi, type Agent, type Skill } from './api'
import { buildDocument, describeShape, skillTitle, splitDocument } from './skill-document'

// ── Shared fields ──────────────────────────────────────────────

function Field({ label, hint, htmlFor, children }: { label: string; hint?: string; htmlFor?: string; children: React.ReactNode }) {
  return (
    <div className='flex flex-col gap-1.5'>
      <Label htmlFor={htmlFor} className='type-caption text-ink-secondary'>{label}</Label>
      {children}
      {hint ? <p className='type-caption text-muted-foreground'>{hint}</p> : null}
    </div>
  )
}

/** "Share with": a select-looking trigger over the roles the person holds. */
function ShareWith({ id, roles, value, onChange }: { id?: string; roles: string[]; value: string[]; onChange: (next: string[]) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          id={id}
          type='button'
          className='flex h-7 w-full items-center justify-between gap-1.5 rounded-md border border-input bg-surface ps-2.5 pe-2 type-body text-foreground outline-none focus-visible:border-lake focus-visible:ring-[3px] focus-visible:ring-lake/18'
        >
          <span className='truncate'>{value.length ? value.join(', ') : 'Only me'}</span>
          <ChevronDown aria-hidden='true' className='size-3.5 shrink-0 text-muted-foreground' />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align='start' sideOffset={6} className='w-(--radix-dropdown-menu-trigger-width)'>
        <DropdownMenuItem onSelect={() => onChange([])}>
          <Check className={cn(value.length && 'invisible')} />
          Only me
        </DropdownMenuItem>
        {roles.map((role) => (
          <DropdownMenuCheckboxItem
            key={role}
            checked={value.includes(role)}
            onSelect={(event) => event.preventDefault()}
            onCheckedChange={(on) => onChange(on ? [...value, role] : value.filter((r) => r !== role))}
          >
            {role}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// ── 12b New skill / edit a skill ───────────────────────────────

const DRAFT_KEY = 'lakespace.skills.new-draft'
type Draft = { name: string; description: string; content: string; roles: string[]; agents: string[] }
const EMPTY: Draft = { name: '', description: '', content: '', roles: [], agents: [] }

function readDraft(): { draft: Draft; savedAt: number } | null {
  try {
    const raw = window.localStorage.getItem(DRAFT_KEY)
    return raw ? (JSON.parse(raw) as { draft: Draft; savedAt: number }) : null
  } catch {
    return null
  }
}

function secondsAgo(at: number, now: number) {
  const s = Math.max(0, Math.round((now - at) / 1000))
  return s < 60 ? `${s} s ago` : `${Math.round(s / 60)} min ago`
}

export function SkillEditorDialog({
  open,
  onOpenChange,
  skill,
  agents,
  roles,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The skill to edit; a new skill when absent. */
  skill?: Skill | null
  /** Your own agents, which "Used by" can attach the skill to. */
  agents: Agent[]
  /** Roles you hold, which "Share with" offers. */
  roles: string[]
}) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const [draft, setDraft] = useState<Draft>(EMPTY)
  const [savedAt, setSavedAt] = useState<number | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [mode, setMode] = useState<'write' | 'preview'>('write')
  const loaded = useRef<Draft | null>(null)
  const editing = Boolean(skill)

  useEffect(() => {
    if (!open) return
    setMode('write')
    if (skill) {
      const { meta, content } = splitDocument(skill.body)
      setDraft({
        name: skill.name,
        description: skill.description || meta.description || '',
        content: content.trim(),
        roles: skill.shared_roles ?? [],
        agents: agents.filter((a) => usesSkill(a, skill.name)).map((a) => a.agent_id),
      })
      setSavedAt(null)
    } else {
      const stored = readDraft()
      loaded.current = stored?.draft ?? EMPTY
      setDraft(loaded.current)
      setSavedAt(stored?.savedAt ?? null)
    }
  }, [open, skill, agents])

  // A new skill keeps a local draft, so closing the dialog loses nothing.
  useEffect(() => {
    if (!open || editing) return
    const timer = window.setTimeout(() => {
      // Nothing typed since it was opened: the stored draft is already current.
      if (draft === EMPTY || draft === loaded.current) return
      const at = Date.now()
      try {
        window.localStorage.setItem(DRAFT_KEY, JSON.stringify({ draft, savedAt: at }))
        setSavedAt(at)
      } catch {
        // Browser storage is a convenience; the dialog works without it.
      }
    }, 600)
    return () => window.clearTimeout(timer)
  }, [draft, open, editing])

  useEffect(() => {
    if (!open || savedAt === null) return
    const tick = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(tick)
  }, [open, savedAt])

  const nameValid = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/.test(draft.name)
  const ready = nameValid && draft.description.trim() !== '' && draft.content.trim() !== ''

  const publish = useMutation({
    mutationFn: async () => {
      const title = skill ? splitDocument(skill.body).meta.title : undefined
      const document = buildDocument(draft.name, draft.description.trim(), draft.content, title)
      const saved = skill ? await skillsApi.update(skill.skill_id, document) : await skillsApi.upload(document)
      if (skill || draft.roles.length) await skillsApi.share(saved.skill_id, draft.roles)
      for (const agent of agents) {
        const wants = draft.agents.includes(agent.agent_id)
        const has = usesSkill(agent, saved.name)
        if (wants === has) continue
        const discoverable = agent.discoverable_skills ?? []
        await agentsApi.update(agent.agent_id, wants
          ? { discoverable_skills: [...discoverable, saved.name] }
          : {
              discoverable_skills: discoverable.filter((n) => n !== saved.name),
              default_skills: agent.default_skills.filter((n) => n !== saved.name),
            })
      }
      return saved
    },
    onSuccess: (saved) => {
      if (!skill) {
        try {
          window.localStorage.removeItem(DRAFT_KEY)
        } catch {
          // Nothing to clear.
        }
      }
      queryClient.invalidateQueries({ queryKey: ['skills'] })
      queryClient.invalidateQueries({ queryKey: ['agents'] })
      toast.success(`${skillTitle(saved)} ${skill ? 'saved' : 'published'}`)
      onOpenChange(false)
    },
    onError: (e: Error) => toast.error(e.message),
  })

  const testWith = useMutation({
    mutationFn: async () => {
      const saved = await publish.mutateAsync()
      return saved
    },
    onSuccess: () => {
      const agentId = draft.agents[0]
      if (agentId) navigate({ to: '/agents/$agentId', params: { agentId }, search: { test: true } })
    },
  })

  const chosen = agents.filter((a) => draft.agents.includes(a.agent_id))
  const addable = agents.filter((a) => !draft.agents.includes(a.agent_id))

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent placement='top' className='sm:max-w-[840px]'>
        <DialogHeader className='flex-row items-center gap-2.5'>
          <IconTile icon={Book} tone='lake' />
          <div className='flex flex-col gap-0.5'>
            <DialogTitle>{editing ? `Edit ${skillTitle(skill!)}` : 'New skill'}</DialogTitle>
            <DialogDescription>Know-how an agent loads when a question needs it.</DialogDescription>
          </div>
        </DialogHeader>
        <form
          id='skill-editor'
          className='flex flex-col gap-4 pt-1 sm:flex-row'
          onSubmit={(event) => {
            event.preventDefault()
            if (ready && !publish.isPending) publish.mutate()
          }}
        >
          <div className='flex min-w-0 flex-1 flex-col gap-3'>
            <Field label='Name' htmlFor='skill-name'>
              <Input
                id='skill-name'
                value={draft.name}
                disabled={editing}
                aria-invalid={draft.name !== '' && !nameValid}
                onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value.toLowerCase() }))}
                placeholder='supplier_scorecard'
              />
            </Field>
            <Field label='When to use it' htmlFor='skill-when' hint='Agents read this to decide whether to load the skill.'>
              <Textarea
                id='skill-when'
                value={draft.description}
                onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
                placeholder='When someone asks how a supplier is performing.'
                className='h-14 min-h-14 resize-none'
              />
            </Field>
            <Field label='Share with' htmlFor='skill-share'>
              <ShareWith id='skill-share' roles={roles} value={draft.roles} onChange={(next) => setDraft((d) => ({ ...d, roles: next }))} />
            </Field>
            <div className='flex flex-col gap-1.5'>
              <span className='type-caption text-ink-secondary'>Used by</span>
              <div className='flex flex-wrap items-center gap-1.5'>
                {chosen.map((agent) => (
                  <ContextChip
                    key={agent.agent_id}
                    label=''
                    value={
                      <span className='inline-flex items-center gap-1'>
                        {agent.name}
                        <button
                          type='button'
                          aria-label={`Remove ${agent.name}`}
                          className='hidden text-muted-foreground hover:text-foreground group-hover/chip:inline'
                          onClick={() => setDraft((d) => ({ ...d, agents: d.agents.filter((id) => id !== agent.agent_id) }))}
                        >
                          <X className='size-3' />
                        </button>
                      </span>
                    }
                    className='group/chip'
                  />
                ))}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type='button'
                      disabled={addable.length === 0}
                      className='inline-flex h-[22px] shrink-0 items-center gap-1 rounded-sm border border-dashed border-input bg-surface ps-1.5 pe-2 type-caption text-ink-secondary outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50'
                    >
                      <Plus aria-hidden='true' className='size-3 text-muted-foreground' />
                      Add agent
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align='start' sideOffset={6} className='w-[220px]'>
                    {addable.map((agent) => (
                      <DropdownMenuItem
                        key={agent.agent_id}
                        onSelect={() => setDraft((d) => ({ ...d, agents: [...d.agents, agent.agent_id] }))}
                      >
                        {agent.name}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>
          </div>
          <div className='flex min-w-0 flex-col gap-1.5 sm:w-[480px] sm:shrink-0'>
            <div className='flex items-center'>
              <Label htmlFor='skill-content' className='flex-1 type-caption text-ink-secondary'>Steps and rules</Label>
              <SegmentedFilter
                label='Steps and rules view'
                value={mode}
                onChange={setMode}
                items={[{ value: 'write', label: 'Write' }, { value: 'preview', label: 'Preview' }]}
              />
            </div>
            {mode === 'write' ? (
              <Textarea
                id='skill-content'
                value={draft.content}
                onChange={(e) => setDraft((d) => ({ ...d, content: e.target.value }))}
                placeholder={'## Score a supplier\n1. On-time rate from the last 90 days.\n\n## Rules\n- Below 92% on time is a risk. Say so first.'}
                className='h-60 min-h-60 resize-none font-mono leading-5'
                spellCheck={false}
              />
            ) : (
              <div className='h-60 overflow-auto rounded-md border border-input bg-surface px-2.5 py-2 type-body whitespace-pre-wrap'>
                {draft.content || <span className='text-muted-foreground'>Nothing written yet.</span>}
              </div>
            )}
            <p className='type-caption text-muted-foreground'>
              Markdown. Name tables and metrics directly; access is checked when the agent runs.
            </p>
          </div>
        </form>
        <DialogFooter className='sm:items-center'>
          <span className='type-caption text-muted-foreground sm:me-auto' aria-live='polite'>
            {savedAt !== null ? `Draft saved ${secondsAgo(savedAt, now)}` : null}
          </span>
          <Button type='button' variant='ghost' onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type='button'
            variant='secondary'
            disabled={!ready || draft.agents.length === 0 || publish.isPending}
            title={draft.agents.length === 0 ? 'Add an agent under Used by first' : undefined}
            onClick={() => testWith.mutate()}
          >
            <Play />
            Test with an agent
          </Button>
          <Button type='submit' form='skill-editor' disabled={!ready || publish.isPending}>
            {editing ? 'Save' : 'Publish'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function usesSkill(agent: Agent, name: string) {
  return agent.default_skills.includes(name) || (agent.discoverable_skills ?? []).includes(name)
}

// ── 12a Import skills ──────────────────────────────────────────

type Found = {
  key: string
  file: string
  label: string
  detail: string
  status: 'ready' | 'update' | 'skipped'
  document?: string
  existing?: Skill
}

const MAX_FILES = 50

async function inspect(file: string, text: string | null, mine: Skill[]): Promise<Found> {
  const key = `${file}:${Math.random().toString(36).slice(2)}`
  if (text === null || !/\.md$/i.test(file)) {
    return { key, file, label: file.split('/').pop() ?? file, detail: 'Not a skill file', status: 'skipped' }
  }
  try {
    const { name } = await skillsApi.verify(text)
    const existing = mine.find((s) => s.name === name && !s.read_only)
    const shape = describeShape(splitDocument(text).content)
    return existing
      ? { key, file, label: name, document: text, existing, status: 'update',
          detail: `Already exists · adds version ${(existing.version ?? 1) + 1}` }
      : { key, file, label: name, document: text, status: 'ready', detail: shape }
  } catch (e) {
    return { key, file, label: file.split('/').pop() ?? file, status: 'skipped',
             detail: e instanceof Error ? e.message : 'Not a skill file' }
  }
}

const BADGE = {
  ready: { tone: 'success', label: 'Ready' },
  update: { tone: 'warning', label: 'Update' },
  skipped: { tone: 'neutral', label: 'Skipped' },
} as const

export function ImportSkillsDialog({
  open,
  onOpenChange,
  mine,
  roles,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  mine: Skill[]
  roles: string[]
}) {
  const queryClient = useQueryClient()
  const [source, setSource] = useState<'upload' | 'stage' | 'git'>('upload')
  const [found, setFound] = useState<Found[]>([])
  const [share, setShare] = useState<string[]>([])
  const [dragging, setDragging] = useState(false)
  const [stageId, setStageId] = useState<string | null>(null)
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (open) {
      setFound([])
      setShare([])
      setSource('upload')
      setStageId(null)
    }
  }, [open])

  const addFiles = async (files: { name: string; text: () => Promise<string | null> }[]) => {
    const limited = files.slice(0, MAX_FILES)
    if (files.length > MAX_FILES) toast.error(`Import up to ${MAX_FILES} files at a time`)
    const inspected = await Promise.all(
      limited.map(async (f) => {
        let text: string | null
        try {
          text = await f.text()
        } catch {
          return { key: f.name, file: f.name, label: f.name, detail: 'Could not be read', status: 'skipped' as const }
        }
        return inspect(f.name, text, mine)
      })
    )
    setFound((current) => [...current, ...inspected])
  }

  const fromComputer = (list: FileList | null) => {
    if (!list) return
    void addFiles(Array.from(list).map((file) => ({
      name: file.webkitRelativePath || file.name,
      text: async () => (/\.md$/i.test(file.name) && file.size <= 5 * 1024 * 1024 ? file.text() : null),
    })))
  }

  const stages = useQuery({ queryKey: ['stages'], queryFn: fetchStages, enabled: open && source === 'stage' })
  const stageFiles = useQuery({
    queryKey: ['stages', stageId, 'files'],
    queryFn: () => fetchStageFiles(stageId!),
    enabled: open && source === 'stage' && stageId !== null,
  })
  const markdown = (stageFiles.data?.files ?? []).filter((f) => /\.md$/i.test(f.name))

  const importable = found.filter((f) => f.status !== 'skipped')
  const run = useMutation({
    mutationFn: async () => {
      let done = 0
      for (const item of importable) {
        const saved = item.existing
          ? await skillsApi.update(item.existing.skill_id, item.document!)
          : await skillsApi.upload(item.document!)
        if (share.length) await skillsApi.share(saved.skill_id, share)
        done += 1
      }
      return done
    },
    onSuccess: (done) => {
      queryClient.invalidateQueries({ queryKey: ['skills'] })
      toast.success(`Imported ${done} skill${done === 1 ? '' : 's'}`)
      onOpenChange(false)
    },
    onError: (e: Error) => {
      queryClient.invalidateQueries({ queryKey: ['skills'] })
      toast.error(e.message)
    },
  })

  const count = importable.length

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='sm:top-[90px] sm:max-w-[540px]'>
        <DialogHeader>
          <DialogTitle>Import skills</DialogTitle>
          <DialogDescription>Upload skill files or choose them from a stage. From Git requires a Git connection.</DialogDescription>
        </DialogHeader>
        <div className='flex flex-col gap-3.5 pt-1'>
          <SegmentedFilter
            label='Import from'
            value={source}
            onChange={setSource}
            className='self-start'
            items={[
              { value: 'upload', label: 'Upload' },
              { value: 'stage', label: 'From a stage' },
              { value: 'git', label: 'From Git', disabledReason: 'Requires a Git connection.' },
            ]}
          />
          {source === 'upload' ? (
            <button
              type='button'
              onClick={() => input.current?.click()}
              onDragOver={(event) => {
                event.preventDefault()
                setDragging(true)
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(event) => {
                event.preventDefault()
                setDragging(false)
                fromComputer(event.dataTransfer.files)
              }}
              className={cn(
                'flex h-28 w-full flex-col items-center justify-center gap-1.5 rounded-[10px] border border-dashed border-input bg-subtle outline-none focus-visible:ring-2 focus-visible:ring-ring',
                dragging && 'border-lake bg-selected'
              )}
            >
              <IconTile icon={Upload} tone='lake' className='size-8' />
              <span className='type-body-medium text-foreground'>Drop SKILL.md files or a folder</span>
              <span className='type-caption text-muted-foreground'>
                Up to {MAX_FILES} files · Markdown with a name and description
              </span>
              <input
                ref={input}
                type='file'
                multiple
                accept='.md,text/markdown'
                className='hidden'
                onChange={(event) => {
                  fromComputer(event.target.files)
                  event.target.value = ''
                }}
              />
            </button>
          ) : (
            <div className='flex flex-col gap-2'>
              <div className='flex flex-wrap gap-1.5'>
                {(stages.data?.stages ?? []).map((stage) => (
                  <button
                    key={stage.id}
                    type='button'
                    onClick={() => setStageId(stage.id)}
                    className={cn(
                      'inline-flex h-[22px] items-center gap-1 rounded-sm border bg-surface ps-1.5 pe-2 type-caption outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      stageId === stage.id ? 'border-lake text-foreground' : 'border-border text-ink-secondary hover:bg-subtle'
                    )}
                  >
                    <FolderOpen aria-hidden='true' className='size-3 text-muted-foreground' />
                    @{stage.name}
                  </button>
                ))}
                {stages.data && stages.data.stages.length === 0 ? (
                  <span className='type-caption text-muted-foreground'>You can read no stages yet.</span>
                ) : null}
              </div>
              {stageId ? (
                <div className='flex max-h-40 flex-col overflow-auto rounded-[10px] border border-border'>
                  {markdown.length === 0 ? (
                    <span className='px-3 py-2.5 type-caption text-muted-foreground'>No Markdown files in this stage.</span>
                  ) : markdown.map((file) => (
                    <button
                      key={file.name}
                      type='button'
                      className='flex h-8 items-center gap-2.5 border-b border-border-subtle px-3 text-start type-body last:border-b-0 hover:bg-subtle'
                      onClick={() => void addFiles([{
                        name: file.name,
                        text: async () => {
                          if (file.size > 5 * 1024 * 1024) return null
                          const response = await fetch(stageFileDownloadUrl(stageId, file.name), {
                            headers: stageFileDownloadHeaders(),
                          })
                          if (!response.ok) throw new Error(`Could not read ${file.name}`)
                          return response.text()
                        },
                      }])}
                    >
                      <FileText aria-hidden='true' className='size-3.5 text-muted-foreground' />
                      <span className='flex-1 truncate font-mono'>{file.name}</span>
                      <Plus aria-hidden='true' className='size-3.5 text-muted-foreground' />
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          )}
          {found.length ? (
            <div className='flex flex-col' role='group' aria-label='Found'>
              <div className='flex flex-col overflow-hidden rounded-[10px] border border-border'>
                {found.map((item) => (
                  <div key={item.key} className='flex h-10 items-center gap-2.5 border-b border-border-subtle px-3 last:border-b-0'>
                    <FileText aria-hidden='true' className='size-3.5 shrink-0 text-muted-foreground' />
                    <div className='flex min-w-0 flex-1 flex-col'>
                      <span className='truncate font-mono type-mono'>{item.label}</span>
                      <span className='truncate type-caption text-muted-foreground'>{item.detail}</span>
                    </div>
                    <StatusBadge tone={BADGE[item.status].tone}>{BADGE[item.status].label}</StatusBadge>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          <Field label='Share with' htmlFor='import-share' hint='You can share later. Sharing adds no access: agents still read data as the person asking.'>
            <ShareWith id='import-share' roles={roles} value={share} onChange={setShare} />
          </Field>
        </div>
        <DialogFooter>
          <Button type='button' variant='ghost' onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type='button' disabled={count === 0 || run.isPending} onClick={() => run.mutate()}>
            {count ? `Import ${count} skill${count === 1 ? '' : 's'}` : 'Import'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
