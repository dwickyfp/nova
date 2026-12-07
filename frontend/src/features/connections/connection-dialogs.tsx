import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { cn } from '@/lib/utils'
import {
  createConnection,
  createForeignCatalog,
  createInternalCatalog,
  deleteConnection,
  setConnectionRoles,
  setConnectionCredentials,
  setConnectionWriteCredentials,
  clearConnectionWriteCredentials,
  type ConnectionSummary,
} from './api'
import { SourceTile } from './source-tile'
import {
  CATALOG_SOURCES,
  INTERNAL_CATALOG,
  SOURCES,
  addressComplete,
  needsCredentials,
  sourceFor,
  type SourceDescriptor,
  type SourceType,
} from './sources'

const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const NAME_HINT = 'Use letters, digits, and underscores, starting with a letter.'
/** An internal catalog's name is also its storage folder: lower case only. */
const INTERNAL_NAME_PATTERN = /^[a-z][a-z0-9_]{0,62}$/
const INTERNAL_NAME_HINT =
  'Use lower-case letters, digits, and underscores, starting with a letter (at most 63 characters).'

function errorMessage(err: unknown, fallback: string) {
  return err instanceof Error ? err.message : fallback
}

// ── Shared fields ─────────────────────────────────────────────

type SourceChoice<T extends string> = { type: T; label: string; summary: string }

function SourcePicker<T extends string = SourceType>({
  value,
  onChange,
  idPrefix,
  sources = SOURCES as unknown as SourceChoice<T>[],
}: {
  value: T
  onChange: (value: T) => void
  idPrefix: string
  sources?: readonly SourceChoice<T>[]
}) {
  return (
    <RadioGroup
      value={value}
      onValueChange={(next) => onChange(next as T)}
      aria-label='Source'
      className='flex flex-col gap-2'
    >
      {sources.map((source) => {
        const id = `${idPrefix}-${source.type}`
        const selected = value === source.type
        return (
          <Label
            key={source.type}
            htmlFor={id}
            className={cn(
              'flex min-h-[52px] cursor-pointer items-center gap-3 rounded-xl border border-border px-3.5 py-2 transition-colors hover:bg-subtle',
              selected && 'border-[1.5px] border-lake bg-selected hover:bg-selected'
            )}
          >
            <SourceTile type={source.type} />
            <span className='flex min-w-0 flex-1 flex-col'>
              <span className='type-body-medium text-foreground'>{source.label}</span>
              <span className='type-caption text-ink-secondary'>{source.summary}</span>
            </span>
            <RadioGroupItem id={id} value={source.type} />
          </Label>
        )
      })}
    </RadioGroup>
  )
}

/** "1 Type — 2 Details": where the person is in a two-step dialog. */
function DialogSteps({ step }: { step: 1 | 2 }) {
  const items = ['Type', 'Details']
  return (
    <ol aria-label='Steps' className='flex items-center gap-2'>
      {items.map((label, index) => {
        const number = index + 1
        const done = number < step
        const current = number === step
        return (
          <li key={label} className='flex items-center gap-2'>
            {index > 0 ? <span aria-hidden='true' className='h-px w-4 bg-border' /> : null}
            <span
              aria-hidden='true'
              className={cn(
                'flex size-[18px] items-center justify-center rounded-full type-caption tabular-nums',
                current ? 'bg-lake text-primary-foreground' : 'bg-muted text-ink-secondary',
                done && 'bg-transparent text-lake'
              )}
            >
              {done ? <Check className='size-3' /> : number}
            </span>
            <span
              aria-current={current ? 'step' : undefined}
              className={cn('type-caption', current ? 'text-foreground' : 'text-ink-secondary')}
            >
              {label}
            </span>
          </li>
        )
      })}
    </ol>
  )
}

function AddressFields({
  source,
  values,
  onChange,
  idPrefix,
}: {
  source: SourceDescriptor
  values: Record<string, string>
  onChange: (values: Record<string, string>) => void
  idPrefix: string
}) {
  return (
    <div className='grid gap-3 sm:grid-cols-2'>
      {source.fields.map((field) => {
        const id = `${idPrefix}-${field.key}`
        if (field.visible && !field.visible(values)) return null
        if (field.choices) {
          return (
            <div key={field.key} className='space-y-1.5'>
              <Label htmlFor={id}>{field.label}</Label>
              <Select
                value={values[field.key] || field.choices[0]}
                onValueChange={(value) => onChange({ ...values, [field.key]: value })}
              >
                <SelectTrigger id={id}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {field.choices.map((choice) => (
                    <SelectItem key={choice} value={choice}>
                      {choice}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )
        }
        return (
          <div key={field.key} className='space-y-1.5'>
            <Label htmlFor={id}>
              {field.label}
              {field.required ? null : (
                <span className='text-muted-foreground'> (optional)</span>
              )}
            </Label>
            <Input
              id={id}
              value={values[field.key] ?? ''}
              onChange={(e) => onChange({ ...values, [field.key]: e.target.value })}
              placeholder={field.placeholder}
              inputMode={field.numeric ? 'numeric' : undefined}
              autoComplete='off'
              spellCheck={false}
            />
            {field.hint ? <p className='type-caption text-muted-foreground'>{field.hint}</p> : null}
          </div>
        )
      })}
    </div>
  )
}

function CredentialFields({
  source,
  username,
  password,
  onUsername,
  onPassword,
  idPrefix,
}: {
  source: SourceDescriptor
  username: string
  password: string
  onUsername: (value: string) => void
  onPassword: (value: string) => void
  idPrefix: string
}) {
  return (
    <div className='space-y-1.5'>
      <div className='grid gap-3 sm:grid-cols-2'>
        <div className='space-y-1.5'>
          <Label htmlFor={`${idPrefix}-username`}>{source.usernameLabel}</Label>
          <Input
            id={`${idPrefix}-username`}
            value={username}
            onChange={(e) => onUsername(e.target.value)}
            autoComplete='off'
            spellCheck={false}
          />
        </div>
        <div className='space-y-1.5'>
          <Label htmlFor={`${idPrefix}-password`}>{source.passwordLabel}</Label>
          <Input
            id={`${idPrefix}-password`}
            type='password'
            value={password}
            onChange={(e) => onPassword(e.target.value)}
            autoComplete='new-password'
          />
        </div>
      </div>
      {source.passwordHint ? (
        <p className='type-caption text-muted-foreground'>{source.passwordHint}</p>
      ) : null}
    </div>
  )
}

// ── Add connection ────────────────────────────────────────────

type CredentialMode = 'enter' | 'reference'

/**
 * Register a source. The address and credentials are entered here once and
 * never shown again: the server returns only the connection's name and type.
 */
export function AddConnectionDialog({
  open,
  onOpenChange,
  onCreated,
  initialType,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated?: (connection: ConnectionSummary) => void
  /** The source chosen before the dialog opened ("Add another source"). */
  initialType?: SourceType
}) {
  const [name, setName] = useState('')
  const [type, setType] = useState<SourceType>('postgres')
  const [address, setAddress] = useState<Record<string, string>>({})
  const [mode, setMode] = useState<CredentialMode>('enter')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [secretRef, setSecretRef] = useState('')
  const [comment, setComment] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [step, setStep] = useState<1 | 2>(1)

  // A source picked before opening ("Add another source") skips the type step.
  useEffect(() => {
    if (open && initialType) {
      setType(initialType)
      setStep(2)
    }
  }, [open, initialType])

  useEffect(() => {
    if (!open) {
      setStep(1)
      setName('')
      setType('postgres')
      setAddress({})
      setMode('enter')
      setUsername('')
      setPassword('')
      setSecretRef('')
      setComment('')
    }
  }, [open])

  const source = sourceFor(type) ?? SOURCES[0]
  const nameValid = NAME_PATTERN.test(name.trim())
  const withCredentials = needsCredentials(source, address)
  const credentialsReady =
    !withCredentials ||
    (mode === 'enter' ? username.trim() !== '' && password !== '' : secretRef.trim() !== '')
  const ready = nameValid && addressComplete(source, address) && credentialsReady

  const handleCreate = async () => {
    if (!ready) return
    setSubmitting(true)
    try {
      const base = {
        name: name.trim(),
        connector_type: type,
        endpoint: source.toEndpoint(address),
        comment: comment.trim() || undefined,
      }
      const created = await createConnection(
        !withCredentials
          ? base
          : mode === 'enter'
            ? { ...base, credentials: { username: username.trim(), password } }
            : { ...base, secret_ref: secretRef.trim() }
      )
      toast.success(`Connection "${created.name}" added`)
      onOpenChange(false)
      onCreated?.(created)
    } catch (err) {
      toast.error(errorMessage(err, 'Could not add the connection'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='flex max-h-[90vh] flex-col sm:max-w-[540px]'>
        {step === 1 ? (
          <DialogHeader>
            <DialogTitle>New connection</DialogTitle>
            <DialogDescription>
              People query it with their own LakeSpace role. Choose the kind of source.
            </DialogDescription>
          </DialogHeader>
        ) : (
          <DialogHeader className='flex-row items-center gap-3'>
            <SourceTile type={type} />
            <div className='flex min-w-0 flex-col gap-0.5'>
              <DialogTitle>New {source.label} connection</DialogTitle>
              <DialogDescription>
                The address and credentials are stored encrypted and never shown again.
              </DialogDescription>
            </div>
          </DialogHeader>
        )}
        <DialogSteps step={step} />
        {step === 1 ? (
          <SourcePicker
            value={type}
            onChange={(next) => {
              setType(next)
              setAddress({})
            }}
            idPrefix='connection-source'
          />
        ) : (
        <div className='-mx-5 min-h-0 flex-1 space-y-3.5 overflow-y-auto px-5 pb-1'>
          <div className='space-y-1.5'>
            <Label htmlFor='connection-name'>Name</Label>
            <Input
              id='connection-name'
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={`sales_${type}`}
              aria-invalid={name !== '' && !nameValid}
            />
            {name !== '' && !nameValid ? (
              <p className='type-caption text-status-danger'>{NAME_HINT}</p>
            ) : null}
          </div>
          <AddressFields
            source={source}
            values={address}
            onChange={setAddress}
            idPrefix='connection'
          />
          {withCredentials ? (
          <>
          <div className='space-y-1.5'>
            <Label htmlFor='connection-credential-mode'>Credentials</Label>
            <Select value={mode} onValueChange={(value) => setMode(value as CredentialMode)}>
              <SelectTrigger id='connection-credential-mode' className='w-full'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='enter'>Enter them now</SelectItem>
                <SelectItem value='reference'>Use a secret store reference</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {mode === 'enter' ? (
            <CredentialFields
              source={source}
              username={username}
              password={password}
              onUsername={setUsername}
              onPassword={setPassword}
              idPrefix='connection'
            />
          ) : (
            <div className='space-y-1.5'>
              <Label htmlFor='connection-secret-ref'>Secret reference</Label>
              <Input
                id='connection-secret-ref'
                value={secretRef}
                onChange={(e) => setSecretRef(e.target.value)}
                placeholder={`aws://nova/sales-${type}`}
                autoComplete='off'
              />
              <p className='type-caption text-muted-foreground'>
                The name of a secret holding a username and password, not the
                password itself.
              </p>
            </div>
          )}
          </>
          ) : null}
          <div className='space-y-1.5'>
            <Label htmlFor='connection-comment'>
              Description <span className='text-muted-foreground'>(optional)</span>
            </Label>
            <Input
              id='connection-comment'
              value={comment}
              onChange={(e) => setComment(e.target.value)}
            />
          </div>
          <p className='rounded-xl bg-subtle px-3 py-2.5 type-caption text-ink-secondary'>
            {source.catalog
              ? 'Use an account that can only read. Access to each table is still decided by the access policies of the person querying it.'
              : 'After adding it, choose the roles that may load from it. Loads still need write access to their table.'}
          </p>
        </div>
        )}
        <DialogFooter>
          {step === 1 ? (
            <>
              <Button variant='ghost' onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button onClick={() => setStep(2)}>Continue</Button>
            </>
          ) : (
            <>
              <Button variant='ghost' onClick={() => setStep(1)}>
                Back
              </Button>
              <Button onClick={handleCreate} disabled={!ready || submitting}>
                {submitting ? <Loader2 className='animate-spin' /> : null}
                Add connection
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ── Credentials ───────────────────────────────────────────────

/** Replace a connection's credentials. Write-only: nothing is read back. */
export function CredentialsDialog({
  connection,
  onOpenChange,
  onSaved,
  purpose = 'read',
}: {
  connection: ConnectionSummary | null
  onOpenChange: (open: boolean) => void
  onSaved?: () => void
  /** `write`: the separate account notebooks write to this source with. */
  purpose?: 'read' | 'write'
}) {
  const writing = purpose === 'write'
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const source = sourceFor(connection?.connector_type) ?? SOURCES[1]

  useEffect(() => {
    setUsername('')
    setPassword('')
  }, [connection])

  const handleSave = async () => {
    if (!connection || !username.trim() || !password) return
    setSubmitting(true)
    try {
      const save = writing ? setConnectionWriteCredentials : setConnectionCredentials
      await save(connection.name, { username: username.trim(), password })
      toast.success(
        writing
          ? `Notebooks can write through "${connection.name}"`
          : `Credentials for "${connection.name}" saved`
      )
      onOpenChange(false)
      onSaved?.()
    } catch (err) {
      toast.error(errorMessage(err, 'Could not save the credentials'))
    } finally {
      setSubmitting(false)
    }
  }

  const handleRemove = async () => {
    if (!connection) return
    setSubmitting(true)
    try {
      await clearConnectionWriteCredentials(connection.name)
      toast.success(`Notebooks no longer write through "${connection.name}"`)
      onOpenChange(false)
      onSaved?.()
    } catch (err) {
      toast.error(errorMessage(err, 'Could not remove the write credential'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={!!connection} onOpenChange={onOpenChange}>
      <DialogContent className='sm:max-w-lg'>
        <DialogHeader>
          <DialogTitle>{writing ? 'Notebook writes' : 'Enter credentials'}</DialogTitle>
          <DialogDescription>
            {writing
              ? `Notebooks write to ${connection?.name ?? 'this source'} with this account, only where Ranger lets the person write. Use an account limited to the tables notebooks may change. It is stored encrypted and never shown again.`
              : `New credentials for ${connection?.name ?? 'this connection'} replace the current ones. They are stored encrypted and never shown again.`}
          </DialogDescription>
        </DialogHeader>
        <div className='py-2'>
          <CredentialFields
            source={source}
            username={username}
            password={password}
            onUsername={setUsername}
            onPassword={setPassword}
            idPrefix={writing ? 'write-credentials' : 'credentials'}
          />
        </div>
        <DialogFooter>
          {writing && connection?.writable ? (
            <Button
              variant='ghost'
              className='me-auto text-status-danger hover:text-status-danger'
              onClick={handleRemove}
              disabled={submitting}
            >
              Stop notebook writes
            </Button>
          ) : null}
          <Button variant='ghost' onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={handleSave} disabled={!username.trim() || !password || submitting}>
            {submitting ? <Loader2 className='animate-spin' /> : null}
            {writing ? 'Save write account' : 'Save credentials'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ── Add catalog ───────────────────────────────────────────────

const NEW_CONNECTION = '__new__'

type CatalogChoice = SourceType | typeof INTERNAL_CATALOG.type

/**
 * Add a catalog. LakeSpace (internal), the default, takes a name only: the
 * platform's own catalog and storage hold its data. A StarRocks, PostgreSQL,
 * Snowflake, or Iceberg catalog reads another system: reuse a connection of that type,
 * or register one in the same step.
 */
export function AddCatalogDialog({
  open,
  onOpenChange,
  connections,
  initialConnection,
  onCreated,
  onConnectionCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  connections: ConnectionSummary[]
  /** Preselect a connection, and its source type. */
  initialConnection?: string
  onCreated?: (name: string) => void
  /** A connection was registered, even if the catalog then failed. */
  onConnectionCreated?: () => void
}) {
  const [type, setType] = useState<CatalogChoice>(INTERNAL_CATALOG.type)
  const [name, setName] = useState('')
  const [connection, setConnection] = useState(NEW_CONNECTION)
  const [connectionName, setConnectionName] = useState('')
  const [address, setAddress] = useState<Record<string, string>>({})
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [comment, setComment] = useState('')
  const [submitting, setSubmitting] = useState(false)

  const usable = useMemo(
    () =>
      connections.filter(
        (c) =>
          c.has_credentials &&
          CATALOG_SOURCES().some((s) => s.type === sourceFor(c.connector_type)?.type),
      ),
    [connections],
  )
  const ofType = usable.filter((c) => sourceFor(c.connector_type)?.type === type)
  // The connection list can arrive after the dialog opens: until the person
  // picks one, reuse an existing connection of the chosen type.
  const picked = useRef(false)
  const firstOfType = ofType[0]?.name
  useEffect(() => {
    if (open && !picked.current && connection === NEW_CONNECTION && firstOfType) {
      setConnection(firstOfType)
    }
  }, [open, connection, firstOfType])

  useEffect(() => {
    if (!open) return
    const preset = usable.find((c) => c.name === initialConnection)
    const presetType = sourceFor(preset?.connector_type)?.type
    picked.current = false
    setType(presetType ?? INTERNAL_CATALOG.type)
    setConnection(preset ? preset.name : NEW_CONNECTION)
    setName('')
    setConnectionName('')
    setAddress({})
    setUsername('')
    setPassword('')
    setComment('')
    // Reset only when the dialog opens; the connection list may refresh while open.
  }, [open, initialConnection])

  const internal = type === INTERNAL_CATALOG.type
  const source = sourceFor(type) ?? CATALOG_SOURCES()[0]
  const creatingConnection = !internal && connection === NEW_CONNECTION
  const nameValid = (internal ? INTERNAL_NAME_PATTERN : NAME_PATTERN).test(name.trim())
  const connectionNameValue = connectionName.trim() || (nameValid ? `${name.trim()}_conn` : '')
  const connectionNameValid = NAME_PATTERN.test(connectionNameValue)
  const ready =
    nameValid &&
    (!creatingConnection ||
      (connectionNameValid &&
        addressComplete(source, address) &&
        username.trim() !== '' &&
        password !== ''))

  const chooseType = (next: CatalogChoice) => {
    setType(next)
    setAddress({})
    const first = usable.find((c) => sourceFor(c.connector_type)?.type === next)
    setConnection(first ? first.name : NEW_CONNECTION)
  }

  const handleCreateInternal = async () => {
    const catalog = name.trim()
    setSubmitting(true)
    try {
      await createInternalCatalog({ name: catalog })
      toast.success(`Catalog "${catalog}" added`)
      onOpenChange(false)
      onCreated?.(catalog)
    } catch (err) {
      toast.error(errorMessage(err, 'Could not create the catalog'))
    } finally {
      setSubmitting(false)
    }
  }

  const handleCreate = async () => {
    if (!ready || submitting) return
    if (internal) {
      await handleCreateInternal()
      return
    }
    setSubmitting(true)
    let connectionUsed = connection
    try {
      if (creatingConnection) {
        const created = await createConnection({
          name: connectionNameValue,
          connector_type: source.type,
          endpoint: source.toEndpoint(address),
          credentials: { username: username.trim(), password },
        })
        connectionUsed = created.name
        onConnectionCreated?.()
      }
    } catch (err) {
      toast.error(errorMessage(err, 'Could not add the connection'))
      setSubmitting(false)
      return
    }
    try {
      const created = await createForeignCatalog({
        name: name.trim(),
        connection: connectionUsed,
        comment: comment.trim() || undefined,
      })
      toast.success(`Catalog "${created.name}" added`)
      onOpenChange(false)
      onCreated?.(created.name)
    } catch (err) {
      const message = errorMessage(err, 'Could not create the catalog')
      toast.error(
        creatingConnection
          ? `Connection "${connectionUsed}" was saved, but the catalog was not created: ${message}`
          : message,
      )
      // The connection exists now: retrying should reuse it, not add it twice.
      setConnection(connectionUsed)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='max-h-[90vh] overflow-y-auto sm:max-w-xl'>
        <DialogHeader>
          <DialogTitle>Add catalog</DialogTitle>
          <DialogDescription>
            {internal
              ? 'LakeSpace stores its data for you. Create databases in it, then tables, queried as catalog.database.table.'
              : 'Its schemas and tables become queryable as catalog.schema.table. Nobody can read them until an access policy grants it.'}
          </DialogDescription>
        </DialogHeader>
        <div className='space-y-4 py-2'>
          <SourcePicker<CatalogChoice>
            value={type}
            onChange={chooseType}
            idPrefix='catalog-source'
            sources={[INTERNAL_CATALOG, ...CATALOG_SOURCES()]}
          />
          <div className='space-y-1.5'>
            <Label htmlFor='catalog-name'>Catalog name</Label>
            <Input
              id='catalog-name'
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={internal ? 'sales' : `sales_${{ postgres: 'pg', snowflake: 'sf', iceberg: 'ice' }[type as string] ?? 'sr'}`}
              aria-invalid={name !== '' && !nameValid}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && internal) void handleCreate()
              }}
            />
            {name !== '' && !nameValid ? (
              <p className='type-caption text-status-danger'>{internal ? INTERNAL_NAME_HINT : NAME_HINT}</p>
            ) : null}
          </div>
          {internal ? null : (
          <div className='space-y-1.5'>
            <Label htmlFor='catalog-connection'>Connection</Label>
            <Select
              value={connection}
              onValueChange={(value) => {
                picked.current = true
                setConnection(value)
              }}
            >
              <SelectTrigger id='catalog-connection'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ofType.map((c) => (
                  <SelectItem key={c.name} value={c.name}>
                    {c.name}
                  </SelectItem>
                ))}
                <SelectItem value={NEW_CONNECTION}>New {source.label} connection</SelectItem>
              </SelectContent>
            </Select>
          </div>
          )}
          {creatingConnection ? (
            <div className='space-y-3.5 rounded-xl border border-border p-3.5'>
              <div className='space-y-1.5'>
                <Label htmlFor='catalog-connection-name'>Connection name</Label>
                <Input
                  id='catalog-connection-name'
                  value={connectionName}
                  onChange={(e) => setConnectionName(e.target.value)}
                  placeholder={nameValid ? `${name.trim()}_conn` : 'sales_conn'}
                  aria-invalid={connectionName !== '' && !connectionNameValid}
                />
                {connectionName !== '' && !connectionNameValid ? (
                  <p className='type-caption text-status-danger'>{NAME_HINT}</p>
                ) : null}
              </div>
              <AddressFields
                source={source}
                values={address}
                onChange={setAddress}
                idPrefix='catalog-connection'
              />
              <CredentialFields
                source={source}
                username={username}
                password={password}
                onUsername={setUsername}
                onPassword={setPassword}
                idPrefix='catalog-connection'
              />
              <p className='type-caption text-muted-foreground'>
                Stored encrypted and never shown again. Use an account that can only read.
              </p>
            </div>
          ) : null}
          {internal ? null : (
          <div className='space-y-1.5'>
            <Label htmlFor='catalog-comment'>
              Description <span className='text-muted-foreground'>(optional)</span>
            </Label>
            <Input
              id='catalog-comment'
              value={comment}
              onChange={(e) => setComment(e.target.value)}
            />
          </div>
          )}
        </div>
        <DialogFooter>
          <Button variant='ghost' onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={handleCreate} disabled={!ready || submitting}>
            {submitting ? <Loader2 className='animate-spin' /> : null}
            Add catalog
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ── Remove connection ─────────────────────────────────────────

export function DropConnectionDialog({
  connection,
  onOpenChange,
  onDropped,
}: {
  connection: ConnectionSummary | null
  onOpenChange: (open: boolean) => void
  onDropped?: (name: string) => void
}) {
  const [submitting, setSubmitting] = useState(false)
  const inUse = (connection?.catalogs.length ?? 0) > 0

  const handleDrop = async () => {
    if (!connection) return
    setSubmitting(true)
    try {
      await deleteConnection(connection.name)
      toast.success(`Connection "${connection.name}" removed`)
      onOpenChange(false)
      onDropped?.(connection.name)
    } catch (err) {
      toast.error(errorMessage(err, 'Could not remove the connection'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <ConfirmDialog
      open={!!connection}
      onOpenChange={onOpenChange}
      title={`Remove connection ${connection?.name ?? ''}?`}
      desc={
        inUse
          ? `Catalogs ${connection?.catalogs.join(', ')} use it. Drop them first.`
          : 'Its stored credentials are deleted too. This cannot be undone.'
      }
      confirmText='Remove'
      destructive
      disabled={inUse}
      isLoading={submitting}
      handleConfirm={handleDrop}
    />
  )
}

// ── Roles that may load from a Kafka connection ──────────────────────────

/** Replace the roles allowed to create routine loads from a Kafka connection. */
export function ConnectionRolesDialog({
  connection,
  onOpenChange,
  onSaved,
}: {
  connection: ConnectionSummary | null
  onOpenChange: (open: boolean) => void
  onSaved?: () => void
}) {
  const [roles, setRoles] = useState('')
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    setRoles((connection?.roles ?? []).join(', '))
  }, [connection])

  const handleSave = async () => {
    if (!connection) return
    setSubmitting(true)
    try {
      const list = roles
        .split(',')
        .map((role) => role.trim())
        .filter(Boolean)
      await setConnectionRoles(connection.name, list)
      toast.success(`Roles for "${connection.name}" saved`)
      onOpenChange(false)
      onSaved?.()
    } catch (err) {
      toast.error(errorMessage(err, 'Could not save the roles'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={!!connection} onOpenChange={onOpenChange}>
      <DialogContent className='sm:max-w-lg'>
        <DialogHeader>
          <DialogTitle>Roles that can load</DialogTitle>
          <DialogDescription>
            People acting in these roles can create routine loads from{' '}
            {connection?.name ?? 'this connection'}. Removing a role pauses its running
            loads within about a minute.
          </DialogDescription>
        </DialogHeader>
        <div className='space-y-1.5 py-2'>
          <Label htmlFor='connection-roles'>Roles</Label>
          <Input
            id='connection-roles'
            value={roles}
            onChange={(e) => setRoles(e.target.value)}
            placeholder='marketing, finance'
            autoComplete='off'
            spellCheck={false}
          />
          <p className='type-caption text-muted-foreground'>
            Separate roles with commas. Security admins can always load.
          </p>
        </div>
        <DialogFooter>
          <Button variant='ghost' onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={handleSave} disabled={submitting}>
            {submitting ? <Loader2 className='animate-spin' /> : null}
            Save roles
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
