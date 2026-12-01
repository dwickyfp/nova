import { useMemo, useState } from 'react'
import { Eye, LayoutDashboard, Pencil, Plus, Search, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { PageHeader } from '@/components/ui/page-header'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { StatusBadge } from '@/components/ui/status-badge'
import type { WorkspaceSpace } from '@/features/workspaces/explorer/api'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import { nativeDocuments } from '../documents'
import { FilterChip, InitialsAvatar, SectionHead, Segmented } from '../lake-kit'
import { useDashboards, type DashboardEntry } from './hooks'

type Scope = 'all' | 'shared' | 'drafts'

const spaceName = (space: WorkspaceSpace) => space.kind === 'personal' ? 'Personal' : space.name

/** "Edited 4 min ago", "Edited yesterday", "Edited 26 Nov". */
export function editedLabel(iso: string, now = Date.now()) {
  const minutes = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60_000))
  if (minutes < 1) return 'Edited just now'
  if (minutes < 60) return `Edited ${minutes} min ago`
  if (minutes < 60 * 24) return `Edited ${Math.round(minutes / 60)} h ago`
  if (minutes < 60 * 48) return 'Edited yesterday'
  return `Edited ${new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' }).format(new Date(iso))}`
}

/** D1 Dashboards · Home: search, scope, Space and Owner filters, then the dashboards as cards. */
export function DashboardHome({ onOpen }: { onOpen: (entry: { dashboardId: string; workspaceId: string }) => void }) {
  const { entries, spaces, pending, error, refetch } = useDashboards()
  const me = useAuthStore(state => state.auth.user?.username ?? '')
  const [search, setSearch] = useState('')
  const [scope, setScope] = useState<Scope>('all')
  const [space, setSpace] = useState<string | null>(null)
  const [owner, setOwner] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)

  const shared = (item: DashboardEntry) => Boolean(me) && item.owner_name !== me
  const draft = (item: DashboardEntry) => !item.current_publication_id
  const counts = { all: entries.length, shared: entries.filter(shared).length, drafts: entries.filter(draft).length }
  const owners = useMemo(() => [...new Set(entries.map(item => item.owner_name))].sort(), [entries])
  const usedSpaces = useMemo(() => {
    const ids = new Set(entries.map(item => item.space.id))
    return spaces.filter(item => ids.has(item.id))
  }, [entries, spaces])
  const query = search.trim().toLowerCase()
  const visible = entries.filter(item => item.title.toLowerCase().includes(query)
    && (scope === 'all' || (scope === 'shared' ? shared(item) : draft(item)))
    && (!space || item.space.id === space) && (!owner || item.owner_name === owner))
  const narrowed = Boolean(query || scope !== 'all' || space || owner)
  const chosenSpace = usedSpaces.find(item => item.id === space)

  return <div className='@container/home flex min-h-0 flex-1 flex-col'>
    <div className='shrink-0 px-5 pt-4 pb-3.5 @max-md/home:px-4'>
      <PageHeader title='Dashboards'
        description='Share a dashboard with roles. Everyone sees only the rows and columns their role allows.'
        actions={<Button onClick={() => setCreating(true)}><Plus />New dashboard</Button>} />
    </div>
    <div className='flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 pt-1 pb-5 @max-md/home:px-4'>
      <div role='toolbar' aria-label='Find dashboards' className='flex min-h-[26px] flex-wrap items-center gap-2'>
        <div className='relative w-full sm:w-[220px]'>
          <Search aria-hidden className='pointer-events-none absolute top-1/2 left-2 size-[13px] -translate-y-1/2 text-muted-foreground' />
          <Input aria-label='Search dashboards' placeholder='Search dashboards' value={search} onChange={event => setSearch(event.target.value)}
            className='h-[26px] pl-[27px]' />
        </div>
        <Segmented label='Show' value={scope} onChange={setScope} className='@max-md/home:w-full @max-md/home:*:flex-1 @max-md/home:*:justify-center' items={[
          { value: 'all', label: 'All', count: counts.all },
          { value: 'shared', label: 'Shared with me', count: counts.shared },
          { value: 'drafts', label: 'Drafts', count: counts.drafts },
        ]} />
        <ChoiceChip label='Space' value={space} chosen={chosenSpace ? spaceName(chosenSpace) : undefined}
          options={usedSpaces.map(item => ({ value: item.id, label: spaceName(item) }))} onChange={setSpace} />
        <ChoiceChip label='Owner' value={owner} chosen={owner ?? undefined}
          options={owners.map(name => ({ value: name, label: name === me ? `${name} (you)` : name }))} onChange={setOwner} />
        <span className='ms-auto type-caption text-muted-foreground max-sm:hidden'>Sorted by last edited</span>
      </div>

      {pending ? <div role='status' aria-label='Loading dashboards' className='flex flex-col gap-3'>
        <SectionHead title='All dashboards' />
        <div className='grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] gap-3.5'>
          {Array.from({ length: 6 }, (_, i) => <div key={i} className='h-[205px] rounded-xl border border-border bg-subtle' />)}
        </div>
      </div> : error ? <EmptyState variant='error' title='Dashboards are unavailable' description='They could not be loaded with your current access.'
        action={<Button variant='outline' onClick={refetch}>Try again</Button>} />
        : <section aria-labelledby='all-dashboards' className='flex flex-col gap-3'>
          <SectionHead id='all-dashboards' title='All dashboards' count={visible.length} />
          {!visible.length ? <EmptyState icon={LayoutDashboard} title={narrowed ? 'No dashboards match' : 'No dashboards yet'}
            description={narrowed ? 'Try another name, or clear a filter.' : 'Create a dashboard, add data and build charts, or ask Astro to build one with you. Every chart runs with your current role.'}
            action={!narrowed ? <Button onClick={() => setCreating(true)}><Plus />New dashboard</Button> : undefined} />
            : <ul className='grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] gap-3.5 @max-md/home:flex @max-md/home:flex-col @max-md/home:gap-0'>
              {visible.map(item => <li key={item.resource_id}><DashboardCard item={item} me={me} onOpen={onOpen} /></li>)}
            </ul>}
        </section>}
    </div>
    {creating && <CreateDashboard spaces={spaces.filter(item => item.permission !== 'view')} onClose={() => setCreating(false)}
      onCreated={entry => { setCreating(false); refetch(); onOpen(entry) }} />}
  </div>
}

/** A dashed filter chip that opens a choice; once chosen it shows the value (SPEC Filter chip / applied) and a remove button. */
function ChoiceChip({ label, value, chosen, options, onChange }: {
  label: string; value: string | null; chosen?: string
  options: { value: string; label: string }[]; onChange: (value: string | null) => void
}) {
  return <DropdownMenu>
    {chosen ? <span className='inline-flex h-[22px] shrink-0 items-center gap-1 rounded-sm border border-border bg-surface ps-2 pe-1 type-caption'>
      <DropdownMenuTrigger className='inline-flex items-center gap-1 rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-ring'>
        <span className='text-muted-foreground'>{label}</span><span className='text-foreground'>{chosen}</span>
      </DropdownMenuTrigger>
      <button type='button' aria-label={`Clear the ${label.toLowerCase()} filter`} onClick={() => onChange(null)}
        className='inline-flex size-4 items-center justify-center rounded-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring'>
        <X aria-hidden className='size-3' />
      </button>
    </span> : <DropdownMenuTrigger asChild><FilterChip label={label} disabled={!options.length} /></DropdownMenuTrigger>}
    <DropdownMenuContent align='start' className='min-w-44'>
      <DropdownMenuRadioGroup value={value ?? ''} onValueChange={next => onChange(next || null)}>
        {options.map(option => <DropdownMenuRadioItem key={option.value} value={option.value}>{option.label}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>
}

// A schematic of a report page in the chart colours. It is decoration, not the dashboard's data.
const TONES = [
  { head: 'bg-chart-1', bar: 'bg-chart-1', line: 'var(--chart-2)' },
  { head: 'bg-chart-4', bar: 'bg-chart-4', line: 'var(--chart-5)' },
  { head: 'bg-chart-3', bar: 'bg-chart-3', line: 'var(--chart-2)' },
  { head: 'bg-chart-5', bar: 'bg-chart-5', line: 'var(--chart-1)' },
  { head: 'bg-chart-8', bar: 'bg-chart-8', line: 'var(--chart-2)' },
]
const BARS = [16, 22, 18, 26, 30, 24, 34, 38, 36, 42]

function toneOf(id: string) {
  let hash = 0
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return TONES[hash % TONES.length]
}

function Thumbnail({ id }: { id: string }) {
  const tone = toneOf(id)
  return <span aria-hidden className='light block h-[130px] overflow-hidden bg-subtle'>
    <span className={cn('flex h-[22px] items-center gap-1.5 px-2.5', tone.head)}>
      <span className='size-2.5 rounded-[3px] bg-surface' /><span className='h-1.5 w-[70px] rounded-full bg-surface/60' />
    </span>
    <span className='grid grid-cols-4 gap-1.5 px-2.5 pt-2'>
      {Array.from({ length: 4 }, (_, i) => <span key={i} className='h-[22px] rounded-xs bg-surface' />)}
    </span>
    <span className='grid grid-cols-2 gap-1.5 px-2.5 pt-1.5'>
      <span className='relative h-[62px] overflow-hidden rounded-xs bg-surface'>
        <svg viewBox='0 0 170 62' preserveAspectRatio='none' className='absolute inset-0 size-full'>
          <path d='M12 46L34 38L56 42L78 28L100 32L122 18L156 12' fill='none' stroke={tone.line} strokeWidth='2' vectorEffect='non-scaling-stroke' />
        </svg>
      </span>
      <span className='flex h-[62px] items-end justify-around rounded-xs bg-surface px-2 pb-2'>
        {BARS.map((height, i) => <span key={i} className={cn('w-[9px] rounded-[2px]', tone.bar)} style={{ height }} />)}
      </span>
    </span>
  </span>
}

/** A small page schematic for the phone list (M10): 64 × 48, radius 6. */
function MiniThumbnail({ id }: { id: string }) {
  const tone = toneOf(id)
  return <span aria-hidden className='light hidden h-12 w-16 shrink-0 flex-col overflow-hidden rounded-sm border border-border bg-subtle @max-md/home:flex'>
    <span className={cn('h-2.5 shrink-0', tone.head)} />
    <span className='flex flex-1 items-end justify-center gap-[3px] pb-1.5'>
      {BARS.slice(3, 9).map((height, i) => <span key={i} className={cn('w-[5px] rounded-[1px]', tone.bar)} style={{ height: height / 2 }} />)}
    </span>
  </span>
}

function DashboardCard({ item, me, onOpen }: { item: DashboardEntry; me: string; onOpen: (entry: { dashboardId: string; workspaceId: string }) => void }) {
  const published = Boolean(item.current_publication_id)
  const ownedBy = item.owner_name === me ? 'Owned by you' : `Owned by ${item.owner_name}`
  // Wide: a card with a page schematic. Phone (M10): a list row with a small schematic and one caption line.
  return <button type='button' onClick={() => onOpen({ dashboardId: item.resource_id, workspaceId: item.workspace_id })}
    className={cn('flex w-full flex-col overflow-hidden rounded-xl border border-border bg-surface text-left outline-none transition-colors hover:border-input focus-visible:ring-2 focus-visible:ring-ring',
      '@max-md/home:min-h-[72px] @max-md/home:flex-row @max-md/home:items-center @max-md/home:gap-3 @max-md/home:rounded-none @max-md/home:border-x-0 @max-md/home:border-t-0 @max-md/home:border-divider @max-md/home:py-3 @max-md/home:hover:border-divider')}>
    <span className='contents @max-md/home:hidden'><Thumbnail id={item.resource_id} /></span>
    <MiniThumbnail id={item.resource_id} />
    <span className='flex flex-col gap-1.5 border-t border-border px-3 pt-2.5 pb-3 @max-md/home:hidden'>
      <span className='flex h-6 min-w-0 items-center type-body-medium text-foreground'><span className='truncate'>{item.title}</span></span>
      <span className='flex min-w-0 items-center gap-1.5'>
        <StatusBadge tone={published ? 'success' : 'neutral'}>{published ? 'Published' : 'Draft'}</StatusBadge>
        <span className='inline-flex h-[18px] min-w-0 items-center rounded-sm bg-muted px-1.5 type-caption text-ink-secondary'>
          <span className='truncate'>{spaceName(item.space)}</span>
        </span>
        <span className='inline-flex shrink-0 items-center gap-[3px] type-caption text-muted-foreground'>
          {item.editable ? <Pencil aria-hidden className='size-[11px]' /> : <Eye aria-hidden className='size-[11px]' />}
          {item.editable ? 'Can edit' : 'View only'}
        </span>
        <span className='ms-auto shrink-0' title={ownedBy}>
          <InitialsAvatar name={item.owner_name} />
          <span className='sr-only'>{ownedBy}</span>
        </span>
      </span>
      <time dateTime={item.updated_at} className='type-caption text-muted-foreground tabular-nums'>{editedLabel(item.updated_at)}</time>
    </span>
    <span className='hidden min-w-0 flex-1 flex-col gap-0.5 @max-md/home:flex'>
      <span className='truncate type-body text-foreground'>{item.title}</span>
      <span className='truncate type-caption text-muted-foreground'>
        {spaceName(item.space)} · {published ? 'published' : 'draft'} · {editedLabel(item.updated_at).toLowerCase()}
      </span>
    </span>
  </button>
}

function CreateDashboard({ spaces, onClose, onCreated }: {
  spaces: WorkspaceSpace[]; onClose: () => void; onCreated: (entry: { dashboardId: string; workspaceId: string }) => void
}) {
  const epoch = useAuthStore(state => state.securityEpoch)
  const [title, setTitle] = useState('')
  const [workspaceId, setWorkspaceId] = useState('personal')
  const [busy, setBusy] = useState(false)
  async function create() {
    setBusy(true)
    const dashboardId = crypto.randomUUID()
    try {
      await nativeDocuments(epoch).createDashboard({ workspace_id: workspaceId, definition: {
        schema_version: 2, dashboard_id: dashboardId, title: title.trim(), description: '', columns: 12,
        pages: [{ page_id: crypto.randomUUID(), title: 'Overview', widgets: [] }], filters: [], actions: [],
      } }, crypto.randomUUID())
      onCreated({ dashboardId, workspaceId })
    } catch {
      toast.error('The dashboard could not be created in this workspace.')
    } finally {
      setBusy(false)
    }
  }
  return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>New dashboard</DialogTitle>
        <DialogDescription>Personal dashboards stay private. Dashboards in a shared workspace can be shared with roles.</DialogDescription>
      </DialogHeader>
      <div className='flex flex-col gap-3'>
        <div className='flex flex-col gap-1'>
          <Label htmlFor='new-dashboard-title'>Name</Label>
          <Input id='new-dashboard-title' autoFocus value={title} maxLength={256} placeholder='Sales performance'
            onChange={event => setTitle(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && title.trim()) void create() }} />
        </div>
        <div className='flex flex-col gap-1'>
          <Label>Workspace</Label>
          <Select value={workspaceId} onValueChange={setWorkspaceId}>
            <SelectTrigger aria-label='Workspace' className='w-full'><SelectValue /></SelectTrigger>
            <SelectContent>{spaces.map(item => <SelectItem key={item.id} value={item.id}>{spaceName(item)}</SelectItem>)}</SelectContent>
          </Select>
        </div>
      </div>
      <DialogFooter>
        <Button variant='outline' onClick={onClose}>Cancel</Button>
        <Button disabled={!title.trim() || busy} onClick={() => void create()}>{busy ? 'Creating…' : 'Create dashboard'}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
