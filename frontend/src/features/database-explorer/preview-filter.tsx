import { useState } from 'react'
import { ChevronLeft } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { FilterChip } from '@/features/monitoring/components/lake-kit'
import type { PreviewFilter } from './preview-request'
import type { ColumnInfo } from './types'

const RANGES = [7, 30, 90] as const

const isDate = (column: ColumnInfo) => /^(date|datetime|timestamp)/i.test(column.column_type || column.data_type)

/** The chip value for an applied preview filter: "Last 7 days" or the value. */
export function filterLabel(filter: PreviewFilter): string {
  return filter.kind === 'last_days' ? `Last ${filter.days} days` : filter.value
}

/** "Add filter": pick a column, then a date range for dates or a value for the rest. */
export function PreviewFilterMenu({ columns, onAdd }: { columns: ColumnInfo[]; onAdd: (filter: PreviewFilter) => void }) {
  const [open, setOpen] = useState(false)
  const [column, setColumn] = useState<ColumnInfo | null>(null)
  const [value, setValue] = useState('')

  const close = () => {
    setOpen(false)
    setColumn(null)
    setValue('')
  }
  const add = (filter: PreviewFilter) => {
    onAdd(filter)
    close()
  }

  if (columns.length === 0) return null
  return (
    <Popover open={open} onOpenChange={(next) => (next ? setOpen(true) : close())}>
      <PopoverTrigger asChild>
        <FilterChip label='Add filter' />
      </PopoverTrigger>
      <PopoverContent align='start' className='w-[240px] gap-0 p-1'>
        {column === null ? (
          <div role='listbox' aria-label='Filter on a column' className='flex max-h-[260px] flex-col overflow-y-auto'>
            <p className='px-2 py-1.5 type-caption text-muted-foreground'>Filter on</p>
            {columns.map((item) => (
              <button
                key={item.name}
                type='button'
                role='option'
                aria-selected={false}
                onClick={() => setColumn(item)}
                className='flex h-7 items-center gap-2 rounded-sm px-2 text-start type-body text-foreground outline-none hover:bg-muted focus-visible:bg-muted'
              >
                <span className='min-w-0 flex-1 truncate'>{item.name}</span>
                <span className='type-caption text-muted-foreground'>{(item.column_type || item.data_type).toUpperCase()}</span>
              </button>
            ))}
          </div>
        ) : (
          <div className='flex flex-col gap-1'>
            <button
              type='button'
              onClick={() => setColumn(null)}
              className='flex h-7 items-center gap-1 rounded-sm px-1.5 type-caption text-muted-foreground outline-none hover:bg-muted focus-visible:bg-muted'
            >
              <ChevronLeft aria-hidden='true' className='size-3' />
              {column.name}
            </button>
            {isDate(column) ? (
              RANGES.map((days) => (
                <button
                  key={days}
                  type='button'
                  onClick={() => add({ column: column.name, kind: 'last_days', days })}
                  className='flex h-7 items-center rounded-sm px-2 text-start type-body text-foreground outline-none hover:bg-muted focus-visible:bg-muted'
                >
                  {`Last ${days} days`}
                </button>
              ))
            ) : (
              <form
                className='flex items-center gap-1.5 p-1'
                onSubmit={(event) => {
                  event.preventDefault()
                  if (value.trim()) add({ column: column.name, kind: 'equals', value: value.trim() })
                }}
              >
                <Input
                  autoFocus
                  aria-label={`${column.name} equals`}
                  placeholder='Equals…'
                  value={value}
                  onChange={(event) => setValue(event.target.value)}
                  className='h-[26px]'
                />
                <Button type='submit' size='sm' disabled={!value.trim()}>
                  Add
                </Button>
              </form>
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
