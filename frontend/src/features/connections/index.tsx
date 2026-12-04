import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Database,
  Ellipsis,
  KeyRound,
  PenLine,
  Plug,
  Plus,
  RefreshCw,
  Trash2,
  Users,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadingLines } from '@/components/ui/loading-overlay'
import { PageHeader } from '@/components/ui/page-header'
import { StatusBadge } from '@/components/ui/status-badge'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ApiError } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { fetchConnections, WRITABLE_TYPES, type ConnectionSummary } from './api'
import { SOURCES, sourceLabel, type SourceType } from './sources'
import {
  AddCatalogDialog,
  AddConnectionDialog,
  ConnectionRolesDialog,
  CredentialsDialog,
  DropConnectionDialog,
} from './connection-dialogs'
import { ConnectionDrawer, isLoadSource } from './connection-drawer'
import { SourceTile } from './source-tile'

type Filter = 'all' | 'ready' | 'attention'

function credentialLabel(connection: ConnectionSummary) {
  if (connection.credential_source === 'none') return 'Not needed'
  if (connection.credential_source === 'managed') return 'Stored in LakeSpace'
  return 'Secret store'
}

function needsAttention(connection: ConnectionSummary) {
  return !connection.has_credentials
}

/**
 * External databases that foreign catalogs are built from (frame 05). Each
 * connection shows its name and type only: addresses and credentials stay on
 * the server.
 */
export function ConnectionsPage() {
  const queryClient = useQueryClient()
  const securityEpoch = useAuthStore((state) => state.securityEpoch)
  const [addOpen, setAddOpen] = useState(false)
  const [addType, setAddType] = useState<SourceType | undefined>(undefined)
  const [filter, setFilter] = useState<Filter>('all')
  const [catalogFrom, setCatalogFrom] = useState<string | null>(null)
  const [credentialsFor, setCredentialsFor] = useState<ConnectionSummary | null>(null)
  const [writeFor, setWriteFor] = useState<ConnectionSummary | null>(null)
  const [dropTarget, setDropTarget] = useState<ConnectionSummary | null>(null)
  const [rolesFor, setRolesFor] = useState<ConnectionSummary | null>(null)
  const [detailName, setDetailName] = useState<string | null>(null)

  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: ['catalog-connections', securityEpoch],
    queryFn: fetchConnections,
    retry: false,
  })
  const connections = data?.connections ?? []
  const detail = connections.find((connection) => connection.name === detailName) ?? null
  const forbidden = error instanceof ApiError && error.status === 403
  const attention = connections.filter(needsAttention)
  const shown =
    filter === 'all'
      ? connections
      : filter === 'attention'
        ? attention
        : connections.filter((connection) => !needsAttention(connection))

  const changed = () => {
    void refetch()
    void queryClient.invalidateQueries({ queryKey: ['explorer-catalogs'] })
  }

  const openAdd = (type?: SourceType) => {
    setAddType(type)
    setAddOpen(true)
  }

  return (
    <>
      <Header>
        <PageHeader
          className='flex-1'
          title='Connections'
          description='External databases and warehouses LakeSpace can read and write.'
          actions={
            <>
              <Button
                variant='ghost'
                size='icon-sm'
                onClick={() => void refetch()}
                disabled={isFetching}
                aria-label='Reload connections'
              >
                <RefreshCw className={isFetching ? 'animate-spin' : undefined} />
              </Button>
              <Button onClick={() => openAdd()} disabled={forbidden} aria-label='New connection'>
                <Plus />
                <span className='hidden sm:inline'>New connection</span>
              </Button>
            </>
          }
        />
      </Header>

      <Main fluid className='flex flex-col gap-4'>
        {isLoading ? (
          <LoadingLines rows={4} />
        ) : forbidden ? (
          <EmptyState
            icon={KeyRound}
            title='Connections need a security admin role'
            description='Switch to ACCOUNTADMIN or SECURITYADMIN to see and manage connections.'
          />
        ) : error ? (
          <EmptyState
            variant='error'
            icon={Plug}
            title='Could not load connections'
            description={error instanceof Error ? error.message : 'The request failed.'}
            action={
              <Button variant='outline' size='sm' onClick={() => void refetch()}>
                Try again
              </Button>
            }
          />
        ) : connections.length === 0 ? (
          <EmptyState
            icon={Plug}
            title='No connections yet'
            description='Add a StarRocks, PostgreSQL, or Snowflake source, then create a catalog from it to query its tables.'
            action={
              <Button size='sm' onClick={() => openAdd()}>
                <Plus />
                New connection
              </Button>
            }
          />
        ) : (
          <>
            <div className='flex flex-wrap items-end gap-3'>
              <div className='flex min-w-0 flex-1 flex-col gap-0.5'>
                <h2 className='type-title-section text-foreground'>Sources</h2>
                <p className='type-caption text-muted-foreground'>
                  Queries run as your role. Credentials are stored encrypted and never shown again.
                </p>
              </div>
              <Tabs value={filter} onValueChange={(value) => setFilter(value as Filter)}>
                <TabsList indicatorVariant='pill' aria-label='Filter connections'>
                  <TabsTrigger value='all'>
                    All <span className='text-muted-foreground tabular-nums'>{connections.length}</span>
                  </TabsTrigger>
                  <TabsTrigger value='ready'>
                    Ready{' '}
                    <span className='text-muted-foreground tabular-nums'>
                      {connections.length - attention.length}
                    </span>
                  </TabsTrigger>
                  <TabsTrigger value='attention'>
                    Needs attention <span className='text-muted-foreground tabular-nums'>{attention.length}</span>
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            </div>

            {shown.length === 0 ? (
              <p className='rounded-xl border border-dashed border-border p-6 text-center type-caption text-muted-foreground'>
                {filter === 'attention' ? 'Every connection has its credentials.' : 'No connection is ready yet.'}
              </p>
            ) : (
              <ul aria-label='Connections' className='flex flex-col gap-1.5'>
                {shown.map((connection) => (
                  <ConnectionRow
                    key={connection.name}
                    connection={connection}
                    onOpen={() => setDetailName(connection.name)}
                    onCreateCatalog={() => setCatalogFrom(connection.name)}
                    onCredentials={() => setCredentialsFor(connection)}
                    onWrites={() => setWriteFor(connection)}
                    onRoles={() => setRolesFor(connection)}
                    onRemove={() => setDropTarget(connection)}
                  />
                ))}
              </ul>
            )}

            <div className='flex flex-wrap items-center gap-2.5 rounded-xl bg-subtle px-3.5 py-3'>
              <span
                aria-hidden='true'
                className='flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-surface text-ink-secondary [&>svg]:size-4'
              >
                <Plus />
              </span>
              <div className='flex min-w-0 flex-1 flex-col'>
                <span className='type-body-medium text-foreground'>Add another source</span>
                <span className='type-caption text-muted-foreground'>
                  {SOURCES.map((source) => source.label).join(', ')} are supported
                </span>
              </div>
              <div className='flex flex-wrap gap-2'>
                {SOURCES.map((source) => (
                  <Button key={source.type} variant='outline' size='sm' onClick={() => openAdd(source.type)}>
                    {source.label}
                  </Button>
                ))}
              </div>
            </div>
          </>
        )}
      </Main>

      <ConnectionDrawer
        connection={detail}
        onOpenChange={(open) => {
          if (!open) setDetailName(null)
        }}
        onCreateCatalog={() => detail && setCatalogFrom(detail.name)}
        onCredentials={() => setCredentialsFor(detail)}
        onWrites={() => setWriteFor(detail)}
        onRoles={() => setRolesFor(detail)}
        onRemove={() => setDropTarget(detail)}
      />
      <AddConnectionDialog open={addOpen} onOpenChange={setAddOpen} onCreated={changed} initialType={addType} />
      <AddCatalogDialog
        open={catalogFrom !== null}
        onOpenChange={(open) => {
          if (!open) setCatalogFrom(null)
        }}
        connections={connections}
        initialConnection={catalogFrom ?? undefined}
        onCreated={changed}
        onConnectionCreated={changed}
      />
      <CredentialsDialog
        connection={credentialsFor}
        onOpenChange={(open) => {
          if (!open) setCredentialsFor(null)
        }}
        onSaved={changed}
      />
      <CredentialsDialog
        purpose='write'
        connection={writeFor}
        onOpenChange={(open) => {
          if (!open) setWriteFor(null)
        }}
        onSaved={changed}
      />
      <ConnectionRolesDialog
        connection={rolesFor}
        onOpenChange={(open) => {
          if (!open) setRolesFor(null)
        }}
        onSaved={changed}
      />
      <DropConnectionDialog
        connection={dropTarget}
        onOpenChange={(open) => {
          if (!open) setDropTarget(null)
        }}
        onDropped={changed}
      />
    </>
  )
}

/** One connection as a 52 px card row (SPEC "Connection row"). */
function ConnectionRow({
  connection,
  onOpen,
  onCreateCatalog,
  onCredentials,
  onWrites,
  onRoles,
  onRemove,
}: {
  connection: ConnectionSummary
  onOpen: () => void
  onCreateCatalog: () => void
  onCredentials: () => void
  onWrites: () => void
  onRoles: () => void
  onRemove: () => void
}) {
  const loads = isLoadSource(connection)

  return (
    <li className='relative grid min-h-[52px] grid-cols-[28px_minmax(0,1fr)_auto] items-center gap-x-3.5 gap-y-2 rounded-xl border border-border bg-surface ps-3 pe-2.5 py-2 md:grid-cols-[28px_minmax(180px,1.4fr)_170px_minmax(0,1fr)_minmax(0,1fr)_150px_22px] xl:grid-cols-[28px_minmax(240px,1.4fr)_200px_minmax(0,1fr)_minmax(0,1fr)_150px_22px]'>
      <SourceTile type={connection.connector_type} />
      <div className='flex min-w-0 flex-col items-start'>
        <button
          type='button'
          onClick={onOpen}
          aria-label={`Open ${connection.name}`}
          className='max-w-full truncate rounded-xs text-start type-body-medium text-foreground outline-none after:absolute after:inset-0 after:content-[""] hover:underline focus-visible:ring-2 focus-visible:ring-ring'
        >
          {connection.name}
        </button>
        <span className='truncate type-caption text-muted-foreground'>
          {connection.comment || (connection.owner ? `Owner ${connection.owner}` : sourceLabel(connection.connector_type))}
        </span>
      </div>
      <div className='hidden md:block'>
        <span className='inline-flex h-[22px] items-center gap-1.5 rounded-md border border-border px-2 type-caption'>
          <span className='text-muted-foreground'>Type</span>
          <span className='text-foreground'>{sourceLabel(connection.connector_type)}</span>
        </span>
      </div>
      <Figure label={loads ? 'Loads' : 'Catalogs'} className='hidden md:flex'>
        {loads
          ? connection.roles && connection.roles.length > 0
            ? connection.roles.join(', ')
            : 'Security admins'
          : connection.catalogs.length > 0
            ? connection.catalogs.join(', ')
            : 'None'}
      </Figure>
      <Figure label='Credentials' className='hidden md:flex'>
        {connection.has_credentials ? credentialLabel(connection) : '—'}
        {connection.writable ? ' · writes allowed' : ''}
      </Figure>
      <span className='hidden justify-self-end md:block'>
        {connection.has_credentials ? (
          <StatusBadge tone='success'>Ready</StatusBadge>
        ) : (
          <StatusBadge tone='warning'>Missing credentials</StatusBadge>
        )}
      </span>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant='ghost' size='icon-sm' className='relative z-10' aria-label={`Actions for ${connection.name}`}>
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align='end' className='w-[220px]'>
          {loads ? (
            <DropdownMenuItem onClick={onRoles}>
              <Users />
              Roles that can load
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem disabled={!connection.has_credentials} onClick={onCreateCatalog}>
              <Database />
              Create catalog
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onClick={onCredentials}>
            <KeyRound />
            Enter credentials
          </DropdownMenuItem>
          {WRITABLE_TYPES.has(connection.connector_type) ? (
            <DropdownMenuItem onClick={onWrites}>
              <PenLine />
              Notebook writes
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem variant='destructive' onClick={onRemove}>
            <Trash2 />
            Remove
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  )
}

function Figure({ label, className, children }: { label: string; className?: string; children: React.ReactNode }) {
  return (
    <div className={cn('min-w-0 flex-col', className)}>
      <span className='type-caption text-muted-foreground'>{label}</span>
      <span className='truncate type-body text-foreground'>{children}</span>
    </div>
  )
}
