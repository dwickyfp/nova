/**
 * Role dialogs (frames 42a and 43c, RULES 9a): create a role with a starting
 * point, and add table privileges with the statement it is equivalent to.
 * Members and nesting reuse the same checkbox picker.
 */
import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Lock, Search, ShieldCheck, UserCog } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogFooter } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { RadioGroup } from '@/components/ui/radio-group'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { InitialsAvatar } from '@/features/monitoring/components/lake-kit'
import {
  DialogTitleRow,
  SqlBox,
  OptionCard,
} from '@/features/monitoring/components/lake-overlays'
import { api } from '@/lib/api-client'
import { cn } from '@/lib/utils'


export type RolePrivilegeRow = {
  OBJECT_CATALOG?: string | null
  OBJECT_DATABASE?: string | null
  OBJECT_NAME?: string | null
  OBJECT_TYPE?: string | null
  PRIVILEGE_TYPE?: string | null
}


/** Table privileges the role API grants through Ranger. */
const TABLE_PRIVILEGES = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'ALTER',
  'DROP',
] as const

const grantPrivileges = {
  Table: TABLE_PRIVILEGES, Database: ['CREATE TABLE', 'CREATE VIEW', 'CREATE FUNCTION', 'CREATE MATERIALIZED VIEW', 'ALTER', 'DROP'],
  Catalog: ['USAGE', 'CREATE DATABASE'],
}
type GrantObject = keyof typeof grantPrivileges
const unavailableObjects = { Stage: 'Stage access applies to the entire schema.', 'Semantic view': 'Access is checked on the underlying source relations.' }

function roleUrl(name: string, part = '') {
  return `/users/roles/${encodeURIComponent(name)}${part}`
}

// ---------------------------------------------------------------------------
// 42a Create role
// ---------------------------------------------------------------------------

/** Option card with a radio (frame 42a "Start from"). */
export function CreateRoleDialog({
  roles,
  open,
  onOpenChange,
  onCreated,
}: {
  roles: string[]
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: (name: string) => void | Promise<void>
}) {
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [createError, setCreateError] = useState('')
  const [startFrom, setStartFrom] = useState('empty')
  const [nestedRole, setNestedRole] = useState('')
  const [submitting, setSubmitting] = useState(false)
  function reset() {
    setName('')
    setStartFrom('empty')
    setNestedRole('')
    setDescription('')
    setCreateError('')
  }

  async function handleCreate() {
    const roleName = name.trim()
    if (!roleName) {
      toast.error('Role name is required')
      return
    }
    if (startFrom === 'nested' && !nestedRole) return
    setSubmitting(true)
    setCreateError('')
    try {
      await api.post('/users/roles', {
        role_name: roleName, description,
      })
      if (startFrom === 'nested') {
        try {
          await api.post(roleUrl(roleName, '/members'), {member_type: 'role', member_name: nestedRole})
          toast.success(`Role ${roleName} created with ${nestedRole} nested`)
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Check role membership for details.'
          toast.error(`Role ${roleName} was created. Nesting was not confirmed. ${message}`)
        }
      } else {
        toast.success(`Role ${roleName} created`)
      }
      reset()
      onOpenChange(false)
      await onCreated(roleName)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not create role'
      setCreateError(message)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !submitting) reset()
        onOpenChange(next)
      }}
    >
      <DialogContent placement='top' className='top-[90px] sm:max-w-[540px]'>
        <DialogTitleRow
          title='Create role'
          description='A role groups privileges. People switch to it from the role menu.'
        />
        <div className='flex flex-col gap-1.5'>
          <Label htmlFor='role-name'>Name</Label>
          <Input
            id='role-name'
            value={name}
            autoComplete='off'
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !submitting) void handleCreate()
            }}
          />
          <p className='type-caption text-muted-foreground'>
            Uppercase letters, numbers and underscores
          </p>
        </div>
        <div className='flex flex-col gap-1.5'>
          <Label htmlFor='role-description'>Description</Label>
          <Input id='role-description' value={description} onChange={event => setDescription(event.target.value)} maxLength={1024} />
        </div>
        <div className='flex flex-col gap-1.5'>
          <Label id='role-start-from'>Start from</Label>
          <RadioGroup
            aria-labelledby='role-start-from'
            value={startFrom}
            onValueChange={setStartFrom}
            className='gap-1.5'
          >
            <OptionCard
              value='empty'
              selected={startFrom === 'empty'}
              title='Empty role'
              description='Add privileges after it is created'
            />
            <OptionCard
              value='copy'
              selected={false}
              disabled
              title='Copy privileges from a role'
              description='Copying is unavailable until the W5 policy cutover. Ranger cannot verify that source privileges stayed unchanged during a copy.'
            />
            <OptionCard
              value='nested'
              selected={startFrom === 'nested'}
              title='Inherit from a role'
              description='Nest a role. While Ranger serves access, each role needs its own data privileges.'
            >
              {startFrom === 'nested' && <Select value={nestedRole} onValueChange={setNestedRole}>
                <SelectTrigger aria-label='Role to nest'><SelectValue placeholder='Pick a role' /></SelectTrigger>
                <SelectContent>{roles.filter(role => role.toUpperCase() !== 'ACCOUNTADMIN').map(role =>
                  <SelectItem key={role} value={role}>{role}</SelectItem>
                )}</SelectContent>
              </Select>}
            </OptionCard>
          </RadioGroup>
        </div>
        <p className='flex items-center gap-1.5 type-caption text-muted-foreground'>
          <Lock aria-hidden='true' className='size-[13px]' />
          ACCOUNTADMIN cannot be copied.
        </p>
        {createError && <p role="alert" className="type-body text-status-danger">{createError}</p>}
        <DialogFooter>
          <Button
            variant='ghost'
            onClick={() => onOpenChange(false)}
            disabled={submitting}
          >
            Cancel
          </Button>
          <Button onClick={() => void handleCreate()} disabled={submitting || (startFrom === 'nested' && !nestedRole)}>
            {submitting ? 'Creating...' : 'Create role'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// 43c Add privilege
// ---------------------------------------------------------------------------

export function AddPrivilegeDialog({
  role,
  open,
  onOpenChange,
  onDone,
}: {
  role: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onDone: () => void | Promise<void>
}) {
  const [objectType, setObjectType] = useState<GrantObject>('Table')
  const [catalog, setCatalog] = useState('default_catalog')
  const choices: readonly string[] = grantPrivileges[objectType]
  const [database, setDatabase] = useState('')
  const [table, setTable] = useState('')
  const [privileges, setPrivileges] = useState<string[]>(['SELECT'])
  const [submitting, setSubmitting] = useState(false)

  const catalogs = useQuery({
    queryKey: ['roles', 'catalogs'],
    queryFn: () => api.get<{ catalogs: { name: string }[] }>('/explorer/catalogs'),
    enabled: open && objectType === 'Catalog',
  })
  const databases = useQuery({
    queryKey: ['roles', 'databases'],
    queryFn: () => api.get<{ databases: string[] }>('/users/databases'),
    enabled: open,
  })
  const tables = useQuery({
    queryKey: ['roles', 'tables', database],
    queryFn: () =>
      api.get<{ tables: Array<string | { name: string }> }>(
        `/users/databases/${encodeURIComponent(database)}/tables`
      ),
    enabled: open && Boolean(database),
  })
  const tableOptions = (tables.data?.tables ?? []).map((entry) =>
    typeof entry === 'string' ? entry : entry.name
  )

  const target = objectType === 'Catalog' ? catalog : objectType === 'Database' ? database
    : database && table ? `${database}.${table}` : ''
  const statement = target && privileges.length
    ? `GRANT ${choices.filter((p) => privileges.includes(p)).join(', ')} ON ${objectType.toUpperCase()} ${target} TO ROLE ${role};` : ''

  function reset() {
    setObjectType('Table')
    setCatalog('default_catalog')
    setDatabase('')
    setTable('')
    setPrivileges(['SELECT'])
  }

  async function handleAdd() {
    if (!target || privileges.length === 0) {
      toast.error('Pick an object and at least one privilege')
      return
    }
    setSubmitting(true)
    const granted: string[] = []
    try {
      for (const privilege of choices.filter((p) =>
        privileges.includes(p)
      )) {
        await api.post(roleUrl(role, '/privileges'), {
          privilege,
          scope: objectType.toUpperCase(),
          selector_mode: 'specific',
          catalog: objectType === 'Catalog' ? catalog : 'default_catalog',
          database: objectType === 'Catalog' ? null : database,
          object_name: objectType === 'Table' ? table : null,
        })
        granted.push(privilege)
      }
      toast.success(
        granted.length === 1 ? 'Privilege added' : `${granted.length} privileges added`
      )
      reset()
      onOpenChange(false)
      await onDone()
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Failed to add privilege'
      toast.error(granted.length ? `Added ${granted.join(', ')}. ${message}` : message)
      if (granted.length) await onDone()
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !submitting) reset()
        onOpenChange(next)
      }}
    >
      <DialogContent placement='top' className='top-20 sm:max-w-[560px]'>
        <DialogTitleRow
          title={`Add privilege to ${role}`}
          description='Lets members use an object. Data Access rules still filter and mask what they see.'
        />
        <fieldset className='space-y-1.5'>
          <legend className='type-caption text-muted-foreground'>Object type</legend>
          <div className='inline-flex flex-wrap items-center rounded-md border bg-subtle p-0.5'>
            {(['Table', 'Database', 'Stage', 'Catalog', 'Semantic view'] as const).map((type) => {
              if (type === 'Stage' || type === 'Semantic view') {
                return <Tooltip key={type}>
                  <TooltipTrigger asChild>
                    <span tabIndex={0} aria-label={`${type} unavailable. ${unavailableObjects[type]}`}>
                      <button type='button' disabled className='px-2.5 py-1 type-caption text-muted-foreground'>{type}</button>
                    </span>
                  </TooltipTrigger>
                  <TooltipContent>{unavailableObjects[type]}</TooltipContent>
                </Tooltip>
              }
              return <button type='button' key={type} aria-pressed={objectType === type}
                className={cn('rounded px-2.5 py-1 type-caption', objectType === type && 'bg-surface text-foreground shadow-sm')}
                onClick={() => { setObjectType(type); setPrivileges([grantPrivileges[type][0]]) }}>{type}</button>
            })}
          </div>
        </fieldset>
        {objectType === 'Catalog' ? <div className='flex flex-col gap-1.5'>
          <Label>Catalog</Label>
          <Select value={catalog} onValueChange={setCatalog}>
            <SelectTrigger aria-label='Catalog'><SelectValue /></SelectTrigger>
            <SelectContent>{catalogs.data?.catalogs.map(c => <SelectItem key={c.name} value={c.name}>{c.name}</SelectItem>)}</SelectContent>
          </Select>
        </div> : (
        <div className='grid gap-3 sm:grid-cols-2'>
          <div className='flex flex-col gap-1.5'>
            <Label>Database</Label>
            <Select
              value={database}
              onValueChange={(value) => {
                setDatabase(value)
                setTable('')
              }}
            >
              <SelectTrigger className='w-full' aria-label='Database'>
                <SelectValue placeholder='Pick a database' />
              </SelectTrigger>
              <SelectContent>
                {(databases.data?.databases ?? []).map((item) => (
                  <SelectItem key={item} value={item}>
                    {item}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {objectType === 'Table' && <div className='flex flex-col gap-1.5'>
            <Label>Table</Label>
            <Select value={table} onValueChange={setTable} disabled={!database}>
              <SelectTrigger className='w-full' aria-label='Table'>
                <SelectValue placeholder='Pick a table' />
              </SelectTrigger>
              <SelectContent>
                {tableOptions.map((item) => (
                  <SelectItem key={item} value={item}>
                    {item}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>}
        </div>)}
        <div className='flex flex-col gap-1.5'>
          <Label id='privilege-choices'>Privileges</Label>
          <div
            role='group'
            aria-labelledby='privilege-choices'
            className='grid grid-cols-2 rounded-lg border border-border p-1 sm:grid-cols-3'
          >
            {choices.map((privilege) => (
              <label
                key={privilege}
                className='flex h-[38px] cursor-pointer items-center gap-2 rounded-sm px-2'
              >
                <Checkbox
                  checked={privileges.includes(privilege)}
                  onCheckedChange={(value) =>
                    setPrivileges((current) =>
                      value === true
                        ? [...current, privilege]
                        : current.filter((item) => item !== privilege)
                    )
                  }
                />
                <span className='type-mono text-foreground'>{privilege}</span>
              </label>
            ))}
          </div>
        </div>
        <div className='flex items-center justify-between gap-4'>
          <div className='space-y-0.5'>
            <Label htmlFor='members-can-grant'>Members can grant this to others</Label>
            <p id='members-can-grant-help' className='type-caption text-muted-foreground'>
              Only security administrators can grant privileges today.
            </p>
          </div>
          <Switch id='members-can-grant' checked={false} disabled aria-describedby='members-can-grant-help' />
        </div>
        {statement ? (
          <div className='flex flex-col gap-0.5 rounded-md border border-border bg-subtle px-2.5 py-2'>
            <span className='type-caption text-muted-foreground'>
              Equivalent to
            </span>
            <code className='type-mono break-all text-foreground'>{statement}</code>
          </div>
        ) : null}
        <DialogFooter>
          <Button
            variant='ghost'
            onClick={() => onOpenChange(false)}
            disabled={submitting}
          >
            Cancel
          </Button>
          <Button
            onClick={() => void handleAdd()}
            disabled={submitting || !target || privileges.length === 0}
          >
            {submitting
              ? 'Adding...'
              : privileges.length > 1
                ? `Add ${privileges.length} privileges`
                : 'Add privilege'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Add members and nest a role: one searchable checkbox picker
// ---------------------------------------------------------------------------

type PickItem = { value: string; label: string; sub?: string; avatar?: boolean }

function PickerDialog({
  open,
  onOpenChange,
  title,
  description,
  searchLabel,
  items,
  emptyText,
  submitLabel,
  footnote,
  statement,
  onSubmit,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description: string
  searchLabel: string
  items: PickItem[]
  emptyText: string
  submitLabel: (count: number) => string
  footnote: string
  statement?: (selected: string[]) => string
  onSubmit: (selected: string[]) => Promise<void>
}) {
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [submitting, setSubmitting] = useState(false)
  const query = search.trim().toLowerCase()
  const shown = useMemo(
    () =>
      query
        ? items.filter((item) =>
            `${item.label} ${item.sub ?? ''}`.toLowerCase().includes(query)
          )
        : items,
    [items, query]
  )

  function close() {
    setSearch('')
    setSelected([])
    onOpenChange(false)
  }

  async function handleSubmit() {
    setSubmitting(true)
    try {
      await onSubmit(selected)
      close()
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent className='sm:max-w-[500px]'>
        <DialogTitleRow title={title} description={description} />
        <div className='relative'>
          <Search
            aria-hidden='true'
            className='pointer-events-none absolute start-2.5 top-1/2 size-[13px] -translate-y-1/2 text-muted-foreground'
          />
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={searchLabel}
            aria-label={searchLabel}
            className='ps-8'
          />
        </div>
        <div
          role='group'
          aria-label={title}
          className='max-h-[240px] overflow-y-auto rounded-lg border border-border p-1'
        >
          {shown.length === 0 ? (
            <p className='px-2 py-2 type-body text-muted-foreground'>
              {items.length === 0 ? emptyText : 'Nothing matches the search.'}
            </p>
          ) : (
            shown.map((item) => (
              <label
                key={item.value}
                className={cn(
                  'flex cursor-pointer items-center gap-2 rounded-sm px-2 hover:bg-muted',
                  item.sub ? 'h-10' : 'h-7'
                )}
              >
                <Checkbox
                  checked={selected.includes(item.value)}
                  onCheckedChange={(value) =>
                    setSelected((current) =>
                      value === true
                        ? [...current, item.value]
                        : current.filter((entry) => entry !== item.value)
                    )
                  }
                />
                {item.avatar ? (
                  <InitialsAvatar name={item.label} />
                ) : (
                  <UserCog
                    aria-hidden='true'
                    className='size-3.5 text-muted-foreground'
                  />
                )}
                <span className='flex min-w-0 flex-col'>
                  <span
                    className={cn(
                      'truncate text-foreground',
                      item.avatar ? 'type-body' : 'type-mono'
                    )}
                  >
                    {item.label}
                  </span>
                  {item.sub ? (
                    <span className='truncate type-caption text-muted-foreground'>
                      {item.sub}
                    </span>
                  ) : null}
                </span>
              </label>
            ))
          )}
        </div>
        {statement && selected.length ? (
          <SqlBox sql={statement(selected)} />
        ) : null}
        <p className='flex items-center gap-1.5 type-caption text-muted-foreground'>
          <ShieldCheck aria-hidden='true' className='size-[13px]' />
          {footnote}
        </p>
        <DialogFooter>
          <Button variant='ghost' onClick={close} disabled={submitting}>
            Cancel
          </Button>
          <Button
            onClick={() => void handleSubmit()}
            disabled={submitting || selected.length === 0}
          >
            {submitLabel(selected.length)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Runs one request per pick and names the first refusal. */
async function runEach(
  picks: string[],
  run: (pick: string) => Promise<unknown>,
  done: string,
  onDone: () => void | Promise<void>
) {
  const ok: string[] = []
  try {
    for (const pick of picks) {
      await run(pick)
      ok.push(pick)
    }
    toast.success(done)
    await onDone()
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The change failed'
    toast.error(ok.length ? `Done for ${ok.join(', ')}. ${message}` : message)
    if (ok.length) await onDone()
    throw error
  }
}

export function AddMembersDialog({
  role,
  open,
  onOpenChange,
  users,
  onDone,
}: {
  role: string
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Users who do not hold the role yet. */
  users: Array<{ username: string; host: string }>
  onDone: () => void | Promise<void>
}) {
  return (
    <PickerDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Add members to ${role}`}
      description={`They can switch to ${role} from the role menu.`}
      searchLabel='Search people'
      items={users.map((user) => ({
        value: `${user.username}@@${user.host}`,
        label: user.username,
        sub: user.host === '%' ? undefined : user.host,
        avatar: true,
      }))}
      emptyText='Everyone already holds this role.'
      submitLabel={(count) =>
        count > 1 ? `Add ${count} members` : 'Add member'
      }
      footnote='What each role can see is decided by Data Access rules.'
      onSubmit={(picks) =>
        runEach(
          picks,
          (pick) => {
            const [username, host] = pick.split('@@')
            return api.post(roleUrl(role, '/members'), {
              member_type: 'user',
              member_name: username,
              host,
            })
          },
          picks.length === 1 ? 'Member added' : `${picks.length} members added`,
          onDone
        )
      }
    />
  )
}

export function NestRoleDialog({
  role,
  open,
  onOpenChange,
  roles,
  onDone,
}: {
  role: string
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Roles that can be nested in this one. */
  roles: string[]
  onDone: () => void | Promise<void>
}) {
  return (
    <PickerDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Nest a role in ${role}`}
      description={`Record a role as nested in ${role}. Ranger checks each role’s data access separately.`}
      searchLabel='Search roles'
      items={roles.map((name) => ({ value: name, label: name }))}
      emptyText='There is no other role to nest.'
      submitLabel={(count) => (count > 1 ? `Nest ${count} roles` : 'Nest role')}
      footnote='ACCOUNTADMIN cannot be nested.'
      statement={(picks) =>
        picks.map((pick) => `GRANT ${pick} TO ROLE ${role};`).join('\n')
      }
      onSubmit={(picks) =>
        runEach(
          picks,
          (pick) =>
            api.post(roleUrl(pick, '/members'), {
              member_type: 'role',
              member_name: role,
            }),
          picks.length === 1 ? 'Role nested' : `${picks.length} roles nested`,
          onDone
        )
      }
    />
  )
}
