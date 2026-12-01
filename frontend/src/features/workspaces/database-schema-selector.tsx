import { memo, useMemo, useState } from 'react'
import {
  Check,
  ChevronDown,
  ChevronRight,
  Database,
  Info,
  Layers,
  Search,
} from 'lucide-react'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { cn } from '@/lib/utils'

type SchemaItem = { name: string }

export type DatabaseSchemaSelectorProps = {
  databases: string[]
  selectedDatabase: string
  schemas: SchemaItem[]
  selectedSchema: string
  onSelectDatabase: (database: string) => void
  onSelectSchema: (schema: string) => void
  /** The active role: only what it can read is listed. */
  role?: string
}

// Memoized: it sits in the editor toolbar, which re-renders on every keystroke.
export const DatabaseSchemaSelector = memo(function DatabaseSchemaSelector({
  databases,
  selectedDatabase,
  schemas,
  selectedSchema,
  onSelectDatabase,
  onSelectSchema,
  role,
}: DatabaseSchemaSelectorProps) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')

  const q = search.trim().toLowerCase()
  const filteredDatabases = useMemo(
    () => (q ? databases.filter((db) => db.toLowerCase().includes(q)) : databases),
    [databases, q]
  )
  const filteredSchemas = useMemo(
    () => (q ? schemas.filter((s) => s.name.toLowerCase().includes(q)) : schemas),
    [schemas, q]
  )
  const label = selectedDatabase
    ? `${selectedDatabase}${selectedSchema ? `.${selectedSchema}` : ''}`
    : 'Choose a database'

  const row = (active: boolean) =>
    cn(
      'flex h-7 w-full items-center gap-2 rounded-sm px-2 text-left type-body outline-none transition-colors hover:bg-muted focus-visible:bg-muted',
      active ? 'bg-selected type-body-medium text-foreground' : 'text-foreground'
    )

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
          aria-label={`Database: ${label}`}
          title='Catalog and database the query runs in'
          className='flex h-6 min-w-0 items-center gap-[5px] rounded-sm px-1.5 outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-muted'
        >
          <Database aria-hidden className='size-3 shrink-0 text-muted-foreground' />
          <span className='truncate type-caption text-ink-secondary'>{label}</span>
          <ChevronDown aria-hidden className='size-[11px] shrink-0 text-muted-foreground' />
        </button>
      </PopoverTrigger>

      <PopoverContent align='end' className='w-[440px] p-0' sideOffset={6}>
        <div className='border-b border-border p-1.5'>
          <div className='flex h-[26px] items-center gap-1.5 rounded-md border border-input bg-surface px-2 focus-within:border-lake'>
            <Search aria-hidden className='size-[13px] shrink-0 text-muted-foreground' />
            <input
              autoFocus
              aria-label='Search catalogs and databases'
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder='Search catalogs and databases'
              className='min-w-0 flex-1 bg-transparent type-body outline-none placeholder:text-muted-foreground'
            />
          </div>
        </div>
        <div className='flex h-[236px]'>
          <div className='flex w-[200px] shrink-0 flex-col gap-px overflow-auto border-r border-border p-1'>
            <div className='flex h-6 shrink-0 items-center px-2 type-caption text-muted-foreground'>Catalog</div>
            {filteredDatabases.length === 0 && (
              <div className='px-2 py-2 type-caption text-muted-foreground'>No catalogs found</div>
            )}
            {filteredDatabases.map((db) => {
              const isActive = db === selectedDatabase
              return (
                <button key={db} type='button' onClick={() => onSelectDatabase(db)} className={row(isActive)}>
                  <Database className={cn('size-3.5 shrink-0', isActive ? 'text-lake' : 'text-muted-foreground')} />
                  <span className='min-w-0 flex-1 truncate'>{db}</span>
                  <ChevronRight className='size-3 shrink-0 text-muted-foreground' />
                </button>
              )
            })}
          </div>
          <div className='flex min-w-0 flex-1 flex-col gap-px overflow-auto p-1'>
            <div className='flex h-6 shrink-0 items-center px-2 type-caption text-muted-foreground'>Database</div>
            {filteredSchemas.length === 0 && (
              <div className='px-2 py-2 type-caption text-muted-foreground'>
                {selectedDatabase ? 'No databases found' : 'Choose a catalog first'}
              </div>
            )}
            {filteredSchemas.map((schema) => {
              const isActive = schema.name === selectedSchema
              return (
                <button
                  key={schema.name}
                  type='button'
                  onClick={() => {
                    onSelectSchema(schema.name)
                    setOpen(false)
                  }}
                  className={row(isActive)}
                >
                  <Layers className={cn('size-3.5 shrink-0', isActive ? 'text-lake' : 'text-muted-foreground')} />
                  <span className='min-w-0 flex-1 truncate'>{schema.name}</span>
                  {isActive && <Check className='size-3.5 shrink-0 text-lake' />}
                </button>
              )
            })}
          </div>
        </div>
        <div className='flex h-8 items-center gap-1.5 border-t border-border px-3'>
          <Info aria-hidden className='size-3 shrink-0 text-muted-foreground' />
          <span className='truncate type-caption text-muted-foreground'>
            {role ? `Only databases ${role} can read are listed` : 'Only databases your role can read are listed'}
          </span>
        </div>
      </PopoverContent>
    </Popover>
  )
})
