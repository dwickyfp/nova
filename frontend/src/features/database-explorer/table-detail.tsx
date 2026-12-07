import { toast } from 'sonner'
import { Columns3, Copy, FileCode, HardDrive, Info, MessageSquare, Rows3, Terminal, Table, UserCog } from 'lucide-react'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { CatalogMetadataSection } from './catalog-metadata-section'
import { compactCount, formatBytes, formatModel, getNodeTypeLabel, qualifiedNameOf, stripBackticks } from './helpers'
import { DetailCard, ObjectBody, ObjectHeader, PropertyList, type Fact } from './object-header'
import { PreviewDataTab } from './preview-data-tab'
import { SqlCodeBlock } from './sql-code-block'
import { ColumnsTab } from './columns-tab'
import { LoadHistoryTab } from './table-history'
import { AccessTab, InsightsTab, LineageTab, PopularityBars } from './table-insights'
import { useTableStanding } from './table-standing'
import { useExplorerLayout } from './layout-context'
import { TabletTablePage } from './tablet-table'
import { useAssistant } from '@/features/assistant/assistant-provider'
import { formatRelativeTime } from '@/features/dashboard/home-data'
import type { ExplorerNode, TableDetailResponse } from './types'

export type TableTab = 'insights' | 'columns' | 'preview' | 'lineage' | 'access' | 'ddl' | 'history' | 'details'

function Tag({ children }: { children: React.ReactNode }) {
  return (
    <span className='inline-flex h-[18px] items-center rounded-sm bg-muted px-1.5 type-caption text-ink-secondary'>
      {children}
    </span>
  )
}

/**
 * A table (or a source catalog's relation): frames 04 Insights, 04a Columns,
 * 04b Data preview, 04c Lineage, 04d Access, 04e DDL. Business metadata and
 * properties sit on Details. Insights and Access read LakeSpace's own catalog, so a
 * source catalog's relation opens on Columns.
 */
export function TableDetail({
  node,
  tableDetail,
  isSourceRelation,
  sourceLabel,
  tab: requestedTab,
  onTabChange,
  onQuery,
}: {
  node: ExplorerNode
  tableDetail: TableDetailResponse
  isSourceRelation: boolean
  sourceLabel?: string
  tab: TableTab
  onTabChange: (tab: TableTab) => void
  onQuery?: (sql: string) => void
}) {
  const { askAstro } = useAssistant()
  const tab: TableTab =
    isSourceRelation && (requestedTab === 'insights' || requestedTab === 'access' || requestedTab === 'history')
      ? 'columns'
      : requestedTab
  const catalog = node.catalog ?? 'default_catalog'
  const qualified = qualifiedNameOf(node) ?? tableDetail.name
  const kind = isSourceRelation ? tableDetail.kind || getNodeTypeLabel(node.type) : 'Table'
  const model = !isSourceRelation && tableDetail.properties.table_model
    ? formatModel(tableDetail.properties.table_model).toLowerCase()
    : null
  const standing = useTableStanding(catalog, tableDetail.database, tableDetail.name, !isSourceRelation)
  const ddl = tableDetail.properties.create_ddl
  const tablet = useExplorerLayout() === 'tablet'

  const facts: Fact[] = [
    { icon: Table, label: model ? `${kind} · ${model}` : kind },
    ...(sourceLabel ? [{ icon: HardDrive, label: sourceLabel }] : []),
    ...(!isSourceRelation && standing.owner ? [{ icon: UserCog, label: `Owner ${standing.owner}` }] : []),
    ...(tableDetail.row_count != null ? [{ icon: Rows3, label: `${compactCount(tableDetail.row_count, true)} rows` }] : []),
    ...(!isSourceRelation && tableDetail.data_size ? [{ icon: HardDrive, label: formatBytes(tableDetail.data_size) }] : []),
    { icon: Columns3, label: `${tableDetail.columns.length} columns` },
    ...(tableDetail.update_time ? [{ dot: 'success' as const, label: `Updated ${formatRelativeTime(tableDetail.update_time)}` }] : []),
    ...(!isSourceRelation && standing.popularity != null
      ? [{ label: 'Popularity', after: <PopularityBars level={standing.popularity} /> }]
      : []),
  ]

  const copyDdl = async () => {
    if (!ddl) return
    try {
      await navigator.clipboard.writeText(ddl)
      toast.success('Copied the CREATE statement')
    } catch {
      toast.error('Could not copy to the clipboard')
    }
  }

  const page = (
    <div className='flex flex-col'>
      <ObjectHeader
        node={node}
        icon={Table}
        parents={[catalog, tableDetail.database]}
        name={tableDetail.name}
        facts={facts}
        menuItems={
          <>
            <DropdownMenuItem onSelect={() => onTabChange('details')}>
              <Info />
              Details and properties
            </DropdownMenuItem>
            {ddl ? (
              <DropdownMenuItem onSelect={copyDdl}>
                <FileCode />
                Copy CREATE statement
              </DropdownMenuItem>
            ) : null}
          </>
        }
        actions={
          <>
            <Button variant='outline' size='sm' onClick={() => void askAstro(`Explain what ${qualified} holds and how to query it.`)}>
              <MessageSquare />
              Ask Astro
            </Button>
            {onQuery ? (
              <Button size='sm' onClick={() => onQuery(`SELECT *\nFROM ${qualified}\nLIMIT 100;`)}>
                <Terminal />
                Query
              </Button>
            ) : null}
          </>
        }
      />

      <Tabs value={tab} onValueChange={(value) => onTabChange(value as TableTab)} className='gap-0'>
        <TabsList aria-label='Table views' className='w-full px-5'>
          {isSourceRelation ? null : <TabsTrigger value='insights'>Insights</TabsTrigger>}
          <TabsTrigger value='columns'>
            Columns
            <span className='type-caption text-muted-foreground tabular-nums'>{tableDetail.columns.length}</span>
          </TabsTrigger>
          <TabsTrigger value='preview'>Data preview</TabsTrigger>
          <TabsTrigger value='lineage'>Lineage</TabsTrigger>
          {isSourceRelation ? null : <TabsTrigger value='access'>Access</TabsTrigger>}
          {ddl ? <TabsTrigger value='ddl'>DDL</TabsTrigger> : null}
          {/* 04 ends the strip with Load history; Details moved to the ⋯ menu. Source
              tables keep their Details tab, since they have no load history. */}
          {isSourceRelation ? <TabsTrigger value='details'>Details</TabsTrigger> : <TabsTrigger value='history'>Load history</TabsTrigger>}
        </TabsList>

        {isSourceRelation ? null : (
          <TabsContent value='history'>
            <LoadHistoryTab catalog={catalog} database={tableDetail.database} table={tableDetail.name} />
          </TabsContent>
        )}

        {isSourceRelation ? null : (
          <TabsContent value='insights'>
            <InsightsTab catalog={catalog} detail={tableDetail} onTab={onTabChange} />
          </TabsContent>
        )}
        <TabsContent value='lineage'>
          <LineageTab catalog={catalog} detail={tableDetail} />
        </TabsContent>
        {isSourceRelation ? null : (
          <TabsContent value='access'>
            <AccessTab detail={tableDetail} />
          </TabsContent>
        )}

        <TabsContent value='columns'>
          <ColumnsTab
            detail={tableDetail}
            showPolicies={!isSourceRelation}
            onEditDescriptions={() => onTabChange('details')}
          />
        </TabsContent>

        <TabsContent value='preview'>
          <ObjectBody tab>
            <PreviewDataTab
              catalog={catalog}
              database={tableDetail.database}
              table={tableDetail.name}
              columns={tableDetail.columns}
              governed={!isSourceRelation}
              onOpenInEditor={onQuery}
            />
          </ObjectBody>
        </TabsContent>

        <TabsContent value='details'>
          <ObjectBody>
            <CatalogMetadataSection catalog={catalog} database={tableDetail.database} object={tableDetail.name} />
            <DetailCard title='Properties'>
              {isSourceRelation ? (
                <PropertyList
                  items={[
                    ['Source', sourceLabel ?? catalog],
                    ['Kind', kind],
                    ['Catalog', catalog],
                    ['Schema', tableDetail.database],
                    ['Columns', String(tableDetail.columns.length)],
                    ['Row count', tableDetail.row_count?.toLocaleString() ?? '—'],
                  ]}
                />
              ) : (
                <>
                  <PropertyList
                    items={[
                      ['Table model', formatModel(tableDetail.properties.table_model)],
                      ['Primary key', stripBackticks(tableDetail.properties.primary_key)],
                      [
                        'Distribution',
                        tableDetail.properties.distribute_type
                          ? `${tableDetail.properties.distribute_type}(${stripBackticks(tableDetail.properties.distribute_key)})`
                          : '—',
                      ],
                      ['Buckets', String(tableDetail.properties.distribute_bucket ?? '—')],
                      ['Sort key', stripBackticks(tableDetail.properties.sort_key)],
                      ['Partition key', stripBackticks(tableDetail.properties.partition_key)],
                      ['Row count', tableDetail.row_count?.toLocaleString() ?? '—'],
                      ['Data size', formatBytes(tableDetail.data_size)],
                    ]}
                  />
                  {Object.keys(tableDetail.properties.properties).length > 0 && (
                    <div className='flex flex-col gap-2 border-t border-divider pt-3'>
                      <p className='type-caption text-muted-foreground'>Storage properties</p>
                      <div className='flex flex-wrap gap-1.5'>
                        {Object.entries(tableDetail.properties.properties).map(([k, v]) => (
                          <Tag key={k}>
                            <span className='text-muted-foreground'>{k}:</span>&nbsp;{v}
                          </Tag>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}
            </DetailCard>
          </ObjectBody>
        </TabsContent>

        {ddl ? (
          <TabsContent value='ddl'>
            <ObjectBody tab>
              <div className='flex min-h-[26px] flex-wrap items-center gap-2'>
                <span className='ms-auto type-caption text-muted-foreground'>
                  Read only · generated from the current definition
                </span>
                <Button variant='outline' size='sm' onClick={copyDdl}>
                  <Copy />
                  Copy
                </Button>
                {onQuery ? (
                  <Button variant='outline' size='sm' onClick={() => onQuery(ddl)}>
                    <FileCode />
                    Open in editor
                  </Button>
                ) : null}
              </div>
              <SqlCodeBlock source={ddl} label='Table DDL' />
            </ObjectBody>
          </TabsContent>
        ) : null}
      </Tabs>
    </div>
  )
  if (!tablet) return page
  const tabletTabs: Array<[TableTab, string, number?]> = [
    ...(isSourceRelation ? [] : [['insights', 'Insights'] as [TableTab, string]]),
    ['columns', 'Columns', tableDetail.columns.length],
    ['preview', 'Data preview'],
    ['lineage', 'Lineage'],
    ...(isSourceRelation ? [] : [['access', 'Access'] as [TableTab, string]]),
    ...(ddl ? [['ddl', 'DDL'] as [TableTab, string]] : []),
    isSourceRelation ? (['details', 'Details'] as [TableTab, string]) : (['history', 'Load history'] as [TableTab, string]),
  ]
  return (
    <TabletTablePage
      catalog={catalog}
      detail={tableDetail}
      owner={!isSourceRelation ? (standing.owner ?? null) : null}
      kind={kind}
      qualified={qualified}
      tabs={tabletTabs}
      tab={tab}
      onTabChange={onTabChange}
      onQuery={onQuery}
    >
      {/* The desktop tab panel without its header and strip. */}
      <div className="[&>div>[data-slot=object-header]]:hidden [&_[aria-label='Table views']]:hidden">{page}</div>
    </TabletTablePage>
  )
}
