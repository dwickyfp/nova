/**
 * Add privilege on the LakeSpace engine (frame 43c, RULES 9a). The engine
 * grants on its own object kinds, and on ALL or FUTURE objects of a kind in a
 * database or schema, so this form offers those. Each privilege runs as one GRANT
 * on the caller's session; the "Runs" box shows those statements exactly.
 */
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogFooter } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { DialogTitleRow } from '@/features/monitoring/components/lake-overlays'
import { api } from '@/lib/api-client'
import { cn } from '@/lib/utils'
import { grantStatement, KINDS, PRIVILEGES, SCOPED, WHOLE_DATABASE, type Kind, type LakeSpaceGrant, type Reach } from './lakespace-privileges'

type Catalogs = { catalogs: { name: string; databases: string[] }[] }
type Objects = { tables?: { name: string }[]; views?: { name: string }[]; materialized_views?: { name: string }[] }

function Chips<T extends string>({ legend, items, value, onChange }: {
  legend: string; items: { value: T; label: string }[]; value: T; onChange: (value: T) => void
}) {
  return (
    <fieldset className='space-y-1.5'>
      <legend className='type-caption text-muted-foreground'>{legend}</legend>
      <div className='inline-flex flex-wrap items-center rounded-md border bg-subtle p-0.5'>
        {items.map((item) => (
          <button type='button' key={item.value} aria-pressed={value === item.value}
            className={cn('rounded px-2.5 py-1 type-caption', value === item.value && 'bg-surface text-foreground shadow-sm')}
            onClick={() => onChange(item.value)}>{item.label}</button>
        ))}
      </div>
    </fieldset>
  )
}

export function LakeSpacePrivilegeDialog({ role, open, onOpenChange, onDone }: {
  role: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onDone: () => void | Promise<void>
}) {
  const [kind, setKind] = useState<Kind>(KINDS[0])
  const [reach, setReach] = useState<Reach>('one')
  const [database, setDatabase] = useState('')
  const [schema, setSchema] = useState('')
  const [name, setName] = useState('')
  const [privileges, setPrivileges] = useState<string[]>(['SELECT'])
  const [grantable, setGrantable] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  const catalogs = useQuery({
    queryKey: ['roles', 'lakespace-databases'],
    queryFn: () => api.get<Catalogs>('/explorer/catalogs'),
    enabled: open,
  })
  const listsObjects = reach === 'one' && (kind.scope === 'TABLE' || kind.scope === 'VIEW')
  const objects = useQuery({
    queryKey: ['roles', 'lakespace-objects', database, schema],
    queryFn: () => api.get<Objects>(
      `/explorer/databases/${encodeURIComponent(schema)}?catalog=${encodeURIComponent(database)}`),
    enabled: open && listsObjects && Boolean(database && schema),
  })
  const names = kind.scope === 'TABLE'
    ? (objects.data?.tables ?? []).map((item) => item.name)
    : [...(objects.data?.views ?? []), ...(objects.data?.materialized_views ?? [])].map((item) => item.name)

  const schemas = catalogs.data?.catalogs.find((item) => item.name === database)?.databases ?? []
  const choices = PRIVILEGES[kind.scope]
  const scoped = SCOPED.has(kind.scope)
  const wholeDatabase = reach !== 'one' && schema === WHOLE_DATABASE
  const needsSchema = kind.scope !== 'CATALOG'
  // One model may have no schema: it is found by name in the database, or by its ID.
  const anySchema = kind.scope === 'MODEL' && reach === 'one'
  const needsName = reach === 'one' && kind.scope !== 'CATALOG' && kind.scope !== 'DATABASE'
  const ready = Boolean(database) && (!needsSchema || anySchema || Boolean(schema)) && (!needsName || Boolean(name.trim()))
  const chosen = choices.filter((privilege) => privileges.includes(privilege))
  const grants: LakeSpaceGrant[] = ready ? chosen.map((privilege) => ({
    privilege,
    scope: reach === 'one' ? kind.scope : `${reach} ${kind.scope}`,
    selector_mode: 'specific',
    catalog: database,
    database: kind.scope === 'CATALOG' || wholeDatabase || (anySchema && (!schema || schema === WHOLE_DATABASE)) ? null : schema,
    object_name: needsName ? name.trim() : null,
    with_grant_option: grantable,
  })) : []

  function choose(next: Kind) {
    setKind(next)
    setReach('one')
    setName('')
    if (schema === WHOLE_DATABASE) setSchema('')
    setPrivileges([PRIVILEGES[next.scope][0]])
  }

  function reset() {
    choose(KINDS[0])
    setDatabase('')
    setSchema('')
    setGrantable(false)
  }

  async function handleAdd() {
    if (!grants.length) {
      toast.error('Pick an object and at least one privilege')
      return
    }
    setSubmitting(true)
    const granted: string[] = []
    try {
      for (const grant of grants) {
        await api.post(`/users/roles/${encodeURIComponent(role)}/privileges`, grant)
        granted.push(grant.privilege)
      }
      toast.success(granted.length === 1 ? 'Privilege added' : `${granted.length} privileges added`)
      reset()
      onOpenChange(false)
      await onDone()
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to add privilege'
      toast.error(granted.length ? `Added ${granted.join(', ')}. ${message}` : message)
      if (granted.length) await onDone()
    } finally {
      setSubmitting(false)
    }
  }

  const label = kind.label.toLowerCase()
  return (
    <Dialog open={open} onOpenChange={(next) => {
      if (!next && !submitting) reset()
      onOpenChange(next)
    }}>
      <DialogContent placement='top' className='top-20 sm:max-w-[560px]'>
        <DialogTitleRow title={`Add privilege to ${role}`}
          description='Lets members use an object. Data Access rules still filter and mask what they see.' />
        <Chips legend='Object type' value={kind.scope} onChange={(scope) => choose(KINDS.find((item) => item.scope === scope)!)}
          items={KINDS.map((item) => ({ value: item.scope, label: item.label }))} />
        {scoped ? <Chips legend='Applies to' value={reach} onChange={(next) => { setReach(next); setName('') }}
          items={[{ value: 'one', label: `One ${label}` }, { value: 'ALL', label: `All ${kind.plural}` },
            { value: 'FUTURE', label: `Future ${kind.plural}` }]} /> : null}
        <div className='grid gap-3 sm:grid-cols-2'>
          <div className='flex flex-col gap-1.5'>
            <Label>Database</Label>
            <Select value={database} onValueChange={(value) => { setDatabase(value); setSchema(''); setName('') }}>
              <SelectTrigger className='w-full' aria-label='Database'><SelectValue placeholder='Pick a database' /></SelectTrigger>
              <SelectContent>
                {(catalogs.data?.catalogs ?? []).map((item) => <SelectItem key={item.name} value={item.name}>{item.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          {needsSchema ? <div className='flex flex-col gap-1.5'>
            <Label>Schema</Label>
            <Select value={schema} onValueChange={(value) => { setSchema(value); setName('') }} disabled={!database}>
              <SelectTrigger className='w-full' aria-label='Schema'><SelectValue placeholder='Pick a schema' /></SelectTrigger>
              <SelectContent>
                {reach !== 'one' ? <SelectItem value={WHOLE_DATABASE}>Every schema in the database</SelectItem> : null}
                {anySchema ? <SelectItem value={WHOLE_DATABASE}>Any schema</SelectItem> : null}
                {schemas.map((item) => <SelectItem key={item} value={item}>{item}</SelectItem>)}
              </SelectContent>
            </Select>
          </div> : null}
          {needsName ? <div className='flex flex-col gap-1.5 sm:col-span-2'>
            <Label htmlFor='lakespace-privilege-object'>{kind.label}</Label>
            {listsObjects && names.length ? (
              <Select value={name} onValueChange={setName} disabled={!schema}>
                <SelectTrigger id='lakespace-privilege-object' className='w-full' aria-label={kind.label}>
                  <SelectValue placeholder={`Pick a ${label}`} />
                </SelectTrigger>
                <SelectContent>{names.map((item) => <SelectItem key={item} value={item}>{item}</SelectItem>)}</SelectContent>
              </Select>
            ) : (
              <Input id='lakespace-privilege-object' value={name} disabled={anySchema ? !database : !schema}
                placeholder={anySchema ? "The model's name or ID" : `The ${label}'s name`}
                onChange={(event) => setName(event.target.value)} />
            )}
          </div> : null}
        </div>
        <div className='flex flex-col gap-1.5'>
          <Label id='lakespace-privilege-choices'>Privileges</Label>
          <div role='group' aria-labelledby='lakespace-privilege-choices'
            className='grid grid-cols-2 rounded-lg border border-border p-1 sm:grid-cols-3'>
            {choices.map((privilege) => (
              <label key={privilege} className='flex h-[38px] cursor-pointer items-center gap-2 rounded-sm px-2'>
                <Checkbox checked={privileges.includes(privilege)} onCheckedChange={(value) =>
                  setPrivileges((current) => value === true ? [...current, privilege] : current.filter((item) => item !== privilege))} />
                <span className='type-mono text-foreground'>{privilege}</span>
              </label>
            ))}
          </div>
        </div>
        <div className='flex items-center justify-between gap-4'>
          <Label htmlFor='lakespace-members-can-grant'>Members can grant this to others</Label>
          <Switch id='lakespace-members-can-grant' checked={grantable} onCheckedChange={setGrantable} />
        </div>
        {grants.length ? (
          <div className='flex flex-col gap-0.5 rounded-md border border-border bg-subtle px-2.5 py-2'>
            <span className='type-caption text-muted-foreground'>Runs</span>
            {grants.map((grant) => (
              <code key={grant.privilege} className='type-mono break-all text-foreground'>{grantStatement(role, grant)}</code>
            ))}
          </div>
        ) : null}
        {reach !== 'one' ? (
          <p className='type-caption text-muted-foreground'>
            All and Future both cover every {label} in the {wholeDatabase ? 'database' : 'schema'}, including ones created later.
          </p>
        ) : null}
        <DialogFooter>
          <Button variant='ghost' onClick={() => onOpenChange(false)} disabled={submitting}>Cancel</Button>
          <Button onClick={() => void handleAdd()} disabled={submitting || grants.length === 0}>
            {submitting ? 'Adding...' : grants.length > 1 ? `Add ${grants.length} privileges` : 'Add privilege'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
