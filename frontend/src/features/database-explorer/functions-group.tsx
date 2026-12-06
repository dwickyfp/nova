import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Activity, Code, Ellipsis, Plus, Sigma } from 'lucide-react'
import { api } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Table as DataTable, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Callout, FilterPopover, Toolbar, ToolbarSearch, ToolbarSpacer } from '@/features/monitoring/components/lake-kit'
import { NewFunctionDialog } from '@/features/functions/new-function-dialog'
import { usageCount } from './helpers'
import { GroupPager, type PageSize } from './group-table'
import { ObjectBody, ObjectHeader, type Fact } from './object-header'
import type { DatabaseObjectsResponse, ExplorerNode, FunctionsUsageResponse } from './types'

const LANGUAGES = ['SQL', 'Python', 'Java', 'AI'] as const

/**
 * Frame 07: the Functions group of a schema. Signatures, languages and return
 * types come from the engine's function list. "Calls · 30 d" sums the
 * evaluations the engine reports for the caller's statements (the caller's
 * own, or everyone's for an administration role); when it does not report
 * them, the column counts the statements instead ("Queries · 30 d").
 */
export function FunctionsGroup({
  node,
  objects,
  onOpenNode,
  onQuery,
}: {
  node: ExplorerNode
  objects?: DatabaseObjectsResponse
  onOpenNode?: (id: string, expand: string[]) => void
  onQuery?: (sql: string) => void
}) {
  const [language, setLanguage] = useState('all')
  const [creating, setCreating] = useState(false)
  const [search, setSearch] = useState('')
  const [owners, setOwners] = useState<string[]>([])
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState<PageSize>('50')
  const epoch = useAuthStore((state) => state.securityEpoch)
  const database = node.database ?? ''
  const usage = useQuery<FunctionsUsageResponse>({
    queryKey: ['explorer', 'functions-usage', epoch, database],
    queryFn: () => api.get<FunctionsUsageResponse>(`/explorer/databases/${encodeURIComponent(database)}/functions-usage?days=30`),
    enabled: Boolean(database),
    staleTime: 60_000,
    retry: false,
  })

  const children = (node.children ?? []).filter((child) => !child.id.endsWith('-empty'))
  const summaries = new Map((objects?.functions ?? []).map((fn) => [fn.name, fn]))
  // Calls are evaluations the engine reported; without them the page counts statements.
  const withCalls = Boolean(usage.data?.functions.length) && usage.data!.functions.every((fn) => fn.calls != null)
  const queries = new Map((usage.data?.functions ?? []).map((fn) => [fn.name, withCalls ? fn.calls! : fn.queries]))
  const rows = children.map((child) => {
    const fn = summaries.get(child.label)
    return {
      id: child.id,
      name: child.label,
      signature: fn?.signature ?? null,
      language: fn?.language ?? 'SQL',
      returns: fn?.return_type ?? null,
      owner: fn?.definer ?? null,
      queries: queries.get(child.label),
    }
  })
  const byLanguage = (name: string) => rows.filter((row) => row.language === name).length
  const languages = LANGUAGES.filter((name) => byLanguage(name) > 0)
  const total = usage.data ? usage.data.functions.reduce((sum, fn) => sum + (withCalls ? fn.calls! : fn.queries), 0) : null
  const unit = withCalls ? (total === 1 ? 'call' : 'calls') : total === 1 ? 'query' : 'queries'

  const needle = search.trim().toLowerCase()
  const filtered = rows.filter(
    (row) =>
      (language === 'all' || row.language === language) &&
      (!needle || row.name.toLowerCase().includes(needle)) &&
      (owners.length === 0 || owners.includes(row.owner ?? '')),
  )
  const ownerOptions = [...new Set(rows.map((row) => row.owner).filter((owner): owner is string => !!owner))].map((value) => ({
    value,
    count: rows.filter((row) => row.owner === value).length,
  }))
  const size = Number(pageSize)
  const pages = Math.max(1, Math.ceil(filtered.length / size))
  const current = Math.min(page, pages - 1)
  const shown = filtered.slice(current * size, (current + 1) * size)

  const facts: Fact[] = [
    { icon: Sigma, label: `${rows.length} function${rows.length === 1 ? '' : 's'}` },
    ...(languages.length ? [{ icon: Code, label: languages.map((name) => `${byLanguage(name)} ${name}`).join(' · ') }] : []),
    ...(total != null ? [{ icon: Activity, label: `${usageCount(total)} ${unit} in 30 days` }] : []),
  ]
  const open = (id: string) => onOpenNode?.(id, [node.id])

  return (
    <div className='flex flex-col'>
      <ObjectHeader
        node={node}
        icon={Sigma}
        tone='green'
        parents={node.path.slice(0, -1)}
        name={node.label}
        facts={facts}
        menuItems={
          onQuery ? (
            <DropdownMenuItem onSelect={() => onQuery(`SHOW FUNCTIONS FROM ${database};`)}>
              <Code />
              List in a query
            </DropdownMenuItem>
          ) : null
        }
        actions={
          onQuery ? (
            <Button size='sm' onClick={() => setCreating(true)}>
              <Plus />
              New function
            </Button>
          ) : null
        }
      />
      <Tabs
        value={language}
        onValueChange={(value) => {
          setLanguage(value)
          setPage(0)
        }}
        className='gap-0'
      >
        <TabsList aria-label='Function languages' className='w-full px-5'>
          <TabsTrigger value='all'>
            All
            <span className='type-caption text-muted-foreground tabular-nums'>{rows.length}</span>
          </TabsTrigger>
          {languages.map((name) => (
            <TabsTrigger key={name} value={name}>
              {name}
              <span className='type-caption text-muted-foreground tabular-nums'>{byLanguage(name)}</span>
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      <ObjectBody>
        {language === 'AI' ? (
          <Callout tone='info'>
            These functions call a model through the built-in AI functions. Built-ins such as ai_classify are listed in AI
            Providers, under SQL AI functions.
          </Callout>
        ) : null}
        <Toolbar>
          <ToolbarSearch
            value={search}
            onChange={(value) => {
              setSearch(value)
              setPage(0)
            }}
            placeholder={language === 'AI' ? 'Search AI functions' : 'Search functions'}
          />
          <FilterPopover label='Owner' options={ownerOptions} value={owners} onChange={setOwners} mono />
          {usage.data?.scope === 'own' ? (
            <>
              <ToolbarSpacer />
              <span className='type-caption text-muted-foreground'>Your own queries over the last 30 days</span>
            </>
          ) : null}
        </Toolbar>
        <div className='overflow-hidden rounded-xl border border-border bg-surface'>
          <DataTable>
            <TableHeader>
              <TableRow className='hover:bg-transparent'>
                <TableHead className='w-[150px]'>Name</TableHead>
                <TableHead>Signature</TableHead>
                <TableHead className='w-[80px]'>Language</TableHead>
                <TableHead className='w-[104px]'>Returns</TableHead>
                <TableHead className='w-[90px] text-right'>{withCalls ? 'Calls · 30 d' : 'Queries · 30 d'}</TableHead>
                <TableHead className='w-[120px]'>Owner</TableHead>
                <TableHead className='w-[44px]'>
                  <span className='sr-only'>Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.length === 0 ? (
                <TableRow className='hover:bg-transparent'>
                  <TableCell colSpan={7} className='h-[34px] text-muted-foreground'>
                    {filtered.length < rows.length ? 'Nothing matches your filters.' : 'No functions you can see.'}
                  </TableCell>
                </TableRow>
              ) : (
                shown.map((row) => (
                  <TableRow
                    key={row.id}
                    tabIndex={0}
                    className='cursor-pointer focus-visible:bg-subtle focus-visible:outline-none'
                    onClick={() => open(row.id)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') open(row.id)
                    }}
                  >
                    <TableCell className='h-[34px] max-w-[150px] truncate type-body-medium'>{row.name}</TableCell>
                    <TableCell className='max-w-0 truncate type-mono text-ink-secondary'>{row.signature ?? '—'}</TableCell>
                    <TableCell>{row.language}</TableCell>
                    <TableCell className='truncate type-mono text-ink-secondary'>{row.returns ?? '—'}</TableCell>
                    <TableCell className='text-right tabular-nums'>
                      {row.queries != null ? usageCount(row.queries) : usage.isLoading ? '…' : '—'}
                    </TableCell>
                    <TableCell className='truncate'>{row.owner ?? '—'}</TableCell>
                    <TableCell className='text-right' onClick={(event) => event.stopPropagation()}>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant='ghost' size='icon-sm' aria-label={`Actions for ${row.name}`}>
                            <Ellipsis />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align='end'>
                          <DropdownMenuItem onSelect={() => open(row.id)}>
                            <Sigma />
                            Open
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </DataTable>
          {filtered.length > 0 ? (
            <GroupPager
              first={current * size + 1}
              last={current * size + shown.length}
              total={filtered.length}
              pageSize={pageSize}
              onPageSize={(value) => {
                setPageSize(value)
                setPage(0)
              }}
              onPrevious={current === 0 ? undefined : () => setPage(current - 1)}
              onNext={current >= pages - 1 ? undefined : () => setPage(current + 1)}
            />
          ) : null}
        </div>
      </ObjectBody>
      {onQuery ? <NewFunctionDialog open={creating} onOpenChange={setCreating} database={database} onOpenSql={onQuery} /> : null}
    </div>
  )
}
