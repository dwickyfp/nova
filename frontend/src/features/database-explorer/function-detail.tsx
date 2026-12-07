import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Code, Eye, Info, Layers, Pencil, Sigma, Terminal, UserCog, Users, Workflow, type LucideIcon } from 'lucide-react'
import { api } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { Button } from '@/components/ui/button'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { CatalogMetadataSection } from './catalog-metadata-section'
import { ObjectBody, ObjectHeader, PropertyList, type Fact } from './object-header'
import { Figures, InsightsHeading, ItemRow, Spark } from './object-insights'
import { functionLanguage, parameterNames, usageCount } from './helpers'
import { SqlCodeBlock } from './sql-code-block'
import { AccessTab, Figure, InsightCard, PopularityBars, Quiet, shortDate, useSecurable } from './table-insights'
import type { ExplorerNode, FunctionDetailResponse, FunctionInsightsResponse, TableAccessResponse } from './types'

type FunctionTab = 'insights' | 'definition' | 'access' | 'details'

const USED_IN_ICONS: Record<string, LucideIcon> = { Metric: Layers, View: Eye, Task: Workflow }

function functionPath(catalog: string, database: string, name: string): string {
  return `/explorer/databases/${encodeURIComponent(database)}/functions/${encodeURIComponent(name)}`
    + (catalog ? `?catalog=${encodeURIComponent(catalog)}` : '')
}

/** `path` + `/sub`, keeping the `?catalog=` query after it. */
function subPath(path: string, sub: string, query = ''): string {
  const [base, catalog] = path.split('?')
  const params = [query, catalog].filter(Boolean).join('&')
  return `${base}/${sub}${params ? `?${params}` : ''}`
}

/**
 * Frame 04p: a function's definition, the statements that called it over the
 * last 30 days (the caller's own, or everyone's for an administration role),
 * what calls it, and who may call it.
 */
export function FunctionDetail({
  node,
  detail,
  onQuery,
}: {
  node: ExplorerNode
  detail: FunctionDetailResponse
  onQuery?: (sql: string) => void
}) {
  const [tab, setTab] = useState<FunctionTab>('insights')
  const epoch = useAuthStore((state) => state.securityEpoch)
  const catalog = node.catalog ?? ''
  const qualified = `${detail.database}.${detail.name}`
  const path = functionPath(catalog, detail.database, detail.name)
  const insights = useQuery<FunctionInsightsResponse>({
    queryKey: ['explorer', 'function-insights', epoch, detail.database, detail.name],
    queryFn: () => api.get<FunctionInsightsResponse>(subPath(path, 'insights', 'days=30')),
    staleTime: 60_000,
    retry: false,
  })
  const access = useQuery<TableAccessResponse>({
    queryKey: ['explorer', 'function-access', epoch, detail.database, detail.name],
    queryFn: () => api.get<TableAccessResponse>(subPath(path, 'access')),
    staleTime: 60_000,
    retry: false,
  })
  const securable = useSecurable(catalog, detail.database, detail.name)
  const owner = securable.data?.owner_name ?? detail.definer
  const callers = (access.data?.grants ?? []).filter((grant) => grant.privileges.includes('USAGE')).map((grant) => grant.role)
  const ddl = detail.create_ddl ?? (detail.definition ? `${detail.signature ?? qualified}\n${detail.definition}` : null)
  const data = insights.data
  const args = parameterNames(detail.create_ddl)

  const facts: Fact[] = [
    { icon: Code, label: `${functionLanguage(detail)}${detail.return_type ? ` · returns ${detail.return_type}` : ''}` },
    ...(owner ? [{ icon: UserCog, label: `Owner ${owner}` }] : []),
    ...(callers.length ? [{ icon: Users, label: `Callable by ${callers.join(', ')}` }] : []),
    ...(detail.last_altered || detail.created ? [{ dot: 'success' as const, label: `Edited ${shortDate(detail.last_altered ?? detail.created ?? '')}` }] : []),
    ...(data && data.popularity > 0 ? [{ label: 'Popularity', after: <PopularityBars level={data.popularity} /> }] : []),
  ]

  return (
    <div className='flex flex-col'>
      <ObjectHeader
        node={node}
        icon={Sigma}
        tone='green'
        parents={[catalog, detail.database]}
        name={detail.name}
        facts={facts}
        menuItems={
          <DropdownMenuItem onSelect={() => setTab('details')}>
            <Info />
            Details and properties
          </DropdownMenuItem>
        }
        actions={
          onQuery ? (
            <>
              {detail.create_ddl ? (
                <Button variant='outline' size='sm' onClick={() => onQuery(detail.create_ddl!.replace(/^CREATE\s+FUNCTION/i, 'CREATE OR REPLACE FUNCTION'))}>
                  <Pencil />
                  Edit
                </Button>
              ) : null}
              <Button size='sm' onClick={() => onQuery(`SELECT ${qualified}(${args.join(', ')})\nFROM ${detail.database}.<table>\nLIMIT 100;`)}>
                <Terminal />
                Use in query
              </Button>
            </>
          ) : null
        }
      />
      <Tabs value={tab} onValueChange={(value) => setTab(value as FunctionTab)} className='gap-0'>
        <TabsList aria-label='Function views' className='w-full px-5'>
          <TabsTrigger value='insights'>Insights</TabsTrigger>
          <TabsTrigger value='definition'>Definition</TabsTrigger>
          <TabsTrigger value='access'>Access</TabsTrigger>
        </TabsList>
        <TabsContent value='insights'>
          <ObjectBody>
            {ddl ? <SqlCodeBlock inset source={ddl} label='Function definition' /> : null}
            <InsightsHeading period='Last 30 days' note={data?.scope === 'own' ? 'Your own queries only' : undefined} />
            <div className='grid items-start gap-3 xl:grid-cols-2'>
              <InsightCard title='Calls'>
                <Figures>
                  {/* The engine does not count evaluations, so Calls shows a dash. */}
                  <Figure label='Calls' value={data?.calls != null ? usageCount(data.calls) : '—'} />
                  <Figure label='Queries' value={data ? usageCount(data.queries) : '—'} />
                  <Figure
                    label='Errors'
                    value={data ? usageCount(data.errors) : '—'}
                    tone={data ? (data.errors === 0 ? 'text-status-success' : 'text-status-danger') : undefined}
                  />
                </Figures>
                {data ? (
                  <Spark
                    values={data.per_day.map((point) => point.value)}
                    width={400}
                    height={30}
                    label={`Queries per day over the last ${data.days} days`}
                    titles={data.per_day.map((point) => `${point.day}: ${point.value.toLocaleString('en-US')}`)}
                  />
                ) : (
                  <Quiet>{insights.isLoading ? 'Loading…' : 'No usage to show.'}</Quiet>
                )}
              </InsightCard>
              <InsightCard title='Used in'>
                {data?.used_in.length ? (
                  data.used_in.map((item) => (
                    <ItemRow key={`${item.kind}:${item.label}`} icon={USED_IN_ICONS[item.kind] ?? Sigma} name={item.label} meta={item.kind} mono />
                  ))
                ) : (
                  <Quiet>{insights.isLoading ? 'Loading…' : 'Nothing you can see calls this function.'}</Quiet>
                )}
              </InsightCard>
            </div>
          </ObjectBody>
        </TabsContent>
        <TabsContent value='definition'>
          <ObjectBody tab>{ddl ? <SqlCodeBlock source={ddl} label='Function DDL' /> : <Quiet>The engine returned no definition.</Quiet>}</ObjectBody>
        </TabsContent>
        <TabsContent value='access'>
          <AccessTab detail={{ database: detail.database, name: detail.name }} access={access} noun='function' />
        </TabsContent>
        <TabsContent value='details'>
          <ObjectBody tab>
            <CatalogMetadataSection catalog={catalog} database={detail.database} object={detail.name} />
            <PropertyList
              items={[
                ['Signature', detail.signature || '—'],
                ['Return type', detail.return_type || '—'],
                ['Kind', detail.function_type || '—'],
                ['Deterministic', detail.is_deterministic || '—'],
                ['Definer', detail.definer || '—'],
              ]}
            />
          </ObjectBody>
        </TabsContent>
      </Tabs>
    </div>
  )
}
