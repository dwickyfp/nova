import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { z } from 'zod'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Eye,
  Lock,
  MessageSquare,
  MoreHorizontal,
  Plus,
  RefreshCw,
  SearchX,
  Shield,
  Trash2,
  UserCog,
} from 'lucide-react'
import { toast } from 'sonner'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Button } from '@/components/ui/button'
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
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { StatusBadge } from '@/components/ui/status-badge'
import {
  ContextChip,
  IconTile,
  InlineStat,
  LakeEmpty,
  ListRow,
  PageTitle,
  Segmented,
  TableFooterBar,
  Toolbar,
  ToolbarSearch,
  toneFor,
} from '@/features/monitoring/components/lake-kit'
import { api } from '@/lib/api-client'
import { useNevaSurface } from '@/features/assistant/neva-surface-hook'
import { choiceOf, defineNevaCapability } from '@/features/assistant/surface-registry'
import { cn } from '@/lib/utils'
import { CreateRoleDialog } from './role-dialogs'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type RoleSummary = {
  name: string
  is_builtin: boolean
  is_protected: boolean
  is_mutable: boolean
}

type RolePrivilege = {
  GRANTEE?: string
  OBJECT_CATALOG?: string | null
  OBJECT_DATABASE?: string | null
  OBJECT_NAME?: string | null
  OBJECT_TYPE?: string | null
  PRIVILEGE_TYPE?: string | null
  IS_GRANTABLE?: string | null
}

type RoleDetail = {
  name: string
  is_builtin: boolean
  is_protected: boolean
  is_mutable: boolean
  privileges: RolePrivilege[]
  grants: string[]
  members: {
    users: Array<{ username: string; host: string; identity: string }>
    nested_roles: string[]
    parent_roles: string[]
  }
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PAGE_SIZE = 10
/** Role type filter values; empty shows every role. */
const ROLE_TYPE_FILTERS = ['', 'Built-in', 'Custom'] as const

function roleDescription(role: RoleSummary, detail?: RoleDetail) {
  if (role.is_protected) return 'Full control. Cannot be changed or dropped.'
  const parents = detail?.members.parent_roles ?? []
  if (parents.length) return `Granted to ${parents.join(', ')}`
  return role.is_builtin ? 'Built-in role' : 'Custom role'
}

// ---------------------------------------------------------------------------
// Main page component
// ---------------------------------------------------------------------------

export function RolesPage() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()

  // UI state
  const [search, setSearch] = useState('')
  const [typeFilter, setTypeFilter] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(PAGE_SIZE)
  const [createOpen, setCreateOpen] = useState(false)
  const [deletingRole, setDeletingRole] = useState<RoleSummary | null>(null)
  const [deleteSubmitting, setDeleteSubmitting] = useState(false)

  // -------------------------------------------------------------------------
  // Fetch roles list
  // -------------------------------------------------------------------------
  const {
    data: rolesData,
    isLoading,
    isFetching,
    refetch,
  } = useQuery<RoleSummary[]>({
    queryKey: ['roles'],
    queryFn: async () => {
      const response = await api.get<{ roles: RoleSummary[] }>('/users/roles')
      return response.roles ?? []
    },
  })

  const roles = rolesData ?? []
  const { askNeva } = useNevaSurface({
    id: 'roles.list', route: '/roles', title: 'Roles',
    context: () => ({
      view: { filters: { type: typeFilter }, filterOptions: { type: ROLE_TYPE_FILTERS }, search },
    }),
    capabilities: [
      defineNevaCapability({
        name: 'surface.refresh', risk: 'safe', argsSchema: z.object({}),
        execute: () => refetch({ throwOnError: true }),
      }),
      defineNevaCapability({
        name: 'surface.set_filter', risk: 'safe',
        argsSchema: z.object({ filter: z.enum(['type', 'search']), value: z.string().max(120) }),
        execute: ({ filter, value }) => {
          if (filter === 'type') setTypeFilter(choiceOf(value, ROLE_TYPE_FILTERS, 'role filter'))
          else setSearch(value)
          setPage(1)
        },
      }),
      defineNevaCapability({
        name: 'surface.select', risk: 'safe', mayChangeSurface: true,
        argsSchema: z.object({ id: z.string().min(1).max(160) }),
        execute: ({ id }) => {
          if (!roles.some((role) => role.name === id)) throw new Error('Role is not in the current list')
          return navigate({ to: '/roles/$name', params: { name: id } })
        },
      }),
    ],
    suggestedActions: [
      { label: 'Explain role access', prompt: 'How do roles and grants work in LakeSpace?' },
      { label: 'Find a role', prompt: 'Help me find the right role for a user.' },
    ],
  })

  // -------------------------------------------------------------------------
  // Batch-fetch detail for every role (members count + privileges count)
  // -------------------------------------------------------------------------
  const detailQueries = useQueries({
    queries: roles.map((role) => ({
      queryKey: ['roles', role.name, 'detail'],
      queryFn: async (): Promise<RoleDetail> => {
        return api.get<RoleDetail>(
          `/users/roles/${encodeURIComponent(role.name)}`
        )
      },
      staleTime: 60_000,
    })),
  })

  /** Map from role name → RoleDetail (only populated entries) */
  const detailsMap = useMemo(() => {
    const map = new Map<string, RoleDetail>()
    for (const q of detailQueries) {
      if (q.data) {
        map.set(q.data.name, q.data)
      }
    }
    return map
  }, [detailQueries])

  const privilegeCounts = useMemo(() => {
    const map = new Map<string, number>()
    for (const [name, detail] of detailsMap) map.set(name, detail.privileges.length)
    return map
  }, [detailsMap])

  // -------------------------------------------------------------------------
  // Filtered + paginated list
  // -------------------------------------------------------------------------
  const filteredRoles = useMemo(() => {
    const query = search.trim().toLowerCase()
    return roles.filter((role) => {
      if (typeFilter === 'Built-in' && !role.is_builtin) return false
      if (typeFilter === 'Custom' && role.is_builtin) return false
      if (!query) return true
      return [
        role.name,
        role.is_builtin ? 'built-in' : 'custom',
        role.is_protected ? 'protected' : '',
      ]
        .join(' ')
        .toLowerCase()
        .includes(query)
    })
  }, [search, roles, typeFilter])

  const pageCount = Math.ceil(filteredRoles.length / pageSize)

  // Keep page in range when filters change
  useEffect(() => {
    setPage((current) => Math.min(Math.max(current, 1), Math.max(pageCount, 1)))
  }, [pageCount])

  const visibleRoles = useMemo(() => {
    const start = (page - 1) * pageSize
    return filteredRoles.slice(start, start + pageSize)
  }, [filteredRoles, page, pageSize])

  // -------------------------------------------------------------------------
  // Delete role
  // -------------------------------------------------------------------------
  async function handleDeleteRole(role: RoleSummary) {
    setDeleteSubmitting(true)
    try {
      await api.delete(`/users/roles/${encodeURIComponent(role.name)}`)
      toast.success(`Role "${role.name}" deleted`)
      setDeletingRole(null)
      await queryClient.invalidateQueries({ queryKey: ['roles'] })
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : 'Failed to delete role'
      )
    } finally {
      setDeleteSubmitting(false)
    }
  }

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------
  return (
    <>
      <Header>
        <PageTitle
          title='Roles'
          description='Groups of privileges. People switch between the roles they hold.'
          actions={
            <>
              <Button
                variant='ghost'
                size='icon'
                aria-label='Refresh roles'
                onClick={() => void refetch()}
                disabled={isFetching}
              >
                <RefreshCw className={cn(isFetching && 'animate-spin')} />
              </Button>
              <Button
                variant='outline'
                onClick={() =>
                  void askNeva('Help me find the right role for a user.')
                }
              >
                <MessageSquare />
                Ask Astro
              </Button>
              <Button
                onClick={() => setCreateOpen(true)}
              >
                <Plus />
                Create role
              </Button>
            </>
          }
        />
      </Header>

      <Main className='flex flex-col gap-4'>
        <Toolbar>
          <ToolbarSearch
            value={search}
            onChange={(value) => {
              setSearch(value)
              setPage(1)
            }}
            placeholder='Search roles'
          />
          <Segmented
            label='Role type'
            value={typeFilter || 'All'}
            onChange={(value) => {
              setTypeFilter(value === 'All' ? '' : value)
              setPage(1)
            }}
            items={[
              { value: 'All', label: 'All', count: roles.length },
              {
                value: 'Custom',
                label: 'Custom',
                count: roles.filter((role) => !role.is_builtin).length,
              },
              {
                value: 'Built-in',
                label: 'Built-in',
                count: roles.filter((role) => role.is_builtin).length,
              },
            ]}
          />
        </Toolbar>

        {isLoading ? (
          <div className='flex flex-col gap-1.5'>
            {Array.from({ length: 4 }, (_, i) => (
              <div
                key={i}
                className='flex h-[52px] items-center gap-3 rounded-xl border border-border px-3.5'
              >
                <span className='size-7 rounded-md bg-muted' />
                <span className='flex flex-col gap-2'>
                  <span className='h-2.5 w-36 rounded-[5px] bg-emphasis' />
                  <span className='h-2 w-52 rounded-xs bg-muted' />
                </span>
              </div>
            ))}
          </div>
        ) : visibleRoles.length === 0 ? (
          <div className='rounded-xl border border-border'>
            <LakeEmpty
              icon={search || typeFilter ? SearchX : Shield}
              title={search || typeFilter ? 'No roles match' : 'No roles yet'}
              description={
                search || typeFilter
                  ? 'Clear the search or the type filter to see every role.'
                  : 'Create a role, then give it privileges and members.'
              }
            />
          </div>
        ) : (
          <div className='relative flex flex-col gap-1.5'>
            {isFetching ? (
              <span role='status' className='sr-only'>
                Refreshing roles
              </span>
            ) : null}
            {visibleRoles.map((role) => {
              const detail = detailsMap.get(role.name)
              const members = detail
                ? detail.members.users.length
                : null
              const privileges = detail ? detail.privileges.length : null
              const nested = detail ? detail.members.nested_roles.length : null
              return (
                <ListRow
                  key={role.name}
                  onOpen={() =>
                    navigate({ to: '/roles/$name', params: { name: role.name } })
                  }
                  tile={
                    <IconTile
                      icon={role.is_protected ? Shield : UserCog}
                      tone={role.is_protected ? 'amber' : toneFor(role.name)}
                    />
                  }
                  name={role.name}
                  description={roleDescription(role, detail)}
                  context={
                    <ContextChip
                      icon={role.is_protected ? Lock : undefined}
                      name='Type'
                      value={
                        role.is_protected
                          ? 'Protected'
                          : role.is_builtin
                            ? 'Built-in'
                            : 'Custom'
                      }
                    />
                  }
                  stats={
                    <>
                      <InlineStat label='Members' value={members ?? '—'} />
                      <InlineStat
                        label='Privileges'
                        value={privileges ?? '—'}
                      />
                      <InlineStat
                        label='Nested'
                        value={nested ? nested : '—'}
                      />
                    </>
                  }
                  end={
                    <>
                      {role.is_builtin ? (
                        <StatusBadge tone='neutral'>Built-in</StatusBadge>
                      ) : members === null ? null : members > 0 ? (
                        <StatusBadge tone='success'>In use</StatusBadge>
                      ) : (
                        <StatusBadge tone='neutral'>Unused</StatusBadge>
                      )}
                      {role.is_mutable ? (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant='ghost'
                              size='icon-sm'
                              aria-label={`Actions for ${role.name}`}
                            >
                              <MoreHorizontal />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align='end'>
                            <DropdownMenuItem
                              onSelect={() =>
                                navigate({
                                  to: '/roles/$name',
                                  params: { name: role.name },
                                })
                              }
                            >
                              <Eye />
                              Open
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              variant='destructive'
                              onSelect={() => setDeletingRole(role)}
                            >
                              <Trash2 />
                              Drop role
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      ) : (
                        <span className='size-[22px]' />
                      )}
                    </>
                  }
                />
              )
            })}
          </div>
        )}

        {!isLoading && filteredRoles.length > pageSize ? (
          <div className='overflow-hidden rounded-xl border border-border [&>div]:border-t-0'>
            <TableFooterBar
              page={page}
              pageSize={pageSize}
              total={filteredRoles.length}
              onPageChange={setPage}
              onPageSizeChange={(value) => {
                setPageSize(value)
                setPage(1)
              }}
            />
          </div>
        ) : null}
      </Main>

      <CreateRoleDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        roles={roles.map((role) => role.name)}
        privilegeCounts={privilegeCounts}
        onCreated={async () => {
          await queryClient.invalidateQueries({ queryKey: ['roles'] })
        }}
      />

      <Dialog
        open={deletingRole !== null}
        onOpenChange={(open) => {
          if (!open) setDeletingRole(null)
        }}
      >
        <DialogContent className='sm:max-w-[440px]'>
          <DialogHeader className='flex-row items-start gap-2.5'>
            <IconTile icon={Trash2} tone='rose' />
            <div className='flex flex-col gap-0.5'>
              <DialogTitle>Drop role {deletingRole?.name}</DialogTitle>
              <DialogDescription>
                Its privileges and memberships are removed, and people who
                hold it lose that access. This cannot be undone and is
                recorded in Audit.
              </DialogDescription>
            </div>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant='ghost'
              onClick={() => setDeletingRole(null)}
              disabled={deleteSubmitting}
            >
              Cancel
            </Button>
            <Button
              variant='destructive'
              onClick={() => {
                if (deletingRole) void handleDeleteRole(deletingRole)
              }}
              disabled={deleteSubmitting}
            >
              {deleteSubmitting ? 'Dropping...' : 'Drop role'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
