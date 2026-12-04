import { Fragment, useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  type ColumnDef,
  flexRender,
  getCoreRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  type PaginationState,
  type SortingState,
  useReactTable,
} from '@tanstack/react-table'
import { CircleX, Search } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Initials, SegmentedFilter, TablePager } from '@/features/intelligence/lake-kit'
import { observabilityApi, type SessionRow } from '@/features/agents/api'
import { ThreadTraceView } from './thread-trace-view'

/**
 * Agent Observability: one row per conversation. Opening a row shows its trace.
 *
 * The table shows only what the reader decides on: what the conversation was
 * about, how much work it holds, and when it last moved. The author is folded
 * into the row's detail line rather than a column, because every row here is the
 * caller's own.
 */
// Stable references: a new array or object each render would reset the
// table's page on every render.
const NO_SORT: SortingState = []
const HIDE_PERSON = { person: false }
const SHOW_PERSON = { person: true }

export function AgentObservabilityTab({ agentId }: { agentId: string }) {
  const [openThread, setOpenThread] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [groupBy, setGroupBy] = useState<'none' | 'person'>('none')
  const [sorting, setSorting] = useState<SortingState>([{ id: 'updated', desc: true }])
  const [pagination, setPagination] = useState<PaginationState>({
    pageIndex: 0,
    pageSize: 10,
  })

  const sessionsQuery = useQuery({
    queryKey: ['agents', 'observability', 'sessions', agentId],
    queryFn: () => observabilityApi.sessions(agentId, 200),
  })

  const rows = useMemo(() => {
    const all = sessionsQuery.data?.sessions ?? []
    const term = search.trim().toLowerCase()
    if (!term) return all
    return all.filter(
      (s) =>
        s.first_input.toLowerCase().includes(term) ||
        s.user_name.toLowerCase().includes(term) ||
        s.thread_id.toLowerCase().includes(term)
    )
  }, [sessionsQuery.data, search])

  const columns = useMemo<ColumnDef<SessionRow>[]>(
    () => [
      {
        id: 'input',
        accessorFn: (row) => row.first_input,
        header: 'Conversation',
        cell: ({ row }) => (
          <div className='min-w-0'>
            <div className='line-clamp-1 type-body text-foreground'>
              {row.original.first_input || 'No input recorded'}
            </div>
            <div className='truncate type-caption text-muted-foreground'>
              {row.original.thread_id.slice(0, 8)}
            </div>
          </div>
        ),
        meta: { className: 'min-w-0 py-1' },
      },
      {
        id: 'person',
        accessorFn: (row) => row.user_name,
        header: 'Person',
        cell: ({ row }) => (
          <div className='flex items-center gap-2'>
            <Initials name={row.original.user_name} />
            <span className='truncate'>{row.original.user_name}</span>
          </div>
        ),
        meta: { className: 'w-48' },
      },
      {
        id: 'turns',
        accessorFn: (row) => row.message_count,
        header: () => <div className='text-right'>Turns</div>,
        cell: ({ row }) => (
          <div className='text-right tabular-nums'>{row.original.message_count}</div>
        ),
        meta: { className: 'w-24' },
      },
      {
        id: 'tokens',
        accessorFn: (row) => row.total_tokens,
        header: () => <div className='text-right'>Tokens</div>,
        cell: ({ row }) => (
          <div className='text-right tabular-nums'>
            {row.original.total_tokens > 0
              ? row.original.total_tokens.toLocaleString()
              : 'Not recorded'}
          </div>
        ),
        meta: { className: 'w-28' },
      },
      {
        id: 'updated',
        accessorFn: (row) => row.updated_at,
        header: 'Last updated',
        cell: ({ row }) => (
          <div className='whitespace-nowrap'>
            {new Date(row.original.updated_at).toLocaleString(undefined, {
              dateStyle: 'medium',
              timeStyle: 'short',
            })}
          </div>
        ),
        meta: { className: 'w-44' },
      },
    ],
    []
  )

  // Grouping by person keeps each person's conversations together, newest
  // first, so a page shows whole groups wherever it can.
  const data = useMemo(
    () =>
      groupBy === 'person'
        ? [...rows].sort(
            (a, b) =>
              a.user_name.localeCompare(b.user_name) ||
              new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime()
          )
        : rows,
    [rows, groupBy]
  )
  const people = useMemo(() => {
    const map = new Map<string, { count: number; tokens: number }>()
    for (const row of rows) {
      const entry = map.get(row.user_name) ?? { count: 0, tokens: 0 }
      entry.count += 1
      entry.tokens += row.total_tokens
      map.set(row.user_name, entry)
    }
    return map
  }, [rows])

  const table = useReactTable({
    data,
    columns,
    state: {
      sorting: groupBy === 'person' ? NO_SORT : sorting,
      pagination,
      columnVisibility: groupBy === 'person' ? HIDE_PERSON : SHOW_PERSON,
    },
    onSortingChange: setSorting,
    onPaginationChange: setPagination,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
  })

  // A filter that shrinks the list can leave the reader on a page that no longer
  // exists. Pull the page back into range when that happens.
  useEffect(() => {
    const pageCount = table.getPageCount()
    if (pageCount > 0 && pagination.pageIndex >= pageCount) {
      setPagination((prev) => ({ ...prev, pageIndex: 0 }))
    }
  }, [table, pagination.pageIndex])

  if (openThread) {
    return (
      <ThreadTraceView
        agentId={agentId}
        threadId={openThread}
        onClose={() => setOpenThread(null)}
      />
    )
  }

  const total = rows.length
  const pageRows = table.getRowModel().rows
  const first = total === 0 ? 0 : pagination.pageIndex * pagination.pageSize + 1
  const last = Math.min(total, (pagination.pageIndex + 1) * pagination.pageSize)
  const colCount = table.getVisibleLeafColumns().length

  return (
    // Fits the tab: the heading and pager stay put and only the table's rows
    // scroll when they do not fit.
    <div className='flex min-h-0 flex-1 flex-col gap-3'>
      <div className='flex shrink-0 flex-wrap items-end justify-between gap-3'>
        <div>
          <h2 className='type-title-section text-foreground'>Conversations</h2>
          <p className='mt-0.5 type-caption text-muted-foreground tabular-nums'>
            {sessionsQuery.isLoading
              ? 'Loading'
              : `${total} conversation${total === 1 ? '' : 's'} from ${people.size} ${
                  people.size === 1 ? 'person' : 'people'
                } · newest first`}
          </p>
        </div>
        <div className='relative w-64'>
          <Search
            aria-hidden='true'
            className='pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground'
          />
          <Input
            value={search}
            onChange={(e) => {
              setSearch(e.target.value)
              setPagination((prev) => ({ ...prev, pageIndex: 0 }))
            }}
            placeholder='Search by input, user, or id'
            className='ps-8'
            aria-label='Search conversations'
          />
        </div>
      </div>
      <div className='flex shrink-0 items-center justify-end gap-2'>
        <span className='type-caption text-muted-foreground'>Group by</span>
        <SegmentedFilter
          label='Group conversations by'
          value={groupBy}
          onChange={(value) => {
            setGroupBy(value)
            setPagination((prev) => ({ ...prev, pageIndex: 0 }))
          }}
          items={[
            { value: 'none', label: 'None' },
            { value: 'person', label: 'Person' },
          ]}
        />
      </div>

      {sessionsQuery.isLoading ? (
        <Skeleton className='h-64 w-full' />
      ) : sessionsQuery.isError ? (
        <div
          role='alert'
          className='flex items-start gap-2 rounded-lg bg-status-danger-bg px-3 py-2.5'
        >
          <CircleX aria-hidden='true' className='mt-px size-4 shrink-0 text-status-danger' />
          <div className='flex flex-1 flex-col gap-2'>
            <p className='type-body text-ink-secondary'>
              Could not load conversations. Retry, or check the backend is running.
            </p>
            <div>
              <Button variant='outline' size='sm' onClick={() => void sessionsQuery.refetch()}>
                Retry
              </Button>
            </div>
          </div>
        </div>
      ) : total === 0 ? (
        <div className='rounded-xl border border-border px-4 py-8 text-center type-body text-muted-foreground'>
          {search
            ? 'No conversation matches that search.'
            : 'No conversations yet. Chat with this agent in LakeStudio.'}
        </div>
      ) : (
        <>
          <div className='flex min-h-0 shrink flex-col overflow-hidden rounded-xl border border-border [&_[data-slot=table-container]]:min-h-0 [&_[data-slot=table-container]]:flex-1'>
            <Table>
              <TableHeader>
                {table.getHeaderGroups().map((headerGroup) => (
                  <TableRow key={headerGroup.id}>
                    {headerGroup.headers.map((header) => (
                      <TableHead
                        key={header.id}
                        colSpan={header.colSpan}
                        className={cn(
                          'sticky top-0 z-10 bg-surface',
                          header.column.columnDef.meta?.className
                        )}
                      >
                        {header.isPlaceholder
                          ? null
                          : flexRender(
                              header.column.columnDef.header,
                              header.getContext()
                            )}
                      </TableHead>
                    ))}
                  </TableRow>
                ))}
              </TableHeader>
              <TableBody>
                {pageRows.map((row, index) => {
                  const person = row.original.user_name
                  const startsGroup =
                    groupBy === 'person' &&
                    (index === 0 || pageRows[index - 1].original.user_name !== person)
                  const group = people.get(person)
                  return (
                    <Fragment key={row.id}>
                      {startsGroup ? (
                        <TableRow className='bg-subtle hover:bg-subtle'>
                          <TableCell colSpan={colCount}>
                            <div className='flex items-center gap-2'>
                              <Initials name={person} />
                              <span className='type-body-medium text-foreground'>{person}</span>
                              <span className='type-caption text-muted-foreground tabular-nums'>
                                {group?.count ?? 0} conversation{group?.count === 1 ? '' : 's'}
                                {group && group.tokens > 0
                                  ? ` · ${group.tokens.toLocaleString()} tokens`
                                  : ''}
                              </span>
                            </div>
                          </TableCell>
                        </TableRow>
                      ) : null}
                      <TableRow
                        className='cursor-pointer'
                        onClick={() => setOpenThread(row.original.thread_id)}
                      >
                        {row.getVisibleCells().map((cell) => (
                          <TableCell
                            key={cell.id}
                            className={cn(
                              groupBy === 'person' && cell.column.id === 'input' && 'ps-7',
                              cell.column.columnDef.meta?.className
                            )}
                          >
                            {flexRender(cell.column.columnDef.cell, cell.getContext())}
                          </TableCell>
                        ))}
                      </TableRow>
                    </Fragment>
                  )
                })}
              </TableBody>
            </Table>
            <TablePager
              summary={`${first}–${last} of ${total} conversation${total === 1 ? '' : 's'}`}
              pageIndex={pagination.pageIndex}
              pageCount={table.getPageCount()}
              pageSize={pagination.pageSize}
              onPageSize={(size) => table.setPageSize(size)}
              onPrevious={() => table.previousPage()}
              onNext={() => table.nextPage()}
            />
          </div>
          <p className='shrink-0 type-caption text-muted-foreground'>
            Open a conversation to see each step the agent took: planning, the context it
            loaded, tool calls and the model&apos;s output.
          </p>
        </>
      )}
    </div>
  )
}
