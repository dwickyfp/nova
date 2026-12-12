import { useMemo, useState } from 'react'
import { Ellipsis, ExternalLink, Eye, LayoutDashboard, Pencil, Plus, Search, Star, Trash2, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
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
import { canDeleteDashboard, useDashboards, type DashboardEntry } from './hooks'
import { FavoriteStar, useFavorites } from './favorites'
import { DeleteDashboardDialog, type DeletingDashboard } from './delete-dashboard'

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
  const favorites = useFavorites()
  const me = useAuthStore(state => state.auth.user?.username ?? '')
  const [search, setSearch] = useState('')
  const [scope, setScope] = useState<Scope>('all')
  const [space, setSpace] = useState<string | null>(null)
  const [owner, setOwner] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [deleting, setDeleting] = useState<DeletingDashboard | null>(null)
  // M10: on a phone the search field opens from the header's search button.
  const [searching, setSearching] = useState(false)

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
  // Favorites follow the same search and filters, in the order they were starred.
  // A dashboard the role can no longer see is never shown, even if it is starred.
  const starred = favorites.ids.flatMap(id => visible.find(item => item.resource_id === id) ?? [])
  const cardProps = { me, onOpen, isFavorite: favorites.has, onFavorite: favorites.toggle, onDelete: setDeleting }

  return <div className='@container/home flex min-h-0 flex-1 flex-col'>
    <div className='shrink-0 px-5 pt-4 pb-3.5 @max-md/home:hidden'>
      <PageHeader title='Dashboards'
        description='Share a dashboard with roles. Everyone sees only the rows and columns their role allows.'
        actions={<Button onClick={() => setCreating(true)}><Plus />New dashboard</Button>} />
    </div>
    {/* M10 phone app bar: 52 high, the title, then Search and New dashboard as 44 px taps. */}
    <div className='hidden h-[52px] shrink-0 items-center gap-1 border-b border-divider ps-4 pe-2 @max-md/home:flex'>
      <h1 className='min-w-0 flex-1 truncate type-title-section text-foreground'>Dashboards</h1>
      <Button variant='ghost' size='icon' className='size-11 rounded-[10px]' aria-label='Search dashboards' aria-expanded={searching || Boolean(search)}
        onClick={() => setSearching(!searching)}><Search className='size-5' /></Button>
      <Button variant='ghost' size='icon' className='size-11 rounded-[10px]' aria-label='New dashboard' onClick={() => setCreating(true)}><Plus className='size-5' /></Button>
    </div>
    <div className='flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 pt-1 pb-5 @max-md/home:gap-1.5 @max-md/home:px-4 @max-md/home:pt-3'>
      <div role='toolbar' aria-label='Find dashboards' className='flex min-h-[26px] shrink-0 flex-wrap items-center gap-2'>
        <div className={cn('relative w-full sm:w-[220px]', !searching && !search && '@max-md/home:hidden')}>
          <Search aria-hidden className='pointer-events-none absolute top-1/2 left-2 size-[13px] -translate-y-1/2 text-muted-foreground' />
          <Input aria-label='Search dashboards' autoFocus={searching} placeholder='Search dashboards' value={search} onChange={event => setSearch(event.target.value)}
            className='h-[26px] rounded-(--radius-nav) border-shell pl-[27px]' />
        </div>
        <Segmented label='Show' value={scope} onChange={setScope}
          className='@max-md/home:h-10 @max-md/home:w-full @max-md/home:rounded-[10px] @max-md/home:*:h-9 @max-md/home:*:flex-1 @max-md/home:*:justify-center @max-md/home:*:rounded-lg @max-md/home:*:type-body'
          items={[
          { value: 'all', label: 'All', count: counts.all },
          { value: 'shared', label: 'Shared with me', short: 'Shared', count: counts.shared },
          { value: 'drafts', label: 'Drafts', count: counts.drafts },
        ]} />
        <span className='contents @max-md/home:hidden'><ChoiceChip label='Space' value={space} chosen={chosenSpace ? spaceName(chosenSpace) : undefined}
          options={usedSpaces.map(item => ({ value: item.id, label: spaceName(item) }))} onChange={setSpace} />
        <ChoiceChip label='Owner' value={owner} chosen={owner ?? undefined}
          options={owners.map(name => ({ value: name, label: name === me ? `${name} (you)` : name }))} onChange={setOwner} /></span>
        <span className='ms-auto type-caption text-muted-foreground max-sm:hidden'>Sorted by last edited</span>
      </div>

      {pending ? <div role='status' aria-label='Loading dashboards' className='flex flex-col gap-3'>
        <SectionHead title='All dashboards' />
        <div className='grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),372px))] gap-3.5'>
          {Array.from({ length: 6 }, (_, i) => <div key={i} className='h-[205px] rounded-xl border border-border bg-subtle' />)}
        </div>
      </div> : error ? <EmptyState variant='error' title='Dashboards are unavailable' description='They could not be loaded with your current access.'
        action={<Button variant='outline' onClick={refetch}>Try again</Button>} />
        : <>
        {favorites.ready && (starred.length > 0
          ? <section aria-labelledby='favorite-dashboards' className='flex flex-col gap-3 @max-md/home:gap-1.5'>
            <span className='contents @max-md/home:hidden'><SectionHead id='favorite-dashboards' title='Favorites' count={starred.length} note='Only you see your favorites' /></span>
            <PhoneLabel id='favorite-dashboards-phone'>Favorites</PhoneLabel>
            <ul className='grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),372px))] gap-3.5 @max-md/home:flex @max-md/home:flex-col @max-md/home:gap-0'>
              {/* A phone lists favourites as the same rows as All dashboards (M10). */}
              {starred.map(item => <li key={item.resource_id} className='@max-md/home:[&:last-child_article]:border-b-0'>
                <span className='contents @max-md/home:hidden'><FavoriteCard item={item} {...cardProps} /></span>
                <span className='hidden @max-md/home:contents'><DashboardCard item={item} {...cardProps} /></span>
              </li>)}
            </ul>
          </section>
          : !favorites.ids.length && !narrowed && visible.length > 0 && <p className='flex min-h-11 items-center gap-2 rounded-lg border border-dashed border-input px-3 type-body text-ink-secondary'>
            <Star aria-hidden className='mx-[5px] size-3.5 shrink-0 text-disabled' strokeWidth={1.6} />
            Star a dashboard to keep it in Favorites, above All dashboards. Only you see your favorites.
          </p>)}
        <section aria-labelledby='all-dashboards' className='flex flex-col gap-3 @max-md/home:gap-1.5'>
          <span className='contents @max-md/home:hidden'><SectionHead id='all-dashboards' title='All dashboards' count={visible.length} /></span>
          <PhoneLabel>All dashboards</PhoneLabel>
          {!visible.length ? <EmptyState icon={LayoutDashboard} title={narrowed ? 'No dashboards match' : 'No dashboards yet'}
            description={narrowed ? 'Try another name, or clear a filter.' : 'Create a dashboard, add data and build charts, or ask Astro to build one with you. Every chart runs with your current role.'}
            action={!narrowed ? <Button onClick={() => setCreating(true)}><Plus />New dashboard</Button> : undefined} />
            : <ul className='grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),372px))] gap-3.5 @max-md/home:flex @max-md/home:flex-col @max-md/home:gap-0'>
              {/* On a phone a starred dashboard is listed once, under Favorites (M10). */}
              {visible.map(item => <li key={item.resource_id} className={cn('@max-md/home:[&:last-child_article]:border-b-0', starred.includes(item) && '@max-md/home:hidden')}><DashboardCard item={item} {...cardProps} /></li>)}
            </ul>}
        </section>
      </>}
    </div>
    {creating && <CreateDashboard spaces={spaces.filter(item => item.permission !== 'view')} onClose={() => setCreating(false)}
      onCreated={entry => { setCreating(false); refetch(); onOpen(entry) }} />}
    <DeleteDashboardDialog dashboard={deleting} onClose={() => setDeleting(null)}
      onDeleted={() => { setDeleting(null); refetch() }} />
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

/** A small page schematic: 64 × 48 in the phone list (M10), 76 × 48 in Favorites (D1); radius 6. */
function MiniThumbnail({ id, favorite = false }: { id: string; favorite?: boolean }) {
  const tone = toneOf(id)
  return <span aria-hidden className={cn('light h-12 shrink-0 flex-col overflow-hidden rounded-sm border border-divider bg-subtle',
    favorite ? 'flex w-[76px]' : 'hidden w-16 @max-md/home:flex')}>
    <span className={cn('shrink-0', favorite ? 'h-[9px]' : 'h-2.5', tone.head)} />
    {favorite && <span className='flex gap-[3px] px-[5px] pt-1'>
      {Array.from({ length: 3 }, (_, i) => <span key={i} className='h-2 w-5 rounded-[2px] bg-surface' />)}
    </span>}
    {favorite ? <span className='relative flex flex-1 items-end gap-[3px] px-2 pb-1.5'>
      {BARS.slice(0, 5).map((height, i) => <span key={i} className={cn('w-[5px] rounded-[1px]', tone.bar)} style={{ height: height / 2.6 }} />)}
      <svg viewBox='0 0 76 27' className='absolute inset-0 size-full'>
        <path d='M46 17L54 12L61 14L70 6' fill='none' stroke={tone.line} strokeWidth='1.5' />
      </svg>
    </span> : <span className='flex flex-1 items-end justify-center gap-[3px] pb-1.5'>
      {BARS.slice(3, 9).map((height, i) => <span key={i} className={cn('w-[5px] rounded-[1px]', tone.bar)} style={{ height: height / 2 }} />)}
    </span>}
  </span>
}

type CardProps = {
  item: DashboardEntry; me: string; onOpen: (entry: { dashboardId: string; workspaceId: string }) => void
  isFavorite: (id: string) => boolean; onFavorite: (id: string, favorite: boolean) => void
  onDelete: (dashboard: DeletingDashboard) => void
}

/** Opens the dashboard; it covers the whole card, while the star and the menu sit above it. */
function OpenLink({ item, onOpen, className }: Pick<CardProps, 'item' | 'onOpen'> & { className?: string }) {
  return <button type='button' onClick={() => onOpen({ dashboardId: item.resource_id, workspaceId: item.workspace_id })}
    className={cn('min-w-0 truncate text-start outline-none after:absolute after:inset-0 after:rounded-[inherit] after:content-[""] focus-visible:after:ring-2 focus-visible:after:ring-ring', className)}>
    {item.title}
  </button>
}

/** The card's `…` menu: open it, star and unstar it, and, for its owner, delete it. */
function CardMenu({ item, me, onOpen, isFavorite, onFavorite, onDelete }: CardProps) {
  const favorite = isFavorite(item.resource_id)
  // The owner's list entry is the draft, whose revision the delete expects.
  const deletable = item.editable && canDeleteDashboard(item.owner_name, me)
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button variant='ghost' size='icon-sm' className='relative z-10 shrink-0' aria-label={`More for ${item.title}`}><Ellipsis /></Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align='end' className='min-w-48'>
      <DropdownMenuItem onSelect={() => onOpen({ dashboardId: item.resource_id, workspaceId: item.workspace_id })}><ExternalLink />Open</DropdownMenuItem>
      <DropdownMenuItem onSelect={() => onFavorite(item.resource_id, !favorite)}>
        <Star />{favorite ? 'Remove from favorites' : 'Add to favorites'}
      </DropdownMenuItem>
      {deletable && <>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant='destructive' onSelect={() => onDelete({ id: item.resource_id, title: item.title, revision: item.revision })}>
          <Trash2 />Delete
        </DropdownMenuItem>
      </>}
    </DropdownMenuContent>
  </DropdownMenu>
}

function OwnerAvatar({ item, me }: { item: DashboardEntry; me: string }) {
  const ownedBy = item.owner_name === me ? 'Owned by you' : `Owned by ${item.owner_name}`
  return <span className='relative z-10 shrink-0' title={ownedBy}>
    <InitialsAvatar name={item.owner_name} />
    <span className='sr-only'>{ownedBy}</span>
  </span>
}

function DashboardCard({ item, me, onOpen, isFavorite, onFavorite, onDelete }: CardProps) {
  const published = Boolean(item.current_publication_id)
  const favorite = isFavorite(item.resource_id)
  // Wide: a card with a page schematic. Phone (M10): a list row with a small schematic and one caption line.
  return <article className={cn('relative flex w-full flex-col overflow-hidden rounded-xl border border-border bg-surface text-left transition-colors hover:border-input',
    '@max-md/home:min-h-[72px] @max-md/home:flex-row @max-md/home:items-center @max-md/home:gap-3 @max-md/home:rounded-none @max-md/home:border-x-0 @max-md/home:border-t-0 @max-md/home:border-divider @max-md/home:py-3 @max-md/home:hover:border-divider')}>
    <span className='contents @max-md/home:hidden'><Thumbnail id={item.resource_id} /></span>
    <MiniThumbnail id={item.resource_id} />
    <span className='flex flex-col gap-1.5 border-t border-border px-3 pt-2.5 pb-3 @max-md/home:hidden'>
      <span className='flex h-6 min-w-0 items-center gap-1 type-body-medium text-foreground'>
        <OpenLink item={item} onOpen={onOpen} className='flex-1' />
        <FavoriteStar title={item.title} on={favorite} onChange={next => onFavorite(item.resource_id, next)} className='relative z-10' />
        <CardMenu item={item} me={me} onOpen={onOpen} isFavorite={isFavorite} onFavorite={onFavorite} onDelete={onDelete} />
      </span>
      <span className='flex h-6 min-w-0 items-center gap-1.5'>
        <StatusBadge tone={published ? 'success' : 'neutral'}>{published ? 'Published' : 'Draft'}</StatusBadge>
        <span className='inline-flex h-[18px] min-w-0 items-center rounded-sm bg-muted px-1.5 type-caption text-ink-secondary'>
          <span className='truncate'>{spaceName(item.space)}</span>
        </span>
        <span className='inline-flex shrink-0 items-center gap-[3px] type-caption text-muted-foreground'>
          {item.editable ? <Pencil aria-hidden className='size-[11px]' /> : <Eye aria-hidden className='size-[11px]' />}
          {item.editable ? 'Can edit' : 'View only'}
        </span>
        <span className='ms-auto' />
        <OwnerAvatar item={item} me={me} />
      </span>
      <time dateTime={item.updated_at} className='block h-3.5 type-caption text-muted-foreground tabular-nums'>{editedLabel(item.updated_at)}</time>
    </span>
    <span className='hidden min-w-0 flex-1 flex-col gap-0.5 @max-md/home:flex'>
      <OpenLink item={item} onOpen={onOpen} className='type-body-medium text-foreground' />
      <span className='truncate type-caption text-muted-foreground'>
        {spaceName(item.space)} · {published ? editedLabel(item.updated_at).replace(/^Edited/, 'edited') : 'draft'}
      </span>
    </span>
    <FavoriteStar title={item.title} on={favorite} onChange={next => onFavorite(item.resource_id, next)} size='tap' className='relative z-10 hidden @max-md/home:inline-flex' />
  </article>
}

/** M10 section label: Caption/Medium, muted, 8 above and 2 below; the wide page uses SectionHead. */
function PhoneLabel({ id, children }: { id?: string; children: React.ReactNode }) {
  return <h2 id={id} className='hidden pt-2 pb-0.5 type-caption-medium text-muted-foreground @max-md/home:block'>{children}</h2>
}

/** D1 Favorites: a 64 px row card with a small schematic, the space and last edit, and the star. */
function FavoriteCard({ item, me, onOpen, onFavorite }: CardProps) {
  return <article className='relative flex h-16 min-w-0 items-center gap-2.5 rounded-lg border border-border bg-surface px-2 transition-colors hover:border-input'>
    <MiniThumbnail id={item.resource_id} favorite />
    <span className='flex min-w-0 flex-1 flex-col gap-0.5'>
      <OpenLink item={item} onOpen={onOpen} className='type-body-medium text-foreground' />
      <span className='truncate type-caption text-muted-foreground'>{spaceName(item.space)} · {editedLabel(item.updated_at)}</span>
    </span>
    <OwnerAvatar item={item} me={me} />
    <FavoriteStar title={item.title} on onChange={next => onFavorite(item.resource_id, next)} className='relative z-10' />
  </article>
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
