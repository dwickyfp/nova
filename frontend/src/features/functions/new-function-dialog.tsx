import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronDown, Play, Plus, X } from 'lucide-react'
import { api, ApiError } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import type { QueryResponse } from '@/features/workspaces/types'
import { fetchCreatableDatabases } from './api'

/** Types the form offers; a VARCHAR needs a length, so the label maps to one. */
export const FUNCTION_TYPES: Array<[label: string, sql: string]> = [
  ['VARCHAR', 'VARCHAR(65533)'],
  ['INT', 'INT'],
  ['BIGINT', 'BIGINT'],
  ['DOUBLE', 'DOUBLE'],
  ['DECIMAL', 'DECIMAL(38,9)'],
  ['BOOLEAN', 'BOOLEAN'],
  ['DATE', 'DATE'],
  ['DATETIME', 'DATETIME'],
]
const sqlType = (label: string) => FUNCTION_TYPES.find(([name]) => name === label)?.[1] ?? label

export type FunctionArgument = { name: string; type: string; sample: string }

export type NewFunction = {
  name: string
  database: string
  language: 'sql' | 'python'
  args: FunctionArgument[]
  returns: string
  callers: string[]
  body: string
}

/** Text and dates are written in quotes in a call. */
const quoted = (type: string) => ['VARCHAR', 'DATE', 'DATETIME'].includes(type)
const quote = (value: string) => `'${value.replace(/'/g, "''")}'`
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

/** A sample value of the given type, used until the person types their own. */
export function sampleFor(type: string): string {
  if (type === 'DATE') return new Date().toISOString().slice(0, 10)
  if (type === 'DATETIME') return new Date().toISOString().slice(0, 19).replace('T', ' ')
  if (type === 'BOOLEAN') return 'true'
  if (type === 'VARCHAR') return 'text'
  return '1'
}

/** Problems that stop the form from writing the statement, or null. */
export function functionProblem(fn: NewFunction): string | null {
  if (!IDENTIFIER.test(fn.name)) return 'Name the function with letters, numbers and underscores.'
  if (!fn.database) return 'Choose a database.'
  if (fn.args.some((arg) => !IDENTIFIER.test(arg.name))) return 'Name each argument with letters, numbers and underscores.'
  if (!fn.body.trim()) return 'Write the body.'
  return null
}

/** The argument types of the signature, as GRANT and DROP name the function. */
export function functionSignature(fn: Pick<NewFunction, 'database' | 'name' | 'args'>): string {
  return `${fn.database}.${fn.name}(${fn.args.map((arg) => sqlType(arg.type)).join(', ')})`
}

/**
 * CREATE FUNCTION, then one GRANT USAGE per role that may call it. The grants
 * go through the same governed grant path as any other GRANT in a SQL file.
 */
export function buildFunctionSql(fn: NewFunction): string {
  const qualified = `${fn.database}.${fn.name}`
  const returns = sqlType(fn.returns)
  const create =
    fn.language === 'sql'
      ? `CREATE FUNCTION ${qualified}(${fn.args.map((arg) => `${arg.name} ${sqlType(arg.type)}`).join(', ')})\nRETURNS CAST((\n  ${fn.body.trim().replace(/\n/g, '\n  ')}\n) AS ${returns});`
      : `CREATE FUNCTION ${functionSignature(fn)}\nRETURNS ${returns}\nPROPERTIES ("symbol" = "${fn.name}", "type" = "Python", "file" = "inline")\nAS $$\n${fn.body.trim()}\n$$;`
  const grants = fn.callers.map((role) => `GRANT USAGE ON FUNCTION ${functionSignature(fn)} TO ROLE ${role};`)
  return [create, ...grants].join('\n\n')
}

/** A SELECT that evaluates a SQL body with the sample values, without creating anything. */
export function sampleSql(fn: NewFunction): string {
  const columns = fn.args.map((arg) => `CAST(${quote(arg.sample)} AS ${sqlType(arg.type)}) AS ${arg.name}`)
  const from = columns.length ? `\nFROM (SELECT ${columns.join(', ')}) AS sample` : ''
  return `SELECT CAST((${fn.body.trim()}) AS ${sqlType(fn.returns)}) AS result${from}`
}

const blank = (): NewFunction => ({
  name: '',
  database: '',
  language: 'sql',
  args: [{ name: 'value', type: 'VARCHAR', sample: sampleFor('VARCHAR') }],
  returns: 'VARCHAR',
  callers: [],
  body: '',
})

function TypeSelect({ value, onChange, label, id }: { value: string; onChange: (value: string) => void; label?: string; id?: string }) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger id={id} aria-label={label} className='w-full'>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {FUNCTION_TYPES.map(([name]) => (
          <SelectItem key={name} value={name}>
            {name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/**
 * Frame 07b: a form that writes CREATE FUNCTION and the GRANT USAGE statements
 * for the roles that may call it, and opens them in a SQL file to run. Who can
 * call it lists only roles the active role may grant to: every role but
 * ACCOUNTADMIN for a security administrator, none otherwise.
 */
export function NewFunctionDialog({
  open,
  onOpenChange,
  database,
  onOpenSql,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  database?: string
  onOpenSql: (sql: string, name: string) => void
}) {
  const activeRole = useAuthStore((state) => state.auth.user?.activeRole ?? null)
  const epoch = useAuthStore((state) => state.securityEpoch)
  const [fn, setFn] = useState<NewFunction>(blank)
  const [result, setResult] = useState<{ value: string } | { error: string } | null>(null)
  const [testing, setTesting] = useState(false)

  const databases = useQuery({
    queryKey: ['functions', 'creatable-databases', epoch],
    queryFn: fetchCreatableDatabases,
    enabled: open,
  })
  const roles = useQuery({
    queryKey: ['functions', 'grantable-roles', epoch],
    queryFn: () => api.get<{ roles: Array<{ name: string }> }>('/access-control/roles'),
    enabled: open,
    retry: false,
  })
  const grantable = (roles.data?.roles ?? []).map((role) => role.name).filter((name) => name.toUpperCase() !== 'ACCOUNTADMIN')
  const cannotGrant = roles.error instanceof ApiError && roles.error.status === 403

  useEffect(() => {
    if (open) setFn({ ...blank(), database: database ?? '' })
    setResult(null)
  }, [open, database])

  const patch = (change: Partial<NewFunction>) => {
    setFn((current) => ({ ...current, ...change }))
    setResult(null)
  }
  const setArg = (index: number, change: Partial<FunctionArgument>) =>
    patch({ args: fn.args.map((arg, i) => (i === index ? { ...arg, ...change } : arg)) })
  const problem = functionProblem(fn)

  const test = async () => {
    setTesting(true)
    try {
      const [answer] = await api.post<QueryResponse[]>('/query/execute', { sql: sampleSql(fn), database: fn.database })
      if (!answer?.success) setResult({ error: answer?.error || 'The body could not run with these values.' })
      else {
        const value = answer.rows?.[0]?.[0]
        setResult({ value: value === null || value === undefined ? 'NULL' : typeof value === 'string' ? quote(value) : String(value) })
      }
    } catch (caught) {
      setResult({ error: caught instanceof Error ? caught.message : 'The body could not run with these values.' })
    } finally {
      setTesting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent placement='top' className='top-[60px] max-h-[calc(100%-80px)] gap-0 overflow-y-auto p-0 sm:max-w-[720px]'>
        <DialogHeader className='px-5 pt-[18px] pb-3'>
          <DialogTitle>New function</DialogTitle>
          <DialogDescription>Callable from any query by the roles you allow.</DialogDescription>
        </DialogHeader>
        <div className='flex flex-col gap-3.5 px-5 pb-4'>
          <div className='grid gap-3 sm:grid-cols-[minmax(0,1fr)_180px_auto]'>
            <div className='flex flex-col gap-1.5'>
              <Label htmlFor='fn-name' className='type-caption text-ink-secondary'>Name</Label>
              <Input id='fn-name' className='h-7' value={fn.name} onChange={(e) => patch({ name: e.target.value })} placeholder='fiscal_week' autoComplete='off' />
            </div>
            <div className='flex flex-col gap-1.5'>
              <Label htmlFor='fn-database' className='type-caption text-ink-secondary'>Database</Label>
              <Select value={fn.database} onValueChange={(value) => patch({ database: value })}>
                <SelectTrigger id='fn-database' className='w-full'>
                  <SelectValue placeholder='Choose a database' />
                </SelectTrigger>
                <SelectContent>
                  {[...new Set([...(fn.database ? [fn.database] : []), ...(databases.data ?? [])])].map((name) => (
                    <SelectItem key={name} value={name}>
                      {name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className='flex flex-col gap-1.5'>
              <span id='fn-language' className='type-caption text-ink-secondary'>Language</span>
              <Tabs value={fn.language} onValueChange={(value) => patch({ language: value as NewFunction['language'] })}>
                <TabsList indicatorVariant='pill' aria-labelledby='fn-language'>
                  <TabsTrigger value='sql'>SQL</TabsTrigger>
                  <TabsTrigger value='python'>Python</TabsTrigger>
                </TabsList>
              </Tabs>
            </div>
          </div>

          <fieldset className='flex flex-col gap-1.5'>
            <legend className='mb-1.5 type-caption text-ink-secondary'>Arguments</legend>
            {fn.args.map((arg, index) => (
              <div key={index} className='grid grid-cols-[minmax(0,1fr)_minmax(0,160px)_28px] items-center gap-2 sm:grid-cols-[220px_160px_28px]'>
                <Input aria-label={`Argument ${index + 1} name`} className='h-7 font-mono text-[12px]' value={arg.name} onChange={(e) => setArg(index, { name: e.target.value })} autoComplete='off' />
                <TypeSelect label={`Argument ${index + 1} type`} value={arg.type} onChange={(type) => setArg(index, { type, sample: sampleFor(type) })} />
                <Button variant='ghost' size='icon-sm' aria-label={`Remove argument ${index + 1}`} onClick={() => patch({ args: fn.args.filter((_, i) => i !== index) })}>
                  <X />
                </Button>
              </div>
            ))}
            <Button
              variant='link'
              size='sm'
              className='self-start px-0'
              onClick={() => patch({ args: [...fn.args, { name: `arg${fn.args.length + 1}`, type: 'VARCHAR', sample: sampleFor('VARCHAR') }] })}
            >
              <Plus />
              Add argument
            </Button>
          </fieldset>

          <div className='grid gap-3 sm:grid-cols-3'>
            <div className='flex flex-col gap-1.5'>
              <Label htmlFor='fn-returns' className='type-caption text-ink-secondary'>Returns</Label>
              <TypeSelect id='fn-returns' value={fn.returns} onChange={(returns) => patch({ returns })} />
            </div>
            <div className='flex flex-col gap-1.5'>
              <Label htmlFor='fn-owner' className='type-caption text-ink-secondary'>Owner role</Label>
              {/* A function belongs to the role that creates it: the role the SQL file runs as. */}
              <Select value={activeRole ?? ''} disabled>
                <SelectTrigger id='fn-owner' className='w-full'>
                  <SelectValue placeholder='Active role' />
                </SelectTrigger>
                <SelectContent>
                  {activeRole ? <SelectItem value={activeRole}>{activeRole}</SelectItem> : null}
                </SelectContent>
              </Select>
            </div>
            <div className='flex flex-col gap-1.5'>
              <span id='fn-callers' className='type-caption text-ink-secondary'>Who can call it</span>
              <DropdownMenu>
                <DropdownMenuTrigger asChild disabled={!grantable.length}>
                  <Button variant='outline' aria-labelledby='fn-callers' className='h-7 w-full justify-between px-2.5 font-normal'>
                    <span className='truncate'>
                      {fn.callers.length ? fn.callers.join(', ') : cannotGrant ? 'Only the owner role' : 'Choose roles'}
                    </span>
                    <ChevronDown className='size-3.5 text-muted-foreground' />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align='start' className='w-[var(--radix-dropdown-menu-trigger-width)]'>
                  {grantable.map((role) => (
                    <DropdownMenuCheckboxItem
                      key={role}
                      checked={fn.callers.includes(role)}
                      onSelect={(event) => event.preventDefault()}
                      onCheckedChange={(checked) =>
                        patch({ callers: checked ? [...fn.callers, role].sort() : fn.callers.filter((name) => name !== role) })
                      }
                    >
                      {role}
                    </DropdownMenuCheckboxItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
              {cannotGrant ? <p className='type-caption text-muted-foreground'>Granting needs a security administrator role.</p> : null}
            </div>
          </div>

          <div className='flex flex-col gap-1.5'>
            <div className='flex items-center justify-between'>
              <Label htmlFor='fn-body' className='type-caption text-ink-secondary'>Body</Label>
              <span className='type-caption text-muted-foreground'>{fn.language === 'sql' ? 'SQL expression' : 'Python code'}</span>
            </div>
            <Textarea
              id='fn-body'
              value={fn.body}
              onChange={(e) => patch({ body: e.target.value })}
              placeholder={fn.language === 'sql' ? "CONCAT('FY', YEAR(d))" : `def ${fn.name || 'fiscal_week'}(d):\n    return str(d.year)`}
              rows={3}
              className='font-mono text-[12px]'
            />
          </div>

          {fn.language === 'sql' ? (
            <div className='flex flex-wrap items-center gap-0 rounded-lg bg-subtle px-2.5 py-2 font-mono text-[12px] text-foreground'>
              <span>{fn.name || 'function'}(</span>
              {fn.args.map((arg, index) => (
                <span key={index} className='flex items-center'>
                  {quoted(arg.type) ? "'" : null}
                  <input
                    aria-label={`Sample value for ${arg.name}`}
                    value={arg.sample}
                    onChange={(e) => setArg(index, { sample: e.target.value })}
                    size={Math.max(1, arg.sample.length)}
                    className='rounded-sm bg-transparent outline-none focus-visible:ring-2 focus-visible:ring-ring'
                  />
                  {quoted(arg.type) ? "'" : null}
                  {index < fn.args.length - 1 ? ', ' : null}
                </span>
              ))}
              <span>)</span>
              <span className='ms-auto me-2 font-sans type-caption text-muted-foreground'>
                {result === null ? 'Test to see the result' : 'value' in result ? 'returns' : null}
              </span>
              {result && 'value' in result ? <span className='text-success'>{result.value}</span> : null}
              {result && 'error' in result ? <span className='w-full font-sans type-caption text-danger'>{result.error}</span> : null}
            </div>
          ) : null}
          {problem && fn.name ? <p className='type-caption text-muted-foreground'>{problem}</p> : null}
        </div>
        <DialogFooter className='border-t border-border px-5 py-3 sm:justify-between'>
          {fn.language === 'sql' ? (
            <Button variant='outline' size='sm' className='sm:me-auto' disabled={Boolean(problem) || testing} onClick={() => void test()}>
              <Play />
              Test with sample values
            </Button>
          ) : (
            <span />
          )}
          <div className='flex gap-2'>
            <Button variant='ghost' onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              disabled={Boolean(problem)}
              onClick={() => {
                onOpenSql(buildFunctionSql(fn), fn.name)
                onOpenChange(false)
              }}
            >
              Create function
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
