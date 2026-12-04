import { useState } from 'react'
import { toast } from 'sonner'
import { Clock3, Columns3, Copy, FileCode, HardDrive, MessageSquare, Rows3, Search, Terminal, Table } from 'lucide-react'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  Table as DataTable,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { CatalogMetadataSection } from './catalog-metadata-section'
import { compactCount, formatBytes, formatModel, getNodeTypeLabel, qualifiedNameOf, stripBackticks } from './helpers'
import { DetailCard, ObjectBody, ObjectHeader, PropertyList, type Fact } from './object-header'
import { PreviewDataTab } from './preview-data-tab'
import { SqlCodeBlock } from './sql-code-block'
import { AccessTab, InsightsTab, LineageTab } from './table-insights'
import { useAssistant } from '@/features/assistant/assistant-provider'
import { formatRelativeTime } from '@/features/dashboard/home-data'
import type { ColumnInfo, ExplorerNode, TableDetailResponse } from './types'

export type TableTab = 'insights' | 'columns' | 'preview' | 'lineage' | 'access' | 'ddl' | 'details'

/** The engine's key marker for a column, as a Tag label. */
function keyLabel(column: ColumnInfo, partitionKey: string | null): string | null {
  if (column.column_key === 'PRI') return 'Primary key'
  if (column.column_key === 'UNI') return 'Unique'
  if (column.column_key === 'DUP' || column.column_key === 'AGG') return 'Key'
  if (column.column_key === 'MUL') return 'Index'
  if (partitionKey && stripBackticks(partitionKey).split(/[\s,()]+/).includes(column.name)) return 'Partition'
  return null
}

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
 * properties sit on Details. Insights and Access read Nova's own catalog, so a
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
  const [columnFilter, setColumnFilter] = useState('')
  const { askNeva } = useAssistant()
  const tab: TableTab =
    isSourceRelation && (requestedTab === 'insights' || requestedTab === 'access') ? 'columns' : requestedTab
  const catalog = node.catalog ?? 'default_catalog'
  const qualified = qualifiedNameOf(node) ?? tableDetail.name
  const kind = isSourceRelation ? tableDetail.kind || getNodeTypeLabel(node.type) : 'Table'
  const model = !isSourceRelation && tableDetail.properties.table_model
    ? formatModel(tableDetail.properties.table_model).toLowerCase()
    : null
  const ddl = tableDetail.properties.create_ddl

  const facts: Fact[] = [
    { icon: Table, label: model ? `${kind} · ${model}` : kind },
    ...(sourceLabel ? [{ icon: HardDrive, label: sourceLabel }] : []),
    ...(tableDetail.row_count != null ? [{ icon: Rows3, label: `${compactCount(tableDetail.row_count)} rows` }] : []),
    ...(!isSourceRelation && tableDetail.data_size ? [{ icon: HardDrive, label: formatBytes(tableDetail.data_size) }] : []),
    { icon: Columns3, label: `${tableDetail.columns.length} columns` },
    ...(tableDetail.update_time ? [{ icon: Clock3, label: `Updated ${formatRelativeTime(tableDetail.update_time)}` }] : []),
  ]

  const needle = columnFilter.trim().toLowerCase()
  const columns = tableDetail.columns.filter(
    (column) =>
      !needle ||
      [column.name, column.column_type ?? column.data_type, column.column_comment ?? '']
        .join(' ')
        .toLowerCase()
        .includes(needle),
  )

  const copyDdl = async () => {
    if (!ddl) return
    try {
      await navigator.clipboard.writeText(ddl)
      toast.success('Copied the CREATE statement')
    } catch {
      toast.error('Could not copy to the clipboard')
    }
  }

  return (
    <div className='flex flex-col'>
      <ObjectHeader
        node={node}
        icon={Table}
        parents={[catalog, tableDetail.database]}
        name={tableDetail.name}
        facts={facts}
        menuItems={
          ddl ? (
            <DropdownMenuItem onSelect={copyDdl}>
              <FileCode />
              Copy CREATE statement
            </DropdownMenuItem>
          ) : null
        }
        actions={
          <>
            <Button variant='outline' size='sm' onClick={() => void askNeva(`Explain what ${qualified} holds and how to query it.`)}>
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
          <TabsTrigger value='details'>Details</TabsTrigger>
        </TabsList>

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
          <ObjectBody>
            <div className='flex flex-wrap items-center gap-2'>
              <div className='relative w-full sm:w-[220px]'>
                <Search
                  aria-hidden='true'
                  className='pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground'
                />
                <Input
                  type='search'
                  value={columnFilter}
                  onChange={(event) => setColumnFilter(event.target.value)}
                  placeholder='Search columns'
                  aria-label='Search columns'
                  className='h-[26px] ps-8'
                />
              </div>
              <span className='ms-auto type-caption text-muted-foreground tabular-nums'>
                {needle ? `${columns.length} of ${tableDetail.columns.length}` : tableDetail.columns.length} columns
              </span>
            </div>
            <div className='overflow-hidden rounded-xl border border-border'>
              <DataTable>
                <TableHeader>
                  <TableRow className='hover:bg-transparent'>
                    <TableHead className='w-11 text-right'>#</TableHead>
                    <TableHead className='w-[150px]'>Name</TableHead>
                    <TableHead className='w-[130px]'>Type</TableHead>
                    <TableHead className='w-20'>Nullable</TableHead>
                    <TableHead className='w-20'>Default</TableHead>
                    <TableHead>Description</TableHead>
                    <TableHead className='w-24'>Key</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {columns.length === 0 ? (
                    <TableRow className='hover:bg-transparent'>
                      <TableCell colSpan={7} className='text-center text-muted-foreground'>
                        No column matches your search.
                      </TableCell>
                    </TableRow>
                  ) : (
                    columns.map((column) => {
                      const key = keyLabel(column, tableDetail.properties.partition_key)
                      return (
                        <TableRow key={column.name}>
                          <TableCell className='text-right tabular-nums'>{column.ordinal_position}</TableCell>
                          <TableCell className='type-body-medium'>{column.name}</TableCell>
                          <TableCell className='type-mono text-ink-secondary'>
                            {(column.column_type || column.data_type).toUpperCase()}
                          </TableCell>
                          <TableCell>{column.is_nullable === 'YES' ? 'Yes' : column.is_nullable === 'NO' ? 'No' : column.is_nullable ?? '—'}</TableCell>
                          <TableCell className='type-mono text-ink-secondary'>
                            {column.column_default ?? <span className='text-muted-foreground'>—</span>}
                          </TableCell>
                          <TableCell className='max-w-0 truncate'>
                            {column.column_comment || <span className='text-muted-foreground'>—</span>}
                          </TableCell>
                          <TableCell>{key ? <Tag>{key}</Tag> : <span className='text-muted-foreground'>—</span>}</TableCell>
                        </TableRow>
                      )
                    })
                  )}
                </TableBody>
              </DataTable>
            </div>
          </ObjectBody>
        </TabsContent>

        <TabsContent value='preview'>
          <ObjectBody>
            <PreviewDataTab
              catalog={catalog}
              database={tableDetail.database}
              table={tableDetail.name}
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
            <ObjectBody>
              <div className='flex flex-wrap items-center gap-2'>
                <span className='me-auto type-caption text-muted-foreground'>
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
}
