import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronLeft, ChevronRight, Search } from 'lucide-react'
import { api } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import { Button } from '@/components/ui/button'
import {
  Table as DataTable,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { formatRelativeTime } from '@/features/dashboard/home-data'
import { compactCount, formatBytes, formatModel, getNodeIcon, getNodeTypeLabel } from './helpers'
import { ObjectBody, ObjectHeader, type Fact } from './object-header'
import type { DatabaseObjectsResponse, DatabaseUsageResponse, ExplorerNode } from './types'

const PAGE_SIZE = 50

type Column = { key: string; label: string; align?: 'right'; mono?: boolean }
type Row = { id: string; name: string; type: ExplorerNode['type']; cells: Record<string, React.ReactNode> }

function PolicyBadge({ label }: { label: string }) {
  const mask = label === 'Masked'
  return (
    <span
      className={cn(
        'inline-flex h-5 items-center gap-1 rounded-full px-2 type-caption',
        mask ? 'bg-status-warning-bg text-status-warning' : 'bg-status-info-bg text-status-info',
      )}
    >
      <span aria-hidden='true' className={cn('size-1.5 rounded-full', mask ? 'bg-status-warning' : 'bg-status-info')} />
      {label}
    </span>
  )
}

/**
 * Frames 04r, 07, 04o and 04q: a group page lists its objects as a table.
 * Tables in Nova's catalog add usage over 30 days from the audit log the
 * caller may read, owners from the catalog and the rules that apply to them.
 */
export function GroupTable({
  node,
  dbCache,
  onOpenNode,
}: {
  node: ExplorerNode
  dbCache?: Map<string, DatabaseObjectsResponse>
  onOpenNode?: (id: string, expand: string[]) => void
}) {
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const epoch = useAuthStore((state) => state.securityEpoch)
  const catalog = node.catalog ?? 'default_catalog'
  const database = node.database ?? ''
  const kind = node.kind ?? node.type
  const nativeTables = kind === 'table' && catalog === 'default_catalog' && Boolean(database)
  const objects = dbCache?.get(`${catalog}/${database}`)
  const usage = useQuery<DatabaseUsageResponse>({
    queryKey: ['explorer', 'database-usage', epoch, database],
    queryFn: () => api.get<DatabaseUsageResponse>(`/explorer/databases/${encodeURIComponent(database)}/usage?days=30`),
    enabled: nativeTables,
    staleTime: 60_000,
    retry: false,
  })

  const children = useMemo(() => (node.children ?? []).filter((child) => !child.id.endsWith('-empty')), [node.children])
  const { columns, rows } = useMemo(() => {
    if (nativeTables) {
      const byName = new Map((usage.data?.tables ?? []).map((row) => [row.name, row]))
      const summaries = new Map((objects?.tables ?? []).map((table) => [table.name, table]))
      const columns: Column[] = [
        { key: 'model', label: 'Model' },
        { key: 'rows', label: 'Rows', align: 'right' },
        { key: 'size', label: 'Size', align: 'right' },
        { key: 'queries', label: 'Queries', align: 'right' },
        { key: 'readers', label: 'Readers', align: 'right' },
        { key: 'write', label: 'Last write' },
        { key: 'owner', label: 'Owner' },
        { key: 'policy', label: 'Policy' },
      ]
      const rows: Row[] = children.map((child) => {
        const table = summaries.get(child.label)
        const used = byName.get(child.label)
        return {
          id: child.id,
          name: child.label,
          type: child.type,
          cells: {
            model: table?.table_model ? formatModel(table.table_model) : '—',
            rows: table?.row_count != null ? compactCount(table.row_count) : '—',
            size: table?.data_size ? formatBytes(table.data_size) : '—',
            queries: used ? used.queries.toLocaleString() : usage.isLoading ? '…' : '—',
            readers: used ? used.readers.toLocaleString() : usage.isLoading ? '…' : '—',
            write: table?.update_time ? formatRelativeTime(table.update_time) : 'Never',
            owner: used?.owner ?? '—',
            policy: used?.policies.length ? (
              <span className='flex flex-wrap gap-1'>
                {used.policies.map((label) => (
                  <PolicyBadge key={label} label={label} />
                ))}
              </span>
            ) : (
              '—'
            ),
          },
        }
      })
      return { columns, rows }
    }
    const labels = [...new Set(children.flatMap((child) => child.metadata.map((item) => item.label)))].slice(0, 5)
    const columns: Column[] = labels.map((label) => ({ key: label, label, mono: /signature|args|expr/i.test(label) }))
    const rows: Row[] = children.map((child) => ({
      id: child.id,
      name: child.label,
      type: child.type,
      cells: Object.fromEntries(child.metadata.map((item) => [item.label, item.value])),
    }))
    return { columns, rows }
  }, [children, nativeTables, objects?.tables, usage.data?.tables, usage.isLoading])

  const needle = search.trim().toLowerCase()
  const filtered = rows.filter((row) => !needle || row.name.toLowerCase().includes(needle))
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const current = Math.min(page, pages - 1)
  const shown = filtered.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE)
  const Icon = getNodeIcon(kind)
  const noun = getNodeTypeLabel(kind).toLowerCase()

  const facts: Fact[] = [{ icon: Icon, label: `${children.length} ${noun}${children.length === 1 ? '' : 's'}` }]
  if (nativeTables && objects?.tables.length) {
    const totalRows = objects.tables.reduce((sum, table) => sum + (table.row_count ?? 0), 0)
    const totalSize = objects.tables.reduce((sum, table) => sum + (table.data_size ?? 0), 0)
    facts.push({ label: `${compactCount(totalRows)} rows` })
    if (totalSize) facts.push({ label: formatBytes(totalSize) })
  }

  return (
    <div className='flex flex-col'>
      <ObjectHeader node={node} icon={Icon} parents={node.path.slice(0, -1)} name={node.label} facts={facts} />
      <ObjectBody>
        <div className='flex flex-wrap items-center gap-2'>
          <div className='relative w-full sm:w-[240px]'>
            <Search
              aria-hidden='true'
              className='pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground'
            />
            <input
              type='search'
              aria-label={`Search ${noun}s`}
              placeholder={`Search ${noun}s`}
              value={search}
              onChange={(event) => {
                setSearch(event.target.value)
                setPage(0)
              }}
              className='h-7 w-full rounded-md border border-border bg-surface ps-8 pe-2 type-body text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring'
            />
          </div>
          {nativeTables ? (
            <span className='ms-auto type-caption text-muted-foreground'>
              {usage.data?.scope === 'own' ? 'Your own queries over the last 30 days' : 'Usage over the last 30 days'}
            </span>
          ) : null}
        </div>
        <div className='overflow-hidden rounded-xl border border-border bg-surface'>
          <DataTable>
            <TableHeader>
              <TableRow className='hover:bg-transparent'>
                <TableHead>Name</TableHead>
                {columns.map((column) => (
                  <TableHead key={column.key} className={column.align === 'right' ? 'text-right' : undefined}>
                    {column.label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.length === 0 ? (
                <TableRow className='hover:bg-transparent'>
                  <TableCell colSpan={columns.length + 1} className='h-[34px] text-muted-foreground'>
                    {needle ? 'Nothing matches your search.' : `No ${noun}s you can see.`}
                  </TableCell>
                </TableRow>
              ) : (
                shown.map((row) => {
                  const RowIcon = getNodeIcon(row.type)
                  return (
                    <TableRow
                      key={row.id}
                      tabIndex={0}
                      className='cursor-pointer focus-visible:bg-subtle focus-visible:outline-none'
                      onClick={() => onOpenNode?.(row.id, [node.id])}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') onOpenNode?.(row.id, [node.id])
                      }}
                    >
                      <TableCell className='h-[34px]'>
                        <span className='flex min-w-0 items-center gap-2'>
                          <RowIcon aria-hidden='true' className='size-3.5 shrink-0 text-muted-foreground' />
                          <span className='truncate type-body-medium'>{row.name}</span>
                        </span>
                      </TableCell>
                      {columns.map((column) => (
                        <TableCell
                          key={column.key}
                          className={cn(
                            'max-w-[240px] truncate',
                            column.align === 'right' && 'text-right tabular-nums',
                            column.mono && 'type-mono',
                          )}
                        >
                          {row.cells[column.key] ?? '—'}
                        </TableCell>
                      ))}
                    </TableRow>
                  )
                })
              )}
            </TableBody>
          </DataTable>
          {filtered.length > 0 ? (
            <div className='flex items-center gap-2 border-t border-divider px-3 py-2'>
              <span className='me-auto type-caption text-muted-foreground'>
                Showing {current * PAGE_SIZE + 1}–{current * PAGE_SIZE + shown.length} of {filtered.length}
              </span>
              <Button
                variant='outline'
                size='icon-sm'
                aria-label='Previous page'
                disabled={current === 0}
                onClick={() => setPage(current - 1)}
              >
                <ChevronLeft />
              </Button>
              <Button
                variant='outline'
                size='icon-sm'
                aria-label='Next page'
                disabled={current >= pages - 1}
                onClick={() => setPage(current + 1)}
              >
                <ChevronRight />
              </Button>
            </div>
          ) : null}
        </div>
      </ObjectBody>
    </div>
  )
}
