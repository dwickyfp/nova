import { Copy, RotateCcw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { formatHistoryTime } from './result-format'
import type { HistoryItem } from './types'

function statusOf(item: HistoryItem) {
  if (item.status === 'SUCCESS') return { label: 'Succeeded', dot: 'bg-status-success' }
  if (item.status === 'CONFIRMATION_REQUIRED')
    return { label: 'Asked for confirmation and did not run', dot: 'bg-status-neutral' }
  return { label: item.error_message ? `Failed: ${item.error_message}` : 'Failed', dot: 'bg-status-danger' }
}

/**
 * Query history (RULES 10): a status dot, when, how long, the query in Mono
 * and the query ID, in 28 px rows. Selecting a row loads its SQL; copy and
 * run again sit at the row's end on hover or focus.
 */
export function QueryHistory({
  items,
  loading,
  onLoadSql,
  onReRun,
  fileName,
}: {
  items: HistoryItem[]
  loading: boolean
  onLoadSql: (sql: string) => void
  onReRun: (sql: string) => void
  /** With two editor groups (02s) each row names the file it ran from. */
  fileName?: (fileId: string | null) => string | null
}) {
  if (loading) {
    return (
      <div className='flex h-7 items-center px-3 type-caption text-muted-foreground'>
        Loading history
      </div>
    )
  }

  if (!items.length) {
    return (
      <div className='flex h-7 items-center px-3 type-caption text-muted-foreground'>
        No queries run yet
      </div>
    )
  }

  const now = new Date()
  return (
    <ul className='flex flex-col'>
      {items.map((item) => {
        const status = statusOf(item)
        return (
          <li
            key={item.query_id}
            className='group relative flex h-7 items-center gap-3 border-b border-divider px-3 hover:bg-subtle'
          >
            <span
              role='img'
              aria-label={status.label}
              title={status.label}
              className={cn('size-1.5 shrink-0 rounded-full', status.dot)}
            />
            <span className='w-16 shrink-0 truncate type-caption text-muted-foreground'>
              {formatHistoryTime(item.event_time, now)}
            </span>
            <span className='w-12 shrink-0 text-right type-caption text-ink-secondary tabular-nums'>
              {item.duration_ms != null ? `${item.duration_ms} ms` : ''}
            </span>
            {fileName ? (
              <span className='w-[130px] shrink-0 truncate type-caption text-ink-secondary'>
                {fileName(item.file_id) ?? ''}
              </span>
            ) : null}
            <button
              type='button'
              className='min-w-0 flex-1 truncate text-left type-mono text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring'
              onClick={() => onLoadSql(item.sql_text)}
              title={`Open in the editor: ${item.sql_text}`}
            >
              {item.sql_text}
            </button>
            <span className='shrink-0 type-mono text-muted-foreground group-focus-within:invisible group-hover:invisible'>
              {item.query_id.slice(0, 13)}
            </span>
            <span className='absolute right-2 hidden items-center gap-0.5 group-focus-within:flex group-hover:flex'>
              <Button
                type='button'
                size='icon-sm'
                variant='ghost'
                title='Copy SQL'
                aria-label='Copy SQL'
                onClick={() => navigator.clipboard.writeText(item.sql_text)}
              >
                <Copy />
              </Button>
              <Button
                type='button'
                size='icon-sm'
                variant='ghost'
                title='Run again'
                aria-label='Re-run query'
                onClick={() => onReRun(item.sql_text)}
              >
                <RotateCcw />
              </Button>
            </span>
          </li>
        )
      })}
    </ul>
  )
}
