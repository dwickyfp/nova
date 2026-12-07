import { useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, Search } from 'lucide-react'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { cn } from '@/lib/utils'

export type SearchableSelectProps = {
  optionLabels?: Record<string, string>
  options: string[]
  value: string
  onChange: (value: string) => void
  label: string
  placeholder?: string
  emptyLabel?: string
  allowEmpty?: boolean
  disabled?: boolean
  icon?: React.ReactNode
  className?: string
}

export function SearchableSelect({
  options,
  optionLabels,
  value,
  onChange,
  label,
  placeholder,
  emptyLabel,
  allowEmpty = true,
  disabled = false,
  icon,
  className,
}: SearchableSelectProps) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const content = useRef<HTMLDivElement>(null)

  const filtered = useMemo(() => {
    if (!search) return options
    const q = search.toLowerCase()
    return options.filter((o) => (optionLabels?.[o] ?? o).toLowerCase().includes(q))
  }, [options, optionLabels, search])

  return (
    <Popover
      open={open}
      onOpenChange={(v) => {
        setOpen(v)
        if (!v) setSearch('')
      }}
    >
      <PopoverTrigger asChild>
        <button
          type='button'
          aria-label={label}
          disabled={disabled}
          className={cn(
            'flex h-7 items-center gap-1.5 rounded-md border border-input bg-surface pe-2 ps-2.5 type-body text-foreground transition-colors hover:bg-subtle disabled:cursor-not-allowed disabled:opacity-50',
            className,
          )}
        >
          {icon && (
            <span className='text-muted-foreground'>{icon}</span>
          )}
          <span className='truncate'>
            {optionLabels?.[value] || value || emptyLabel || `All ${label}`}
          </span>
          <ChevronDown className='ml-auto size-3.5 shrink-0 text-muted-foreground' />
        </button>
      </PopoverTrigger>

      <PopoverContent ref={content} align='end' className='w-56 p-0' sideOffset={8}
        onCloseAutoFocus={(event) => {
          // Focus returns to this trigger after the list has gone, a moment
          // after it closes. If the person has already moved on, for example
          // by opening the next list, pulling focus back would close that list.
          const active = document.activeElement
          if (active && active !== document.body && !content.current?.contains(active)) event.preventDefault()
        }}>
        <div className='p-2'>
          <div className='relative'>
            <Search className='absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground' />
            <input
              aria-label={placeholder ?? `Search ${label.toLowerCase()}`}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={placeholder ?? `Search ${label.toLowerCase()}…`}
              className='h-7 w-full rounded-md border border-input bg-surface pl-8 pr-2 type-body outline-none max-sm:h-11 placeholder:text-muted-foreground focus:ring-2 focus:ring-ring'
            />
          </div>
        </div>
        <div className='max-h-[240px] overflow-auto py-1'>
          {allowEmpty ? (
            <button
              key='__all__'
              type='button'
              onClick={() => {
                onChange('')
                setOpen(false)
              }}
              className={cn(
                'flex min-h-7 w-full items-center gap-2 rounded-sm px-2 type-body outline-none transition-colors hover:bg-muted max-sm:min-h-11 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                value === '' ? 'bg-accent text-accent-foreground' : 'text-foreground',
              )}
            >
              <span className='truncate'>{emptyLabel || `All ${label}`}</span>
              {value === '' && (
                <Check className='ml-auto size-3.5 shrink-0' />
              )}
            </button>
          ) : null}

          {filtered.length === 0 && (
            <div className='px-3 py-4 text-center type-caption text-muted-foreground'>
              No results
            </div>
          )}
          {filtered.map((option) => {
            const isActive = option === value
            return (
              <button
                key={option}
                type='button'
                onClick={() => {
                  onChange(option)
                  setOpen(false)
                }}
                className={cn(
                  'flex min-h-7 w-full items-center gap-2 rounded-sm px-2 type-body outline-none transition-colors hover:bg-muted max-sm:min-h-11 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                  isActive ? 'bg-accent text-accent-foreground' : 'text-foreground',
                )}
              >
                <span className='truncate'>{optionLabels?.[option] ?? option}</span>
                {isActive && (
                  <Check className='ml-auto size-3.5 shrink-0' />
                )}
              </button>
            )
          })}
        </div>
      </PopoverContent>
    </Popover>
  )
}
