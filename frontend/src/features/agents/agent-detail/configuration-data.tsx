import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Ellipsis, Layers, Plus, ScanSearch } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { StatusBadge, type StatusTone } from '@/components/ui/status-badge'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { semanticViewsApi } from '@/features/intelligence/semantic-views-api'
import { SectionHeading, Tag } from '@/features/intelligence/lake-kit'
import { Callout, TableCard } from '@/features/monitoring/components/lake-kit'
import { api } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { agentsApi, type AgentCreateInput, type ResourceBindings, type TableBinding } from '../api'
import { metadataApi, splitDatabase } from '../metadata-api'
import { AgentResourceBindings } from './resource-bindings'

type SetDraft = <K extends keyof AgentCreateInput>(key: K, value: AgentCreateInput[K]) => void

const EMPTY: ResourceBindings = { search_indexes: [], feature_groups: [] }

/** "All metrics", "17 of 19" or "None": what the viewer's role can read in a view. */
function readableBadge(view?: { metrics: number; readable_metrics: number; available: boolean }):
  { tone: StatusTone; label: string } {
  if (!view) return { tone: 'neutral', label: 'Save to check' }
  if (!view.available) return { tone: 'neutral', label: 'Unavailable' }
  if (view.readable_metrics >= view.metrics) return { tone: 'success', label: 'All metrics' }
  if (view.readable_metrics === 0) return { tone: 'danger', label: 'None' }
  return { tone: 'warning', label: `${view.readable_metrics} of ${view.metrics}` }
}

function RowMenu({ label, items }: { label: string; items: [string, () => void][] }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant='ghost' size='icon-sm' aria-label={`Actions for ${label}`}>
          <Ellipsis />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align='end'>
        {items.map(([text, run]) => <DropdownMenuItem key={text} onSelect={run}>{text}</DropdownMenuItem>)}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function AddButton({ children, ...props }: React.ComponentProps<typeof Button>) {
  return (
    <Button variant='outline' size='sm' {...props}>
      <Plus />
      {children}
    </Button>
  )
}

/** Pick one published view the agent does not use yet. */
function AddView({ selected, onAdd }: { selected: string[]; onAdd: (id: string) => void }) {
  const [open, setOpen] = useState(false)
  const views = useQuery({ queryKey: ['semantic-views'], queryFn: semanticViewsApi.list })
  const available = (views.data ?? []).filter((view) =>
    view.status === 'ACTIVE' && view.active_version !== null && !selected.includes(view.id))
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <AddButton>Add view</AddButton>
      </PopoverTrigger>
      <PopoverContent align='end' className='w-72 p-1'>
        {views.isPending ? <p className='px-2 py-1.5 type-caption text-muted-foreground'>Loading views…</p> : null}
        {views.isError ? <p role='alert' className='px-2 py-1.5 type-caption text-status-danger'>Could not load views.</p> : null}
        {views.isSuccess && !available.length ? (
          <p className='px-2 py-1.5 type-caption text-muted-foreground'>No more published views.</p>
        ) : null}
        <ul role='listbox' aria-label='Semantic views'>
          {available.map((view) => (
            <li key={view.id}>
              <button
                type='button'
                role='option'
                aria-selected={false}
                className='flex h-7 w-full items-center gap-2 rounded-md px-2 text-start type-body hover:bg-hover focus-visible:bg-hover focus-visible:outline-none'
                onClick={() => {
                  onAdd(view.id)
                  setOpen(false)
                }}
              >
                <Layers aria-hidden='true' className='size-3.5 text-muted-foreground' />
                <span className='min-w-0 flex-1 truncate'>{view.name}</span>
                <span className='type-caption text-muted-foreground'>{view.database_name}</span>
              </button>
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  )
}

/** Choose a table and the columns the agent may use. */
function TableDialog({
  initial,
  onSave,
  onClose,
}: {
  initial: TableBinding | null
  onSave: (binding: TableBinding) => void
  onClose: () => void
}) {
  // A binding names `database.table`; the picker lists `catalog.database`
  // pairs, whose catalog is the binding's database.
  const [picked, setDatabase] = useState('')
  const [table, setTable] = useState(initial?.table.split('.')[1] ?? '')
  const [columns, setColumns] = useState<string[]>(initial?.columns ?? [])
  const databases = useQuery({ queryKey: ['agent-data', 'databases'], queryFn: () => metadataApi.listDatabases() })
  const bound = initial?.table.split('.')[0]
  const database = picked || (bound ? databases.data?.find((pair) => splitDatabase(pair).catalog === bound) ?? '' : '')
  const tables = useQuery({
    queryKey: ['agent-data', 'tables', database],
    queryFn: () => metadataApi.listTables(database),
    enabled: !!database,
  })
  const detail = useQuery({
    queryKey: ['agent-data', 'columns', database, table],
    queryFn: () => metadataApi.getTableDetail(database, table),
    enabled: !!database && !!table,
  })
  const names = (detail.data?.columns ?? []).map((column) => column.name)
  const toggle = (name: string, on: boolean) =>
    setColumns((current) => on ? [...current, name] : current.filter((item) => item !== name))
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className='sm:max-w-md'>
        <DialogHeader>
          <DialogTitle>{initial ? 'Edit table' : 'Add table'}</DialogTitle>
          <DialogDescription>
            The agent can query only the columns you choose, as the role of the person asking.
          </DialogDescription>
        </DialogHeader>
        <div className='flex flex-col gap-3'>
          <div className='flex gap-2'>
            <Select value={database} onValueChange={(value) => { setDatabase(value); setTable(''); setColumns([]) }}
              disabled={!!initial}>
              <SelectTrigger aria-label='Database' className='flex-1'><SelectValue placeholder='Database' /></SelectTrigger>
              <SelectContent>
                {(databases.data ?? []).map((name) => <SelectItem key={name} value={name}>{name}</SelectItem>)}
              </SelectContent>
            </Select>
            <Select value={table} onValueChange={(value) => { setTable(value); setColumns([]) }}
              disabled={!database || !!initial}>
              <SelectTrigger aria-label='Table' className='flex-1'><SelectValue placeholder='Table' /></SelectTrigger>
              <SelectContent>
                {(tables.data?.tables ?? []).map((item) => (
                  <SelectItem key={item.name} value={item.name}>{item.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {detail.isError ? <p role='alert' className='type-caption text-status-danger'>Could not read this table’s columns.</p> : null}
          {names.length ? (
            <fieldset className='flex max-h-64 flex-col gap-0.5 overflow-y-auto rounded-lg border border-border p-2'>
              <legend className='sr-only'>Columns the agent may use</legend>
              <label className='flex h-7 items-center gap-2 type-caption text-ink-secondary'>
                <Checkbox checked={columns.length === names.length}
                  onCheckedChange={(on) => setColumns(on ? names : [])} />
                All columns
              </label>
              {names.map((name) => (
                <label key={name} className='flex h-7 items-center gap-2 type-mono'>
                  <Checkbox checked={columns.includes(name)} onCheckedChange={(on) => toggle(name, on === true)} />
                  {name}
                </label>
              ))}
            </fieldset>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant='outline' onClick={onClose}>Cancel</Button>
          <Button disabled={!database || !table || !columns.length}
            onClick={() => onSave({ table: `${splitDatabase(database).catalog}.${table}`, columns: names.filter((n) => columns.includes(n)) })}>
            {initial ? 'Save table' : 'Add table'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Pick a published search index the agent may quote from. */
function AddIndex({ selected, onAdd }: { selected: string[]; onAdd: (name: string) => void }) {
  const [open, setOpen] = useState(false)
  const indexes = useQuery({
    queryKey: ['intelligence', 'search'],
    queryFn: () => api.get<{ name: string; active_version: number | null }[]>('/ai/search'),
  })
  const available = (indexes.data ?? []).filter((item) => item.active_version && !selected.includes(item.name))
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <AddButton>Add index</AddButton>
      </PopoverTrigger>
      <PopoverContent align='end' className='w-64 p-1'>
        {indexes.isSuccess && !available.length ? (
          <p className='px-2 py-1.5 type-caption text-muted-foreground'>No more published indexes.</p>
        ) : null}
        <ul role='listbox' aria-label='Search indexes'>
          {available.map((item) => (
            <li key={item.name}>
              <button type='button' role='option' aria-selected={false}
                className='flex h-7 w-full items-center gap-2 rounded-md px-2 text-start type-body hover:bg-hover focus-visible:bg-hover focus-visible:outline-none'
                onClick={() => { onAdd(item.name); setOpen(false) }}>
                <ScanSearch aria-hidden='true' className='size-3.5 text-muted-foreground' />
                <span className='min-w-0 flex-1 truncate'>{item.name}</span>
              </button>
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  )
}

const TAGS_SHOWN = 4

/**
 * Configuration › Data (frame 11a): the semantic views the agent reads first,
 * the tables it may query column by column, and the indexes it may quote.
 * What the viewer's role can read comes from the server, per role.
 */
export function AgentDataConfig({ agentId, draft, set }: { agentId: string; draft: AgentCreateInput; set: SetDraft }) {
  const role = useAuthStore((state) => state.auth.user?.activeRole ?? 'your role')
  const access = useQuery({
    queryKey: ['agents', agentId, 'data-access', role],
    queryFn: () => agentsApi.dataAccess(agentId),
    retry: false,
  })
  const views = useQuery({ queryKey: ['semantic-views'], queryFn: semanticViewsApi.list })
  const [tableDialog, setTableDialog] = useState<{ initial: TableBinding | null } | null>(null)
  const [filters, setFilters] = useState(false)
  const bindings = draft.resource_bindings ?? EMPTY
  const tables = bindings.tables ?? []
  const viewIds = draft.semantic_view_ids ?? []
  const setBindings = (next: ResourceBindings) => set('resource_bindings', next)
  const saveTable = (binding: TableBinding) => {
    const rest = tables.filter((item) => item.table !== binding.table)
    setBindings({ ...bindings, tables: [...rest, binding] })
    setTableDialog(null)
  }

  return (
    <div className='flex flex-col gap-4'>
      <Callout tone='info'>
        The agent reads data as the role of the person asking. It can only use the sources listed here, and only rows that role can see.
      </Callout>

      <SectionHeading as='h3' title='Semantic views' count={viewIds.length}
        description='Used first. Metrics are defined once, so answers match dashboards.'
        right={<AddView selected={viewIds} onAdd={(id) => set('semantic_view_ids', [...viewIds, id])} />} />
      {viewIds.length ? (
        <TableCard>
          <Table className='table-fixed [&_td]:h-[34px] [&_th]:h-[29px] [&_tbody_tr:last-child_td]:h-[35px]'>
            <TableHeader>
              <TableRow>
                <TableHead className='w-[220px]'>View</TableHead>
                <TableHead>What it covers</TableHead>
                <TableHead className='w-[90px] text-end'>Metrics</TableHead>
                <TableHead className='w-[150px] ps-5'>{role} can read</TableHead>
                <TableHead className='w-12'><span className='sr-only'>Actions</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {viewIds.map((id) => {
                const known = access.data?.views?.find((item) => item.id === id)
                const listed = views.data?.find((item) => item.id === id)
                const badge = readableBadge(known)
                const name = known?.name ?? listed?.name ?? id
                return (
                  <TableRow key={id}>
                    <TableCell>
                      <span className='flex min-w-0 items-center gap-2'>
                        <Layers aria-hidden='true' className='size-3.5 shrink-0 text-ink-secondary' />
                        <span className='truncate type-body-medium'>{name}</span>
                      </span>
                    </TableCell>
                    <TableCell className='truncate'>{known?.description || listed?.database_name || '—'}</TableCell>
                    <TableCell className='text-end tabular-nums'>{known?.metrics ?? listed?.metric_count ?? '—'}</TableCell>
                    <TableCell className='ps-5'><StatusBadge tone={badge.tone}>{badge.label}</StatusBadge></TableCell>
                    <TableCell className='text-end'>
                      <RowMenu label={name} items={[
                        ['Remove', () => set('semantic_view_ids', viewIds.filter((item) => item !== id))],
                      ]} />
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </TableCard>
      ) : (
        <p className='type-caption text-muted-foreground'>No views added. Publish a semantic view, then add it here.</p>
      )}

      <SectionHeading as='h3' title='Tables' count={tables.length}
        description='Used when a question needs a column no view has. The agent shows its SQL.'
        right={<AddButton onClick={() => setTableDialog({ initial: null })}>Add table</AddButton>} />
      {tables.length ? (
        <TableCard>
          <Table className='table-fixed [&_td]:h-[34px] [&_th]:h-[29px] [&_tbody_tr:last-child_td]:h-[35px]'>
            <TableHeader>
              <TableRow>
                <TableHead className='w-[260px]'>Table</TableHead>
                <TableHead>Columns the agent may use</TableHead>
                <TableHead className='w-[170px]'>Masked for {role}</TableHead>
                <TableHead className='w-12'><span className='sr-only'>Actions</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {tables.map((binding) => {
                const masked = access.data?.tables?.find((item) => item.table === binding.table)?.masked
                return (
                  <TableRow key={binding.table}>
                    <TableCell className='truncate type-mono'>{binding.table}</TableCell>
                    <TableCell>
                      <span className='flex flex-wrap items-center gap-1.5'>
                        {binding.columns.slice(0, TAGS_SHOWN).map((column) => <Tag key={column}>{column}</Tag>)}
                        {binding.columns.length > TAGS_SHOWN ? <Tag>+{binding.columns.length - TAGS_SHOWN}</Tag> : null}
                      </span>
                    </TableCell>
                    <TableCell className='truncate type-mono'>
                      {masked === undefined ? '—' : masked.length ? masked.join(', ') : 'None'}
                    </TableCell>
                    <TableCell className='text-end'>
                      <RowMenu label={binding.table} items={[
                        ['Edit columns', () => setTableDialog({ initial: binding })],
                        ['Remove', () => setBindings({ ...bindings, tables: tables.filter((item) => item !== binding) })],
                      ]} />
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </TableCard>
      ) : (
        <p className='type-caption text-muted-foreground'>No tables added.</p>
      )}

      <SectionHeading as='h3' title='Documents' count={bindings.search_indexes.length}
        description='Search indexes the agent can quote from.'
        right={bindings.search_indexes.length ? (
          <AddIndex selected={bindings.search_indexes.map((item) => item.index)}
            onAdd={(name) => setBindings({ ...bindings, search_indexes: [...bindings.search_indexes, { index: name, filters: {} }] })} />
        ) : undefined} />
      {bindings.search_indexes.length ? (
        <TableCard>
          <Table className='table-fixed [&_td]:h-[34px] [&_th]:h-[29px] [&_tbody_tr:last-child_td]:h-[35px]'>
            <TableHeader>
              <TableRow>
                <TableHead className='w-[260px]'>Index</TableHead>
                <TableHead>Fixed filters</TableHead>
                <TableHead className='w-12'><span className='sr-only'>Actions</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {bindings.search_indexes.map((item) => {
                const fixed = Object.entries(item.filters)
                return (
                  <TableRow key={item.index}>
                    <TableCell>
                      <span className='flex min-w-0 items-center gap-2'>
                        <ScanSearch aria-hidden='true' className='size-3.5 shrink-0 text-ink-secondary' />
                        <span className='truncate type-body-medium'>{item.index}</span>
                      </span>
                    </TableCell>
                    <TableCell>
                      {fixed.length ? (
                        <span className='flex flex-wrap gap-1.5'>
                          {fixed.map(([key, value]) => <Tag key={key}>{key} = {String(value)}</Tag>)}
                        </span>
                      ) : <span className='text-muted-foreground'>None</span>}
                    </TableCell>
                    <TableCell className='text-end'>
                      <RowMenu label={item.index} items={[
                        ['Edit filters', () => setFilters(true)],
                        ['Remove', () => setBindings({
                          ...bindings,
                          search_indexes: bindings.search_indexes.filter((other) => other.index !== item.index),
                        })],
                      ]} />
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </TableCard>
      ) : (
        <div className='flex items-center gap-3 rounded-xl border border-border bg-surface px-4 py-3.5'>
          <ScanSearch aria-hidden='true' className='size-4 shrink-0 text-muted-foreground' />
          <p className='flex-1 type-body text-ink-secondary'>No index added. Add one to let the agent cite policies and notes.</p>
          <AddIndex selected={[]}
            onAdd={(name) => setBindings({ ...bindings, search_indexes: [{ index: name, filters: {} }] })} />
        </div>
      )}

      {tableDialog ? (
        <TableDialog initial={tableDialog.initial} onSave={saveTable} onClose={() => setTableDialog(null)} />
      ) : null}
      <Dialog open={filters} onOpenChange={setFilters}>
        <DialogContent className='sm:max-w-2xl'>
          <DialogHeader>
            <DialogTitle>Document filters</DialogTitle>
            <DialogDescription>Fixed filters apply to every search and the agent cannot change them.</DialogDescription>
          </DialogHeader>
          <div className='max-h-[60vh] overflow-y-auto'>
            <AgentResourceBindings value={bindings} onChange={setBindings} />
          </div>
          <DialogFooter>
            <Button onClick={() => setFilters(false)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
