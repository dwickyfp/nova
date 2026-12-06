import { useState } from 'react'
import { Pencil } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { StatusBadge } from '@/components/ui/status-badge'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { cn } from '@/lib/utils'
import {
  AppliedFilterChip,
  FilterChip,
  FilterPopover,
  Toolbar,
  ToolbarSearch,
  ToolbarSpacer,
} from '@/features/monitoring/components/lake-kit'
import { stripBackticks } from './helpers'
import { ObjectBody } from './object-header'
import { useTableAccess } from './table-insights'
import type { ColumnInfo, TableDetailResponse } from './types'

type Policy = 'mask' | 'filter'

/** The engine's key marker for a column, as a Tag label. */
function keyLabel(column: ColumnInfo, partitionKey: string | null): string | null {
  if (column.column_key === 'PRI') return 'Primary key'
  if (column.column_key === 'UNI') return 'Unique'
  if (column.column_key === 'DUP' || column.column_key === 'AGG') return 'Key'
  if (column.column_key === 'MUL') return 'Index'
  if (partitionKey && stripBackticks(partitionKey).split(/[\s,()]+/).includes(column.name)) return 'Partition'
  return null
}

const typeOf = (column: ColumnInfo) => (column.column_type || column.data_type).toUpperCase()
const baseType = (column: ColumnInfo) => typeOf(column).replace(/\(.*$/, '')

/**
 * Frame 04a: the Columns tab. A toolbar with search, Type and Has policy
 * filters and Edit descriptions; then a table with each column's policy
 * (a mask or a row filter that names it) and key.
 */
export function ColumnsTab({
  detail,
  showPolicies,
  onEditDescriptions,
}: {
  detail: TableDetailResponse
  /** LakeSpace tables have Data Access rules; source tables do not. */
  showPolicies: boolean
  onEditDescriptions?: () => void
}) {
  const [search, setSearch] = useState('')
  const [types, setTypes] = useState<string[]>([])
  const [withPolicy, setWithPolicy] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const access = useTableAccess(detail.database, detail.name, showPolicies)

  const policies = new Map<string, Policy>()
  for (const rule of access.data?.rules ?? []) {
    const policy: Policy | null = rule.kind === 'mask' ? 'mask' : rule.kind === 'row_filter' ? 'filter' : null
    if (!policy) continue
    for (const name of rule.target.split(/[\s,]+/)) if (name && !policies.has(name)) policies.set(name, policy)
  }

  const needle = search.trim().toLowerCase()
  const columns = detail.columns.filter(
    (column) =>
      (!needle ||
        [column.name, typeOf(column), column.column_comment ?? ''].join(' ').toLowerCase().includes(needle)) &&
      (types.length === 0 || types.includes(baseType(column))) &&
      (!withPolicy || policies.has(column.name)),
  )
  const typeOptions = [...new Set(detail.columns.map(baseType))].map((value) => ({
    value,
    count: detail.columns.filter((column) => baseType(column) === value).length,
  }))
  const filtered = needle || types.length > 0 || withPolicy
  const span = showPolicies ? 8 : 7

  return (
    <ObjectBody tab>
      <Toolbar>
        <ToolbarSearch value={search} onChange={setSearch} placeholder='Search columns' />
        <FilterPopover label='Type' options={typeOptions} value={types} onChange={setTypes} mono />
        {showPolicies ? (
          withPolicy ? (
            <AppliedFilterChip name='Has policy' value='Yes' onClear={() => setWithPolicy(false)} />
          ) : (
            <FilterChip label='Has policy' onClick={() => setWithPolicy(true)} />
          )
        ) : null}
        <ToolbarSpacer />
        <span className='type-caption text-muted-foreground tabular-nums'>
          {filtered ? `${columns.length} of ${detail.columns.length}` : detail.columns.length} columns
        </span>
        {onEditDescriptions ? (
          <Button variant='outline' size='sm' onClick={onEditDescriptions}>
            <Pencil />
            Edit descriptions
          </Button>
        ) : null}
      </Toolbar>
      <div className='overflow-x-auto rounded-xl border border-border bg-surface'>
        {/* Frame 04a draws 35 px rows (34 px cell plus the border). */}
        <Table aria-label='Columns' className='[&_td]:h-[34px]'>
          <TableHeader>
            <TableRow className='hover:bg-transparent'>
              <TableHead className='w-11 text-right'>#</TableHead>
              <TableHead className='w-[150px]'>Name</TableHead>
              <TableHead className='w-[130px]'>Type</TableHead>
              <TableHead className='w-20'>Nullable</TableHead>
              <TableHead className='w-20'>Default</TableHead>
              <TableHead>Description</TableHead>
              {showPolicies ? <TableHead className='w-[110px]'>Policy</TableHead> : null}
              <TableHead className='w-24'>Key</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {columns.length === 0 ? (
              <TableRow className='hover:bg-transparent'>
                <TableCell colSpan={span} className='text-center text-muted-foreground'>
                  No column matches your filters.
                </TableCell>
              </TableRow>
            ) : (
              columns.map((column) => {
                const key = keyLabel(column, detail.properties.partition_key)
                const policy = policies.get(column.name)
                return (
                  <TableRow
                    key={column.name}
                    data-state={selected === column.name ? 'selected' : undefined}
                    onClick={() => setSelected((current) => (current === column.name ? null : column.name))}
                    className={cn('cursor-default')}
                  >
                    <TableCell className='text-right tabular-nums'>{column.ordinal_position}</TableCell>
                    <TableCell className='type-body-medium'>{column.name}</TableCell>
                    <TableCell className='type-mono text-ink-secondary'>{typeOf(column)}</TableCell>
                    <TableCell>
                      {column.is_nullable === 'YES' ? 'Yes' : column.is_nullable === 'NO' ? 'No' : (column.is_nullable ?? '—')}
                    </TableCell>
                    <TableCell className='type-mono text-ink-secondary'>
                      {column.column_default ?? <span className='text-muted-foreground'>—</span>}
                    </TableCell>
                    <TableCell className='max-w-0 truncate'>
                      {column.column_comment || <span className='text-muted-foreground'>—</span>}
                    </TableCell>
                    {showPolicies ? (
                      <TableCell>
                        {policy === 'mask' ? (
                          <StatusBadge tone='warning'>Masked</StatusBadge>
                        ) : policy === 'filter' ? (
                          <StatusBadge tone='info'>Row filter</StatusBadge>
                        ) : (
                          '—'
                        )}
                      </TableCell>
                    ) : null}
                    <TableCell>
                      {key ? (
                        <span className='inline-flex h-[18px] items-center rounded-sm bg-muted px-1.5 type-caption text-ink-secondary'>
                          {key}
                        </span>
                      ) : (
                        // Kit 04a: an empty Policy or Key cell is a full-strength dash.
                        '—'
                      )}
                    </TableCell>
                  </TableRow>
                )
              })
            )}
          </TableBody>
        </Table>
      </div>
    </ObjectBody>
  )
}
