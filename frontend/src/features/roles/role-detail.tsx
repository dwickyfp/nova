import { useMemo, useState } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import { z } from 'zod'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  MessageSquare,
  Plus,
  Shield,
  Trash2,
  UserCog,
  UserMinus,
  UserPlus,
  Users,
} from 'lucide-react'
import { toast } from 'sonner'
import { usePageBreadcrumb } from '@/components/layout/page-breadcrumb'
import { Button } from '@/components/ui/button'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { StatusBadge } from '@/components/ui/status-badge'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'
import {
  Callout,
  FilterPopover,
  IconTile,
  InitialsAvatar,
  LakeCard,
  LakeEmpty,
  LakePage,
  PAGE_TABS_LIST,
  SectionHeading,
  Segmented,
  SkeletonRows,
  TabCount,
  TableCard,
  TableFooterBar,
  Toolbar,
  ToolbarSearch,
} from '@/features/monitoring/components/lake-kit'
import { RowMenu } from '@/features/monitoring/components/lake-overlays'
import { api } from '@/lib/api-client'
import {
  AddMembersDialog,
  AddPrivilegeDialog,
  NestRoleDialog,
} from './role-dialogs'
import { LakeSpacePrivilegeDialog } from './lakespace-privilege-dialog'
import { lakespaceKindLabel, lakespaceObjectPath } from './lakespace-privileges'
import { PROTECTED_ROLE } from './role-constants'
import { Checkbox } from '@/components/ui/checkbox'
import { useAstroSurface } from '@/features/assistant/astro-surface-hook'
import { defineAstroCapability } from '@/features/assistant/surface-registry'

// ---------------------------------------------------------------------------
// Types (mirror the API contract from backend/app/modules/users/router.py)
// ---------------------------------------------------------------------------

type RolePrivilege = {
  GRANTEE?: string
  OBJECT_CATALOG?: string | null
  OBJECT_DATABASE?: string | null
  OBJECT_NAME?: string | null
  OBJECT_TYPE?: string | null
  PRIVILEGE_TYPE?: string | null
  IS_GRANTABLE?: string | null
}

type NestingGrant = { granted_by: string; granted_at: string }

type RoleDetail = {
  name: string
  created_by?: string | null
  is_builtin: boolean
  is_protected: boolean
  is_mutable: boolean
  privileges: RolePrivilege[]
  grants: string[]
  /** "LakeSpace": the gateway grants privileges from its policy store. */
  authorization_provider?: string
  members: {
    users: Array<{ username: string; host: string; identity: string; granted_at?: string; granted_by?: string; last_used?: string }>
    nested_roles: string[]
    parent_roles: string[]
    nesting_grants?: Record<string, NestingGrant>
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------


type DetailTab = 'privileges' | 'members' | 'nested'

type AdminUser = {
  username: string
  host: string
  default_roles: string[]
  display_name?: string
  last_login: string | null
}

function lastSignIn(value: string | null | undefined) {
  if (!value) return 'Not recorded'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const today = new Date()
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  if (date.toDateString() === today.toDateString()) return 'Today'
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday'
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(date.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }),
  })
}


// ---------------------------------------------------------------------------
// Page Component
// ---------------------------------------------------------------------------

export function RoleDetailPage({ name }: { name: string }) {
  usePageBreadcrumb(['Roles', name])
  const navigate = useNavigate()

  // Privileges table state
  const [privSearch, setPrivSearch] = useState('')
  const [privScopeFilter, setPrivScopeFilter] = useState('')
  const [privGrantableFilter, setPrivGrantableFilter] = useState('')
  const [selectedMembers, setSelectedMembers] = useState<string[]>([])
  const [privPage, setPrivPage] = useState(1)
  const [privPageSize, setPrivPageSize] = useState(6)

  // Members table state
  const [memberSearch, setMemberSearch] = useState('')
  const [memberHostFilter, setMemberHostFilter] = useState('')
  const [memberPage, setMemberPage] = useState(1)
  const [memberPageSize, setMemberPageSize] = useState(5)
  const [memberUseFilter, setMemberUseFilter] = useState('')
  const [tab, setTab] = useState<DetailTab>('privileges')
  const [dialog, setDialog] = useState<'privilege' | 'members' | 'nest' | null>(null)
  const queryClient = useQueryClient()

  // ---- Data fetching ----
  const detailQuery = useQuery<RoleDetail>({
    queryKey: ['role-detail', name],
    queryFn: () =>
      api.get<RoleDetail>(`/users/roles/${encodeURIComponent(name)}`),
  })

  const detail = detailQuery.data
  const usersQuery = useQuery({
    queryKey: ['roles', 'users'],
    queryFn: () => api.get<{ users: AdminUser[] }>('/users'),
  })
  const rolesQuery = useQuery({
    queryKey: ['roles'],
    queryFn: async () =>
      (await api.get<{ roles: Array<{ name: string }> }>('/users/roles')).roles ?? [],
  })
  const everyoneRole = rolesQuery.data?.find((role) => role.name.toUpperCase() === 'PUBLIC')?.name
  const showEveryone = tab === 'nested' && everyoneRole && everyoneRole !== name
    && !detail?.members.nested_roles.includes(everyoneRole)
  const relatedNames = useMemo(
    () => [
      ...(showEveryone ? [everyoneRole] : []),
      ...(detail?.members?.nested_roles ?? []),
      ...(detail?.members?.parent_roles ?? []),
    ],
    [detail?.members?.nested_roles, detail?.members?.parent_roles, everyoneRole, showEveryone]
  )
  const relatedQueries = useQueries({
    queries: relatedNames.map((role) => ({
      queryKey: ['roles', role, 'detail'],
      queryFn: () =>
        api.get<RoleDetail>(`/users/roles/${encodeURIComponent(role)}`),
      staleTime: 60_000,
    })),
  })
  const related = new Map<string, RoleDetail>()
  for (const query of relatedQueries) {
    if (query.data) related.set(query.data.name, query.data)
  }
  const usersByName = useMemo(() => {
    const map = new Map<string, AdminUser>()
    for (const user of usersQuery.data?.users ?? []) {
      map.set(`${user.username}@@${user.host}`, user)
    }
    return map
  }, [usersQuery.data?.users])
  const lakespace = detail?.authorization_provider === 'LakeSpace'
  const editable =
    Boolean(detail) &&
    !detail?.is_protected &&
    detail?.name.toUpperCase() !== PROTECTED_ROLE

  async function refreshDetail() {
    await Promise.all([
      detailQuery.refetch(),
      queryClient.invalidateQueries({ queryKey: ['roles'] }),
    ])
  }

  async function change(run: () => Promise<unknown>, done: string, failed: string) {
    try {
      await run()
      toast.success(done)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : failed)
    } finally {
      await refreshDetail()
    }
  }

  function revokePrivilege(privilege: RolePrivilege) {
    return change(
      () =>
        api.delete(`/users/roles/${encodeURIComponent(name)}/privileges`, {
          privilege: privilege.PRIVILEGE_TYPE,
          scope: privilege.OBJECT_TYPE || 'TABLE',
          selector_mode: 'specific',
          catalog: privilege.OBJECT_CATALOG || null,
          database: privilege.OBJECT_DATABASE || null,
          object_name: privilege.OBJECT_NAME || null,
        }),
      'Privilege revoked',
      'Failed to revoke privilege'
    )
  }

  function removeMember(member: { username: string; host: string }) {
    return change(
      () =>
        api.delete(`/users/roles/${encodeURIComponent(name)}/members`, {
          member_type: 'user',
          member_name: member.username,
          host: member.host,
        }),
      `${member.username} removed from ${name}`,
      'Failed to remove member'
    )
  }

  /** Removes the edge parent ⟶ child (GRANT parent TO ROLE child). */
  function removeNesting(parent: string, child: string) {
    return change(
      () =>
        api.delete(`/users/roles/${encodeURIComponent(parent)}/members`, {
          member_type: 'role',
          member_name: child,
        }),
      `${parent} is no longer nested in ${child}`,
      'Failed to change nesting'
    )
  }
  const { askAstro } = useAstroSurface({
    id: 'roles.detail',
    route: `/roles/${encodeURIComponent(name)}`,
    title: `Role ${detail?.name ?? name}`,
    context: () => ({
      entity: {
        type: 'role',
        id: name,
        name: detail?.name ?? name,
        metadata: {
          isProtected: detail?.is_protected ?? false,
          privilegeCount: detail?.privileges.length ?? 0,
          memberCount: detail?.members.users.length ?? 0,
        },
      },
      view: { activeTab: tab, filters: { scope: privScopeFilter, grantable: privGrantableFilter }, search: privSearch },
    }),
    capabilities: [
      defineAstroCapability({
        name: 'surface.refresh', risk: 'safe', argsSchema: z.object({}),
        execute: () => detailQuery.refetch({ throwOnError: true }),
      }),
      defineAstroCapability({
        name: 'surface.set_filter', risk: 'safe',
        argsSchema: z.object({ filter: z.enum(['scope', 'grantable', 'search']), value: z.string().max(120) }),
        execute: ({ filter, value }) => {
          if (filter === 'scope') setPrivScopeFilter(value)
          else if (filter === 'grantable') setPrivGrantableFilter(value)
          else setPrivSearch(value)
          setPrivPage(1)
        },
      }),
    ],
    suggestedActions: [
      { label: 'Explain this role', prompt: 'Explain the access this role currently has.' },
      { label: 'Find missing access', prompt: 'Help me find why this role cannot access a table.' },
      { label: 'Compare permissions', prompt: 'Compare this role with another role. Ask me which one.' },
    ],
  })

  // ---- Privileges filtering + pagination ----
  const filteredPrivileges = useMemo(() => {
    const privileges = detail?.privileges ?? []
    const q = privSearch.trim().toLowerCase()
    return privileges.filter((p) => {
      if (privGrantableFilter && ((p.IS_GRANTABLE?.toUpperCase() === "YES") !== (privGrantableFilter === "Grantable"))) return false
      if (privScopeFilter && privilegeGroup(p) !== privScopeFilter) return false
      if (!q) return true
      const haystack = [
        p.PRIVILEGE_TYPE,
        p.OBJECT_TYPE,
        p.OBJECT_CATALOG,
        p.OBJECT_DATABASE,
        p.OBJECT_NAME,
        p.IS_GRANTABLE,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      return haystack.includes(q)
    })
  }, [detail?.privileges, privScopeFilter, privGrantableFilter, privSearch])

  const privTotalPages = Math.max(
    1,
    Math.ceil(filteredPrivileges.length / privPageSize)
  )
  const privCurrentPage = Math.min(privPage, privTotalPages)
  const visiblePrivileges = useMemo(() => {
    const start = (privCurrentPage - 1) * privPageSize
    return filteredPrivileges.slice(start, start + privPageSize)
  }, [privCurrentPage, filteredPrivileges, privPageSize])

  // ---- Members filtering + pagination ----
  const filteredMembers = useMemo(() => {
    const members = detail?.members?.users ?? []
    const q = memberSearch.trim().toLowerCase()
    return members.filter((member) => {
      if (memberHostFilter && member.host !== memberHostFilter) return false
      if (memberUseFilter) {
        const isDefault = (
          usersByName.get(`${member.username}@@${member.host}`)?.default_roles ?? []
        ).includes(name)
        if (memberUseFilter === 'default' ? !isDefault : isDefault) return false
      }
      return (
        !q ||
        member.username.toLowerCase().includes(q) ||
        member.host.toLowerCase().includes(q) ||
        member.identity.toLowerCase().includes(q)
      )
    })
  }, [detail?.members?.users, memberHostFilter, memberSearch, memberUseFilter, usersByName, name])

  const memberHostOptions = useMemo(
    () =>
      Array.from(
        new Set((detail?.members?.users ?? []).map((member) => member.host))
      ).sort(),
    [detail?.members?.users]
  )

  const memberTotalPages = Math.max(
    1,
    Math.ceil(filteredMembers.length / memberPageSize)
  )
  const memberCurrentPage = Math.min(memberPage, memberTotalPages)
  const visibleMembers = useMemo(() => {
    const start = (memberCurrentPage - 1) * memberPageSize
    return filteredMembers.slice(start, start + memberPageSize)
  }, [filteredMembers, memberCurrentPage, memberPageSize])

  // ---- Derived values for the About section ----
  const memberCount = detail?.members?.users?.length ?? 0
  const privilegeCount = detail?.privileges?.length ?? 0
  const defaultMemberCount = (detail?.members?.users ?? []).filter((member) =>
    (usersByName.get(`${member.username}@@${member.host}`)?.default_roles ?? []).includes(name)
  ).length

  // =======================================================================
  // Render
  // =======================================================================
  const nestedRoles = detail?.members?.nested_roles ?? []
  const parentRoles = detail?.members?.parent_roles ?? []
  const roleKind = detail?.is_protected
    ? 'Protected role'
    : detail?.is_builtin
      ? 'Built-in role'
      : 'Custom role'
  const scopeCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const privilege of detail?.privileges ?? []) {
      const key = privilegeGroup(privilege)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }, [detail?.privileges])

  const tabs = (
    <TabsList className={PAGE_TABS_LIST}>
      <TabsTrigger value='privileges'>
        Privileges <TabCount>{privilegeCount}</TabCount>
      </TabsTrigger>
      <TabsTrigger value='members'>
        Members <TabCount>{memberCount}</TabCount>
      </TabsTrigger>
      <TabsTrigger value='nested'>
        Nested roles <TabCount>{nestedRoles.length}</TabCount>
      </TabsTrigger>
    </TabsList>
  )

  return (
    <Tabs
      value={tab}
      onValueChange={(value) => setTab(value as DetailTab)}
      className='flex min-h-0 flex-1 flex-col gap-0'
    >
      <LakePage
        back={
          <Button
            variant='outline'
            size='icon-sm'
            className='mt-1 self-start'
            aria-label='Back to roles'
            onClick={() => navigate({ to: '/roles' })}
          >
            <ChevronLeft />
          </Button>
        }
        title={detail?.name ?? name}
        badge={
          detail ? (
            detail.is_builtin || detail.is_protected ? (
              <StatusBadge tone='neutral'>Built-in</StatusBadge>
            ) : memberCount > 0 ? (
              <StatusBadge tone='success'>In use</StatusBadge>
            ) : (
              <StatusBadge tone='neutral'>Unused</StatusBadge>
            )
          ) : null
        }
        description={
          detail
            ? `${roleKind} · ${memberCount} ${memberCount === 1 ? 'member' : 'members'}${detail.created_by ? ` · created by ${detail.created_by}` : ''}`
            : 'Role detail, privileges and members.'
        }
        actions={
          <>
            <Button
              variant='outline'
              onClick={() => void askAstro('Explain the access this role currently has.')}
            >
              <MessageSquare />
              Ask Astro
            </Button>
            {editable ? (
              tab === 'privileges' ? (
                <Button onClick={() => setDialog('privilege')}>
                  <Plus />
                  Add privilege
                </Button>
              ) : tab === 'members' ? (
                <Button onClick={() => setDialog('members')}>
                  <UserPlus />
                  Add members
                </Button>
              ) : (
                <Button onClick={() => setDialog('nest')}>
                  <Plus />
                  Nest a role
                </Button>
              )
            ) : null}
          </>
        }
        tabs={tabs}
      >
        {detailQuery.isLoading ? (
          <TableCard>
            <SkeletonRows rows={5} label='Loading role detail' />
          </TableCard>
        ) : detailQuery.error ? (
          <div role='alert' className='rounded-xl border border-border'>
            <LakeEmpty
              icon={AlertCircle}
              title='Could not load this role'
              description={
                detailQuery.error instanceof Error
                  ? detailQuery.error.message
                  : 'Failed to load role detail'
              }
              action={
                <Button
                  variant='outline'
                  onClick={() => {
                    toast.dismiss()
                    void detailQuery.refetch()
                  }}
                >
                  Retry
                </Button>
              }
            />
          </div>
        ) : (
          <>
            <TabsContent value='privileges' className='mt-0 flex flex-col gap-4'>
              <Toolbar>
                <ToolbarSearch
                  value={privSearch}
                  onChange={(value) => {
                    setPrivSearch(value)
                    setPrivPage(1)
                  }}
                  placeholder='Search objects'
                />
                <Segmented
                  label='Object kind'
                  items={[
                    { value: '', label: 'All', count: privilegeCount },
                    ...Object.entries(PRIVILEGE_GROUPS).map(([value, label]) => ({
                      value,
                      label,
                      count: scopeCounts.get(value) ?? 0,
                    })),
                  ]}
                  value={privScopeFilter}
                  onChange={(value) => {
                    setPrivScopeFilter(value)
                    setPrivPage(1)
                  }}
                />
                {privGrantableFilter && <Button variant='outline' size='sm' onClick={() => setPrivGrantableFilter('')}>{privGrantableFilter} ×</Button>}
              </Toolbar>
              <TableCard>
                {visiblePrivileges.length === 0 ? (
                  <LakeEmpty
                    icon={Shield}
                    title={privilegeCount === 0 ? 'No privileges yet' : 'No privileges match'}
                    description={
                      privilegeCount === 0
                        ? 'This role holds no direct privileges.'
                        : 'Clear the search or filters.'
                    }
                  />
                ) : (
                  <>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className='ps-2.5'>Object</TableHead>
                          <TableHead className='w-[120px]'>Kind</TableHead>
                          <TableHead className='w-[140px]'>Privilege</TableHead>
                          <TableHead className='hidden w-[170px] md:table-cell'>Catalog</TableHead>
                          <TableHead className='w-[120px]'>Can grant</TableHead>
                          <TableHead className='w-[52px] pe-2.5'>
                            <span className='sr-only'>Actions</span>
                          </TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {visiblePrivileges.map((privilege, index) => (
                          <TableRow
                            key={`${privilege.PRIVILEGE_TYPE}-${privilege.OBJECT_TYPE}-${privilege.OBJECT_DATABASE}-${privilege.OBJECT_NAME}-${index}`}
                          >
                            <TableCell className='max-w-0 ps-2.5'>
                              <span className='block truncate type-mono text-ink-secondary'>
                                {lakespace ? lakespaceObjectPath(privilege) : privilegeObject(privilege)}
                              </span>
                            </TableCell>
                            <TableCell>{lakespace ? lakespaceKindLabel(privilege.OBJECT_TYPE) : sentence(privilege.OBJECT_TYPE ?? '—')}</TableCell>
                            <TableCell>{privilege.PRIVILEGE_TYPE ?? '—'}</TableCell>
                            <TableCell className='hidden max-w-0 md:table-cell'>
                              <span className='block truncate type-mono text-ink-secondary'>
                                {privilege.OBJECT_CATALOG || '—'}
                              </span>
                            </TableCell>
                            <TableCell>
                              {privilege.IS_GRANTABLE?.toUpperCase() === 'YES' ? 'Yes' : 'No'}
                            </TableCell>
                            <TableCell className='pe-2.5 text-end'>
                              {editable ? (
                                <RowMenu label={`Actions for ${lakespace ? lakespaceObjectPath(privilege) : privilegeObject(privilege)}`}>
                                  <DropdownMenuItem
                                    variant='destructive'
                                    onSelect={() => void revokePrivilege(privilege)}
                                  >
                                    <Trash2 />
                                    Revoke privilege
                                  </DropdownMenuItem>
                                </RowMenu>
                              ) : null}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                    <TableFooterBar
                      page={privCurrentPage}
                      pageSize={privPageSize}
                      total={filteredPrivileges.length}
                      onPageChange={setPrivPage}
                      onPageSizeChange={(value) => {
                        setPrivPageSize(value)
                        setPrivPage(1)
                      }}
                    />
                  </>
                )}
              </TableCard>
            </TabsContent>

            <TabsContent value='members' className='mt-0 flex flex-col gap-4'>
              <Toolbar>
                <ToolbarSearch
                  value={memberSearch}
                  onChange={(value) => {
                    setMemberSearch(value)
                    setMemberPage(1)
                  }}
                  placeholder='Search members'
                />
                <Segmented
                  label='Uses it as'
                  items={[
                    { value: '', label: 'All', count: memberCount },
                    { value: 'default', label: 'Default role', count: defaultMemberCount },
                    {
                      value: 'switch',
                      label: 'Can switch to it',
                      count: memberCount - defaultMemberCount,
                    },
                  ]}
                  value={memberUseFilter}
                  onChange={(value) => {
                    setMemberUseFilter(value)
                    setMemberPage(1)
                  }}
                />
                {selectedMembers.length > 0 && <Button variant='outline' size='sm' onClick={() =>
                  void navigator.clipboard.writeText(selectedMembers.join('\n')).then(() => toast.success('Member identities copied'))
                    .catch(() => toast.error('Could not copy member identities'))}>Copy {selectedMembers.length} selected</Button>}
                {memberHostOptions.length > 1 ? (
                  <FilterPopover
                    label='Host'
                    mono
                    options={memberHostOptions.map((value) => ({ value }))}
                    value={memberHostFilter ? [memberHostFilter] : []}
                    onChange={(values) => {
                      setMemberHostFilter(values[values.length - 1] ?? '')
                      setMemberPage(1)
                    }}
                  />
                ) : null}
              </Toolbar>
              <TableCard>
                {visibleMembers.length === 0 ? (
                  <LakeEmpty
                    icon={Users}
                    title={memberCount === 0 ? 'No members yet' : 'No members match'}
                    description={
                      memberCount === 0
                        ? 'Add members to let people switch to this role.'
                        : 'Clear the search or filters.'
                    }
                  />
                ) : (
                  <>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className='w-11'><Checkbox aria-label='Select members on this page'
                            checked={visibleMembers.length > 0 && visibleMembers.every(member => selectedMembers.includes(member.identity))}
                            onCheckedChange={checked => setSelectedMembers(current => checked
                              ? Array.from(new Set([...current, ...visibleMembers.map(member => member.identity)]))
                              : current.filter(identity => !visibleMembers.some(member => member.identity === identity)))} /></TableHead>
                          <TableHead className='ps-2.5'>Member</TableHead>
                          <TableHead className='w-[150px]'>Uses it as</TableHead>
                          <TableHead className='hidden w-[140px] md:table-cell'>Granted</TableHead>
                          <TableHead className='hidden w-[120px] md:table-cell'>By</TableHead>
                          <TableHead className='w-[130px]'>Last used</TableHead>
                          <TableHead className='w-[52px] pe-2.5'>
                            <span className='sr-only'>Actions</span>
                          </TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {visibleMembers.map((member) => {
                          const account = usersByName.get(`${member.username}@@${member.host}`)
                          const isDefault = (account?.default_roles ?? []).includes(name)
                          return (
                            <TableRow key={member.identity}>
                              <TableCell><Checkbox aria-label={`Select ${member.username}`}
                                checked={selectedMembers.includes(member.identity)}
                                onCheckedChange={checked => setSelectedMembers(current => checked
                                  ? [...current, member.identity] : current.filter(id => id !== member.identity))} /></TableCell>
                              <TableCell className='h-[52px] ps-2.5'>
                                <span className='flex items-center gap-2'>
                                  <InitialsAvatar name={member.username} />
                                  <span className='min-w-0'><span className='block truncate'>{member.username}</span>
                                    <span className='block truncate type-caption text-muted-foreground'>{account?.display_name}</span></span>
                                </span>
                              </TableCell>
                              <TableCell className='h-[52px]'>
                                {account ? (
                                  isDefault ? (
                                    <StatusBadge tone='info'>Default role</StatusBadge>
                                  ) : (
                                    'Can switch to'
                                  )
                                ) : (
                                  <span className='text-muted-foreground'>—</span>
                                )}
                              </TableCell>
                              <TableCell className='hidden h-[52px] md:table-cell'>
                                {member.granted_at ? new Date(member.granted_at).toLocaleDateString('en-US', {month:'short',day:'2-digit',year:'numeric'}) : '—'}
                              </TableCell>
                              <TableCell className='hidden h-[52px] md:table-cell'>{member.granted_by ?? '—'}</TableCell>
                              <TableCell className='h-[52px]'>
                                {lastSignIn(member.last_used)}
                              </TableCell>
                              <TableCell className='h-[52px] pe-2.5 text-end'>
                                <RowMenu label={`Actions for ${member.username}`}>
                                  <DropdownMenuItem
                                    onSelect={() =>
                                      void navigate({
                                        to: '/users/$username',
                                        params: { username: member.username },
                                      })
                                    }
                                  >
                                    <Users />
                                    Open user
                                  </DropdownMenuItem>
                                  {editable ? (
                                    <DropdownMenuItem
                                      variant='destructive'
                                      onSelect={() => void removeMember(member)}
                                    >
                                      <UserMinus />
                                      Remove from role
                                    </DropdownMenuItem>
                                  ) : null}
                                </RowMenu>
                              </TableCell>
                            </TableRow>
                          )
                        })}
                      </TableBody>
                    </Table>
                    <TableFooterBar
                      page={memberCurrentPage}
                      pageSize={memberPageSize}
                      total={filteredMembers.length}
                      onPageChange={setMemberPage}
                      onPageSizeChange={(value) => {
                        setMemberPageSize(value)
                        setMemberPage(1)
                      }}
                    />
                  </>
                )}
              </TableCard>
            </TabsContent>

            <TabsContent value='nested' className='mt-0 flex flex-col gap-3.5'>
              <Callout tone='info'>
                A role holds every privilege of the roles nested in it. Manage each role’s own privileges on its Privileges tab.
              </Callout>
              {/* A chain of one box says nothing: draw it only when roles nest. */}
              {showEveryone || nestedRoles.length > 0 || parentRoles.length > 0 ? (
              <LakeCard
                title='How the roles are nested'
                description='Left to right. Each role is granted to the next one.'
                className='px-[18px] py-4'
              >
                <ol className='flex flex-wrap items-center justify-center gap-2 py-2.5'>
                  {[
                    ...(showEveryone ? [{
                      role: everyoneRole,
                      note: related.has(everyoneRole)
                        ? `Everyone · ${related.get(everyoneRole)!.privileges.length} privileges`
                        : 'Everyone',
                      current: false,
                    }] : []),
                    ...nestedRoles.map((role) => ({
                      role,
                      note: related.has(role)
                        ? `Nested · ${related.get(role)!.privileges.length} privileges`
                        : 'Nested',
                      current: false,
                    })),
                    {
                      role: name,
                      note: `This role · ${privilegeCount} of its own`,
                      current: true,
                    },
                    ...parentRoles.map((role) => ({
                      role,
                      note: `Granted ${name}`,
                      current: false,
                    })),
                  ].map((step, index) => (
                    <li key={step.role} className='flex items-center gap-2'>
                      {index > 0 ? (
                        <ChevronRight
                          aria-hidden='true'
                          className='mx-1.5 size-4 text-muted-foreground'
                        />
                      ) : null}
                      <span
                        aria-current={step.current ? 'true' : undefined}
                        className={cn(
                          'flex h-[52px] w-[204px] items-center gap-2.5 rounded-lg border px-3',
                          step.current
                            ? 'border-lake bg-selected outline outline-[0.5px] outline-lake'
                            : 'border-border bg-surface'
                        )}
                      >
                        <IconTile
                          icon={UserCog}
                          tone={step.current ? 'lake' : 'slate'}
                          size={24}
                        />
                        <span className='flex min-w-0 flex-col'>
                          <span className='truncate type-mono text-foreground'>
                            {step.role}
                          </span>
                          <span className='truncate type-caption text-muted-foreground'>
                            {step.note}
                          </span>
                        </span>
                      </span>
                    </li>
                  ))}
                </ol>
              </LakeCard>
              ) : null}
              <RoleTable
                title={`Nested in ${name}`}
                passLabel='Its own privileges'
                grantFor={(role) => detail?.members.nesting_grants?.[`${role}:${name}`]}
                roles={nestedRoles}
                related={related}
                passValue={(detailOf) =>
                  detailOf ? `${detailOf.privileges.length} privileges` : '—'
                }
                empty={`No role is nested in ${name}.`}
                onRemove={
                  editable ? (role) => void removeNesting(role, name) : undefined
                }
                removeLabel='Remove nesting'
              />
              <RoleTable
                title={`Roles ${name} is granted to`}
                passLabel='Its own privileges'
                grantFor={(role) => detail?.members.nesting_grants?.[`${name}:${role}`]}
                roles={parentRoles}
                related={related}
                passValue={(detailOf) =>
                  detailOf ? `${detailOf.privileges.length} privileges` : '—'
                }
                empty={`${name} is not granted to another role.`}
                onRemove={
                  editable ? (role) => void removeNesting(name, role) : undefined
                }
                removeLabel='Remove nesting'
              />
            </TabsContent>
          </>
        )}
      </LakePage>
      {editable && detail ? (
        <>
          {lakespace ? (
            <LakeSpacePrivilegeDialog
              role={detail.name}
              open={dialog === 'privilege'}
              onOpenChange={(open) => setDialog(open ? 'privilege' : null)}
              onDone={refreshDetail}
            />
          ) : (
            <AddPrivilegeDialog
              role={detail.name}
              open={dialog === 'privilege'}
              onOpenChange={(open) => setDialog(open ? 'privilege' : null)}
              onDone={refreshDetail}
            />
          )}
          <AddMembersDialog
            role={detail.name}
            open={dialog === 'members'}
            onOpenChange={(open) => setDialog(open ? 'members' : null)}
            users={(usersQuery.data?.users ?? []).filter(
              (user) =>
                user.username !== 'root' &&
                !detail.members.users.some(
                  (member) =>
                    member.username === user.username && member.host === user.host
                )
            )}
            onDone={refreshDetail}
          />
          <NestRoleDialog
            role={detail.name}
            open={dialog === 'nest'}
            onOpenChange={(open) => setDialog(open ? 'nest' : null)}
            roles={(rolesQuery.data ?? [])
              .map((role) => role.name)
              .filter(
                (role) =>
                  role !== detail.name &&
                  role !== 'root' &&
                  role.toUpperCase() !== PROTECTED_ROLE &&
                  !nestedRoles.includes(role) &&
                  !parentRoles.includes(role)
              )}
            onDone={refreshDetail}
          />
        </>
      ) : null}
    </Tabs>
  )
}

function sentence(value: string) {
  const lower = value.replace(/_/g, ' ').toLowerCase()
  return lower.charAt(0).toUpperCase() + lower.slice(1)
}

const PRIVILEGE_GROUPS = {TABLE: 'Tables', DATABASE: 'Databases', STAGE: 'Stages', OTHER: 'Other'}

function privilegeGroup(privilege: RolePrivilege) {
  // An ALL or FUTURE scope belongs with its kind: ALL TABLE with tables.
  const kind = privilege.OBJECT_TYPE?.toUpperCase().replace(/^(ALL|FUTURE) /, '')
  return kind === 'TABLE' || kind === 'DATABASE' || kind === 'STAGE' ? kind : 'OTHER'
}

function privilegeObject(privilege: RolePrivilege) {
  const parts = [privilege.OBJECT_DATABASE, privilege.OBJECT_NAME].filter(Boolean)
  if (parts.length > 0) return parts.join('.')
  return privilege.OBJECT_CATALOG || privilege.OBJECT_TYPE || '—'
}

function RoleTable({
  title,
  passLabel,
  roles,
  related,
  passValue,
  grantFor,
  empty,
  onRemove,
  removeLabel,
}: {
  title: string
  passLabel: string
  roles: string[]
  grantFor: (role: string) => NestingGrant | undefined
  related: Map<string, RoleDetail>
  passValue: (detail: RoleDetail | undefined) => string
  empty: string
  onRemove?: (role: string) => void
  removeLabel: string
}) {
  return (
    <section aria-label={title} className='flex min-w-0 flex-col gap-2.5'>
      <SectionHeading title={title} count={roles.length} />
      <TableCard>
        {roles.length === 0 ? (
          <p className='px-3 py-3 type-body text-muted-foreground'>{empty}</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className='ps-2.5'>Role</TableHead>
                <TableHead className='w-[220px]'>{passLabel}</TableHead>
                <TableHead className='w-[110px] text-end'>Members</TableHead>
                <TableHead className='w-[180px]'>Nested by</TableHead>
                <TableHead className='w-[52px] pe-2.5'>
                  <span className='sr-only'>Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {roles.map((role) => {
                const detail = related.get(role)
                const grant = grantFor(role)
                return (
                  <TableRow key={role}>
                    <TableCell className='ps-2.5'>
                      <Link
                        to='/roles/$name'
                        params={{ name: role }}
                        className='type-mono text-foreground hover:underline'
                      >
                        {role}
                      </Link>
                    </TableCell>
                    <TableCell>{passValue(detail)}</TableCell>
                    <TableCell className='text-end tabular-nums'>
                      {detail ? detail.members.users.length : '—'}
                    </TableCell>
                    <TableCell>
                      {grant ? `${grant.granted_by} · ${new Date(grant.granted_at).toLocaleDateString('en-US', {
                        month: 'short', day: 'numeric', year: 'numeric',
                      })}` : '—'}
                    </TableCell>
                    <TableCell className='pe-2.5 text-end'>
                      {onRemove ? (
                        <RowMenu label={`Actions for ${role}`}>
                          <DropdownMenuItem
                            variant='destructive'
                            onSelect={() => onRemove(role)}
                          >
                            <Trash2 />
                            {removeLabel}
                          </DropdownMenuItem>
                        </RowMenu>
                      ) : null}
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        )}
      </TableCard>
    </section>
  )
}
