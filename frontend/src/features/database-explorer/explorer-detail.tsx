import { useState } from 'react'
import {
  AlertCircle,
  Blocks,
  Cloud,
  Database,
  Folder,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Button } from '@/components/ui/button'
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu'
import { formatDateTime } from '@/lib/datetime'
import {
  catalogObjectGroups,
  catalogSourceLabel,
  formatBytes,
  formatModel,
  getNodeIcon,
  getNodeTypeLabel,
  objectAncestorIds,
  objectNodeId,
  OBJECT_GROUP_DEFS,
} from './helpers'
import { TableDetail, type TableTab } from './table-detail'
import { PipeDetail } from './pipe-detail'
import { RoutineLoadDetail } from './routine-load-detail'
import { StreamDetail } from './stream-detail'
import { TaskDetail } from './task-detail'
import { GroupTable } from './group-table'
import { ObjectHeader } from './object-header'
import { StageFilesPanel } from './stage-files-panel'
import { ViewDetail } from './view-detail'
import { ExternalCatalog } from './external-catalog'
import { FunctionDetail } from './function-detail'
import { FunctionsGroup } from './functions-group'
import { MvDetail } from './mv-detail'
import { SemanticViewObject } from './semantic-view-object'
import { SchemaAccessTab, SchemaChangesTab, SchemaHeader, SchemaOverview, schemaTotals } from './schema-overview'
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

// ── Detail Panel ──────────────────────────────────────────────

type SchemaTab = 'overview' | 'objects' | 'access' | 'changes'

export function ExplorerDetail({
  node,
  tableDetail,
  tableLoading,
  tableError,
  pipeDetail,
  pipeLoading,
  pipeError,
  viewDetail,
  viewLoading,
  viewError,
  mvDetail,
  mvLoading,
  mvError,
  fnDetail,
  fnLoading,
  fnError,
  catalogsData,
  dbCache,
  managedCatalogNames,
  onCreateCatalog,
  onCreateDatabase,
  databaseCatalogs,
  onDropCatalog,
  onRefreshMetadata,
  canRefreshMetadata = false,
  refreshingCatalog,
  onOpenNode,
  onQuery,
  tableTab: tableTabProp,
  onTableTabChange,
}: {
  node: ExplorerNode | null
  tableDetail?: TableDetailResponse | null
  tableLoading?: boolean
  tableError?: string | null
  pipeDetail?: PipeDetailResponse | null
  pipeLoading?: boolean
  pipeError?: string | null
  viewDetail?: ViewDetailResponse | null
  viewLoading?: boolean
  viewError?: string | null
  mvDetail?: MVDetailResponse | null
  mvLoading?: boolean
  mvError?: string | null
  fnDetail?: FunctionDetailResponse | null
  fnLoading?: boolean
  fnError?: string | null
  catalogsData?: CatalogsResponse | null
  dbCache?: Map<string, DatabaseObjectsResponse>
  managedCatalogNames?: Set<string>
  onCreateCatalog?: () => void
  /** Create a database in a LakeSpace (internal) catalog. */
  onCreateDatabase?: (catalog: string) => void
  /** The LakeSpace (internal) catalogs, which take Create database. */
  databaseCatalogs?: Set<string>
  onDropCatalog?: (name: string) => void
  /** Present only for a security-admin role: re-sync one catalog's metadata. */
  onRefreshMetadata?: (name: string) => void
  /** A security administration role: may refresh every catalog. Others may
   * refresh an external catalog the API says they own or hold REFRESH on. */
  canRefreshMetadata?: boolean
  refreshingCatalog?: string | null
  /** Select a tree node and expand its ancestors. */
  onOpenNode?: (id: string, expand: string[]) => void
  /** Open a worksheet with this SQL. */
  onQuery?: (sql: string) => void
  /** The table tab, when the page drives it (the tree's Preview data). */
  tableTab?: TableTab
  onTableTabChange?: (tab: TableTab) => void
}) {
  const [ownTableTab, setOwnTableTab] = useState<TableTab>('columns')
  const tableTab = tableTabProp ?? ownTableTab
  const setTableTab = onTableTabChange ?? setOwnTableTab
  const [schemaTab, setSchemaTab] = useState<SchemaTab>('overview')

  if (!node) {
    return (
      <div className='flex h-full min-h-[420px] items-center justify-center rounded-xl border border-dashed border-border'>
        <div className='space-y-2 text-center'>
          <div className='mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-muted'>
            <Blocks className='h-5 w-5 text-muted-foreground' />
          </div>
          <p className='type-body-medium'>No object selected</p>
          <p className='type-caption text-muted-foreground'>
            Pick a catalog, database, or object in the tree to see its details
          </p>
        </div>
      </div>
    )
  }

  const Icon = getNodeIcon(node.type)
  // A relation of a source catalog (PostgreSQL, Snowflake, another StarRocks):
  // its tables, views, and materialized views share one detail page.
  const isSourceRelation =
    !!node.catalog &&
    node.catalog !== 'default_catalog' &&
    (node.type === 'table' || node.type === 'view' || node.type === 'materialized_view')
  const sourceCatalog = isSourceRelation
    ? catalogsData?.catalogs.find((c) => c.name === node.catalog)
    : undefined

  // Table detail view
  if ((node.type === 'table' || isSourceRelation) && tableDetail) {
    return (
      <TableDetail
        node={node}
        tableDetail={tableDetail}
        isSourceRelation={isSourceRelation}
        sourceLabel={sourceCatalog ? catalogSourceLabel(sourceCatalog) : undefined}
        tab={tableTab}
        onTabChange={setTableTab}
        onQuery={onQuery}
      />
    )
  }

  // Table loading/error state
  if (node.type === 'table' || isSourceRelation) {
    if (tableLoading) {
      return (
        <div className='flex h-full min-h-[420px] items-center justify-center'>
          <div className='flex items-center gap-2 type-body text-muted-foreground'>
            <Loader2 className='h-5 w-5 animate-spin' />
            Loading table details
          </div>
        </div>
      )
    }
    if (tableError) {
      return (
        <div className='flex items-center gap-2 rounded-lg border border-border bg-surface p-3 type-body text-status-danger'>
          <AlertCircle className='h-4 w-4' />
          {tableError}
        </div>
      )
    }
  }

  // ── Catalog detail view ──────────────────────────────────
  if (node.type === 'catalog') {
    // Match the node's own catalog first: `default_catalog` always sits at
    // index 0, so an OR clause would make every catalog node resolve to it.
    // `buildCatalogTree` renames that label to "LakeSpace Catalog", hence the fallback.
    const catalog =
      catalogsData?.catalogs.find((c) => c.name === node.label) ??
      catalogsData?.catalogs.find((c) => c.name === 'default_catalog') ??
      null
    const databases = catalog?.databases ?? []
    const catalogName = catalog?.name ?? node.label
    const isManaged = managedCatalogNames?.has(catalogName) ?? false

    if (catalogName !== 'default_catalog') {
      return (
        <ExternalCatalog
          node={node}
          catalog={catalog}
          managed={isManaged}
          refreshing={refreshingCatalog === catalogName}
          onRefreshMetadata={onRefreshMetadata}
          canRefresh={canRefreshMetadata}
          onCreateCatalog={onCreateCatalog}
          onCreateDatabase={
            onCreateDatabase && databaseCatalogs?.has(catalogName)
              ? () => onCreateDatabase(catalogName)
              : undefined
          }
          onDropCatalog={onDropCatalog}
          onOpenNode={onOpenNode}
          onQuery={onQuery}
        />
      )
    }

    return (
      <div className='flex flex-col gap-3 pb-6 [&>:not([data-slot=object-header])]:mx-6'>
        <ObjectHeader
          node={node}
          icon={catalog?.source_type === 'snowflake' ? Cloud : Database}
          tone={catalogName === 'default_catalog' ? 'lake' : 'teal'}
          parents={[]}
          name={node.label}
          badge={catalog ? <Badge variant='secondary'>{catalogSourceLabel(catalog)}</Badge> : null}
          facts={[
            { icon: Folder, label: `${databases.length} ${databases.length === 1 ? 'schema' : 'schemas'}` },
            {
              dot: catalog?.sync_status === 'error' ? 'danger' : catalog?.last_sync_at ? 'success' : 'neutral',
              label:
                (catalog?.last_sync_at
                  ? `Metadata synced ${formatDateTime(catalog.last_sync_at)}`
                  : 'Metadata not synced yet') +
                (catalog?.sync_status === 'error' ? ' · last sync failed' : '') +
                (catalog?.source === 'engine' && catalog.type.toLowerCase() !== 'internal'
                  ? ' · created outside LakeSpace'
                  : ''),
            },
          ]}
          menuItems={
            isManaged && onDropCatalog ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant='destructive' onSelect={() => onDropCatalog(catalogName)}>
                  <Trash2 />
                  Drop catalog
                </DropdownMenuItem>
              </>
            ) : null
          }
          actions={
            <>
              {onRefreshMetadata && canRefreshMetadata && (
                <Button
                  variant='outline'
                  size='sm'
                  disabled={refreshingCatalog === catalogName}
                  onClick={() => onRefreshMetadata(catalogName)}
                >
                  {refreshingCatalog === catalogName ? <Loader2 className='animate-spin' /> : <RefreshCw />}
                  Refresh metadata
                </Button>
              )}
              {onCreateCatalog && (
                <Button variant='outline' size='sm' onClick={onCreateCatalog}>
                  <Plus />
                  Add catalog
                </Button>
              )}
            </>
          }
        />
        {catalog?.comment ? (
          <p className='type-body text-ink-secondary'>{catalog.comment}</p>
        ) : null}

        <section className='flex flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3.5'>
          <h2 className='type-title-section text-foreground'>
            Databases <span className='type-caption text-muted-foreground tabular-nums'>{databases.length}</span>
          </h2>
          <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-3'>
            {databases.map((db) => {
              const cached = dbCache?.get(`${catalogName}/${db}`)
              const counts = cached
                ? [
                    [cached.summary.tables, 'table', 'tables'],
                    [cached.summary.views, 'view', 'views'],
                    [cached.summary.materialized_views, 'materialized view', 'materialized views'],
                  ].filter(([count]) => Number(count) > 0)
                : []
              const dbId = `db-${catalogName}-${db}`
              return (
                <button
                  key={db}
                  type='button'
                  onClick={() => onOpenNode?.(dbId, [`catalog-${catalogName}`, dbId])}
                  className='flex items-start gap-3 rounded-lg border border-border bg-surface p-4 text-left transition-colors hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
                >
                  <Database className='mt-0.5 size-4 shrink-0 text-muted-foreground' />
                  <span className='min-w-0 flex-1'>
                    <span className='block truncate type-body-medium'>{db}</span>
                    <span className='mt-1 block type-caption text-muted-foreground tabular-nums'>
                      {!cached
                        ? 'Open to load its objects'
                        : counts.length === 0
                          ? 'No objects'
                          : counts
                              .map(([count, one, many]) => `${count} ${count === 1 ? one : many}`)
                              .join(' · ')}
                    </span>
                  </span>
                </button>
              )
            })}
          </div>
        </section>
      </div>
    )
  }

  // ── Database detail view ─────────────────────────────────
  if (node.type === 'database') {
    const dbName = node.database || node.label
    // The cache is keyed by `catalog/database` so an external database and a
    // self-managed one sharing a name do not collide (see index.tsx).
    const cached = node.catalog
      ? dbCache?.get(`${node.catalog}/${dbName}`)
      : dbCache?.get(dbName)

    const catalogName = node.catalog ?? 'default_catalog'
    const external = catalogName !== 'default_catalog'
    const groups = catalogObjectGroups(catalogsData?.catalogs.find((c) => c.name === catalogName))
    const totals = cached ? schemaTotals(cached, groups, external, dbName) : null
    const openGroup = (group: string) => {
      if (!OBJECT_GROUP_DEFS[group]) return
      const ancestors = objectAncestorIds(catalogName, dbName, group)
      onOpenNode?.(ancestors[ancestors.length - 1], ancestors.slice(0, -1))
    }

    return (
      <div className='flex flex-col'>
        <SchemaHeader node={node} catalog={catalogName} database={dbName} totals={totals} external={external} onQuery={onQuery} />
        <Tabs value={schemaTab} onValueChange={(value) => setSchemaTab(value as SchemaTab)} className='gap-0'>
          <TabsList aria-label='Database views' className='w-full px-5'>
            <TabsTrigger value='overview'>Overview</TabsTrigger>
            <TabsTrigger value='objects'>
              Objects
              {totals ? <span className='ms-1.5 type-caption text-muted-foreground tabular-nums'>{totals.count}</span> : null}
            </TabsTrigger>
            <TabsTrigger value='access'>Access</TabsTrigger>
            {external ? null : <TabsTrigger value='changes'>Changes</TabsTrigger>}
          </TabsList>
          <TabsContent value='access'>
            <SchemaAccessTab catalog={catalogName} database={dbName} />
          </TabsContent>
          {external ? null : (
            <TabsContent value='changes'>
              <SchemaChangesTab database={dbName} />
            </TabsContent>
          )}
          <TabsContent value='overview'>
            {cached ? (
              <SchemaOverview database={dbName} objects={cached} groups={groups} external={external} onOpenGroup={openGroup} />
            ) : null}
          </TabsContent>
          <TabsContent value='objects'>
            <div className='flex flex-col gap-3 px-5 pt-3.5 pb-6'>
        {cached ? (
          <>
            {(() => {
              const open = (group: string, itemId: string) =>
                onOpenNode?.(
                  objectNodeId(catalogName, dbName, group, itemId),
                  objectAncestorIds(catalogName, dbName, group),
                )
              const listed = groups
                .filter((group) => group !== 'tables')
                .map((group) => ({ group, def: OBJECT_GROUP_DEFS[group] }))
                .filter(({ def }) => !!def)
                .map(({ group, def }) => ({ group, def, items: def.items(cached, dbName, external) }))
                .filter(({ items }) => items.length > 0)
              return (
                <>
                  {cached.tables.length > 0 && (
                    <section className='flex flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3.5'>
                      <h2 className='type-title-section text-foreground'>
                        Tables <span className='type-caption text-muted-foreground tabular-nums'>{cached.tables.length}</span>
                      </h2>
                      <div className='overflow-x-auto'>
                        <table className='w-full type-body'>
                          <thead>
                            <tr className='h-[30px] border-b border-border text-left type-caption text-muted-foreground'>
                              <th className='pr-4 font-normal'>Name</th>
                              {external ? (
                                <th className='pr-4 font-normal'>Kind</th>
                              ) : (
                                <>
                                  <th className='pr-4 font-normal'>Model</th>
                                  <th className='pr-4 text-right font-normal'>Size</th>
                                  <th className='pr-4 font-normal'>Created</th>
                                </>
                              )}
                              <th className='text-right font-normal'>Rows</th>
                            </tr>
                          </thead>
                          <tbody>
                            {cached.tables.map((t) => (
                              <tr key={t.name} className='h-[34px] border-b border-divider last:border-0'>
                                <td className='pr-4'>
                                  <button
                                    type='button'
                                    onClick={() => open('tables', t.name)}
                                    className='rounded-sm type-body-medium hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
                                  >
                                    {t.name}
                                  </button>
                                </td>
                                {external ? (
                                  <td className='pr-4 text-muted-foreground'>{t.engine ?? 'Table'}</td>
                                ) : (
                                  <>
                                    <td className='pr-4 text-muted-foreground'>{formatModel(t.table_model)}</td>
                                    <td className='pr-4 text-right text-muted-foreground tabular-nums'>
                                      {t.data_size ? formatBytes(t.data_size) : '—'}
                                    </td>
                                    <td className='pr-4 text-muted-foreground tabular-nums'>
                                      {t.create_time ? t.create_time.split('T')[0] : '—'}
                                    </td>
                                  </>
                                )}
                                <td className='text-right text-muted-foreground tabular-nums'>
                                  {t.row_count?.toLocaleString() ?? '—'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </section>
                  )}

                  {listed.map(({ group, def, items }) => {
                    const ItemIcon = getNodeIcon(def.type)
                    return (
                      <section
                        key={group}
                        className='flex flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3.5'
                      >
                        <h2 className='type-title-section text-foreground'>
                          {def.label}{' '}
                          <span className='type-caption text-muted-foreground tabular-nums'>{items.length}</span>
                        </h2>
                        <div className='grid gap-2 sm:grid-cols-2 xl:grid-cols-3'>
                          {items.map((item) => (
                            <button
                              key={item.id}
                              type='button'
                              onClick={() => open(group, item.id)}
                              className='flex min-w-0 items-center gap-2.5 rounded-lg border border-border bg-surface px-3 py-2.5 text-left transition-colors hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
                            >
                              <ItemIcon className='size-4 shrink-0 text-muted-foreground' />
                              <span className='min-w-0'>
                                <span className='block truncate type-body-medium'>
                                  {def.type === 'stage' ? `@${item.name}` : item.name}
                                </span>
                                {item.metadata[0] ? (
                                  <span className='block truncate type-caption text-muted-foreground'>
                                    {item.metadata[0].value}
                                  </span>
                                ) : null}
                              </span>
                            </button>
                          ))}
                        </div>
                      </section>
                    )
                  })}
                </>
              )
            })()}

            {/* Empty database */}
            {cached.summary.tables === 0 && cached.summary.views === 0 && cached.summary.materialized_views === 0 && (
              <section className='rounded-xl border border-dashed border-border p-8 text-center'>
                <p className='type-caption text-muted-foreground'>No tables, views, or materialized views yet</p>
              </section>
            )}
          </>
        ) : (
          <section className='flex h-full min-h-[240px] items-center justify-center rounded-xl border border-dashed border-border'>
            <div className='flex items-center gap-2 type-body text-muted-foreground'>
              <Loader2 className='h-4 w-4 animate-spin' />
              Loading database objects
            </div>
          </section>
        )}
            </div>
          </TabsContent>
        </Tabs>
      </div>
    )
  }

  // ── Stage detail view — file browser ─────────────────────
  if (node.type === 'stage') {
    return <StageFilesPanel node={node} objects={dbCache?.get(`${node.catalog ?? 'default_catalog'}/${node.database ?? ''}`)} onQuery={onQuery} />
  }

  if (node.type === 'stream') {
    return <StreamDetail node={node} onQuery={onQuery} />
  }

  if (node.type === 'routine_load') {
    return <RoutineLoadDetail node={node} />
  }

  if (node.type === 'task') {
    return <TaskDetail node={node} />
  }

  // ── Pipe detail view ──────────────────────────────────────
  if (node.type === 'pipe') {
    if (pipeLoading) {
      return (
        <div className='flex h-full min-h-[420px] items-center justify-center'>
          <div className='flex items-center gap-2 type-body text-muted-foreground'>
            <Loader2 className='h-5 w-5 animate-spin' />
            Loading pipe details
          </div>
        </div>
      )
    }
    if (pipeError) {
      return (
        <div className='flex items-center gap-2 rounded-lg border border-border bg-surface p-3 type-body text-status-danger'>
          <AlertCircle className='h-4 w-4' />
          {pipeError}
        </div>
      )
    }
    if (pipeDetail) return <PipeDetail node={node} detail={pipeDetail} />
  }

  // ── View detail view ───────────────────────────────────
  if (node.type === 'view') {
    if (viewLoading) {
      return (
        <div className='flex h-full min-h-[420px] items-center justify-center'>
          <div className='flex items-center gap-2 type-body text-muted-foreground'>
            <Loader2 className='h-5 w-5 animate-spin' />
            Loading view details
          </div>
        </div>
      )
    }
    if (viewError) {
      return (
        <div className='flex h-full min-h-[420px] items-center justify-center flex flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3.5'>
          <div className='flex items-center gap-2 type-body text-status-danger'>
            <AlertCircle className='h-4 w-4' />
            {viewError}
          </div>
        </div>
      )
    }
    if (viewDetail) {
      return <ViewDetail node={node} detail={viewDetail} onQuery={onQuery} />
    }
  }

  // ── Materialized View detail view ──────────────────────
  if (node.type === 'materialized_view') {
    if (mvLoading) {
      return (
        <div className='flex h-full min-h-[420px] items-center justify-center'>
          <div className='flex items-center gap-2 type-body text-muted-foreground'>
            <Loader2 className='h-5 w-5 animate-spin' />
            Loading materialized view details
          </div>
        </div>
      )
    }
    if (mvError) {
      return (
        <div className='flex h-full min-h-[420px] items-center justify-center flex flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3.5'>
          <div className='flex items-center gap-2 type-body text-status-danger'>
            <AlertCircle className='h-4 w-4' />
            {mvError}
          </div>
        </div>
      )
    }
    if (mvDetail) {
      return <MvDetail node={node} detail={mvDetail} onQuery={onQuery} />
    }
  }

  // ── Function detail view ─────────────────────────────
  if (node.type === 'function') {
    if (fnLoading) {
      return (
        <div className='flex h-full min-h-[420px] items-center justify-center'>
          <div className='flex items-center gap-2 type-body text-muted-foreground'>
            <Loader2 className='h-5 w-5 animate-spin' />
            Loading function details
          </div>
        </div>
      )
    }
    if (fnError) {
      return (
        <div className='flex h-full min-h-[420px] items-center justify-center flex flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3.5'>
          <div className='flex items-center gap-2 type-body text-status-danger'>
            <AlertCircle className='h-4 w-4' />
            {fnError}
          </div>
        </div>
      )
    }
    if (fnDetail) {
      return <FunctionDetail node={node} detail={fnDetail} onQuery={onQuery} />
    }
  }

  if (node.type === 'semantic_view') {
    return <SemanticViewObject node={node} />
  }

  if (node.type === 'group' && node.kind === 'function' && (node.catalog ?? 'default_catalog') === 'default_catalog') {
    return (
      <FunctionsGroup
        node={node}
        objects={dbCache?.get(`${node.catalog ?? 'default_catalog'}/${node.database ?? ''}`)}
        onOpenNode={onOpenNode}
        onQuery={onQuery}
      />
    )
  }

  if (node.type === 'group') {
    return <GroupTable node={node} dbCache={dbCache} onOpenNode={onOpenNode} onQuery={onQuery} />
  }

  // ── Generic detail view ──────────────────────────────────
  const childCount = node.children?.length ?? 0

  return (
    <div className='flex flex-col gap-3 pb-6 [&>:not([data-slot=object-header])]:mx-6'>
      <ObjectHeader
        node={node}
        icon={Icon}
        parents={node.path.slice(0, -1)}
        name={node.label}
        facts={[{ icon: Icon, label: getNodeTypeLabel(node.type) }]}
      />

      <div className='border-b border-border'>
        <div className='inline-flex border-b-2 border-brand px-1 py-3 type-body-medium text-brand dark:text-foreground'>
          Object Details
        </div>
      </div>

      <section className='flex flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3.5'>
        <h2 className='type-title-section text-foreground'>Overview</h2>
        <div className='grid gap-x-6 gap-y-4 md:grid-cols-2'>
          {node.metadata.map((item) => (
            <div key={item.label} className='space-y-1'>
              <p className='type-caption text-muted-foreground'>{item.label}</p>
              <div className='type-body text-foreground'>{item.value}</div>
            </div>
          ))}
          {childCount > 0 && (
            <div className='space-y-1'>
              <p className='type-caption text-muted-foreground'>Direct children</p>
              <div className='type-body text-foreground'>{childCount}</div>
            </div>
          )}
        </div>
      </section>

    </div>
  )
}
