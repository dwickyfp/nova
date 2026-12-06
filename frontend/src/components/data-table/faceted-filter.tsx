import * as React from 'react'
import { CheckIcon } from '@radix-ui/react-icons'
import { PlusIcon } from 'lucide-react'
import { type Column } from '@tanstack/react-table'
import { cn } from '@/lib/utils'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from '@/components/ui/command'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'

type DataTableFacetedFilterProps<TData, TValue> = {
  column?: Column<TData, TValue>
  title?: string
  options: {
    label: string
    value: string
    icon?: React.ComponentType<{ className?: string }>
  }[]
}

export function DataTableFacetedFilter<TData, TValue>({
  column,
  title,
  options,
}: DataTableFacetedFilterProps<TData, TValue>) {
  const facets = column?.getFacetedUniqueValues()
  const selectedValues = new Set(column?.getFilterValue() as string[])

  return (
    <Popover>
      <PopoverTrigger asChild>
        {/* SPEC "Filter chip": 22 high, dashed border/strong, padding 0 8 0 6,
            gap 4, a 12 px plus and a Caption label. Once values are chosen
            it reads as "Filter chip / applied": key muted, values primary. */}
        <button
          type='button'
          className={cn(
            'inline-flex h-[22px] shrink-0 items-center gap-1 rounded-sm border bg-surface type-caption outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring',
            selectedValues.size > 0
              ? 'border-border ps-2 pe-2'
              : 'border-dashed border-input ps-1.5 pe-2 text-ink-secondary'
          )}
        >
          {selectedValues.size === 0 ? (
            <PlusIcon aria-hidden='true' className='size-3 text-muted-foreground' />
          ) : null}
          <span className={selectedValues.size > 0 ? 'text-muted-foreground' : undefined}>
            {title}
          </span>
          {selectedValues.size > 0 && (
            <span className='text-foreground'>
              {selectedValues.size > 2
                ? `${selectedValues.size} selected`
                : options
                    .filter((option) => selectedValues.has(option.value))
                    .map((option) => option.label)
                    .join(', ')}
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent className='w-50 p-0' align='start'>
        <Command>
          <CommandInput placeholder={title} />
          <CommandList>
            <CommandEmpty>No results found.</CommandEmpty>
            <CommandGroup>
              {options.map((option) => {
                const isSelected = selectedValues.has(option.value)
                return (
                  <CommandItem
                    key={option.value}
                    onSelect={() => {
                      if (isSelected) {
                        selectedValues.delete(option.value)
                      } else {
                        selectedValues.add(option.value)
                      }
                      const filterValues = Array.from(selectedValues)
                      column?.setFilterValue(
                        filterValues.length ? filterValues : undefined
                      )
                    }}
                  >
                    <div
                      className={cn(
                        // SPEC "Checkbox": 16, radius 4, border/strong off, primary on.
                        'flex size-4 items-center justify-center rounded-xs border',
                        isSelected
                          ? 'border-primary bg-primary text-primary-foreground'
                          : 'border-input bg-surface [&_svg]:invisible'
                      )}
                    >
                      <CheckIcon className='size-3' />
                    </div>
                    {option.icon && (
                      <option.icon className='size-3.5 text-muted-foreground' />
                    )}
                    <span>{option.label}</span>
                    {facets?.get(option.value) && (
                      <span className='ms-auto type-caption text-muted-foreground tabular-nums'>
                        {facets.get(option.value)}
                      </span>
                    )}
                  </CommandItem>
                )
              })}
            </CommandGroup>
            {selectedValues.size > 0 && (
              <>
                <CommandSeparator />
                <CommandGroup>
                  <CommandItem
                    onSelect={() => column?.setFilterValue(undefined)}
                    className='justify-center text-center'
                  >
                    Clear filters
                  </CommandItem>
                </CommandGroup>
              </>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
