import { useQuery } from '@tanstack/react-query'
import { History } from 'lucide-react'
import { api } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { EmptyState } from '@/components/ui/empty-state'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { compactCount } from './helpers'
import { ObjectBody } from './object-header'
import type { TableHistoryResponse, TableSnapshot } from './types'

const DAY_MS = 86_400_000
/** The Rows figure compares the current total with the one 30 days ago. */
export const GROWTH_DAYS = 30

export function useTableHistory(catalog: string, database: string, table: string, enabled = true) {
  const epoch = useAuthStore((state) => state.securityEpoch)
  return useQuery<TableHistoryResponse>({
    queryKey: ['explorer', 'table-history', epoch, catalog, database, table],
    queryFn: () =>
      api.get<TableHistoryResponse>(
        `/explorer/databases/${encodeURIComponent(database)}/tables/${encodeURIComponent(table)}/history?catalog=${encodeURIComponent(catalog)}`,
      ),
    enabled,
    staleTime: 60_000,
    retry: false,
  })
}

/**
 * Rows growth over the last 30 days, from the table's snapshot history: the
 * newest snapshot's total against the newest one taken at or before 30 days
 * ago. Null when the table has no history that old or either total is missing.
 */
export function rowsGrowth(snapshots: readonly TableSnapshot[], now: Date): number | null {
  const ordered = [...snapshots].sort((a, b) => b.committed_at.localeCompare(a.committed_at))
  const latest = ordered[0]?.total_records
  const cutoff = now.getTime() - GROWTH_DAYS * DAY_MS
  const before = ordered.find((item) => new Date(item.committed_at).getTime() <= cutoff)?.total_records
  if (latest == null || before == null || before === 0) return null
  return ((latest - before) / before) * 100
}

/** "+2.1%", one decimal; null growth has no label. */
export function growthLabel(growth: number | null): string | undefined {
  if (growth === null || !Number.isFinite(growth)) return undefined
  const rounded = Math.round(growth * 10) / 10
  if (rounded === 0) return '0%'
  return `${rounded > 0 ? '+' : '−'}${Math.abs(rounded).toFixed(1)}%`
}

const OPERATIONS: Record<string, string> = {
  append: 'Append',
  overwrite: 'Overwrite',
  replace: 'Replace',
  delete: 'Delete',
}

function when(value: string): string {
  return new Date(value).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
}

const count = (value: number | null) => (value == null ? '—' : value.toLocaleString('en-US'))

/** The Load history tab: every write the table keeps in its snapshot history. */
export function LoadHistoryTab({ catalog, database, table }: { catalog: string; database: string; table: string }) {
  const history = useTableHistory(catalog, database, table)

  if (history.isLoading) {
    return (
      <ObjectBody tab>
        <p className='type-caption text-muted-foreground'>Loading load history…</p>
      </ObjectBody>
    )
  }
  if (history.isError) {
    return (
      <ObjectBody tab>
        <EmptyState icon={History} variant='error' title='Load history could not be read' description='Try again in a moment.' />
      </ObjectBody>
    )
  }
  if (!history.data?.available || history.data.snapshots.length === 0) {
    return (
      <ObjectBody tab>
        <EmptyState
          icon={History}
          title='No load history'
          description='Load history is kept for Iceberg tables. This table does not record its writes as snapshots.'
        />
      </ObjectBody>
    )
  }

  return (
    <ObjectBody tab>
      <div className='flex min-h-[22px] items-center gap-2'>
        <h2 className='type-title-section text-foreground'>Load history</h2>
        <span className='type-caption text-muted-foreground'>{`${history.data.snapshots.length} writes, newest first`}</span>
      </div>
      <div className='overflow-x-auto rounded-xl border border-border bg-surface'>
        <Table aria-label='Load history'>
          <TableHeader>
            <TableRow>
              <TableHead>Written</TableHead>
              <TableHead>Operation</TableHead>
              <TableHead className='text-right'>Rows added</TableHead>
              <TableHead className='text-right'>Rows removed</TableHead>
              <TableHead className='text-right'>Total rows</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {history.data.snapshots.map((snapshot) => (
              <TableRow key={`${snapshot.committed_at}:${snapshot.operation}`}>
                <TableCell className='whitespace-nowrap'>{when(snapshot.committed_at)}</TableCell>
                <TableCell>{OPERATIONS[snapshot.operation ?? ''] ?? snapshot.operation ?? '—'}</TableCell>
                <TableCell className='text-right tabular-nums'>{count(snapshot.added_records)}</TableCell>
                <TableCell className='text-right tabular-nums'>{count(snapshot.deleted_records)}</TableCell>
                <TableCell className='text-right tabular-nums' title={count(snapshot.total_records)}>
                  {snapshot.total_records == null ? '—' : compactCount(snapshot.total_records, true)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </ObjectBody>
  )
}
