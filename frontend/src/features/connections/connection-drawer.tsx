import { Database, Ellipsis, Info, KeyRound, PenLine, Trash2, Users } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { EmptyState } from '@/components/ui/empty-state'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetTitle,
} from '@/components/ui/sheet'
import { StatusBadge } from '@/components/ui/status-badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { WRITABLE_TYPES, type ConnectionSummary } from './api'
import { sourceFor, sourceLabel } from './sources'
import { SourceTile } from './source-tile'

export type ConnectionActions = {
  onCreateCatalog: () => void
  onCredentials: () => void
  onWrites: () => void
  onRoles: () => void
  onRemove: () => void
}

function credentialLabel(connection: ConnectionSummary) {
  if (connection.credential_source === 'none') return 'Not needed'
  if (connection.credential_source === 'managed') return 'Stored in LakeSpace'
  return 'Secret store'
}

function formatDate(value: string | null) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
}

/** True for sources that feed routine loads rather than catalogs (Kafka). */
export function isLoadSource(connection: ConnectionSummary) {
  return sourceFor(connection.connector_type)?.catalog === false
}

/**
 * 05d: one connection in the 460 px detail drawer. Everything shown comes
 * from the connection summary: the endpoint and credentials never leave the
 * server, so the drawer shows how it signs in, not what with.
 */
export function ConnectionDrawer({
  connection,
  onOpenChange,
  ...actions
}: {
  connection: ConnectionSummary | null
  onOpenChange: (open: boolean) => void
} & ConnectionActions) {
  return (
    <Sheet open={connection !== null} onOpenChange={onOpenChange}>
      <SheetContent className='sm:max-w-[460px]'>
        {connection ? <DrawerBody connection={connection} {...actions} /> : null}
      </SheetContent>
    </Sheet>
  )
}

function DrawerBody({ connection, ...actions }: { connection: ConnectionSummary } & ConnectionActions) {
  const loads = isLoadSource(connection)
  const type = sourceLabel(connection.connector_type)
  const writable = WRITABLE_TYPES.has(connection.connector_type)
  const roles = connection.roles ?? []

  const properties: [string, string][] = [
    ['Type', type],
    ['Sign-in method', connection.has_credentials ? credentialLabel(connection) : 'Missing credentials'],
    ...(writable
      ? ([['Notebook writes', connection.writable ? 'Allowed where Data Access allows' : 'Off']] as [string, string][])
      : []),
    ['Owner', connection.owner ?? '—'],
    ['Created', formatDate(connection.created_at)],
    ['Last updated', formatDate(connection.updated_at)],
  ]

  return (
    <>
      <div className='flex min-h-[50px] shrink-0 items-center gap-2.5 ps-4 pe-12'>
        <SourceTile type={connection.connector_type} />
        <div className='flex min-w-0 flex-1 flex-col'>
          <SheetDescription className='truncate'>{type} connection</SheetDescription>
          <SheetTitle className='truncate'>{connection.name}</SheetTitle>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant='ghost' size='icon-sm' aria-label={`More actions for ${connection.name}`}>
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align='end'>
            {writable ? (
              <DropdownMenuItem onClick={actions.onWrites}>
                <PenLine />
                Notebook writes
              </DropdownMenuItem>
            ) : null}
            {loads ? (
              <DropdownMenuItem onClick={actions.onCredentials}>
                <KeyRound />
                Enter credentials
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem disabled={!connection.has_credentials} onClick={actions.onCreateCatalog}>
                <Database />
                Create catalog
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem variant='destructive' onClick={actions.onRemove}>
              <Trash2 />
              Remove connection…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <Tabs defaultValue='overview' className='flex min-h-0 flex-1 flex-col gap-0'>
        <TabsList className='w-full shrink-0 justify-start px-4'>
          <TabsTrigger value='overview'>Overview</TabsTrigger>
          {loads ? (
            <TabsTrigger value='roles'>
              Roles <span className='text-muted-foreground tabular-nums'>{roles.length}</span>
            </TabsTrigger>
          ) : (
            <TabsTrigger value='catalogs'>
              Catalogs <span className='text-muted-foreground tabular-nums'>{connection.catalogs.length}</span>
            </TabsTrigger>
          )}
        </TabsList>

        <div className='min-h-0 flex-1 overflow-y-auto px-[18px] py-4'>
          <TabsContent value='overview' className='flex flex-col gap-3.5'>
            <div className='flex items-center gap-2'>
              {connection.has_credentials ? (
                <StatusBadge tone='success'>Ready</StatusBadge>
              ) : (
                <StatusBadge tone='warning'>Missing credentials</StatusBadge>
              )}
              <span className='type-caption text-muted-foreground'>
                Updated {formatDate(connection.updated_at)}
              </span>
            </div>

            <dl className='grid grid-cols-3 overflow-hidden rounded-xl border border-border'>
              <Stat label={loads ? 'Roles that load' : 'Catalogs'} value={String(loads ? roles.length : connection.catalogs.length)} />
              <Stat label='Credentials' value={connection.has_credentials ? 'Set' : 'Missing'} />
              <Stat label='Writes' value={writable && connection.writable ? 'Allowed' : 'Read only'} />
            </dl>

            <dl className='flex flex-col'>
              {properties.map(([key, value]) => (
                <div key={key} className='flex h-7 items-center gap-3'>
                  <dt className='w-[120px] shrink-0 type-body text-muted-foreground'>{key}</dt>
                  <dd className='min-w-0 flex-1 truncate type-body text-foreground'>{value}</dd>
                </div>
              ))}
            </dl>

            <h3 className='type-title-section text-foreground'>
              {loads ? 'Who can load from it' : 'Catalogs built on it'}
            </h3>
            <div className='flex flex-wrap gap-1.5'>
              {(loads ? roles : connection.catalogs).length > 0 ? (
                (loads ? roles : connection.catalogs).map((name) => (
                  <span
                    key={name}
                    className='inline-flex h-[18px] items-center rounded-sm bg-muted px-1.5 type-caption text-ink-secondary'
                  >
                    {name}
                  </span>
                ))
              ) : (
                <span className='type-caption text-muted-foreground'>
                  {loads ? 'Security admins only' : 'None yet'}
                </span>
              )}
            </div>

            <p className='flex gap-2 rounded-lg bg-status-info-bg px-3 py-2.5 type-body text-ink-secondary'>
              <Info aria-hidden='true' className='mt-px size-4 shrink-0 text-status-info' />
              {loads
                ? 'Only the roles listed here and security admins can create routine loads from this source.'
                : `People query ${type} with their own LakeSpace role. Data Access rules apply as they do to built-in tables.`}
            </p>
          </TabsContent>

          {loads ? (
            <TabsContent value='roles'>
              {roles.length === 0 ? (
                <EmptyState
                  icon={Users}
                  title='Security admins only'
                  description='Add roles so other people can create routine loads from this source.'
                />
              ) : (
                <NameList names={roles} />
              )}
            </TabsContent>
          ) : (
            <TabsContent value='catalogs'>
              {connection.catalogs.length === 0 ? (
                <EmptyState
                  icon={Database}
                  title='No catalogs yet'
                  description='Create a catalog to query the tables of this source.'
                />
              ) : (
                <NameList names={connection.catalogs} icon />
              )}
            </TabsContent>
          )}
        </div>
      </Tabs>

      <SheetFooter>
        {loads ? (
          <Button onClick={actions.onRoles}>
            <Users />
            Roles that can load
          </Button>
        ) : (
          <>
            <Button variant='outline' onClick={actions.onCredentials}>
              <KeyRound />
              Enter credentials
            </Button>
            <Button disabled={!connection.has_credentials} onClick={actions.onCreateCatalog}>
              <Database />
              Create catalog
            </Button>
          </>
        )}
      </SheetFooter>
    </>
  )
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className='flex flex-col gap-0.5 border-divider px-4 py-3 not-first:border-s'>
      <dt className='type-caption text-muted-foreground'>{label}</dt>
      <dd className='type-title-page text-foreground tabular-nums'>{value}</dd>
    </div>
  )
}

function NameList({ names, icon }: { names: string[]; icon?: boolean }) {
  return (
    <ul className='overflow-hidden rounded-xl border border-border'>
      {names.map((name) => (
        <li key={name} className='flex h-[34px] items-center gap-2 border-b border-divider px-3 last:border-0'>
          {icon ? <Database aria-hidden='true' className='size-3.5 text-muted-foreground' /> : null}
          <span className='truncate type-body text-foreground'>{name}</span>
        </li>
      ))}
    </ul>
  )
}
