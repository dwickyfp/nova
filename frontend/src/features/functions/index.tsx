import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { useNavigate } from '@tanstack/react-router'
import {
  AlertCircle,
  Code,
  Copy,
  Ellipsis,
  Plus,
  RefreshCw,
  Search,
  Sigma,
  Trash2,
  X,
} from 'lucide-react'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { LoadingLines } from '@/components/ui/loading-overlay'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Fact, IconTile, TableFooterBar } from '@/features/stages/stage-ui'
import { cn } from '@/lib/utils'
import { NewFunctionDialog } from './new-function-dialog'
import {
  deleteUDF,
  fetchBuiltinFunctions,
  fetchUDFs,
  type UserDefinedFunction,
} from './api'

/** The tab is a language of user-defined functions, or the engine's built-ins. */
type Tab = 'all' | 'sql' | 'python' | 'java' | 'builtin'

const LANGUAGES: Array<{ value: Exclude<Tab, 'all' | 'builtin'>; label: string }> = [
  { value: 'sql', label: 'SQL' },
  { value: 'python', label: 'Python' },
  { value: 'java', label: 'Java' },
]

function languageLabel(type: string) {
  return LANGUAGES.find((language) => language.value === type.toLowerCase())?.label ?? type
}

function signature(fn: Pick<UserDefinedFunction, 'name' | 'args'>) {
  return `${fn.name}(${fn.args ?? ''})`
}

/**
 * Functions (frame 07): user-defined functions by language, and the engine's
 * built-in functions, in one table under the group header.
 */
export default function FunctionsPage() {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const [tab, setTab] = useState<Tab>('all')
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<string | null>(null)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(50)
  const [createOpen, setCreateOpen] = useState(false)
  const [dropTarget, setDropTarget] = useState<UserDefinedFunction | null>(null)

  const udfQuery = useQuery({ queryKey: ['functions', 'udf'], queryFn: fetchUDFs })
  const builtinQuery = useQuery({
    queryKey: ['functions', 'builtin'],
    queryFn: fetchBuiltinFunctions,
  })

  const deleteMutation = useMutation({
    mutationFn: (fn: UserDefinedFunction) => deleteUDF(fn),
    onSuccess: (_res, fn) => {
      queryClient.invalidateQueries({ queryKey: ['functions', 'udf'] })
      toast.success(`Function "${fn.name}" deleted`)
      setDropTarget(null)
    },
    onError: (err: Error) => {
      toast.error(err.message || 'Failed to delete function')
    },
  })

  const udfs = useMemo(() => udfQuery.data?.functions ?? [], [udfQuery.data])
  const builtins = useMemo(() => builtinQuery.data?.functions ?? [], [builtinQuery.data])
  const counts = useMemo(() => {
    const byLanguage = new Map<string, number>()
    for (const fn of udfs) {
      const key = fn.function_type.toLowerCase()
      byLanguage.set(key, (byLanguage.get(key) ?? 0) + 1)
    }
    return byLanguage
  }, [udfs])
  const languages = LANGUAGES.filter((language) => (counts.get(language.value) ?? 0) > 0)
  const builtinTab = tab === 'builtin'
  const filterOptions = builtinTab
    ? (builtinQuery.data?.categories ?? []).map((category) => category.name)
    : (udfQuery.data?.databases ?? [])
  const filterKey = builtinTab ? 'Category' : 'Database'
  const needle = search.trim().toLowerCase()

  const shownUdfs = udfs.filter((fn) => {
    if (tab !== 'all' && fn.function_type.toLowerCase() !== tab) return false
    if (filter && fn.database !== filter) return false
    return !needle || signature(fn).toLowerCase().includes(needle)
  })
  const shownBuiltins = builtins.filter((fn) => {
    if (filter && fn.category !== filter) return false
    return (
      !needle ||
      fn.name.toLowerCase().includes(needle) ||
      fn.signature.toLowerCase().includes(needle)
    )
  })
  const total = builtinTab ? shownBuiltins.length : shownUdfs.length
  const start = (page - 1) * pageSize
  const activeQuery = builtinTab ? builtinQuery : udfQuery

  const chooseTab = (value: string) => {
    setTab(value as Tab)
    setFilter(null)
    setPage(1)
  }

  const languageSummary = LANGUAGES.map((language) =>
    counts.get(language.value) ? `${counts.get(language.value)} ${language.label}` : null
  )
    .filter(Boolean)
    .join(' · ')

  return (
    <div data-layout='fixed' className='flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden'>
      <div className='flex flex-col gap-2 px-5 pt-3.5 pb-2.5'>
        <div className='flex min-h-7 items-center gap-2.5'>
          <IconTile icon={Sigma} />
          <h1 className='min-w-0 flex-1 truncate type-title-page text-foreground'>Functions</h1>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant='outline' size='icon-sm' aria-label='More actions for functions'>
                <Ellipsis />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align='end'>
              <DropdownMenuItem
                disabled={udfQuery.isFetching || builtinQuery.isFetching}
                onClick={() => {
                  void udfQuery.refetch()
                  void builtinQuery.refetch()
                }}
              >
                <RefreshCw />
                Refresh
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button size='sm' onClick={() => setCreateOpen(true)}>
            <Plus />
            New function
          </Button>
        </div>
        <div className='flex flex-wrap items-center gap-x-3.5 gap-y-1 sm:ps-[38px]'>
          <Fact icon={Sigma}>
            {udfs.length} user-defined function{udfs.length === 1 ? '' : 's'}
          </Fact>
          {languageSummary ? <Fact icon={Code}>{languageSummary}</Fact> : null}
          <Fact icon={Code}>{builtins.length} built-in</Fact>
        </div>
      </div>

      <Tabs value={tab} onValueChange={chooseTab} className='shrink-0'>
        <TabsList aria-label='Function language' className='w-full justify-start px-5'>
          <TabsTrigger value='all'>
            All <span className='type-caption text-muted-foreground tabular-nums'>{udfs.length}</span>
          </TabsTrigger>
          {languages.map((language) => (
            <TabsTrigger key={language.value} value={language.value}>
              {language.label}{' '}
              <span className='type-caption text-muted-foreground tabular-nums'>
                {counts.get(language.value)}
              </span>
            </TabsTrigger>
          ))}
          <TabsTrigger value='builtin'>
            Built-in{' '}
            <span className='type-caption text-muted-foreground tabular-nums'>{builtins.length}</span>
          </TabsTrigger>
        </TabsList>
      </Tabs>

      <div className='flex min-h-0 flex-1 flex-col gap-3 overflow-auto px-5 pt-3.5 pb-5'>
        <div className='flex flex-wrap items-center gap-2'>
          <div className='relative w-full sm:w-[220px]'>
            <Search
              aria-hidden='true'
              className='pointer-events-none absolute top-1/2 left-2 size-[13px] -translate-y-1/2 text-muted-foreground'
            />
            <Input
              type='search'
              value={search}
              onChange={(event) => {
                setSearch(event.target.value)
                setPage(1)
              }}
              placeholder='Search functions'
              aria-label='Search functions'
              className='h-[26px] ps-[27px]'
            />
          </div>
          {filter ? (
            <span className='inline-flex h-[22px] items-center gap-1 rounded-sm border border-border bg-surface pr-1 pl-2 type-caption'>
              <span className='text-muted-foreground'>{filterKey}</span>
              <span className='text-foreground'>{filter}</span>
              <button
                type='button'
                aria-label={`Clear ${filterKey.toLowerCase()} filter`}
                className='flex size-4 items-center justify-center rounded-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
                onClick={() => setFilter(null)}
              >
                <X className='size-3' />
              </button>
            </span>
          ) : (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type='button'
                  disabled={filterOptions.length === 0}
                  className='inline-flex h-[22px] items-center gap-1 rounded-sm border border-dashed border-input bg-surface pr-2 pl-1.5 type-caption text-ink-secondary hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50'
                >
                  <Plus className='size-3' />
                  {filterKey}
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align='start' className='max-h-72 w-[200px] overflow-y-auto'>
                <DropdownMenuLabel>{filterKey}</DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  value={filter ?? ''}
                  onValueChange={(value) => {
                    setFilter(value)
                    setPage(1)
                  }}
                >
                  {filterOptions.map((option) => (
                    <DropdownMenuRadioItem key={option} value={option}>
                      {option}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <span className='ms-auto type-caption text-muted-foreground tabular-nums'>
            {total} function{total === 1 ? '' : 's'}
          </span>
        </div>

        {activeQuery.isLoading ? (
          <LoadingLines rows={6} />
        ) : activeQuery.isError ? (
          <EmptyState
            variant='error'
            icon={AlertCircle}
            title={builtinTab ? 'Could not load built-in functions' : 'Could not load functions'}
            description={`${activeQuery.error instanceof Error ? activeQuery.error.message : 'The request failed'}. Retry to load the list.`}
            action={
              <Button variant='outline' size='sm' onClick={() => void activeQuery.refetch()}>
                Retry
              </Button>
            }
          />
        ) : !builtinTab && udfs.length === 0 ? (
          <EmptyState
            icon={Sigma}
            title='No user-defined functions yet'
            description='Create a SQL, Python or Java function, then call it from any query your role can run.'
            action={
              <Button size='sm' onClick={() => setCreateOpen(true)}>
                <Plus />
                New function
              </Button>
            }
          />
        ) : (
          <div className='overflow-hidden rounded-xl border border-border bg-surface'>
            <div className='overflow-x-auto'>
              {builtinTab ? (
                <table className='w-full min-w-[720px] table-fixed'>
                  <thead>
                    <tr>
                      <Th className='w-[150px]'>Name</Th>
                      <Th>Signature</Th>
                      <Th className='w-[120px]'>Category</Th>
                      <Th className='w-[104px]'>Returns</Th>
                      <Th className='w-[30%]'>Description</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {shownBuiltins.length === 0 ? (
                      <EmptyRow colSpan={5}>
                        {builtins.length
                          ? 'No function matches the search and category filter.'
                          : 'The engine returned no built-in functions.'}
                      </EmptyRow>
                    ) : (
                      shownBuiltins.slice(start, start + pageSize).map((fn) => (
                        <tr key={fn.name} className={ROW}>
                          <td className='truncate px-2.5 type-body-medium text-foreground'>{fn.name}</td>
                          <td className='truncate px-2.5 type-mono text-ink-secondary'>{fn.signature}</td>
                          <td className='truncate px-2.5 type-body text-foreground'>{fn.category}</td>
                          <td className='truncate px-2.5 type-mono text-ink-secondary'>{fn.return_type}</td>
                          <td
                            className='truncate px-2.5 type-body text-muted-foreground'
                            title={fn.description || undefined}
                          >
                            {fn.description || '—'}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              ) : (
                <table className='w-full min-w-[720px] table-fixed'>
                  <thead>
                    <tr>
                      <Th className='w-[150px]'>Name</Th>
                      <Th>Signature</Th>
                      <Th className='w-20'>Language</Th>
                      <Th className='w-[104px]'>Returns</Th>
                      <Th className='w-[120px]'>Database</Th>
                      <Th className='w-11'>
                        <span className='sr-only'>Actions</span>
                      </Th>
                    </tr>
                  </thead>
                  <tbody>
                    {shownUdfs.length === 0 ? (
                      <EmptyRow colSpan={6}>No function matches the search and database filter.</EmptyRow>
                    ) : (
                      shownUdfs.slice(start, start + pageSize).map((fn) => (
                        <tr key={`${fn.database}.${fn.schema_name ?? ''}.${fn.name}`} className={ROW}>
                          <td className='truncate px-2.5 type-body-medium text-foreground'>{fn.name}</td>
                          <td className='truncate px-2.5 type-mono text-ink-secondary' title={signature(fn)}>
                            {signature(fn)}
                          </td>
                          <td className='px-2.5 type-body text-foreground'>{languageLabel(fn.function_type)}</td>
                          <td className='truncate px-2.5 type-mono text-ink-secondary'>{fn.return_type}</td>
                          <td className='truncate px-2.5 type-body text-foreground'>
                            {fn.scope === 'global'
                              ? 'Global'
                              : fn.schema_name
                                ? `${fn.database}.${fn.schema_name}`
                                : fn.database}
                          </td>
                          <td className='px-2.5 text-right'>
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button variant='ghost' size='icon-sm' aria-label={`Actions for ${fn.name}`}>
                                  <Ellipsis />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align='end'>
                                <DropdownMenuItem
                                  onClick={() =>
                                    void navigator.clipboard
                                      .writeText(signature(fn))
                                      .then(() => toast.success('Signature copied'))
                                  }
                                >
                                  <Copy />
                                  Copy signature
                                </DropdownMenuItem>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  variant='destructive'
                                  disabled={fn.scope === 'global'}
                                  onClick={() => setDropTarget(fn)}
                                >
                                  <Trash2 />
                                  {fn.scope === 'global' ? 'Global functions cannot be deleted here' : 'Delete function…'}
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              )}
            </div>
            <TableFooterBar
              page={page}
              pageSize={pageSize}
              total={total}
              onPageChange={setPage}
              onPageSizeChange={(value) => {
                setPageSize(value)
                setPage(1)
              }}
            />
          </div>
        )}
      </div>

      <NewFunctionDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onOpenSql={(sql) => void navigate({ to: '/workspaces', search: { q: sql } })}
      />
      <ConfirmDialog
        open={Boolean(dropTarget)}
        onOpenChange={(open) => {
          if (!open) setDropTarget(null)
        }}
        title={`Delete ${dropTarget?.name ?? ''}?`}
        desc={`Queries, views and tasks that call ${dropTarget ? signature(dropTarget) : 'it'} stop working. This cannot be undone.`}
        destructive
        confirmText='Delete function'
        isLoading={deleteMutation.isPending}
        handleConfirm={() => {
          if (dropTarget) deleteMutation.mutate(dropTarget)
        }}
      />
    </div>
  )
}

const ROW = 'h-[34px] border-b border-divider transition-colors last:border-0 hover:bg-subtle'

function Th({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <th
      scope='col'
      className={cn(
        'h-[30px] border-b border-border px-2.5 text-left type-caption font-normal text-muted-foreground',
        className
      )}
    >
      {children}
    </th>
  )
}

function EmptyRow({ colSpan, children }: { colSpan: number; children: React.ReactNode }) {
  return (
    <tr>
      <td colSpan={colSpan} className='h-[68px] px-2.5 text-center type-caption text-muted-foreground'>
        {children}
      </td>
    </tr>
  )
}

