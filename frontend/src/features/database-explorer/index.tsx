import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { usePageBreadcrumb } from '@/components/layout/page-breadcrumb'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { z } from 'zod'
import { useNevaSurface } from '@/features/assistant/neva-surface-hook'
import { defineNevaCapability } from '@/features/assistant/surface-registry'
import { toast } from 'sonner'
import {
  Cable,
  ChevronLeft,
  ListFilter,
  Loader2,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  Search,
} from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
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
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { cn } from '@/lib/utils'
import { api } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import {
  refreshCatalogMetadata,
  SECURITY_ADMIN_ROLES,
} from '@/features/external-catalogs/api'
import { DropCatalogDialog } from '@/features/external-catalogs/catalog-dialogs'
import { fetchConnections } from '@/features/connections/api'
import { AddCatalogDialog } from '@/features/connections/connection-dialogs'
import {
  buildCatalogTree,
  buildDatabaseChildren,
  catalogObjectGroups,
  catalogSourceLabel,
  qualifiedNameOf,
  collectMatchingAncestorIds,
  filterTree,
  findNodeById,
} from './helpers'
import { CatalogSearch } from './catalog-search'
import type { SearchHit } from './catalog-metadata-api'
import { ExplorerDetail } from './explorer-detail'
import { TreeNodeRow, type ObjectAction } from './tree-node-row'
import { TableActionDialog, type TableActionTarget } from './table-actions'
import type { TableTab } from './table-detail'
import type {
  CatalogsResponse,
  DatabaseObjectsResponse,
  ExplorerNode,
  FunctionDetailResponse,
  MVDetailResponse,
  PipeDetailResponse,
  TableDetailResponse,
  ViewDetailResponse,
} from './types'

/** An error's message for display, without the error class name. */
function errorText(error: unknown): string | null {
  if (!error) return null
  return error instanceof Error ? error.message : String(error)
}

// ── Tree Node Component ───────────────────────────────────────



// ── Resizable Sidebar ──────────────────────────────────────

interface ResizableSidebarProps {
  maxWidth: number
  defaultWidth: number
  autoCloseThreshold: number
  searchQuery: string
  setSearchQuery: (v: string) => void
  catalogsLoading: boolean
  isRefreshing: boolean
  catalogsError: unknown
  filteredTree: ExplorerNode[]
  expandedIds: Set<string>
  selectedId: string
  toggleExpanded: (id: string) => void
  setSelectedId: (id: string) => void
  dbLoading: boolean
  activeDb: string | null
  handleRefresh: () => void
  onCreateStage: (database: string) => void
  onObjectAction: (node: ExplorerNode, action: ObjectAction) => void
  onAddCatalog: () => void
  onSearchSelect: (hit: SearchHit) => void
  catalogLabels: Map<string, string>
  activeRole: string | null
  /** Compact (RULES §5b): the tree is a full-width page, hidden while an object is pushed. */
  compactHidden: boolean
}

function ResizableExplorerSidebar({
  maxWidth,
  defaultWidth,
  autoCloseThreshold,
  searchQuery,
  setSearchQuery,
  catalogsLoading,
  isRefreshing,
  catalogsError,
  filteredTree,
  expandedIds,
  selectedId,
  toggleExpanded,
  setSelectedId,
  dbLoading,
  activeDb,
  handleRefresh,
  onCreateStage,
  onObjectAction,
  onAddCatalog,
  onSearchSelect,
  catalogLabels,
  activeRole,
  compactHidden,
}: ResizableSidebarProps) {
  const [catalogSearchOpen, setCatalogSearchOpen] = useState(false)
  const [width, setWidth] = useState(defaultWidth)
  const [collapsed, setCollapsed] = useState(false)
  const [animating, setAnimating] = useState(false)
  const isResizing = useRef(false)
  const startX = useRef(0)
  const startWidth = useRef(0)

  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    isResizing.current = true
    startX.current = e.clientX
    startWidth.current = width
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
  }, [width])

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!isResizing.current) return
      const delta = e.clientX - startX.current
      const newWidth = startWidth.current + delta

      if (newWidth <= autoCloseThreshold) {
        // Release the drag and let the panel fall smoothly to zero width
        isResizing.current = false
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
        setAnimating(true)
        setWidth(0)
      } else {
        setWidth(Math.min(newWidth, maxWidth))
      }
    }

    const handleMouseUp = () => {
      if (isResizing.current) {
        isResizing.current = false
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
      }
    }

    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handleMouseUp)
    return () => {
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
    }
  }, [autoCloseThreshold, maxWidth])

  const handleOpen = useCallback(() => {
    setCollapsed(false)
    setWidth(0)
    setAnimating(true)
    // Animate open after mount
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        setWidth(defaultWidth)
      })
    })
  }, [defaultWidth])

  // Collapsed state — show toggle button on left edge of content
  if (collapsed && !animating) {
    return (
      <button
        type='button'
        onClick={handleOpen}
        className='group z-10 mt-3 ml-1 flex h-7 w-6 shrink-0 items-center justify-center rounded-r-md border border-l-0 border-border bg-surface transition-colors hover:bg-subtle'
        aria-label='Open explorer sidebar'
      >
        <PanelLeftOpen className='size-3.5 text-muted-foreground transition-colors group-hover:text-foreground' />
      </button>
    )
  }

  const busy = isRefreshing || catalogsLoading

  return (
    <>
      {/* Design kit exSide: 264 wide, padding 12 8 10 8, gap 8, right border. */}
      <aside
        aria-label='Catalogs'
        className={cn(
          'flex min-h-0 shrink-0 flex-col overflow-hidden border-r border-border bg-surface',
          'max-sm:w-full! max-sm:border-r-0',
          compactHidden && 'max-sm:hidden',
          (animating || !isResizing.current) && 'transition-[width] duration-200 ease-in-out',
        )}
        style={{ width: `${width}px` }}
        onTransitionEnd={() => {
          if (!animating) return
          if (width === 0) {
            setCollapsed(true)
          }
          setAnimating(false)
        }}
      >
        <div className='flex min-h-0 flex-1 flex-col gap-2 px-2 pt-3 pb-2.5'>
          <div className='flex items-center gap-0.5 pr-0.5 pl-2'>
            <h2 className='min-w-0 flex-1 truncate type-title-section text-foreground'>Catalogs</h2>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant='ghost' size='icon-sm' aria-label='Add'>
                  <Plus />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align='end'>
                <DropdownMenuItem onSelect={onAddCatalog}>
                  <Plus />
                  Add catalog
                </DropdownMenuItem>
                <DropdownMenuItem asChild>
                  <Link to='/connections'>
                    <Cable />
                    Manage connections
                  </Link>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              variant='ghost'
              size='icon-sm'
              onClick={handleRefresh}
              disabled={busy}
              aria-label='Refresh'
            >
              <RefreshCw className={cn('transition-transform', busy && 'animate-spin')} />
            </Button>
          </div>

          <div className='relative'>
            <Search
              aria-hidden='true'
              className='pointer-events-none absolute top-1/2 left-2 size-[13px] -translate-y-1/2 text-muted-foreground'
            />
            <Input
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder='Filter objects'
              aria-label='Filter objects'
              className='px-[27px]'
            />
            <Popover open={catalogSearchOpen} onOpenChange={setCatalogSearchOpen}>
              <PopoverTrigger asChild>
                <button
                  type='button'
                  aria-label='Search descriptions, tags and owners'
                  title='Search descriptions, tags and owners'
                  className='absolute top-1/2 right-1 flex size-5 -translate-y-1/2 items-center justify-center rounded-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
                >
                  <ListFilter className='size-[13px]' />
                </button>
              </PopoverTrigger>
              <PopoverContent align='start' className='w-[min(24rem,calc(100vw-2rem))] p-2'>
                <p className='mb-1.5 px-1 type-caption text-muted-foreground'>
                  Search the catalog by name, description, tag or owner. Use tag:pii for a tag.
                </p>
                <CatalogSearch
                  onSelect={(hit) => {
                    setCatalogSearchOpen(false)
                    onSearchSelect(hit)
                  }}
                />
              </PopoverContent>
            </Popover>
          </div>

          <div className='minimal-scrollbar -mx-1 min-h-0 flex-1 overflow-y-auto px-1'>
            {catalogsLoading ? (
              <div className='flex min-h-[240px] items-center justify-center'>
                <Loader2 className='size-4 animate-spin text-muted-foreground' aria-label='Loading catalogs' />
              </div>
            ) : catalogsError ? (
              <div role='alert' className='flex min-h-[200px] flex-col items-center justify-center gap-1 px-4 text-center'>
                <p className='type-body-medium text-status-danger'>Catalogs could not be loaded</p>
                <p className='type-caption text-muted-foreground'>{String(catalogsError)}</p>
              </div>
            ) : filteredTree.length === 0 ? (
              <div className='flex min-h-[200px] flex-col items-center justify-center gap-1 px-4 text-center'>
                <p className='type-body-medium text-foreground'>No objects found</p>
                <p className='type-caption text-muted-foreground'>Try a different name.</p>
              </div>
            ) : (
              <ul className='flex flex-col gap-px'>
                {filteredTree.map((node) => (
                  <TreeNodeRow
                    key={node.id}
                    node={node}
                    expandedIds={expandedIds}
                    selectedId={selectedId}
                    onToggle={toggleExpanded}
                    onSelect={setSelectedId}
                    onCreateStage={onCreateStage}
                    onObjectAction={onObjectAction}
                    searchQuery={searchQuery}
                    catalogLabels={catalogLabels}
                  />
                ))}
              </ul>
            )}

            {dbLoading && activeDb && (
              <div className='flex items-center gap-2 px-2 py-1.5 type-caption text-muted-foreground'>
                <Loader2 className='size-3 animate-spin' />
                Loading {activeDb}…
              </div>
            )}
          </div>

          {activeRole ? (
            <p className='flex items-center gap-1.5 border-t border-divider px-2 pt-1.5 type-caption text-muted-foreground'>
              <span aria-hidden='true' className='size-1.5 shrink-0 rounded-full bg-status-success' />
              <span className='truncate'>Showing what {activeRole} can see</span>
            </p>
          ) : null}
        </div>
      </aside>

      {/* Resize handle */}
      <div
        onMouseDown={handleMouseDown}
        className='group relative z-10 -ml-1 w-1 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-lake/30 active:bg-lake/50 max-sm:hidden'
      >
        <div className='absolute inset-y-0 -right-1 -left-1' />
      </div>
    </>
  )
}

// ── Main Page ─────────────────────────────────────────────────

export function DatabaseExplorerPage() {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  // Bumped on every sign-in, token, or role change: no cached listing from one
  // security context is ever shown under another.
  const securityEpoch = useAuthStore((state) => state.securityEpoch)
  const activeRole = useAuthStore((state) => state.auth.user?.activeRole ?? null)
  const canRefreshMetadata = !!activeRole && SECURITY_ADMIN_ROLES.has(activeRole)
  const [searchQuery, setSearchQuery] = useState('')
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set())
  const [selectedId, setSelectedId] = useState('')
  // Compact (RULES §5b, P2 to P4): the tree and the object are pushed pages.
  // Choosing in the tree pushes the object; Back returns to the tree.
  const [compactPane, setCompactPane] = useState<'tree' | 'object'>('tree')
  const selectFromTree = useCallback((id: string) => {
    setSelectedId(id)
    setCompactPane('object')
  }, [])
  const [tableTab, setTableTab] = useState<TableTab>('insights')
  const [isRefreshing, setIsRefreshing] = useState(false)

  // Create Stage dialog state
  const [createStageOpen, setCreateStageOpen] = useState(false)
  const [createStageDb, setCreateStageDb] = useState('')
  const [createStageName, setCreateStageName] = useState('')
  const [createStageLoading, setCreateStageLoading] = useState(false)

  const handleOpenCreateStage = useCallback((database: string) => {
    setCreateStageDb(database)
    setCreateStageName('')
    setCreateStageOpen(true)
  }, [])

  const handleCreateStage = useCallback(async () => {
    if (!createStageName.trim() || !createStageDb) return
    setCreateStageLoading(true)
    try {
      await api.post('/stages', {
        name: createStageName.trim(),
        database_name: createStageDb,
        schema_name: createStageDb,
        storage_connection: 'production',
        base_prefix: '',
      })
      toast.success(`Stage "${createStageName}" created`)
      setCreateStageOpen(false)
      // Stages live in the internal catalog; drop that database's cached
      // objects (same `catalog/database` key as the tree) so it refetches.
      const key = `default_catalog/${createStageDb}`
      void queryClient.invalidateQueries({ queryKey: ['explorer-db', securityEpoch, key] })
      setDbCache((prev) => {
        const next = new Map(prev)
        next.delete(key)
        return next
      })
    } catch (err) {
      toast.error(`Failed to create stage: ${String(err)}`)
    } finally {
      setCreateStageLoading(false)
    }
  }, [createStageName, createStageDb, queryClient, securityEpoch])

  // Fetch catalogs on mount
  const { data: catalogsData, isLoading: catalogsLoading, error: catalogsError, refetch: refetchCatalogs } = useQuery<CatalogsResponse>({
    queryKey: ['explorer-catalogs', securityEpoch],
    queryFn: () => api.get('/explorer/catalogs'),
  })

  // Catalogs created through Nova. Only these can be dropped from the UI;
  // catalogs made in SQL stay read-only here.
  const managedCatalogNames = useMemo(
    () => new Set((catalogsData?.catalogs ?? []).filter((c) => c.managed).map((c) => c.name)),
    [catalogsData],
  )

  const [addCatalogOpen, setAddCatalogOpen] = useState(false)
  // Connections are listed only for security admins, who manage them; anyone
  // else adds a catalog with a new connection, and the server decides.
  const { data: connectionsData, refetch: refetchConnections } = useQuery({
    queryKey: ['catalog-connections', securityEpoch],
    queryFn: fetchConnections,
    enabled: addCatalogOpen && canRefreshMetadata,
    retry: false,
  })
  const [dropCatalogTarget, setDropCatalogTarget] = useState<{ name: string } | null>(null)

  const handleCatalogChanged = useCallback(() => {
    void refetchCatalogs()
  }, [refetchCatalogs])

  const [refreshingCatalog, setRefreshingCatalog] = useState<string | null>(null)
  const handleRefreshMetadata = useCallback(
    async (catalog: string) => {
      setRefreshingCatalog(catalog)
      try {
        const { runs } = await refreshCatalogMetadata(catalog)
        const failed = runs.find((run) => run.status !== 'ok')
        if (failed) toast.error(`Metadata refresh failed: ${failed.error ?? 'unknown error'}`)
        else toast.success(`Metadata for "${catalog}" refreshed`)
        setDbCache((prev) => {
          const next = new Map(prev)
          for (const key of prev.keys()) if (key.startsWith(`${catalog}/`)) next.delete(key)
          return next
        })
        void refetchCatalogs()
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Metadata refresh failed')
      } finally {
        setRefreshingCatalog(null)
      }
    },
    [refetchCatalogs],
  )

  // Build tree from catalog data
  const catalogTree = useMemo(() => {
    if (!catalogsData) return []
    return catalogsData.catalogs.map(buildCatalogTree)
  }, [catalogsData])

  // Auto-expand first catalog on load and select it
  const [initialExpandDone, setInitialExpandDone] = useState(false)

  if (catalogTree.length > 0 && !initialExpandDone) {
    const firstCatalog = catalogTree[0]
    setExpandedIds(new Set([firstCatalog.id]))
    setSelectedId(firstCatalog.id)
    setInitialExpandDone(true)
  }

  // Lazy-load database objects when a database node is expanded. Catalog and
  // database come from the node itself, never from splitting its id: either
  // name may contain the id's separator. The key is `catalog/database`, so an
  // external database and a self-managed one with the same name do not collide.
  const expandedDbs = useMemo(() => {
    const dbs: Array<{ key: string; catalog: string; database: string }> = []
    for (const id of expandedIds) {
      if (!id.startsWith('db-')) continue
      const node = findNodeById(catalogTree, id)
      if (node?.type !== 'database' || !node.catalog || !node.database) continue
      dbs.push({
        key: `${node.catalog}/${node.database}`,
        catalog: node.catalog,
        database: node.database,
      })
    }
    return dbs
  }, [expandedIds, catalogTree])

  // Track which databases have been loaded, per security context.
  const [dbCache, setDbCache] = useState<Map<string, DatabaseObjectsResponse>>(() => new Map())
  const [dbCacheEpoch, setDbCacheEpoch] = useState(securityEpoch)
  if (dbCacheEpoch !== securityEpoch) {
    setDbCacheEpoch(securityEpoch)
    setDbCache(new Map())
  }

  // Fetch each expanded database (one query at a time via React Query)
  const activeDb = expandedDbs.find((entry) => !dbCache.has(entry.key)) || null

  const { data: dbObjects, isLoading: dbLoading } = useQuery<DatabaseObjectsResponse>({
    queryKey: ['explorer-db', securityEpoch, activeDb?.key],
    queryFn: () =>
      api.get(
        `/explorer/databases/${encodeURIComponent(activeDb!.database)}` +
          `?catalog=${encodeURIComponent(activeDb!.catalog)}`
      ),
    enabled: !!activeDb,
  })

  // Cache loaded database objects
  useMemo(() => {
    if (activeDb && dbObjects) {
      setDbCache((prev) => {
        if (prev.has(activeDb.key)) return prev
        const next = new Map(prev)
        next.set(activeDb.key, dbObjects)
        return next
      })
    }
  }, [activeDb, dbObjects])

  // Inject loaded children into tree
  const tree = useMemo(() => {
    if (!catalogTree.length) return []
    const treeClone = JSON.parse(JSON.stringify(catalogTree)) as ExplorerNode[]

    // For each database node, if we have cached data, replace placeholder children
    const groupsByCatalog = new Map(
      (catalogsData?.catalogs ?? []).map((c) => [c.name, catalogObjectGroups(c)]),
    )
    for (const cat of treeClone) {
      for (const dbNode of (cat.children ?? [])) {
        if (dbNode.database && dbNode.catalog) {
          const cached = dbCache.get(`${dbNode.catalog}/${dbNode.database}`)
          if (cached) {
            dbNode.children = buildDatabaseChildren(
              cached,
              dbNode.catalog,
              groupsByCatalog.get(dbNode.catalog) ?? catalogObjectGroups(null),
            )
          }
        }
      }
    }
    return treeClone
  }, [catalogTree, dbCache, catalogsData])

  // Fetch table detail when a table is selected
  const selectedNode = useMemo(() => findNodeById(tree, selectedId), [tree, selectedId])
  const tableQueryDb = selectedNode?.database
  const tableQueryCatalog = selectedNode?.catalog ?? 'default_catalog'
  // Nova's own views and materialized views have their own detail pages; a
  // source catalog's are described like its tables (columns and a preview).
  const selectedInNova = tableQueryCatalog === 'default_catalog'
  const isRelation =
    selectedNode?.type === 'table' ||
    (!selectedInNova &&
      (selectedNode?.type === 'view' || selectedNode?.type === 'materialized_view'))
  const tableQueryName = isRelation ? selectedNode!.label : null

  const { data: tableDetail, isLoading: tableLoading, error: tableError } = useQuery<TableDetailResponse>({
    queryKey: ['explorer-table', securityEpoch, tableQueryCatalog, tableQueryDb, tableQueryName],
    queryFn: () =>
      api.get(
        `/explorer/databases/${encodeURIComponent(tableQueryDb!)}` +
          `/tables/${encodeURIComponent(tableQueryName!)}` +
          `?catalog=${encodeURIComponent(tableQueryCatalog)}`
      ),
    enabled: !!tableQueryDb && !!tableQueryName,
  })

  // Fetch pipe detail when a pipe is selected
  const pipeQueryDb = selectedNode?.database
  const pipeQueryName = selectedNode?.type === 'pipe' ? selectedNode.label : null

  const { data: pipeDetail, isLoading: pipeLoading, error: pipeError } = useQuery<PipeDetailResponse>({
    queryKey: ['explorer-pipe', securityEpoch, pipeQueryDb, pipeQueryName],
    queryFn: () => api.get(`/explorer/databases/${pipeQueryDb}/pipes/${pipeQueryName}`),
    enabled: !!pipeQueryDb && !!pipeQueryName,
  })

  // Fetch view detail when a view is selected
  const viewQueryDb = selectedNode?.database
  const viewQueryName =
    selectedInNova && selectedNode?.type === 'view' ? selectedNode.label : null

  const { data: viewDetail, isLoading: viewLoading, error: viewError } = useQuery<ViewDetailResponse>({
    queryKey: ['explorer-view', securityEpoch, viewQueryDb, viewQueryName],
    queryFn: () => api.get(`/explorer/databases/${viewQueryDb}/views/${viewQueryName}`),
    enabled: !!viewQueryDb && !!viewQueryName,
  })

  // Fetch MV detail when a materialized view is selected
  const mvQueryDb = selectedNode?.database
  const mvQueryName =
    selectedInNova && selectedNode?.type === 'materialized_view' ? selectedNode.label : null

  const { data: mvDetail, isLoading: mvLoading, error: mvError } = useQuery<MVDetailResponse>({
    queryKey: ['explorer-mv', securityEpoch, mvQueryDb, mvQueryName],
    queryFn: () => api.get(`/explorer/databases/${mvQueryDb}/mvs/${mvQueryName}`),
    enabled: !!mvQueryDb && !!mvQueryName,
  })

  // Fetch function detail when a function is selected
  const fnQueryDb = selectedNode?.database
  const fnQueryName = selectedNode?.type === 'function' ? selectedNode.label : null

  const { data: fnDetail, isLoading: fnLoading, error: fnError } = useQuery<FunctionDetailResponse>({
    queryKey: ['explorer-fn', securityEpoch, fnQueryDb, fnQueryName],
    queryFn: () => api.get(`/explorer/databases/${fnQueryDb}/functions/${fnQueryName}`),
    enabled: !!fnQueryDb && !!fnQueryName,
  })

  // Handlers
  const toggleExpanded = useCallback((id: string) => {
    setExpandedIds((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const handleRefresh = useCallback(() => {
    // Don't clear the dbCache on refresh — just refetch catalogs
    // The cache is preserved so expanded databases keep their children
    setIsRefreshing(true)
    refetchCatalogs()
    // Minimum 1 second spin animation regardless of API response time
    setTimeout(() => setIsRefreshing(false), 1000)
  }, [refetchCatalogs])

  // Search & filter
  const normalizedQuery = searchQuery.trim().toLowerCase()
  const filteredTree = useMemo(
    () => filterTree(tree, normalizedQuery),
    [tree, normalizedQuery],
  )

  // While a search is active, open every ancestor on the path to a result so the
  // match is visible without a manual expand. Union-only: query changes never
  // collapse what the user opened; clearing the search restores the tree as-is.
  useEffect(() => {
    if (!normalizedQuery) return
    const ancestorIds = collectMatchingAncestorIds(tree, normalizedQuery)
    if (ancestorIds.size === 0) return
    setExpandedIds((current) => {
      const missing = [...ancestorIds].filter((id) => !current.has(id))
      if (missing.length === 0) return current
      return new Set([...current, ...ancestorIds])
    })
  }, [tree, normalizedQuery])

  // Open a catalog search hit in the tree. A relation (or a column's relation)
  // is selected once its database's objects have loaded.
  const [pendingTarget, setPendingTarget] = useState<
    { catalog: string; database: string; object: string } | null
  >(null)
  const handleSearchSelect = useCallback((hit: SearchHit) => {
    const catalogId = `catalog-${hit.catalog_name}`
    if (!hit.database_name) {
      setExpandedIds((current) => new Set([...current, catalogId]))
      setSelectedId(catalogId)
      return
    }
    const databaseId = `db-${hit.catalog_name}-${hit.database_name}`
    setExpandedIds((current) => new Set([...current, catalogId, databaseId]))
    if (!hit.object_name) {
      setSelectedId(databaseId)
      return
    }
    setPendingTarget({
      catalog: hit.catalog_name,
      database: hit.database_name,
      object: hit.object_name,
    })
  }, [])

  useEffect(() => {
    if (!pendingTarget) return
    const idBase = `${pendingTarget.catalog}-${pendingTarget.database}`
    if (!dbCache.has(`${pendingTarget.catalog}/${pendingTarget.database}`)) return
    const match = (['table', 'view', 'mv'] as const)
      .map((kind) => ({ kind, id: `${idBase}-${kind}-${pendingTarget.object}` }))
      .find(({ id }) => findNodeById(tree, id))
    setPendingTarget(null)
    if (!match) {
      toast.error(`${pendingTarget.object} is not listed for your role in ${pendingTarget.database}`)
      return
    }
    const group = `${idBase}-${match.kind === 'mv' ? 'mvs' : `${match.kind}s`}`
    setExpandedIds((current) => new Set([...current, group]))
    setSelectedId(match.id)
  }, [pendingTarget, dbCache, tree])

  const catalogLabels = useMemo(
    () =>
      new Map(
        (catalogsData?.catalogs ?? []).map((c) => [`catalog-${c.name}`, catalogSourceLabel(c)]),
      ),
    [catalogsData],
  )
  const selectedQualifiedName = useMemo(() => qualifiedNameOf(selectedNode), [selectedNode])
  // The top bar shows the object path as the frames draw it: Database Explorer >
  // database > object (or group). The default catalog is left out; another
  // catalog leads the path.
  const breadcrumbTrail = useMemo(() => {
    if (selectedNode?.type === 'group' && selectedNode.database) {
      const catalog = selectedNode.catalog ?? 'default_catalog'
      return [
        'Database Explorer',
        ...(catalog === 'default_catalog' ? [] : [catalog]),
        selectedNode.database,
        selectedNode.label,
      ]
    }
    if (!selectedQualifiedName) return null
    const parts = selectedQualifiedName.split('.')
    return ['Database Explorer', ...(parts[0] === 'default_catalog' && parts.length > 1 ? parts.slice(1) : parts)]
  }, [selectedNode, selectedQualifiedName])
  usePageBreadcrumb(breadcrumbTrail)
  const { askNeva } = useNevaSurface({
    id: 'database_explorer',
    route: '/database-explorer',
    title: selectedQualifiedName ? `Database Explorer: ${selectedQualifiedName}` : 'Database Explorer',
    context: () => ({
      ...(selectedNode
        ? {
            entity: {
              type: selectedNode.type,
              id: selectedQualifiedName || selectedNode.id,
              name: selectedNode.label,
              metadata: {
                catalog: selectedNode.catalog ?? 'default_catalog',
                database: selectedNode.database ?? null,
              },
            },
          }
        : {}),
      view: { filters: { search: searchQuery } },
    }),
    capabilities: [
      defineNevaCapability({
        name: 'surface.refresh', risk: 'safe', argsSchema: z.object({}),
        execute: () => handleRefresh(),
      }),
      defineNevaCapability({
        name: 'surface.set_filter', risk: 'safe',
        argsSchema: z.object({ filter: z.enum(['search']), value: z.string().max(120) }),
        execute: ({ value }) => setSearchQuery(value),
      }),
    ],
    suggestedActions: [
      { label: 'Explain this object', prompt: 'Explain what this object holds and how to query it.' },
      { label: 'Write a query', prompt: 'Write a SQL query for this object.' },
    ],
  })
  const [tableAction, setTableAction] = useState<TableActionTarget | null>(null)
  const handleTableActionDone = (target: TableActionTarget) => {
    const key = `default_catalog/${target.database}`
    void queryClient.invalidateQueries({ queryKey: ['explorer-db', securityEpoch, key] })
    void queryClient.invalidateQueries({ queryKey: ['explorer-table', securityEpoch, 'default_catalog', target.database, target.table] })
    setDbCache((prev) => {
      const next = new Map(prev)
      next.delete(key)
      return next
    })
    if (target.kind !== 'truncate') setSelectedId('')
  }
  // 04f: right-click on a table, view or materialized view in the tree.
  const handleObjectAction = (node: ExplorerNode, action: ObjectAction) => {
    const name = qualifiedNameOf(node)
    if (!name) return
    if (action === 'query') {
      void navigate({ to: '/workspaces', search: { q: `SELECT *\nFROM ${name}\nLIMIT 100;` } })
    } else if (action === 'preview') {
      setSelectedId(node.id)
      setTableTab('preview')
    } else if (action === 'ask') {
      setSelectedId(node.id)
      void askNeva(`Explain what ${name} holds and how to query it.`)
    } else if (action === 'rename' || action === 'truncate' || action === 'drop') {
      const cached = dbCache.get(`default_catalog/${node.database ?? ''}`)
      const summary = cached?.tables.find((table) => table.name === node.label)
      setTableAction({ kind: action, database: node.database ?? '', table: node.label, rowCount: summary?.row_count ?? null })
    } else if (action === 'copy-ddl') {
      const catalog = node.catalog ?? 'default_catalog'
      void queryClient
        .fetchQuery<TableDetailResponse>({
          queryKey: ['explorer-table', securityEpoch, catalog, node.database, node.label],
          queryFn: () =>
            api.get(
              `/explorer/databases/${encodeURIComponent(node.database ?? '')}` +
                `/tables/${encodeURIComponent(node.label)}` +
                `?catalog=${encodeURIComponent(catalog)}`
            ),
        })
        .then((detail) => {
          const ddl = detail.properties.create_ddl
          if (!ddl) throw new Error('No CREATE statement')
          return navigator.clipboard.writeText(ddl)
        })
        .then(
          () => toast.success('CREATE statement copied'),
          () => toast.error('Could not copy the CREATE statement'),
        )
    } else {
      void navigator.clipboard.writeText(name).then(
        () => toast.success(`Copied ${name}`),
        () => toast.error('Could not copy the name'),
      )
    }
  }

  return (
    <div data-layout='fixed' className='flex h-full min-h-0 flex-col'>
      <h1 className='sr-only'>Database Explorer</h1>
      <div className='relative flex min-h-0 flex-1 overflow-hidden'>
        <ResizableExplorerSidebar
          maxWidth={480}
          defaultWidth={264}
          // Collapse as soon as the drag reaches the minimum width: no dead zone.
          autoCloseThreshold={180}
          searchQuery={searchQuery}
          setSearchQuery={setSearchQuery}
          catalogsLoading={catalogsLoading}
          isRefreshing={isRefreshing}
          catalogsError={catalogsError}
          filteredTree={filteredTree}
          expandedIds={expandedIds}
          selectedId={selectedId}
          toggleExpanded={toggleExpanded}
          setSelectedId={selectFromTree}
          dbLoading={dbLoading}
          activeDb={activeDb?.key ?? null}
          handleRefresh={handleRefresh}
          onCreateStage={handleOpenCreateStage}
          onObjectAction={handleObjectAction}
          onAddCatalog={() => setAddCatalogOpen(true)}
          onSearchSelect={handleSearchSelect}
          catalogLabels={catalogLabels}
          activeRole={activeRole}
          compactHidden={compactPane === 'object'}
        />

        {/* Content */}
        <section
          aria-label='Object'
          className={cn(
            'flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto',
            compactPane === 'tree' && 'max-sm:hidden'
          )}
        >
          <div className='flex shrink-0 items-center border-b border-divider px-1 sm:hidden'>
            <Button
              variant='ghost'
              className='h-11 gap-1.5 px-2.5 type-body text-ink-secondary'
              onClick={() => setCompactPane('tree')}
            >
              <ChevronLeft aria-hidden='true' className='size-5' />
              Catalogs
            </Button>
          </div>
          <ExplorerDetail
            node={selectedNode}
            tableDetail={tableDetail}
            tableLoading={tableLoading}
            tableError={errorText(tableError)}
            pipeDetail={pipeDetail}
            pipeLoading={pipeLoading}
            pipeError={errorText(pipeError)}
            viewDetail={viewDetail}
            viewLoading={viewLoading}
            viewError={errorText(viewError)}
            mvDetail={mvDetail}
            mvLoading={mvLoading}
            mvError={errorText(mvError)}
            fnDetail={fnDetail}
            fnLoading={fnLoading}
            fnError={errorText(fnError)}
            catalogsData={catalogsData}
            dbCache={dbCache}
            managedCatalogNames={managedCatalogNames}
            onCreateCatalog={() => setAddCatalogOpen(true)}
            onDropCatalog={(name) => setDropCatalogTarget({ name })}
            onOpenNode={(id, expand) => {
              setExpandedIds((current) => new Set([...current, ...expand]))
              setSelectedId(id)
            }}
            onRefreshMetadata={canRefreshMetadata ? handleRefreshMetadata : undefined}
            refreshingCatalog={refreshingCatalog}
            onQuery={(sql) => void navigate({ to: '/workspaces', search: { q: sql } })}
            tableTab={tableTab}
            onTableTabChange={setTableTab}
          />
        </section>
      </div>

      <AddCatalogDialog
        open={addCatalogOpen}
        onOpenChange={setAddCatalogOpen}
        connections={connectionsData?.connections ?? []}
        onCreated={handleCatalogChanged}
        onConnectionCreated={() => void refetchConnections()}
      />

      <DropCatalogDialog
        catalog={dropCatalogTarget}
        onOpenChange={(open) => {
          if (!open) setDropCatalogTarget(null)
        }}
        onDropped={handleCatalogChanged}
      />

      <TableActionDialog
        target={tableAction}
        onOpenChange={(open) => {
          if (!open) setTableAction(null)
        }}
        onDone={handleTableActionDone}
      />

      {/* Create Stage Dialog */}
      <Dialog open={createStageOpen} onOpenChange={setCreateStageOpen}>
        <DialogContent className='sm:max-w-md'>
          <DialogHeader>
            <DialogTitle>Create Stage</DialogTitle>
            <DialogDescription>
              Create a new stage in <span className='font-medium'>{createStageDb}</span>.
              LakeSpace creates a separate empty folder for each new stage.
            </DialogDescription>
          </DialogHeader>
          <div className='space-y-4 py-2'>
            <div className='space-y-2'>
              <Label htmlFor='stage-name'>Stage Name</Label>
              <Input
                id='stage-name'
                placeholder='e.g. raw_data, staging_import'
                value={createStageName}
                onChange={(e) => setCreateStageName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && createStageName.trim()) handleCreateStage() }}
                autoFocus
              />
              <p className='text-xs text-muted-foreground'>
                Only lowercase letters, numbers, and underscores.
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button variant='outline' onClick={() => setCreateStageOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={handleCreateStage}
              disabled={!createStageName.trim() || createStageLoading}
            >
              {createStageLoading ? (
                <>
                  <Loader2 className='mr-2 h-4 w-4 animate-spin' />
                  Creating...
                </>
              ) : (
                'Create Stage'
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
