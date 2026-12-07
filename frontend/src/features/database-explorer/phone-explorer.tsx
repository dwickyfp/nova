import { Fragment, useMemo, useState } from 'react'
import {
  ChevronRight,
  Clock,
  Code,
  Copy,
  Ellipsis,
  Eye,
  GitBranch,
  HardDrive,
  Pencil,
  RefreshCw,
  Search,
  Sigma,
  Table,
  Table2,
  Trash2,
  X,
  type LucideIcon,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { PhoneAppBar, phoneTapIconClass } from '@/components/layout/phone-header'
import { formatRelativeTime } from '@/features/dashboard/home-data'
import { EMPTY_LABEL, LOADING_LABEL, compactCount, findNodeById, getNodeIcon, getNodeTypeLabel, qualifiedNameOf } from './helpers'
import type { Tone } from './object-header'
import type { ObjectAction } from './tree-node-row'
import type { DatabaseObjectsResponse, ExplorerNode } from './types'

/**
 * The drill-down list that replaces the explorer tree below 1024 px (RULES
 * §5b, frames P2 and T2): Catalogs, then a catalog's databases, then a
 * database's Tables and Other objects, then one group's objects. A level is a
 * tree node id ('' is the catalog list); Streams and pipes share one level.
 */
export const STREAMS_AND_PIPES = '::streams-and-pipes'

const tileClass: Record<Tone, string> = {
  lake: 'bg-tile-lake-bg text-tile-lake',
  green: 'bg-tile-green-bg text-tile-green',
  amber: 'bg-tile-amber-bg text-tile-amber',
  rose: 'bg-tile-rose-bg text-tile-rose',
  teal: 'bg-tile-teal-bg text-tile-teal',
  slate: 'bg-tile-slate-bg text-tile-slate',
}

/** P2 "Other objects": each group's icon and tile tone. */
const GROUP_LOOK: Record<string, { icon: LucideIcon; tone: Tone }> = {
  views: { icon: Eye, tone: 'teal' },
  mvs: { icon: Table2, tone: 'green' },
  [STREAMS_AND_PIPES]: { icon: GitBranch, tone: 'amber' },
  tasks: { icon: Clock, tone: 'slate' },
  stages: { icon: HardDrive, tone: 'slate' },
  functions: { icon: Sigma, tone: 'slate' },
}

const LEAF_TONE: Partial<Record<ExplorerNode['type'], Tone>> = {
  table: 'lake',
  view: 'teal',
  materialized_view: 'green',
  stream: 'amber',
  pipe: 'amber',
  catalog: 'lake',
  database: 'lake',
}

const RELATIONS = new Set(['table', 'view', 'materialized_view'])

/** A real child: not the tree's loading or empty placeholder. */
const realChildren = (node: ExplorerNode | null | undefined) =>
  (node?.children ?? []).filter((child) => child.label !== LOADING_LABEL && child.label !== EMPTY_LABEL)

const groupSuffix = (group: ExplorerNode) => group.id.slice(group.id.lastIndexOf('-') + 1)

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`

const lower = (text: string) => (text ? text.charAt(0).toLowerCase() + text.slice(1) : text)

/** "06:00" when the run is within a day, "Dec 7" after that. */
function runTime(iso: string, now = Date.now()): string {
  const date = new Date(iso)
  if (date.getTime() - now < 24 * 3600_000) {
    return date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  }
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

export type ListRow = {
  id: string
  title: string
  sub?: string
  /** Tablet: the count beside the chevron. */
  value?: string
  icon: LucideIcon
  tone: Tone
  /** Drills into a level instead of opening an object. */
  level?: boolean
  node?: ExplorerNode
}

export type ListSection = { label: string; count?: number; rows: ListRow[] }

export type DrillView = {
  /** The node the level stands for; null for the catalog list. */
  node: ExplorerNode | null
  title: string
  subtitle?: string
  /** Breadcrumb from the catalog list to this level: [label, level id]. */
  trail: Array<[string, string]>
  sections: ListSection[]
  loading: boolean
  parent: string | null
}

function tableSub(node: ExplorerNode, data: DatabaseObjectsResponse | undefined, withTime: boolean): string | undefined {
  const summary = data?.tables.find((table) => table.name === node.label)
  if (!summary || summary.row_count == null) return undefined
  const rows = `${compactCount(summary.row_count, true)} rows`
  if (!withTime || !summary.update_time) return rows
  const when = formatRelativeTime(summary.update_time)
  return `${rows} · updated ${/^(Just now|Yesterday)$/.test(when) ? lower(when) : when}`
}

function groupSub(key: string, items: ExplorerNode[], data: DatabaseObjectsResponse | undefined): string {
  const n = items.length
  switch (key) {
    case 'views':
      return plural(n, 'view')
    case 'mvs':
      return n === 1 ? items[0].label : plural(n, 'materialized view')
    case 'tasks': {
      const next = (data?.tasks ?? [])
        .map((task) => task.next_run_at)
        .filter((value): value is string => !!value)
        .sort()[0]
      return next ? `${plural(n, 'task')} · next run ${runTime(next)}` : plural(n, 'task')
    }
    case 'stages': {
      const names = items.map((item) => `@${item.label}`)
      return names.length > 2 ? `${names.slice(0, 2).join(' · ')} · +${names.length - 2}` : names.join(' · ')
    }
    case 'functions':
      return plural(n, 'function')
    default:
      return `${n}`
  }
}

/** The rows a level shows, built from the explorer tree and the database's listing. */
export function drillView(
  tree: ExplorerNode[],
  level: string,
  dbCache: Map<string, DatabaseObjectsResponse>,
  catalogLabels: Map<string, string>,
  query: string,
  withTime: boolean,
): DrillView {
  const needle = query.trim().toLowerCase()
  const match = (row: { title: string }) => !needle || row.title.toLowerCase().includes(needle)
  const merged = level.endsWith(STREAMS_AND_PIPES)
  const node = level ? findNodeById(tree, merged ? level.slice(0, -STREAMS_AND_PIPES.length) : level) : null
  const catalog = node?.catalog ? findNodeById(tree, `catalog-${node.catalog}`) : node?.type === 'catalog' ? node : null
  const database = node && node.type !== 'catalog' && node.catalog && node.database
    ? findNodeById(tree, `db-${node.catalog}-${node.database}`)
    : null
  const data = node?.catalog && node.database ? dbCache.get(`${node.catalog}/${node.database}`) : undefined

  const trail: Array<[string, string]> = []
  if (node) trail.push(['Catalogs', ''])
  if (catalog) trail.push([catalog.label, catalog.id])
  if (database) trail.push([database.label, database.id])
  if (node?.type === 'group') trail.push([node.label, node.id])
  if (merged) trail.push(['Streams and pipes', level])

  const leaf = (child: ExplorerNode): ListRow => ({
    id: child.id,
    title: child.label,
    sub: child.type === 'table' ? tableSub(child, data, withTime) : undefined,
    icon: child.type === 'table' ? Table : getNodeIcon(child.type),
    tone: LEAF_TONE[child.type] ?? 'slate',
    node: child,
  })

  if (!node) {
    const rows = tree.map((cat) => ({
      id: cat.id,
      title: cat.label,
      sub: [plural(cat.children?.length ?? 0, 'database'), catalogLabels.get(cat.id)].filter(Boolean).join(' · '),
      icon: getNodeIcon('catalog'),
      tone: 'lake' as Tone,
      level: true,
      node: cat,
    }))
    return { node: null, title: 'Database Explorer', trail, sections: [{ label: 'Catalogs', count: rows.length, rows: rows.filter(match) }], loading: false, parent: null }
  }

  if (node.type === 'catalog') {
    const rows = realChildren(node).map((db) => ({ id: db.id, title: db.label, icon: getNodeIcon('database'), tone: 'lake' as Tone, level: true, node: db }))
    return {
      node,
      title: node.label,
      subtitle: [catalogLabels.get(node.id), 'catalog'].filter(Boolean).join(' · '),
      trail,
      sections: [{ label: 'Databases', count: rows.length, rows: rows.filter(match) }],
      loading: false,
      parent: '',
    }
  }

  if (node.type === 'database' && !merged) {
    const groups = realChildren(node).filter((group) => group.type === 'group')
    const loading = (node.children ?? []).some((child) => child.label === LOADING_LABEL)
    const tables = groups.find((group) => groupSuffix(group) === 'tables')
    const tableRows = realChildren(tables).map(leaf)
    const other: ListRow[] = []
    const streams = groups.find((group) => groupSuffix(group) === 'streams')
    const pipes = groups.find((group) => groupSuffix(group) === 'pipes')
    for (const group of groups) {
      const key = groupSuffix(group)
      if (key === 'tables') continue
      if (key === 'streams' || key === 'pipes') {
        if (group !== (streams ?? pipes)) continue
        const s = realChildren(streams).filter((child) => match({ title: child.label }))
        const p = realChildren(pipes).filter((child) => match({ title: child.label }))
        if (s.length + p.length === 0) continue
        other.push({
          id: `${node.id}${STREAMS_AND_PIPES}`,
          title: 'Streams and pipes',
          sub: [s.length ? plural(s.length, 'stream') : null, p.length ? plural(p.length, 'pipe') : null].filter(Boolean).join(' · '),
          value: String(s.length + p.length),
          icon: GROUP_LOOK[STREAMS_AND_PIPES].icon,
          tone: GROUP_LOOK[STREAMS_AND_PIPES].tone,
          level: true,
        })
        continue
      }
      const items = realChildren(group).filter((child) => match({ title: child.label }))
      if (items.length === 0) continue
      const look = GROUP_LOOK[key] ?? { icon: getNodeIcon(items[0].type), tone: 'slate' as Tone }
      other.push({
        id: group.id,
        title: group.label,
        sub: groupSub(key, items, data),
        value: String(items.length),
        icon: look.icon,
        tone: look.tone,
        level: true,
        node: group,
      })
    }
    other.sort((a, b) => phoneRank(a.id) - phoneRank(b.id))
    const shownTables = tableRows.filter(match)
    return {
      node,
      title: node.label,
      subtitle: `${node.catalog} · database`,
      trail,
      sections: [
        ...(tables ? [{ label: 'Tables', count: shownTables.length, rows: shownTables }] : []),
        ...(other.length ? [{ label: 'Other objects', rows: other }] : []),
      ],
      loading,
      parent: catalog?.id ?? '',
    }
  }

  const items = merged
    ? [...realChildren(groupOf(node, 'streams')), ...realChildren(groupOf(node, 'pipes'))]
    : realChildren(node)
  const rows = items.map(leaf).filter(match)
  return {
    node,
    title: merged ? 'Streams and pipes' : node.label,
    subtitle: node.database ? `${node.database} · ${plural(items.length, 'object')}` : undefined,
    trail,
    sections: [{ label: merged ? 'Streams and pipes' : node.label, count: rows.length, rows }],
    loading: false,
    parent: database?.id ?? '',
  }
}

/** P2 and T2 list Other objects as Views, Materialized views, Streams and pipes, Tasks, Stages, Functions. */
const PHONE_ORDER = ['views', 'mvs', STREAMS_AND_PIPES, 'loads', 'tasks', 'stages', 'functions']
function phoneRank(id: string): number {
  const key = id.endsWith(STREAMS_AND_PIPES) ? STREAMS_AND_PIPES : id.slice(id.lastIndexOf('-') + 1)
  const index = PHONE_ORDER.indexOf(key)
  return index === -1 ? PHONE_ORDER.length : index
}

function groupOf(database: ExplorerNode, suffix: string): ExplorerNode | undefined {
  return (database.children ?? []).find((child) => child.type === 'group' && groupSuffix(child) === suffix)
}

/** The relation menu of the tree's right-click (04f), as the phone's ⋯ sheet. */
export function ObjectMenuItems({ node, onAction }: { node: ExplorerNode; onAction: (action: ObjectAction) => void }) {
  if (!RELATIONS.has(node.type) || !qualifiedNameOf(node)) return null
  const native = node.type === 'table' && (node.catalog ?? 'default_catalog') === 'default_catalog'
  return (
    <>
      <DropdownMenuItem onSelect={() => onAction('copy-name')}>
        <Copy />
        Copy name
      </DropdownMenuItem>
      {node.type === 'table' ? (
        <DropdownMenuItem onSelect={() => onAction('copy-ddl')}>
          <Code />
          Copy CREATE statement
        </DropdownMenuItem>
      ) : null}
      {native ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => onAction('rename')}>
            <Pencil />
            Rename…
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => onAction('truncate')}>
            <X />
            Truncate…
          </DropdownMenuItem>
          <DropdownMenuItem variant='destructive' onSelect={() => onAction('drop')}>
            <Trash2 />
            Drop table…
          </DropdownMenuItem>
        </>
      ) : null}
    </>
  )
}

/** The ⋯ target of a phone app bar. */
export function PhoneMoreMenu({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger aria-label={label} className={phoneTapIconClass}>
        <Ellipsis aria-hidden='true' />
      </DropdownMenuTrigger>
      <DropdownMenuContent align='end' className='w-[230px]'>
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

type DrillListProps = {
  view: DrillView
  query: string
  onQuery: (value: string) => void
  onLevel: (level: string) => void
  onOpen: (node: ExplorerNode) => void
  selectedId?: string
}

/** mob_space `searchField`: 44 high, radius 10, strong border, 18 px icon, 14/20 text. */
function PhoneSearch({ value, onChange, placeholder }: { value: string; onChange: (value: string) => void; placeholder: string }) {
  return (
    <label className='flex h-11 shrink-0 items-center gap-2 rounded-[10px] border border-input bg-surface px-3 focus-within:ring-2 focus-within:ring-ring'>
      <Search aria-hidden='true' className='size-[18px] shrink-0 text-muted-foreground' />
      <input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        className='min-w-0 flex-1 bg-transparent text-[14px] leading-5 text-foreground outline-none placeholder:text-muted-foreground'
      />
    </label>
  )
}

/** P2 (Compact): search, breadcrumb chips, Tables and Other objects as 56 px touch rows. */
export function PhoneDrillList({ view, query, onQuery, onLevel, onOpen, onRefresh }: DrillListProps & { onRefresh: () => void }) {
  const name = view.node ? qualifiedNameOf(view.node) : null
  return (
    <div className='flex min-h-0 flex-1 flex-col'>
      <PhoneAppBar
        title={view.title}
        subtitle={view.subtitle}
        onBack={view.parent === null ? undefined : () => onLevel(view.parent ?? '')}
        backLabel={`Back to ${view.trail.length > 1 ? view.trail[view.trail.length - 2][0] : 'Catalogs'}`}
        actions={
          <PhoneMoreMenu label={`More actions for ${view.title}`}>
            <DropdownMenuItem onSelect={onRefresh}>
              <RefreshCw />
              Refresh
            </DropdownMenuItem>
            {name ? (
              <DropdownMenuItem onSelect={() => void navigator.clipboard.writeText(name)}>
                <Copy />
                Copy name
              </DropdownMenuItem>
            ) : null}
          </PhoneMoreMenu>
        }
      />
      <div className='flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pt-3 pb-4'>
        <PhoneSearch value={query} onChange={onQuery} placeholder={`Search ${view.node ? view.title : 'catalogs'}`} />
        {view.trail.length > 0 ? (
          <nav aria-label='Location' className='no-scrollbar flex shrink-0 items-center gap-1 overflow-x-auto'>
            {view.trail.map(([label, id], index) => {
              const last = index === view.trail.length - 1
              return (
                <Fragment key={id || 'root'}>
                  {index > 0 ? <ChevronRight aria-hidden='true' className='size-3 shrink-0 text-muted-foreground' /> : null}
                  <button
                    type='button'
                    aria-current={last ? 'location' : undefined}
                    onClick={() => (last ? undefined : onLevel(id))}
                    className={cn(
                      'flex h-7 shrink-0 items-center rounded-md px-2 text-[12px] leading-4 tabular-nums focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                      last ? 'bg-selected text-lake' : 'bg-muted text-ink-secondary',
                    )}
                  >
                    {label}
                  </button>
                </Fragment>
              )
            })}
          </nav>
        ) : null}
        {view.sections.map((section) => (
          <section key={section.label} aria-label={section.label} className='flex shrink-0 flex-col gap-3'>
            <h2 className='flex items-center gap-1.5 pt-2 text-[12px] leading-4 text-muted-foreground'>
              <span className='font-medium'>{section.label}</span>
              {section.count !== undefined ? <span className='tabular-nums'>{section.count}</span> : null}
            </h2>
            <ul className='flex flex-col'>
              {section.rows.map((row) => (
                <li key={row.id} className='group/row'>
                  <button
                    type='button'
                    onClick={() => (row.level ? onLevel(row.id) : row.node && onOpen(row.node))}
                    className='flex h-14 w-full items-center gap-3 border-b border-divider px-1 text-start group-last/row:border-b-0 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset'
                  >
                    <span aria-hidden='true' className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg [&>svg]:size-4', tileClass[row.tone])}>
                      <row.icon />
                    </span>
                    <span className='flex min-w-0 flex-1 flex-col gap-px'>
                      <span className='truncate text-[14px] leading-5 font-medium text-foreground'>{row.title}</span>
                      {row.sub ? <span className='truncate text-[12px] leading-4 text-muted-foreground'>{row.sub}</span> : null}
                    </span>
                    <ChevronRight aria-hidden='true' className='size-4 shrink-0 text-muted-foreground' />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
        {view.loading ? <p className='text-[12px] leading-4 text-muted-foreground'>Loading {view.title}…</p> : null}
        {!view.loading && view.sections.every((section) => section.rows.length === 0) ? (
          <p className='py-6 text-center text-[14px] leading-5 text-muted-foreground'>{query ? 'No objects match your search.' : 'No objects here.'}</p>
        ) : null}
      </div>
    </div>
  )
}

/**
 * T2 (Medium) list pane: 268 wide, padding 14 10, gap 6; a 44 px search, the
 * location as a caption, then 48 px rows in the desktop type with a count and
 * a chevron for each group.
 */
export function TabletDrillList({ view, query, onQuery, onLevel, onOpen, selectedId }: DrillListProps) {
  return (
    <nav aria-label='Catalogs' className='flex min-h-0 w-[268px] shrink-0 flex-col gap-1.5 overflow-y-auto border-r border-border px-2.5 py-3.5'>
      <label className='flex h-11 shrink-0 items-center gap-2 rounded-[10px] border border-input px-2.5 focus-within:ring-2 focus-within:ring-ring'>
        <Search aria-hidden='true' className='size-4 shrink-0 text-muted-foreground' />
        <input
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          placeholder={`Search ${view.node ? view.title : 'catalogs'}`}
          aria-label={`Search ${view.node ? view.title : 'catalogs'}`}
          className='min-w-0 flex-1 bg-transparent type-body text-foreground outline-none placeholder:text-muted-foreground'
        />
      </label>
      {view.trail.length > 1 ? (
        <p className='flex min-w-0 shrink-0 items-center type-caption text-muted-foreground'>
          {view.trail.slice(1).map(([label, id], index, all) => (
            <Fragment key={id}>
              {index > 0 ? <span aria-hidden='true'>&nbsp;›&nbsp;</span> : null}
              {index === all.length - 1 ? (
                <span className='truncate'>{label}</span>
              ) : (
                <button type='button' onClick={() => onLevel(id)} className='truncate hover:text-foreground focus-visible:underline focus-visible:outline-none'>
                  {label}
                </button>
              )}
            </Fragment>
          ))}
        </p>
      ) : null}
      {view.sections.map((section) => (
        <Fragment key={section.label}>
          <h2 className='shrink-0 type-caption-medium text-muted-foreground'>
            {section.label}
            {section.count !== undefined ? ` · ${section.count}` : ''}
          </h2>
          <ul className='flex shrink-0 flex-col gap-1.5'>
            {section.rows.map((row) => {
              const selected = !!row.node && row.node.id === selectedId
              return (
                <li key={row.id}>
                  <button
                    type='button'
                    aria-current={selected ? 'true' : undefined}
                    onClick={() => (row.level ? onLevel(row.id) : row.node && onOpen(row.node))}
                    className={cn(
                      'flex h-12 w-full items-center gap-2.5 rounded-lg px-1.5 text-start focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                      selected ? 'bg-selected' : 'hover:bg-subtle',
                    )}
                  >
                    <row.icon aria-hidden='true' className={cn('size-4 shrink-0', selected ? 'text-lake' : 'text-ink-secondary')} />
                    <span className='flex min-w-0 flex-1 flex-col gap-px'>
                      <span className='truncate type-body-medium text-foreground'>{row.title}</span>
                      {row.sub && !row.level ? <span className='truncate type-caption text-muted-foreground'>{row.sub}</span> : null}
                    </span>
                    {row.level ? (
                      <>
                        {row.value ? <span className='type-caption text-muted-foreground tabular-nums'>{row.value}</span> : null}
                        <ChevronRight aria-hidden='true' className='size-3.5 shrink-0 text-muted-foreground' />
                      </>
                    ) : null}
                  </button>
                </li>
              )
            })}
          </ul>
        </Fragment>
      ))}
      {view.loading ? <p className='type-caption text-muted-foreground'>Loading {view.title}…</p> : null}
    </nav>
  )
}

/** The type label a pushed object page shows under its name. */
export function objectSubtitle(node: ExplorerNode, owner: string | null): string {
  const parts = [node.database ?? node.catalog ?? '', owner ? `Owner ${owner}` : getNodeTypeLabel(node.type)]
  return parts.filter(Boolean).join(' · ')
}

/** The level a node's list belongs to: its database for an object, itself for a container. */
export function levelOf(tree: ExplorerNode[], id: string): string {
  const node = id ? findNodeById(tree, id) : null
  if (!node) return ''
  if (node.type === 'catalog' || node.type === 'database' || node.type === 'group') return node.id
  return node.catalog && node.database ? `db-${node.catalog}-${node.database}` : ''
}

export function useDrillQuery(level: string) {
  const [state, setState] = useState<{ level: string; query: string }>({ level, query: '' })
  const query = state.level === level ? state.query : ''
  return [query, (value: string) => setState({ level, query: value })] as const
}

export function useDrillView(
  tree: ExplorerNode[],
  level: string,
  dbCache: Map<string, DatabaseObjectsResponse>,
  catalogLabels: Map<string, string>,
  query: string,
  withTime: boolean,
) {
  return useMemo(
    () => drillView(tree, level, dbCache, catalogLabels, query, withTime),
    [tree, level, dbCache, catalogLabels, query, withTime],
  )
}
