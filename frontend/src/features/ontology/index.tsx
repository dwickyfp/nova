import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { getRouteApi } from '@tanstack/react-router'
import { z } from 'zod'
import { useNevaSurface } from '@/features/assistant/neva-surface-hook'
import { defineNevaCapability } from '@/features/assistant/surface-registry'
import { GitBranch, Plus } from 'lucide-react'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Button } from '@/components/ui/button'
import { PageHeader } from '@/components/ui/page-header'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ontologyApi } from './api'
import { ChecksTab } from './checks-tab'
import { ConceptsTab } from './concepts-tab'
import { DerivedTab } from './derived-tab'
import { DomainsTab } from './domains-tab'
import { EvaluationTab } from './evaluation-tab'
import { useOntologyKey } from './model'
import { OverviewTab } from './overview-tab'
import { ProposalsTab } from './proposals-tab'
import { ConceptDialog } from './proposal-forms'
import { ReleasesTab } from './releases-tab'

const ONTOLOGY_TABS = [
  'overview', 'concepts', 'derived', 'checks', 'proposals', 'evaluation', 'releases', 'domains',
] as const

export type OntologyTab = (typeof ONTOLOGY_TABS)[number]

const route = getRouteApi('/_authenticated/business-ontology')

/** The routed page: the open tab is kept in the URL. */
export function BusinessOntologyPage() {
  const { tab } = route.useSearch()
  const navigate = route.useNavigate()
  return (
    <BusinessOntology
      tab={tab}
      onTabChange={(next) =>
        navigate({ search: { tab: next === 'overview' ? undefined : next }, replace: true })
      }
    />
  )
}

export function BusinessOntology({
  tab: initial = 'overview',
  onTabChange,
}: {
  tab?: OntologyTab
  onTabChange?: (tab: OntologyTab) => void
}) {
  const [tab, setTab] = useState<OntologyTab>(initial)
  const [proposing, setProposing] = useState(false)
  const pending = useQuery({
    queryKey: useOntologyKey('proposals', 'all'),
    queryFn: () => ontologyApi.proposals(),
  })
  const inReview = (pending.data ?? []).filter((item) => item.status === 'PENDING').length
  const change = (value: string) => {
    setTab(value as OntologyTab)
    onTabChange?.(value as OntologyTab)
  }
  useNevaSurface({
    id: 'business_ontology',
    route: '/business-ontology',
    title: 'Business Ontology',
    context: () => ({ view: { activeTab: tab, filters: { proposalsInReview: inReview } } }),
    capabilities: [
      defineNevaCapability({
        name: 'tab.open', risk: 'safe',
        argsSchema: z.object({ tab: z.enum(ONTOLOGY_TABS) }),
        execute: ({ tab: next }) => change(next),
      }),
      defineNevaCapability({
        name: 'surface.refresh', risk: 'safe', argsSchema: z.object({}),
        execute: () => pending.refetch({ throwOnError: true }),
      }),
    ],
    suggestedActions: [
      { label: 'What does a term mean', prompt: 'What does net revenue officially mean?' },
      { label: 'My suggestions', prompt: 'Were my definition suggestions approved?' },
    ],
  })

  return (
    <>
      <Header fixed />
      <Main fixed fluid className='p-0'>
        <PageHeader
          className='shrink-0 px-5 pt-4 pb-2.5'
          title='Business Ontology'
          description='What the business means by each term, how terms relate, and which governed metric computes it. Studio answers with these definitions.'
          actions={
            <>
              <Button variant='outline' onClick={() => change('releases')}>
                <GitBranch />
                Releases
              </Button>
              <Button onClick={() => setProposing(true)}>
                <Plus />
                New concept
              </Button>
            </>
          }
        />
        <Tabs value={tab} onValueChange={change} className='flex min-h-0 flex-1 flex-col gap-0'>
          <TabsList className='h-8 w-full max-w-full shrink-0 justify-start gap-[18px] overflow-x-auto px-5 [scrollbar-width:none] [&>[role=tab]]:flex-none'>
            <TabsTrigger value='overview'>Overview</TabsTrigger>
            <TabsTrigger value='concepts'>Concepts</TabsTrigger>
            <TabsTrigger value='derived'>Derived</TabsTrigger>
            <TabsTrigger value='checks'>Checks</TabsTrigger>
            <TabsTrigger value='proposals'>
              Proposals
              {inReview ? (
                <span className='type-caption text-muted-foreground tabular-nums'>{inReview}</span>
              ) : null}
            </TabsTrigger>
            <TabsTrigger value='evaluation'>Evaluation</TabsTrigger>
            <TabsTrigger value='releases'>Releases</TabsTrigger>
            <TabsTrigger value='domains'>Domains</TabsTrigger>
          </TabsList>
          <div className='min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pt-4 pb-5'>
            <TabsContent value='overview'>
              <OverviewTab onOpen={change} />
            </TabsContent>
            <TabsContent value='concepts'>
              <ConceptsTab />
            </TabsContent>
            <TabsContent value='derived'>
              <DerivedTab />
            </TabsContent>
            <TabsContent value='checks'>
              <ChecksTab />
            </TabsContent>
            <TabsContent value='proposals'>
              <ProposalsTab />
            </TabsContent>
            <TabsContent value='evaluation'>
              <EvaluationTab />
            </TabsContent>
            <TabsContent value='releases'>
              <ReleasesTab />
            </TabsContent>
            <TabsContent value='domains'>
              <DomainsTab />
            </TabsContent>
          </div>
        </Tabs>
        <ConceptDialog open={proposing} onOpenChange={setProposing} />
      </Main>
    </>
  )
}
