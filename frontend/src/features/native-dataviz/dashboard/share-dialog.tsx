import { useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Check, ChevronDown, Download, Eye, Link2, Lock, Pencil, Settings2, Share2, Upload, Users, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@/components/ui/dialog'
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { StatusBadge } from '@/components/ui/status-badge'
import { workspaceApi } from '@/features/workspaces/explorer/api'
import { ApiError } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import type { DashboardDefinition, GrantSummary } from '../contracts'
import { nativeDocuments } from '../documents'
import { gridWidgets } from './layout'
import { InitialsAvatar, TileHeader } from '../lake-kit'

type Permission = GrantSummary['permission']
type Subject = { subject_type: 'user' | 'role'; subject_id: string; preset: Preset; export: boolean; adding?: boolean }
type Preset = 'viewer' | 'editor' | 'publisher' | 'manager'

const PRESETS: Record<Preset, { label: string; permissions: Permission[]; icon: typeof Eye }> = {
  viewer: { label: 'Can view', permissions: ['view', 'interact'], icon: Eye },
  editor: { label: 'Can edit', permissions: ['view', 'interact', 'comment', 'edit'], icon: Pencil },
  publisher: { label: 'Can edit and publish', permissions: ['view', 'interact', 'comment', 'edit', 'publish'], icon: Upload },
  manager: { label: 'Can manage', permissions: ['manage'], icon: Settings2 },
}

function presetOf(permissions: Permission[]): Preset {
  if (permissions.includes('manage')) return 'manager'
  if (permissions.includes('publish')) return 'publisher'
  if (permissions.includes('edit')) return 'editor'
  return 'viewer'
}

function group(grants: GrantSummary[]): Subject[] {
  const map = new Map<string, Permission[]>()
  for (const grant of grants) {
    const key = `${grant.subject_type}:${grant.subject_id}`
    map.set(key, [...(map.get(key) ?? []), grant.permission])
  }
  return [...map.entries()].map(([key, permissions]) => {
    const [subject_type, ...rest] = key.split(':')
    return { subject_type: subject_type as Subject['subject_type'], subject_id: rest.join(':'), preset: presetOf(permissions), export: permissions.includes('export') }
  })
}

/** A role name as typed, trimmed; StarRocks role names are case-sensitive, so the case is kept. */
function roleName(text: string) {
  return text.trim().replace(/,+$/, '')
}

/** The link that opens this dashboard in LakeStudio's Dataviz tab. Only roles with access can open it. */
function dashboardLink(dashboardId: string, workspaceId: string) {
  const link = new URL('/studio', window.location.origin)
  link.searchParams.set('tab', 'dataviz')
  link.searchParams.set('dashboard', dashboardId)
  link.searchParams.set('space', workspaceId)
  return link.toString()
}

/**
 * D11 Share. Dashboards follow roles (owner decision, 2026-11-08), so the
 * dialog draws the frame's people-and-roles layout with role rows only.
 * Grants apply to the dashboard and the charts and datasets it uses; data
 * access still follows each viewer's role.
 */
export function ShareDialog({ open, onOpenChange, dashboardId, workspaceId, definition }: {
  open: boolean; onOpenChange: (open: boolean) => void; dashboardId: string; workspaceId: string; definition: DashboardDefinition
}) {
  const epoch = useAuthStore(state => state.securityEpoch)
  const me = useAuthStore(state => state.auth.user)
  const documents = nativeDocuments(epoch)
  const personal = workspaceId === 'personal'
  const state = useQuery({
    queryKey: ['native-dataviz', 'grants', epoch, dashboardId],
    queryFn: ({ signal }) => documents.grants('dashboards', dashboardId, { signal }),
    enabled: open && !personal, retry: false,
  })
  // A dashboard grant never gives workspace access: a role the workspace is
  // not shared with cannot open the dashboard until the workspace owner adds it.
  const members = useQuery({
    queryKey: ['native-dataviz', 'workspace-shares', epoch, workspaceId],
    queryFn: () => workspaceApi.shares(workspaceId),
    enabled: open && !personal, retry: false,
  })
  const sharedRoles = members.data ? new Set(members.data.shares.map(share => share.role)) : null
  const outside = (subject: Subject) => subject.subject_type === 'role' && sharedRoles !== null && !sharedRoles.has(subject.subject_id)
  const [subjects, setSubjects] = useState<Subject[] | null>(null)
  const current = subjects ?? (state.data ? group(state.data.grants) : [])
  // Roles typed into the field wait as chips until Share adds them to the list.
  const [chips, setChips] = useState<string[]>([])
  const [name, setName] = useState('')
  const [addPreset, setAddPreset] = useState<Preset>('viewer')
  const [saving, setSaving] = useState(false)
  const input = useRef<HTMLInputElement>(null)

  const charts = [...new Set(definition.pages.flatMap(page => gridWidgets(page).flatMap(widget =>
    widget.kind === 'chart' && 'chart_ref' in widget ? [widget.chart_ref.chart_id] : [])))]
  const datasets = [...new Set((definition.datasets ?? []).map(item => item.dataset_id))]

  const taken = (role: string) => current.some(item => item.subject_type === 'role' && item.subject_id === role) || chips.includes(role)
  function chip(text: string) {
    const role = roleName(text)
    if (role && !taken(role)) setChips([...chips, role])
    setName('')
  }
  const typed = roleName(name)
  function share() {
    const pending = [...chips, ...(typed && !taken(typed) ? [typed] : [])]
    if (!pending.length) return
    setSubjects([...current, ...pending.map(role => ({ subject_type: 'role' as const, subject_id: role, preset: addPreset, export: false, adding: true }))])
    setChips([])
    setName('')
  }
  const update = (index: number, change: Partial<Subject>) => setSubjects(current.map((item, i) => i === index ? { ...item, ...change } : item))

  async function save() {
    setSaving(true)
    const grants = current.map(subject => ({ subject_type: subject.subject_type, subject_id: subject.subject_id,
      permissions: [...PRESETS[subject.preset].permissions, ...(subject.export ? ['export' as Permission] : [])] }))
    // Charts and datasets only need view access so a viewer can open the pinned versions.
    const readOnly = grants.map(grant => ({ ...grant, permissions: ['view' as Permission] }))
    try {
      const head = await documents.grants('dashboards', dashboardId)
      await documents.replaceGrants('dashboards', dashboardId, { operation_id: crypto.randomUUID(), expected_revision: head.revision, grants })
      const failures: string[] = []
      for (const [collection, ids] of [['charts', charts], ['datasets', datasets]] as const) {
        for (const id of ids) {
          try {
            const existing = await documents.grants(collection, id)
            const kept = group(existing.grants).filter(subject => !current.some(item => item.subject_type === subject.subject_type && item.subject_id === subject.subject_id))
              .map(subject => ({ subject_type: subject.subject_type, subject_id: subject.subject_id,
                permissions: [...PRESETS[subject.preset].permissions, ...(subject.export ? ['export' as Permission] : [])] }))
            await documents.replaceGrants(collection, id, { operation_id: crypto.randomUUID(), expected_revision: existing.revision, grants: [...kept, ...readOnly] })
          } catch {
            failures.push(id)
          }
        }
      }
      if (failures.length) toast.warning(`Shared the dashboard, but ${failures.length} chart or dataset could not be shared. Viewers may not see those widgets.`)
      else toast.success('Sharing updated.')
      setSubjects(null)
      await state.refetch()
      onOpenChange(false)
    } catch (error) {
      toast.error(error instanceof ApiError && error.status === 409 ? 'Sharing changed in the meantime. Review the current list and save again.' : 'Sharing could not be updated.')
      setSubjects(null)
      await state.refetch()
    } finally {
      setSaving(false)
    }
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(dashboardLink(dashboardId, workspaceId))
      toast.success('Link copied. Only the roles above can open it.')
    } catch {
      toast.error('The link could not be copied.')
    }
  }

  const roles = current.filter(item => item.subject_type === 'role').length
  const people = current.length - roles

  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className='sm:top-[72px] sm:max-h-[calc(100dvh-88px)] sm:max-w-[580px] sm:translate-y-0 sm:overflow-y-auto sm:data-[state=closed]:zoom-out-100 sm:data-[state=open]:zoom-in-100'>
      <TileHeader tile={<Share2 />}>
        <DialogTitle>Share “{definition.title}”</DialogTitle>
        <DialogDescription>Roles you add can open the published version. They also need access to its workspace. Each person sees only the rows their role allows.</DialogDescription>
      </TileHeader>
      {personal ? <p className='rounded-lg border border-dashed border-input px-3 py-2.5 type-body text-muted-foreground'>
        Dashboards in your personal workspace stay private. Create the dashboard in a shared workspace to share it with roles.
      </p> : <>
        <div className='flex items-center gap-2'>
          {/* D11: a 34 high field holding the roles to add as chips, the access to give them, then Share. */}
          <div className='flex h-[34px] min-w-0 flex-1 cursor-text items-center gap-1.5 rounded-md border border-input bg-surface ps-2 pe-1.5 focus-within:border-primary focus-within:ring-1 focus-within:ring-primary'
            onClick={() => input.current?.focus()}>
            {chips.map(role => <span key={role} className='inline-flex h-[22px] shrink-0 items-center gap-[5px] rounded-sm bg-muted px-2 type-caption text-ink-secondary'>
              <Users aria-hidden className='size-3 text-muted-foreground' /><span className='font-mono'>{role}</span>
              <button type='button' aria-label={`Don’t add ${role}`} className='-me-1 rounded-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
                onClick={event => { event.stopPropagation(); setChips(chips.filter(item => item !== role)) }}><X className='size-[11px]' /></button>
            </span>)}
            <input ref={input} aria-label='Role name' placeholder={chips.length ? '' : 'Add roles'} value={name} maxLength={128}
              className='h-full min-w-16 flex-1 bg-transparent type-body text-foreground outline-none placeholder:text-muted-foreground'
              onChange={event => setName(event.target.value)}
              onKeyDown={event => {
                if ((event.key === 'Enter' || event.key === ',') && typed) { event.preventDefault(); chip(name) }
                else if (event.key === 'Enter' && chips.length) { event.preventDefault(); share() }
                else if (event.key === 'Backspace' && !name && chips.length) setChips(chips.slice(0, -1))
              }} />
          </div>
          <AccessMenu preset={addPreset} label='Access for the roles to add' className='w-28' onPreset={setAddPreset} />
          <Button size='sm' disabled={!chips.length && !typed} onClick={share}>Share</Button>
        </div>
        <div className='flex flex-col gap-2'>
          <div className='flex h-6 items-center gap-2'>
            <h3 className='flex-1 type-caption-medium text-ink-secondary'>Who has access</h3>
            {current.length > 0 && <>
              <AccessStack subjects={current} />
              <span className='type-caption text-muted-foreground tabular-nums'>
                {[people ? `${people} ${people === 1 ? 'person' : 'people'}` : '', `${roles} ${roles === 1 ? 'role' : 'roles'}`].filter(Boolean).join(' · ')}
              </span>
            </>}
          </div>
          <ul aria-label='People and roles with access' className='max-h-72 overflow-y-auto rounded-lg border border-border'>
            {me && <li className='flex min-h-[46px] items-center gap-2.5 border-b border-divider ps-3 pe-2.5'>
              <InitialsAvatar name={me.username} size={24} />
              <span className='flex min-w-0 flex-1 flex-col'>
                <span className='truncate type-body-medium text-foreground'>{me.username} (you)</span>
                <span className='truncate type-caption text-muted-foreground'>{me.activeRole ?? 'No active role'}</span>
              </span>
              <span className='type-body text-muted-foreground'>Manages access</span>
            </li>}
            {state.isPending ? <li role='status' className='px-3 py-3 type-body text-muted-foreground'>Loading…</li>
              : !current.length ? <li className='flex items-center gap-2 px-3 py-3 type-body text-muted-foreground'><Users aria-hidden className='size-[13px]' />No role can open this dashboard yet.</li>
                : current.map((subject, index) => <li key={`${subject.subject_type}:${subject.subject_id}`}
                  className={cn('flex min-h-[46px] flex-wrap items-center gap-x-2.5 border-b border-divider py-1 ps-3 pe-2.5 last:border-b-0', subject.adding && 'bg-lake-subtle')}>
                  {subject.subject_type === 'role'
                    ? <span aria-hidden className='inline-flex size-6 shrink-0 items-center justify-center rounded-sm bg-muted text-ink-secondary'><Users className='size-[13px]' /></span>
                    : <InitialsAvatar name={subject.subject_id} size={24} />}
                  <span className='flex min-w-0 flex-1 flex-col'>
                    <span className='flex min-w-0 items-center gap-1.5'>
                      <span className={cn('truncate text-foreground', subject.subject_type === 'role' ? 'font-mono type-body' : 'type-body-medium')}>{subject.subject_id}</span>
                      {subject.adding && <StatusBadge tone='info'>Adding</StatusBadge>}
                    </span>
                    <span className='type-caption text-muted-foreground'>{subject.subject_type === 'role' ? 'Role' : 'Person, from before dashboards followed roles'}</span>
                  </span>
                  {subject.export && <span className='inline-flex h-5 shrink-0 items-center gap-[5px] rounded-sm bg-muted px-2 type-caption text-ink-secondary'>
                    <Download aria-hidden className='size-3 text-muted-foreground' />Can export
                  </span>}
                  <AccessMenu preset={subject.preset} label={`Access for ${subject.subject_id}`} className='w-[104px]'
                    exportable={subject.export} onExport={value => update(index, { export: value })}
                    onPreset={preset => update(index, { preset })}
                    onRemove={() => setSubjects(current.filter((_, i) => i !== index))} removeLabel={`Remove ${subject.subject_id}`} />
                  {outside(subject) && <p className='w-full pb-1 ps-[34px] type-caption text-muted-foreground'>
                    {subject.subject_id} can’t open this dashboard yet: the workspace isn’t shared with it. The workspace owner can add it with <span className='text-foreground'>Share with roles…</span>
                  </p>}
                </li>)}
          </ul>
        </div>
        <div className='flex min-h-[52px] items-center gap-2.5 rounded-lg bg-subtle px-3'>
          <span aria-hidden className='inline-flex size-7 shrink-0 items-center justify-center rounded-full border border-border bg-surface text-ink-secondary'><Lock className='size-[13px]' /></span>
          <span className='flex min-w-0 flex-1 flex-col'>
            <span className='type-caption text-muted-foreground'>General access</span>
            <span className='type-body text-foreground'>Only the roles above can open the link</span>
          </span>
          {/* Dashboards have no organization-wide link, so Restricted is the only setting. */}
          <span className='inline-flex h-[26px] w-[120px] shrink-0 items-center rounded-md border border-input bg-surface px-2 type-body text-foreground'>Restricted</span>
        </div>
        <p className='type-caption text-muted-foreground'>Sharing decides who can open it. Publish decides which version they see.</p>
      </>}
      <DialogFooter>
        {!personal && <Button variant='outline' size='sm' className='sm:me-auto' onClick={() => void copyLink()}><Link2 />Copy link</Button>}
        <Button size='sm' disabled={saving} onClick={() => { if (subjects !== null) void save(); else onOpenChange(false) }}>{saving ? 'Saving…' : 'Done'}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}

/** The access select of D11: a 26 high pill that opens Can view, Can edit … and Remove access. */
function AccessMenu({ preset, label, className, onPreset, onRemove, removeLabel, exportable, onExport }: {
  preset: Preset; label: string; className?: string; onPreset: (preset: Preset) => void
  onRemove?: () => void; removeLabel?: string; exportable?: boolean; onExport?: (value: boolean) => void
}) {
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <button type='button' aria-label={label}
        className={cn('inline-flex h-[26px] shrink-0 items-center gap-1.5 rounded-md border border-input bg-surface ps-2 pe-1.5 text-start type-body text-foreground hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none', className)}>
        <span className='min-w-0 flex-1 truncate'>{PRESETS[preset].label}</span>
        <ChevronDown aria-hidden className='size-3 shrink-0 text-muted-foreground' />
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align='end' className='w-[200px]'>
      {(Object.keys(PRESETS) as Preset[]).map(key => {
        const Icon = PRESETS[key].icon
        return <DropdownMenuItem key={key} onSelect={() => onPreset(key)}>
          <Icon />{PRESETS[key].label}{key === preset && <Check aria-label='Current' className='ms-auto text-primary' />}
        </DropdownMenuItem>
      })}
      {onExport && <DropdownMenuCheckboxItem checked={exportable} onCheckedChange={value => onExport(value === true)}>
        Can export data
      </DropdownMenuCheckboxItem>}
      {onRemove && <>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant='destructive' aria-label={removeLabel} onSelect={onRemove}><X />Remove access</DropdownMenuItem>
      </>}
    </DropdownMenuContent>
  </DropdownMenu>
}

/** RULES §10b avatar stack: at most three badges, overlapping by about 35%, the last one counting the rest. */
function AccessStack({ subjects }: { subjects: Subject[] }) {
  const shown = subjects.length > 3 ? subjects.slice(0, 2) : subjects
  return <span aria-hidden className='flex shrink-0 items-center'>
    {shown.map((subject, index) => <InitialsAvatar key={`${subject.subject_type}:${subject.subject_id}`} name={subject.subject_id} ring className={cn(index > 0 && '-ms-[7px]')} />)}
    {subjects.length > 3 && <span className='-ms-[7px] inline-flex size-5 items-center justify-center rounded-full bg-muted type-caption-medium text-ink-secondary tabular-nums ring-2 ring-surface'>
      {subjects.length - 2}+
    </span>}
  </span>
}
