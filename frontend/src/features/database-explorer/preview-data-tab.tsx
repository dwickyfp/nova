import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { AlertCircle, FileCode, RefreshCw, Table2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { api } from '@/lib/api-client'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadingLines } from '@/components/ui/loading-overlay'
import type { QueryResponse } from '@/features/workspaces/types'
import { formatElapsed, PREVIEW_LIMIT, previewRequest } from './preview-request'

export function PreviewDataTab({
  catalog = 'default_catalog',
  database,
  table,
  onOpenInEditor,
}: {
  catalog?: string
  database: string
  table: string
  /** Opens the preview statement in a SQL editor. */
  onOpenInEditor?: (sql: string) => void
}) {
  const [refetchKey, setRefetchKey] = useState(0)

  const previewQuery = useQuery<QueryResponse[]>({
    queryKey: ['explorer-table-preview', catalog, database, table, refetchKey],
    queryFn: () =>
      api.post<QueryResponse[]>('/query/execute', previewRequest(catalog, database, table)),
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

  const rows = useMemo(() => result?.rows ?? [], [result])
  // A column whose every value is a number is right-aligned.
  const numeric = useMemo(
    () =>
      (result?.columns ?? []).map((_, index) =>
        rows.length > 0 &&
        rows.every((row) => {
          const cell = row[index]
          return cell === null || cell === undefined || typeof cell === 'number' || (typeof cell === 'string' && /^-?\d+(\.\d+)?$/.test(cell))
        }),
      ),
    [result, rows],
  )

  if (previewQuery.isLoading) {
    return <LoadingLines rows={6} />
  }

  if (errorMessage) {
    return (
      <EmptyState
        variant='error'
        icon={AlertCircle}
        title='Could not load preview data'
        description={errorMessage}
        action={
          <Button
            variant='outline'
            size='sm'
            onClick={() => setRefetchKey((key) => key + 1)}
          >
            Retry
          </Button>
        }
      />
    )
  }

  if (!result || rows.length === 0) {
    return (
      <EmptyState
        icon={Table2}
        title='No rows to preview'
        description={`The table returned 0 rows in the first ${PREVIEW_LIMIT}.`}
      />
    )
  }

  return (
    <div className='flex flex-col gap-3'>
      <div className='flex min-h-[26px] flex-wrap items-center gap-2 type-caption text-muted-foreground'>
        <span className='me-auto'>
          Previewing the first {rows.length} of up to {PREVIEW_LIMIT} rows
          {result.elapsed_ms ? ` · ${formatElapsed(result.elapsed_ms)}` : ''}
        </span>
        {onOpenInEditor ? (
          <Button variant='outline' size='sm' onClick={() => onOpenInEditor(`${previewRequest(catalog, database, table).sql};`)}>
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
      </div>

      <div className='overflow-x-auto rounded-xl border border-border'>
        <table className='w-full'>
          <thead className='bg-subtle'>
            <tr className='border-b border-border text-left type-caption text-muted-foreground'>
              <th className='h-[30px] w-10 px-2.5 text-right'>
                <span className='sr-only'>Row</span>
              </th>
              {result.columns.map((column, index) => (
                <th
                  key={`${column}-${index}`}
                  className={cn('h-[30px] border-s border-divider px-2.5 whitespace-nowrap', numeric[index] && 'text-right')}
                >
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rowIndex) => (
              <tr
                key={rowIndex}
                className='border-b border-divider transition-colors last:border-0 hover:bg-subtle'
              >
                <td className='h-7 w-10 px-2.5 text-right type-caption text-muted-foreground tabular-nums'>
                  {rowIndex + 1}
                </td>
                {row.map((cell, cellIndex) => (
                  <td
                    key={cellIndex}
                    className={cn(
                      'h-7 border-s border-divider px-2.5 type-body whitespace-nowrap text-foreground tabular-nums',
                      numeric[cellIndex] && 'text-right',
                    )}
                  >
                    {cell === null || cell === undefined ? (
                      <span className='text-muted-foreground'>NULL</span>
                    ) : (
                      String(cell)
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
