import { memo, useMemo, useState } from 'react'
import {
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  Database,
  Info,
  Layers,
  Search,
} from './icons'
import { useHostedCatalogs } from './hosted-catalogs'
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
  /** The tablet toolbar's 44 px context pill, "ANALYST · sales_db" (frame T3). */
  touch?: boolean
  /** Only the schema, "sales_db" (ws_astro group context). */
  short?: boolean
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
  touch = false,
  short = false,
}: DatabaseSchemaSelectorProps) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const hosted = useHostedCatalogs()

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
    ? short && selectedSchema
      ? selectedSchema
      : `${selectedDatabase}${selectedSchema ? `.${selectedSchema}` : ''}`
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
        {touch ? (
          <button
            type='button'
            aria-label={`Database: ${label}`}
            title='Role and database the query runs in'
            className='flex h-11 min-w-0 items-center gap-1.5 rounded-[10px] border border-border px-3 outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring'
          >
            <span aria-hidden className='size-1.5 shrink-0 rounded-full bg-status-success' />
            <span className='truncate type-body text-foreground'>
              {[role, selectedSchema || selectedDatabase].filter(Boolean).join(' · ') || 'Choose a database'}
            </span>
            <ChevronDown aria-hidden className='size-3.5 shrink-0 text-muted-foreground' />
          </button>
        ) : (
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
        )}
      </PopoverTrigger>

      <PopoverContent align='end' className='w-[440px] p-0' sideOffset={4}>
        <div>
          {/* The kit's search row is 30 px with its bottom stroke inside. */}
          <div className='flex h-[30px] items-center gap-1.5 border-b border-border px-2'>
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
              const Glyph = hosted.has(db) ? Cloud : Database
              return (
                <button key={db} type='button' onClick={() => onSelectDatabase(db)} className={row(isActive)}>
                  <Glyph className={cn('size-3.5 shrink-0', isActive ? 'text-lake' : 'text-muted-foreground')} />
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
        <div className='flex h-10 items-center gap-2 border-t border-border bg-subtle ps-3 pe-2'>
          <Info aria-hidden className='size-3 shrink-0 text-muted-foreground' />
          <span className='truncate type-caption text-muted-foreground'>
            {role ? `Only databases ${role} can read are listed` : 'Only databases your role can read are listed'}
          </span>
        </div>
      </PopoverContent>
    </Popover>
  )
})
