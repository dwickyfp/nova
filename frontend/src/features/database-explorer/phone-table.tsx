import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  ChevronsRight,
  Hash,
  Sparkles,
  Terminal,
  TriangleAlert,
  Type,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { api } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { StatusBadge } from '@/components/ui/status-badge'
import { phoneTapIconClass } from '@/components/layout/phone-header'
import { useAssistant } from '@/features/assistant/assistant-provider'
import { formatRelativeTime } from '@/features/dashboard/home-data'
import type { QueryResponse } from '@/features/workspaces/types'
import { compactCount, formatBytes, stripBackticks } from './helpers'
import { previewRequest } from './preview-request'
import { SqlCodeBlock } from './sql-code-block'
import { AccessTab, InsightsTab, LineageTab, useSecurable, useTableAccess } from './table-insights'
import type { TableTab } from './table-detail'
import type { ColumnInfo, TableDetailResponse } from './types'

/** P4: the preview reads 20 rows. */
const PHONE_PREVIEW_ROWS = 20

const typeOf = (column: ColumnInfo) => (column.column_type || column.data_type).toUpperCase()

function columnIcon(column: ColumnInfo) {
  const t = typeOf(column)
  if (/^(TINYINT|SMALLINT|INT|INTEGER|BIGINT|LARGEINT|FLOAT|DOUBLE|DECIMAL|NUMERIC|REAL)/.test(t)) return Hash
  if (/^(DATE|DATETIME|TIMESTAMP)/.test(t)) return Calendar
  return Type
}

/** A measure (decimal or float) is right-aligned in the preview; ids and codes are not. */
const isMeasure = (type: string | undefined) => /^(DECIMAL|NUMERIC|FLOAT|DOUBLE|REAL)/i.test(type ?? '')

/** The column's key role as P3 writes it after the type: key, partition. */
function keyNote(column: ColumnInfo, partitionKey: string | null): string | null {
  if (column.column_key === 'PRI' || column.column_key === 'DUP' || column.column_key === 'AGG' || column.column_key === 'UNI') return 'key'
  if (partitionKey && stripBackticks(partitionKey).split(/[\s,()'`]+/).includes(column.name)) return 'partition'
  return null
}

/** Masks and row filters that apply to the active role. */
function useRolePolicies(database: string, table: string, governed: boolean) {
  const role = useAuthStore((state) => state.auth.user?.activeRole ?? null)
  const access = useTableAccess(database, table, governed)
  const rules = (access.data?.rules ?? []).filter((rule) => !role || rule.roles.length === 0 || rule.roles.includes(role))
  const masked = rules.filter((rule) => rule.kind === 'mask').flatMap((rule) => rule.target.split(/[\s,]+/).filter(Boolean))
  return { role, masked, filtered: rules.some((rule) => rule.kind === 'row_filter') }
}

/** mob_space `pill`: 24 high, padding 0 8, radius 6, muted fill, 12/16 secondary. */
function Pill({ children }: { children: React.ReactNode }) {
  return <span className='inline-flex h-6 items-center rounded-md bg-muted px-2 text-[12px] leading-4 text-ink-secondary tabular-nums'>{children}</span>
}

/** mkit `tapBtn`: 44 high, padding 0 16, radius 10, gap 8, an 18 px icon and 14/20 Medium. */
const tapButton =
  'flex h-11 min-w-0 flex-1 items-center justify-center gap-2 rounded-[10px] px-4 text-[14px] leading-5 font-medium focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:outline-none [&>svg]:size-[18px] [&>svg]:shrink-0'

type PhoneTab = Exclude<TableTab, 'history' | 'details'>

/**
 * P3 and P4: a table pushed as its own page on Compact. Facts as pills, Query
 * and Ask Astro as 44 px buttons, then the tabs in a contained scroller.
 */
export function PhoneTablePage({
  catalog,
  detail,
  isSourceRelation,
  qualified,
  tab: requested,
  onTabChange,
  onQuery,
}: {
  catalog: string
  detail: TableDetailResponse
  isSourceRelation: boolean
  qualified: string
  tab: TableTab
  onTabChange: (tab: TableTab) => void
  onQuery: (sql: string) => void
}) {
  const { askAstro } = useAssistant()
  const ddl = detail.properties.create_ddl
  const tabs: Array<[PhoneTab, string, number?]> = [
    ...(isSourceRelation ? [] : [['insights', 'Insights'] as [PhoneTab, string]]),
    ['columns', 'Columns', detail.columns.length],
    ['preview', 'Data preview'],
    ['lineage', 'Lineage'],
    ...(isSourceRelation ? [] : [['access', 'Access'] as [PhoneTab, string]]),
    ...(ddl ? [['ddl', 'DDL'] as [PhoneTab, string]] : []),
  ]
  const tab: PhoneTab = tabs.some(([value]) => value === requested) ? (requested as PhoneTab) : tabs[0][0]
  const facts = [
    isSourceRelation ? detail.kind || 'Table' : 'Table',
    ...(detail.row_count != null ? [`${compactCount(detail.row_count, true)} rows`] : []),
    ...(!isSourceRelation && detail.data_size ? [formatBytes(detail.data_size)] : []),
    `${detail.columns.length} columns`,
    ...(detail.update_time ? [`Updated ${formatRelativeTime(detail.update_time)}`] : []),
  ]

  return (
    <div className='flex flex-col gap-3 px-4 pt-3 pb-4'>
      <div className='flex flex-wrap gap-x-1.5 gap-y-2.5'>
        {facts.map((fact) => (
          <Pill key={fact}>{fact}</Pill>
        ))}
      </div>
      <div className='flex gap-2'>
        <button type='button' className={cn(tapButton, 'bg-primary text-primary-foreground hover:bg-primary/90')} onClick={() => onQuery(`SELECT *\nFROM ${qualified}\nLIMIT 100;`)}>
          <Terminal aria-hidden='true' />
          Query
        </button>
        <button
          type='button'
          className={cn(tapButton, 'border border-input bg-surface text-foreground hover:bg-subtle')}
          onClick={() => void askAstro(`Explain what ${qualified} holds and how to query it.`)}
        >
          <Sparkles aria-hidden='true' />
          Ask Astro
        </button>
      </div>
      {/* mob_space `scrollTabs`: 44 high under a subtle hairline; the cut-off
          last tab shows there is more. */}
      <div role='tablist' aria-label='Table views' className='no-scrollbar flex h-11 shrink-0 overflow-x-auto shadow-[inset_0_-1px_0_var(--border-subtle)]'>
        {tabs.map(([value, label, count]) => {
          const on = value === tab
          return (
            <button
              key={value}
              type='button'
              role='tab'
              aria-selected={on}
              onClick={() => onTabChange(value)}
              className={cn(
                'flex h-11 shrink-0 items-center gap-1.5 border-b-2 px-3 text-[14px] leading-5 whitespace-nowrap focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset',
                on ? 'border-lake font-medium text-foreground' : 'border-transparent text-ink-secondary',
              )}
            >
              {label}
              {count !== undefined ? <span className='text-[12px] leading-4 font-normal text-muted-foreground tabular-nums'>{count}</span> : null}
            </button>
          )
        })}
      </div>
      <div role='tabpanel' aria-label={tabs.find(([value]) => value === tab)?.[1]}>
        {tab === 'columns' ? (
          <PhoneColumns catalog={catalog} detail={detail} governed={!isSourceRelation} />
        ) : tab === 'preview' ? (
          <PhonePreview catalog={catalog} detail={detail} governed={!isSourceRelation} />
        ) : (
          <div className='-mx-4'>
            {tab === 'insights' ? (
              <InsightsTab catalog={catalog} detail={detail} onTab={(next) => onTabChange(next)} />
            ) : tab === 'lineage' ? (
              <LineageTab catalog={catalog} detail={detail} />
            ) : tab === 'access' ? (
              <AccessTab detail={detail} />
            ) : ddl ? (
              <div className='px-4'>
                <SqlCodeBlock source={ddl} label='Table DDL' />
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  )
}

/** P3: one 52 px row per column; a type icon, the mono name, type and notes, and a Key or Masked badge. */
function PhoneColumns({ catalog, detail, governed }: { catalog: string; detail: TableDetailResponse; governed: boolean }) {
  const { masked } = useRolePolicies(detail.database, detail.name, governed)
  const securable = useSecurable(catalog, detail.database, detail.name)
  const classifications = useMemo(() => {
    const map = new Map<string, string>()
    for (const column of securable.data?.columns ?? []) {
      const tag = column.tags[0]?.key
      if (column.column_name && tag) map.set(column.column_name, tag)
    }
    return map
  }, [securable.data])
  return (
    <ul aria-label='Columns' className='flex flex-col'>
      {detail.columns.map((column) => {
        const Icon = columnIcon(column)
        const key = keyNote(column, detail.properties.partition_key)
        const note = [typeOf(column), key, classifications.get(column.name)].filter(Boolean).join(' · ')
        const isMasked = masked.includes(column.name)
        return (
          <li key={column.name} className='flex h-[52px] items-center gap-3 border-b border-divider px-1 last:border-b-0'>
            <Icon aria-hidden='true' className='size-5 shrink-0 text-muted-foreground' />
            <span className='flex min-w-0 flex-1 flex-col gap-px'>
              <span className='truncate font-mono text-[12px] leading-[18px] text-foreground'>{column.name}</span>
              <span className='truncate text-[12px] leading-4 text-muted-foreground'>{note}</span>
            </span>
            {isMasked ? (
              <StatusBadge tone='warning'>Masked</StatusBadge>
            ) : key === 'key' ? (
              <StatusBadge tone='neutral'>Key</StatusBadge>
            ) : null}
          </li>
        )
      })}
    </ul>
  )
}

/** Columns cut off at the right edge of the contained scroller. */
function useHiddenColumns(scroller: React.RefObject<HTMLDivElement | null>, deps: unknown[]) {
  const [hidden, setHidden] = useState(0)
  const [ratio, setRatio] = useState(0)
  useLayoutEffect(() => {
    const element = scroller.current
    if (!element) return
    const measure = () => {
      const right = element.getBoundingClientRect().right
      const heads = element.querySelectorAll('thead th')
      let count = 0
      heads.forEach((head) => {
        if (head.getBoundingClientRect().right > right + 0.5) count += 1
      })
      setHidden(count)
      const max = element.scrollWidth - element.clientWidth
      setRatio(max > 0 ? element.scrollLeft / max : 0)
    }
    measure()
    element.addEventListener('scroll', measure, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(element)
    return () => {
      element.removeEventListener('scroll', measure)
      observer?.disconnect()
    }
  }, deps)
  return { hidden, ratio }
}

/**
 * P4: the first 20 rows as the active role sees them. Table shows a contained
 * scroller with a pinned first column and a swipe hint; Cards shows one row at
 * a time. A callout names the masks and row filters that apply.
 */
function PhonePreview({ catalog, detail, governed }: { catalog: string; detail: TableDetailResponse; governed: boolean }) {
  const [mode, setMode] = useState<'table' | 'cards'>('table')
  const [card, setCard] = useState(0)
  const { role, masked, filtered } = useRolePolicies(detail.database, detail.name, governed)
  const request = previewRequest(catalog, detail.database, detail.name, { limit: PHONE_PREVIEW_ROWS })
  const preview = useQuery<QueryResponse[]>({
    queryKey: ['explorer-table-preview', catalog, detail.database, detail.name, request.sql, 'phone'],
    queryFn: () => api.post<QueryResponse[]>('/query/execute', request),
  })
  const result = preview.data?.[0] ?? null
  const error = preview.error ? preview.error.message : result && !result.success ? result.error || 'The engine rejected the preview query.' : null
  const columns = (result?.columns ?? []).map((name) => name.toLowerCase())
  const rows = result?.rows ?? []
  const types = (result?.columns ?? []).map((name, index) => result?.column_types?.[index] || detail.columns.find((column) => column.name.toLowerCase() === name.toLowerCase())?.data_type)
  const scroller = useRef<HTMLDivElement>(null)
  const { hidden, ratio } = useHiddenColumns(scroller, [mode, rows.length, columns.length])
  const [firstWidth, setFirstWidth] = useState(92)
  useEffect(() => {
    const head = scroller.current?.querySelector('thead th')
    if (head) setFirstWidth(head.getBoundingClientRect().width)
  }, [mode, rows.length, columns.length])

  const shaping = [
    masked.length ? `${masked.join(', ')} ${masked.length === 1 ? 'is' : 'are'} masked for ${role ?? 'your role'}.` : null,
    filtered ? `A row filter limits the rows ${role ?? 'your role'} sees.` : null,
  ].filter(Boolean)

  return (
    <div className='flex flex-col gap-3'>
      <div className='flex items-center gap-2'>
        <span className='min-w-0 flex-1 truncate text-[12px] leading-4 text-muted-foreground tabular-nums'>
          {result
            ? detail.row_count != null
              ? `${rows.length} of ${compactCount(detail.row_count, true)} rows`
              : `${rows.length} rows`
            : preview.isLoading
              ? 'Loading rows…'
              : ''}
        </span>
        <div role='radiogroup' aria-label='Show rows as' className='flex h-11 w-[150px] shrink-0 gap-0.5 rounded-[10px] bg-muted p-[3px]'>
          {(['table', 'cards'] as const).map((value) => (
            <button
              key={value}
              type='button'
              role='radio'
              aria-checked={mode === value}
              onClick={() => setMode(value)}
              className={cn(
                'flex h-[38px] flex-1 items-center justify-center rounded-lg text-[14px] leading-5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                mode === value ? 'border border-border bg-surface font-medium text-foreground' : 'text-ink-secondary',
              )}
            >
              {value === 'table' ? 'Table' : 'Cards'}
            </button>
          ))}
        </div>
      </div>

      {error ? (
        <p role='alert' className='rounded-[10px] bg-status-danger-bg p-3 text-[14px] leading-5 text-foreground'>
          {error}
        </p>
      ) : preview.isLoading ? (
        <div className='h-[292px] animate-pulse rounded-[10px] bg-muted' aria-label='Loading rows' />
      ) : rows.length === 0 ? (
        <p className='py-6 text-center text-[14px] leading-5 text-muted-foreground'>No rows to show for {role ?? 'your role'}.</p>
      ) : mode === 'table' ? (
        <>
          <div className='relative overflow-hidden rounded-[10px] border border-border'>
            <div ref={scroller} className='no-scrollbar max-h-[290px] overflow-auto'>
              <table className='border-separate border-spacing-0 text-start'>
                <thead>
                  <tr>
                    {columns.map((name, index) => (
                      <th
                        key={name}
                        scope='col'
                        className={cn(
                          'sticky top-0 h-9 min-w-[92px] border-b border-border bg-subtle px-2.5 text-start text-[12px] leading-4 font-medium whitespace-nowrap text-muted-foreground',
                          index === 0 && 'left-0 z-20 border-r border-r-input shadow-[2px_0_4px_rgba(24,24,27,0.08)]',
                          index !== 0 && 'z-10',
                        )}
                      >
                        {name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row, rowIndex) => (
                    <tr
                      key={rowIndex}
                      tabIndex={0}
                      aria-label={`Row ${rowIndex + 1}: show all fields`}
                      onClick={() => {
                        setCard(rowIndex)
                        setMode('cards')
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          setCard(rowIndex)
                          setMode('cards')
                        }
                      }}
                      className='cursor-pointer focus-visible:outline-none focus-visible:[&>td]:bg-selected'
                    >
                      {row.map((cell, index) => (
                        <td
                          key={index}
                          className={cn(
                            'h-9 border-b border-divider px-2.5 font-mono text-[12px] leading-[18px] whitespace-nowrap',
                            index === 0 ? 'sticky left-0 z-10 border-r border-r-input bg-surface text-foreground shadow-[2px_0_4px_rgba(24,24,27,0.08)]' : 'text-ink-secondary',
                            isMeasure(types[index]) && 'text-end',
                          )}
                        >
                          {cell == null ? 'NULL' : String(cell)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {hidden > 0 ? (
              <span
                aria-hidden='true'
                className='pointer-events-none absolute bottom-[5px] h-[3px] w-16 rounded-xs bg-input'
                style={{ left: `calc(${firstWidth + 28}px + (100% - ${firstWidth + 28 + 64 + 8}px) * ${ratio})` }}
              />
            ) : null}
          </div>
          <div className='flex items-center gap-1.5'>
            {hidden > 0 ? (
              <>
                <ChevronsRight aria-hidden='true' className='size-4 shrink-0 text-lake' />
                <span className='text-[12px] leading-4 font-medium text-lake'>Swipe for {hidden} more {hidden === 1 ? 'column' : 'columns'}</span>
              </>
            ) : null}
            <span className='flex-1' />
            <span className='text-[12px] leading-4 text-muted-foreground'>Tap a row for all fields</span>
          </div>
        </>
      ) : (
        <PreviewCard columns={columns} row={rows[Math.min(card, rows.length - 1)]} index={Math.min(card, rows.length - 1)} total={rows.length} onMove={setCard} />
      )}

      {shaping.map((text) => (
        <div key={text} className='flex items-start gap-2.5 rounded-[10px] bg-status-warning-bg p-3'>
          <TriangleAlert aria-hidden='true' className='mt-px size-[18px] shrink-0 text-status-warning' />
          <p className='min-w-0 flex-1 text-[14px] leading-5 text-foreground'>{text}</p>
        </div>
      ))}
    </div>
  )
}

/** mob_space P5 result card: a 44 px pager, then one 36 px row per field. */
function PreviewCard({ columns, row, index, total, onMove }: { columns: string[]; row: unknown[]; index: number; total: number; onMove: (index: number) => void }) {
  return (
    <div className='flex flex-col rounded-xl border border-border px-3.5 pb-2'>
      <div className='flex h-11 items-center'>
        <span className='min-w-0 flex-1 text-[12px] leading-4 font-medium text-muted-foreground tabular-nums'>
          Row {index + 1} of {total}
        </span>
        <button type='button' aria-label='Previous row' disabled={index === 0} onClick={() => onMove(index - 1)} className={cn(phoneTapIconClass, 'disabled:text-[var(--text-disabled)]')}>
          <ChevronLeft aria-hidden='true' />
        </button>
        <button type='button' aria-label='Next row' disabled={index >= total - 1} onClick={() => onMove(index + 1)} className={cn(phoneTapIconClass, 'disabled:text-[var(--text-disabled)]')}>
          <ChevronRight aria-hidden='true' />
        </button>
      </div>
      <dl className='flex flex-col'>
        {columns.map((name, i) => (
          <div key={name} className='flex min-h-9 items-center gap-3 border-b border-divider last:border-b-0'>
            <dt className='min-w-0 flex-1 truncate font-mono text-[12px] leading-[18px] text-muted-foreground'>{name}</dt>
            <dd className='min-w-0 truncate text-[14px] leading-5 font-medium text-foreground tabular-nums'>{row[i] == null ? 'NULL' : String(row[i])}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}
