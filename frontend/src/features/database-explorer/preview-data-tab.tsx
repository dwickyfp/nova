import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  AlertCircle,
  ArrowDownNarrowWide,
  ArrowUpNarrowWide,
  Calendar,
  ChartColumn,
  Copy,
  Ellipsis,
  FileCode,
  RefreshCw,
  Table2,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { api } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadingLines } from '@/components/ui/loading-overlay'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { AppliedFilterChip, Callout, Toolbar, ToolbarSpacer } from '@/features/monitoring/components/lake-kit'
import type { QueryResponse } from '@/features/workspaces/types'
import { PreviewFilterMenu, filterLabel } from './preview-filter'
import { previewRequest, type PreviewFilter } from './preview-request'
import { useTableAccess } from './table-insights'
import type { ColumnInfo } from './types'

const ROW_CHOICES = ['10', '100', '1000'] as const
type Kind = 'num' | 'date' | 'text'

function kindOf(type: string | undefined): Kind {
  const t = (type ?? '').toUpperCase()
  if (/^(TINYINT|SMALLINT|INT|INTEGER|BIGINT|LARGEINT|FLOAT|DOUBLE|DECIMAL|NUMERIC|REAL)/.test(t)) return 'num'
  if (/^(DATE|DATETIME|TIMESTAMP)/.test(t)) return 'date'
  return 'text'
}

/**
 * Frame 04b: the table's first rows as the active role sees them. Filters and
 * the row count rewrite the preview statement; a callout says which masks
 * and row filters shape what the role sees.
 */
export function PreviewDataTab({
  catalog = 'default_catalog',
  database,
  table,
  columns = [],
  governed = true,
  onOpenInEditor,
}: {
  catalog?: string
  database: string
  table: string
  /** The table's columns, for types and the filter menu. */
  columns?: ColumnInfo[]
  /** LakeSpace tables have Data Access rules to explain. */
  governed?: boolean
  /** Opens the preview statement in a SQL editor. */
  onOpenInEditor?: (sql: string) => void
}) {
  const [refetchKey, setRefetchKey] = useState(0)
  const [limit, setLimit] = useState<(typeof ROW_CHOICES)[number]>('100')
  const [filters, setFilters] = useState<PreviewFilter[]>([])
  const [sort, setSort] = useState<{ index: number; desc: boolean } | null>(null)
  const role = useAuthStore((state) => state.auth.user?.activeRole ?? null)
  const access = useTableAccess(database, table, governed)
  const request = previewRequest(catalog, database, table, { limit: Number(limit), filters })

  const previewQuery = useQuery<QueryResponse[]>({
    queryKey: ['explorer-table-preview', catalog, database, table, request.sql, refetchKey],
    queryFn: () => api.post<QueryResponse[]>('/query/execute', request),
  })

  useEffect(() => {
    if (previewQuery.error) {
      toast.error('Failed to load preview data', {
        description: previewQuery.error.message,
      })
    }
  }, [previewQuery.error])

  const result = previewQuery.data?.[0] ?? null
  const errorMessage = previewQuery.error
    ? previewQuery.error.message
    : result && !result.success
      ? result.error || 'The engine rejected the preview query.'
      : null

  const kinds = useMemo(
    () =>
      (result?.columns ?? []).map((name, index) => {
        const declared = result?.column_types?.[index] || columns.find((column) => column.name.toLowerCase() === name.toLowerCase())?.data_type
        return kindOf(declared)
      }),
    [result, columns],
  )
  const rows = useMemo(() => {
    const all = result?.rows ?? []
    if (!sort) return all
    const kind = kinds[sort.index]
    const value = (cell: unknown) => (kind === 'num' ? Number(String(cell ?? '').replace(/,/g, '')) : String(cell ?? ''))
    return [...all].sort((a, b) => {
      const x = value(a[sort.index])
      const y = value(b[sort.index])
      const order = x < y ? -1 : x > y ? 1 : 0
      return sort.desc ? -order : order
    })
  }, [result, sort, kinds])

  const rules = (access.data?.rules ?? []).filter((rule) => !role || rule.roles.length === 0 || rule.roles.includes(role))
  const masked = rules.filter((rule) => rule.kind === 'mask').map((rule) => rule.target)
  const filtered = rules.some((rule) => rule.kind === 'row_filter')
  const shaping = [
    masked.length ? `${masked.join(', ')} ${masked.length === 1 ? 'is' : 'are'} masked` : null,
    filtered ? 'a row filter limits the rows you see' : null,
  ].filter(Boolean)

  const toolbar = (
    <Toolbar>
      {filters.map((filter, index) => (
        <AppliedFilterChip
          key={`${filter.column}:${index}`}
          name={filter.column}
          value={filterLabel(filter)}
          onClear={() => setFilters((current) => current.filter((_, i) => i !== index))}
        />
      ))}
      <PreviewFilterMenu columns={columns} onAdd={(filter) => setFilters((current) => [...current, filter])} />
      <ToolbarSpacer />
      <span className='type-caption text-muted-foreground'>Rows</span>
      <Select value={limit} onValueChange={(value) => setLimit(value as typeof limit)}>
        <SelectTrigger size='sm' aria-label='Rows' className='h-[26px] w-[70px]'>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {ROW_CHOICES.map((choice) => (
            <SelectItem key={choice} value={choice}>
              {choice}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {onOpenInEditor ? (
        <Button variant='outline' size='sm' onClick={() => onOpenInEditor(`${request.sql};`)}>
          <FileCode />
          Open in editor
        </Button>
      ) : null}
      <Button
        variant='ghost'
        size='sm'
        onClick={() => setRefetchKey((key) => key + 1)}
        disabled={previewQuery.isFetching}
      >
        <RefreshCw className={previewQuery.isFetching ? 'animate-spin' : undefined} />
        Refresh
      </Button>
    </Toolbar>
  )

  let content: React.ReactNode
  if (previewQuery.isLoading) {
    content = <LoadingLines rows={6} />
  } else if (errorMessage) {
    content = (
      <EmptyState
        variant='error'
        icon={AlertCircle}
        title='Could not load preview data'
        description={errorMessage}
        action={
          <Button variant='outline' size='sm' onClick={() => setRefetchKey((key) => key + 1)}>
            Retry
          </Button>
        }
      />
    )
  } else if (!result || rows.length === 0) {
    content = (
      <EmptyState
        icon={Table2}
        title='No rows to preview'
        description={filters.length ? 'No row matches your filters.' : 'The table has no rows yet.'}
      />
    )
  } else {
    content = (
      <div className='overflow-x-auto rounded-[10px] border border-border'>
        <table className='w-full table-fixed' aria-label={`Preview of ${table}`}>
          <thead className='bg-subtle'>
            <tr className='border-b border-border text-left'>
              <th className='h-[30px] w-10 border-e border-divider px-2 text-right'>
                <ChartColumn aria-hidden='true' className='ms-auto size-3 text-muted-foreground' />
                <span className='sr-only'>Row</span>
              </th>
              {result.columns.map((column, index) => (
                <th
                  key={`${column}-${index}`}
                  // Kit 04b widths: numbers 110, dates 120, text 150; the last column fills.
                  className={cn(
                    'h-[30px] border-e border-divider px-2 last:w-auto last:border-e-0',
                    kinds[index] === 'num' ? 'w-[110px]' : kinds[index] === 'date' ? 'w-[120px]' : 'w-[150px]',
                  )}
                >
                  <span className='flex items-center gap-1.5 type-caption font-normal'>
                    {kinds[index] === 'date' ? (
                      <Calendar aria-hidden='true' className='size-3 shrink-0 text-muted-foreground' />
                    ) : (
                      <span aria-hidden='true' className='shrink-0 text-muted-foreground'>
                        {kinds[index] === 'num' ? '#' : 'Aa'}
                      </span>
                    )}
                    <span className='min-w-0 flex-1 truncate text-ink-secondary'>{column}</span>
                    <ColumnMenu
                      name={column}
                      onSort={(desc) => setSort({ index, desc })}
                      onClearSort={sort?.index === index ? () => setSort(null) : undefined}
                    />
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rowIndex) => (
              <tr key={rowIndex} className='border-b border-divider transition-colors last:border-0 hover:bg-subtle'>
                <td className='h-7 border-e border-divider px-2 text-right type-caption text-muted-foreground tabular-nums'>
                  {rowIndex + 1}
                </td>
                {row.map((cell, cellIndex) => (
                  <td
                    key={cellIndex}
                    className={cn(
                      'h-7 truncate border-e border-divider px-2 type-body whitespace-nowrap text-foreground tabular-nums last:border-e-0',
                      kinds[cellIndex] === 'num' && 'text-right',
                    )}
                  >
                    {cell === null || cell === undefined ? <span className='text-muted-foreground'>NULL</span> : String(cell)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  }

  return (
    <div className='flex flex-col gap-3'>
      {toolbar}
      {shaping.length && role ? (
        <Callout tone='info'>{`You are seeing this as ${role}: ${shaping.join(', and ')}.`}</Callout>
      ) : null}
      {content}
    </div>
  )
}

function ColumnMenu({
  name,
  onSort,
  onClearSort,
}: {
  name: string
  onSort: (desc: boolean) => void
  onClearSort?: () => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type='button'
          aria-label={`Options for ${name}`}
          className='inline-flex size-4 shrink-0 items-center justify-center rounded-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring'
        >
          <Ellipsis className='size-3' />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align='end' className='w-[200px]'>
        <DropdownMenuLabel>{name}</DropdownMenuLabel>
        <DropdownMenuItem onSelect={() => onSort(false)}>
          <ArrowUpNarrowWide />
          Sort ascending
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onSort(true)}>
          <ArrowDownNarrowWide />
          Sort descending
        </DropdownMenuItem>
        {onClearSort ? <DropdownMenuItem onSelect={onClearSort}>Clear sort</DropdownMenuItem> : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() =>
            void navigator.clipboard.writeText(name).then(
              () => toast.success('Copied the column name'),
              () => toast.error('Could not copy to the clipboard'),
            )
          }
        >
          <Copy />
          Copy name
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
