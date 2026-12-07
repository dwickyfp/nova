import { Box, ChevronRight, Cloud, Code, Copy, Eye, FolderPlus, MessageSquare, Pencil, Terminal, Trash2, X } from 'lucide-react'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
import { cn } from '@/lib/utils'
import { compactCount, EMPTY_LABEL, getNodeIcon, LOADING_LABEL, qualifiedNameOf } from './helpers'
import type { ExplorerNode } from './types'

/** What the right-click menu of a table, view or materialized view does (04f). */
export type ObjectAction = 'query' | 'preview' | 'ask' | 'copy-name' | 'copy-ddl' | 'rename' | 'truncate' | 'drop'

const RELATION_TYPES = new Set(['table', 'view', 'materialized_view'])

export type TreeNodeRowProps = {
  node: ExplorerNode
  expandedIds: Set<string>
  selectedId: string
  onToggle: (id: string) => void
  onSelect: (id: string) => void
  onCreateStage?: (database: string) => void
  /** Right-click actions on a relation; without it the row has no menu. */
  onObjectAction?: (node: ExplorerNode, action: ObjectAction) => void
  /** Active search term; the matching slice of the label is highlighted. */
  searchQuery?: string
  /** Nesting level: each level indents the row 14 px (design kit `tree`). */
  depth?: number
  /** Text on the right of a catalog row, e.g. the source it reads. */
  catalogLabels?: Map<string, string>
  /** Catalogs that take Create database: LakeSpace (internal) ones. */
  databaseCatalogs?: Set<string>
  onCreateDatabase?: (catalog: string) => void
}

// Highlights the slice of a label that matches the active search, so the eye
// lands on the matching node instead of scanning the tree. Empty query renders
// the label untouched.
export function HighlightedLabel({
  label,
  query,
}: {
  label: string
  query?: string
}) {
  const needle = query?.trim()
  if (!needle) return <>{label}</>

  const lowerLabel = label.toLowerCase()
  const lowerNeedle = needle.toLowerCase()
  const parts: React.ReactNode[] = []
  let cursor = 0

  while (cursor < label.length) {
    const matchIndex = lowerLabel.indexOf(lowerNeedle, cursor)
    if (matchIndex === -1) {
      parts.push(label.slice(cursor))
      break
    }
    if (matchIndex > cursor) parts.push(label.slice(cursor, matchIndex))
    const matchEnd = matchIndex + lowerNeedle.length
    parts.push(
      <mark
        key={`${matchIndex}-${matchEnd}`}
        className='rounded-xs bg-search-highlight px-0.5 text-search-highlight-foreground'
      >
        {label.slice(matchIndex, matchEnd)}
      </mark>,
    )
    cursor = matchEnd
  }

  return <>{parts}</>
}

/** The figure on the right of a row: a group's count, a table's rows, a catalog's source. */
function rightLabel(node: ExplorerNode, catalogLabels?: Map<string, string>): string | null {
  if (node.type === 'catalog') return catalogLabels?.get(node.id) ?? null
  if (node.type === 'group') return node.metadata.find((m) => m.label === 'Count')?.value ?? null
  const rows = node.metadata.find((m) => m.label === 'Rows')?.value
  return rows !== undefined && rows !== '' ? compactCount(Number(rows)) : null
}

// SPEC tree row (design kit `tree`): 24 high, radius 6, padding 0 8 0 6+14·depth,
// gap 6, 12 px chevron, 14 px icon, Body label in text/secondary, Caption count
// on the right. The selected row is bg/selected with a Body/Medium label.
const rowClass =
  'flex h-6 w-full min-w-0 items-center gap-1.5 rounded-sm pr-2 text-left type-body text-ink-secondary transition-colors hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:h-11 max-sm:text-sm pointer-coarse:h-11'

export function TreeNodeRow({
  node,
  expandedIds,
  selectedId,
  onToggle,
  onSelect,
  onCreateStage,
  onObjectAction,
  searchQuery,
  depth = 0,
  catalogLabels,
  databaseCatalogs,
  onCreateDatabase,
}: TreeNodeRowProps) {
  const hasChildren = Boolean(node.children?.length)
  const isExpanded = expandedIds.has(node.id)
  const isSelected = selectedId === node.id
  const Icon =
    node.type === 'catalog' && catalogLabels?.get(node.id) === 'Snowflake'
      ? Cloud
      : getNodeIcon(node.type === 'group' && node.kind ? node.kind : node.type)
  const indent = { paddingLeft: 6 + depth * 14 }
  const right = rightLabel(node, catalogLabels)
  const count = node.type === 'group' ? Number(right) : NaN

  // Placeholder rows: an empty group, or a database still loading
  if (node.label === EMPTY_LABEL || node.label === LOADING_LABEL) {
    return (
      <li className='flex h-6 items-center type-caption text-muted-foreground' style={{ paddingLeft: 6 + depth * 14 + 18 }}>
        {node.label === EMPTY_LABEL ? 'None yet' : 'Loading…'}
      </li>
    )
  }

  const label = (
    <span
      className={cn(
        'min-w-0 flex-1 truncate',
        isSelected && 'type-body-medium text-foreground',
        count === 0 && !isSelected && 'text-muted-foreground',
      )}
    >
      {/* Stages read as they are referenced in SQL: @raw_stage. */}
      <HighlightedLabel label={node.type === 'stage' && !node.label.startsWith('@') ? `@${node.label}` : node.label} query={searchQuery} />
    </span>
  )
  const figure = right ? (
    <span className='shrink-0 type-caption text-muted-foreground tabular-nums'>{right}</span>
  ) : null

  // A LakeSpace (internal) catalog's menu creates a database in it, whether
  // or not it has any yet.
  const catalogMenu = (row: React.ReactElement) =>
    node.type === 'catalog' && onCreateDatabase && databaseCatalogs?.has(node.label) ? (
      <ContextMenu>
        <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onSelect={() => onCreateDatabase(node.label)}>
            <FolderPlus />
            Create database…
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    ) : (
      row
    )

  if (hasChildren) {
    const isStagesGroup = node.label === 'Stages' && node.type === 'group'

    const collapsibleContent = (
      <Collapsible
        key={node.id}
        open={isExpanded}
        onOpenChange={() => {
          onToggle(node.id)
          onSelect(node.id)
        }}
        asChild
      >
        <li className='min-w-0'>
          <CollapsibleTrigger asChild>
            <button
              type='button'
              aria-current={isSelected ? 'true' : undefined}
              className={cn(rowClass, isSelected && 'bg-selected hover:bg-selected')}
              style={indent}
            >
              <ChevronRight
                aria-hidden='true'
                className={cn(
                  'size-3 shrink-0 text-muted-foreground transition-transform duration-200',
                  isExpanded && 'rotate-90',
                )}
              />
              <Icon
                aria-hidden='true'
                className={cn('size-3.5 shrink-0', isExpanded || isSelected ? 'text-ink-secondary' : 'text-muted-foreground')}
              />
              {label}
              {figure}
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent className='CollapsibleContent'>
            <ul className='mt-px flex flex-col gap-px'>
              {node.children?.map((child) => (
                <TreeNodeRow
                  key={child.id}
                  node={child}
                  expandedIds={expandedIds}
                  selectedId={selectedId}
                  onToggle={onToggle}
                  onSelect={onSelect}
                  onCreateStage={onCreateStage}
                  onObjectAction={onObjectAction}
                  searchQuery={searchQuery}
                  depth={depth + 1}
                  catalogLabels={catalogLabels}
                  databaseCatalogs={databaseCatalogs}
                  onCreateDatabase={onCreateDatabase}
                />
              ))}
            </ul>
          </CollapsibleContent>
        </li>
      </Collapsible>
    )

    if (isStagesGroup && node.database && onCreateStage) {
      return (
        <ContextMenu>
          <ContextMenuTrigger asChild>{collapsibleContent}</ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem onClick={() => onCreateStage(node.database!)}>
              <Box />
              Create stage
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )
    }

    return catalogMenu(collapsibleContent)
  }

  const leaf = (
    <button
      type='button'
      aria-current={isSelected ? 'true' : undefined}
      className={cn(
        rowClass,
        isSelected && 'bg-selected hover:bg-selected',
        // The row a menu was opened from keeps a lake outline (04f).
        'data-[state=open]:ring-[1.5px] data-[state=open]:ring-lake data-[state=open]:ring-inset',
      )}
      style={indent}
      onClick={() => onSelect(node.id)}
      onKeyDown={(event) => {
        // ⌘↵ (Ctrl+Enter) opens a new query on a relation, as its menu shows (04f).
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && onObjectAction && RELATION_TYPES.has(node.type) && qualifiedNameOf(node)) {
          event.preventDefault()
          onObjectAction(node, 'query')
        }
      }}
    >
      <span aria-hidden='true' className='size-3 shrink-0' />
      {label}
      {figure}
    </button>
  )

  if (onObjectAction && RELATION_TYPES.has(node.type) && qualifiedNameOf(node)) {
    return (
      <li className='min-w-0'>
        <ContextMenu>
          <ContextMenuTrigger asChild>{leaf}</ContextMenuTrigger>
          <ContextMenuContent className='w-[230px]'>
            <ContextMenuItem onSelect={() => onObjectAction(node, 'query')}>
              <Terminal />
              New query on {node.label}
              <ContextMenuShortcut>⌘↵</ContextMenuShortcut>
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => onObjectAction(node, 'preview')}>
              <Eye />
              Preview data
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => onObjectAction(node, 'ask')}>
              <MessageSquare />
              Ask Astro about {node.label}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={() => onObjectAction(node, 'copy-name')}>
              <Copy />
              Copy name
            </ContextMenuItem>
            {node.type === 'table' ? (
              <ContextMenuItem onSelect={() => onObjectAction(node, 'copy-ddl')}>
                <Code />
                Copy CREATE statement
              </ContextMenuItem>
            ) : null}
            {node.type === 'table' && (node.catalog ?? 'default_catalog') === 'default_catalog' ? (
              <>
                <ContextMenuSeparator />
                <ContextMenuItem onSelect={() => onObjectAction(node, 'rename')}>
                  <Pencil />
                  Rename…
                </ContextMenuItem>
                <ContextMenuItem onSelect={() => onObjectAction(node, 'truncate')}>
                  <X />
                  Truncate…
                </ContextMenuItem>
                <ContextMenuItem variant='destructive' onSelect={() => onObjectAction(node, 'drop')}>
                  <Trash2 />
                  Drop table…
                </ContextMenuItem>
              </>
            ) : null}
          </ContextMenuContent>
        </ContextMenu>
      </li>
    )
  }

  return catalogMenu(<li className='min-w-0'>{leaf}</li>)
}
