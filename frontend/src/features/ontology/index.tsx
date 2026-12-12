import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Network } from 'lucide-react'
import { getRouteApi } from '@tanstack/react-router'
import { z } from 'zod'
import { useAstroSurface } from '@/features/assistant/astro-surface-hook'
import { defineAstroCapability } from '@/features/assistant/surface-registry'
import { GitBranch, Plus } from 'lucide-react'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadingOverlay } from '@/components/ui/loading-overlay'
import { PageHeader } from '@/components/ui/page-header'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ontologyApi } from './api'
import { ChecksTab } from './checks-tab'
import { ConceptsTab } from './concepts-tab'
import { DerivedTab } from './derived-tab'
import { DomainsTab } from './domains-tab'
import { EvaluationTab } from './evaluation-tab'
import { useOntologyKey } from './model'
import { Segmented } from '@/features/native-dataviz/lake-kit'
import { OverviewTab } from './overview-tab'
import { ProposalsTab } from './proposals-tab'
import { ConceptInspector, type InspectorTab } from './concept-inspector'
import { GraphCanvas, type CanvasView } from './graph-canvas'
import { NewConceptDialog } from './new-concept-dialog'
import { RelationDialog } from './proposal-forms'
import { ReleasesDrawer } from './releases-drawer'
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
  // The canvas is the page (frame 16); List keeps the governance tabs.
  const [view, setView] = useState<CanvasView>(initial === 'overview' ? 'graph' : 'list')
  const [proposing, setProposing] = useState(false)
  const [releasesOpen, setReleasesOpen] = useState(false)
  const [focusId, setFocusId] = useState<string | null>(null)
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('details')
  const [relating, setRelating] = useState(false)
  const graph = useQuery({ queryKey: useOntologyKey('graph'), queryFn: ontologyApi.graph })
  const focus = graph.data?.concepts.find((concept) => concept.id === focusId) ?? null
  const focusDomain = focus ? graph.data?.domains.find((domain) => domain.id === focus.domain_id) ?? null : null
  const openConcept = (id: string | null, inspector: InspectorTab = 'details') => {
    setFocusId(id)
    setInspectorTab(inspector)
  }
  const pending = useQuery({
    queryKey: useOntologyKey('proposals', 'all'),
    queryFn: () => ontologyApi.proposals(),
  })
  const inReview = (pending.data ?? []).filter((item) => item.status === 'PENDING').length
  const change = (value: string) => {
    setTab(value as OntologyTab)
    onTabChange?.(value as OntologyTab)
  }
  useAstroSurface({
    id: 'business_ontology',
    route: '/business-ontology',
    title: 'Business Ontology',
    context: () => ({ view: { activeTab: view === 'graph' ? 'graph' : tab, focus: focus?.label ?? null, filters: { proposalsInReview: inReview } } }),
    capabilities: [
      defineAstroCapability({
        name: 'tab.open', risk: 'safe',
        argsSchema: z.object({ tab: z.enum(ONTOLOGY_TABS) }),
        execute: ({ tab: next }) => { setView('list'); change(next) },
      }),
      defineAstroCapability({
        name: 'concept.focus', risk: 'safe',
        argsSchema: z.object({ concept: z.string().min(1).max(200) }),
        execute: ({ concept }) => {
          const found = graph.data?.concepts.find((item) => item.label.toLowerCase() === concept.toLowerCase())
          if (!found) throw new Error(`No concept named ${concept} on the canvas`)
          setView('graph')
          openConcept(found.id)
        },
      }),
      defineAstroCapability({
        name: 'surface.refresh', risk: 'safe', argsSchema: z.object({}),
        execute: () => Promise.all([pending.refetch({ throwOnError: true }), graph.refetch({ throwOnError: true })]),
      }),
    ],
    suggestedActions: [
      { label: 'What does a term mean', prompt: 'What does net revenue officially mean?' },
      { label: 'My suggestions', prompt: 'Were my definition suggestions approved?' },
    ],
  })

  const header = (
    <PageHeader
      className='shrink-0 px-5 pt-4 pb-3.5'
      title='Business Ontology'
      description='What the business means by each term, how terms relate, and which data stands for them.'
      actions={
        <>
          <Button variant='outline' onClick={() => setReleasesOpen(true)}>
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
  )

  const list = (
    <Tabs value={tab} onValueChange={change} className='flex min-h-0 flex-1 flex-col gap-0'>
      <div className='flex shrink-0 items-center gap-3 pe-5'>
        <TabsList className='h-8 min-w-0 flex-1 justify-start gap-[18px] overflow-x-auto px-5 [scrollbar-width:none] [&>[role=tab]]:flex-none'>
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
        <Segmented<CanvasView> label='View' role='tablist' value={view} onChange={setView}
          items={[{ value: 'graph', label: 'Graph' }, { value: 'list', label: 'List' }]} />
      </div>
      <div className='min-h-0 flex-1 overflow-y-auto overscroll-contain border-t border-border px-5 pt-4 pb-5'>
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
  )

  const canvas = graph.isPending ? (
    <LoadingOverlay label='Loading the Business Ontology' />
  ) : graph.isError || !graph.data ? (
    <div className='p-5'>
      <EmptyState icon={Network} title='The Business Ontology could not load' description={graph.error?.message ?? 'Try again in a moment.'} />
    </div>
  ) : graph.data.concepts.length === 0 ? (
    <div className='flex flex-col gap-4 border-t border-border p-5'>
      <EmptyState icon={Network} title='No concepts yet'
        description='Propose a concept, or draft concepts from a semantic view.'
        action={<Button variant='outline' onClick={() => { setView('list'); change('concepts') }}>Open the list</Button>} />
    </div>
  ) : (
    <GraphCanvas graph={graph.data} focusId={focus?.id ?? null} onFocus={(id) => openConcept(id)} view={view}
      onViewChange={setView} onOpenRelation={(relation) => openConcept(relation.source_id, 'relations')} />
  )

  return (
    <>
      <Header fixed />
      <Main fixed fluid className='p-0'>
        <div className='flex min-h-0 flex-1 flex-col lg:flex-row'>
          <section className='flex min-h-0 min-w-0 flex-1 flex-col'>
            {header}
            {view === 'graph' ? canvas : list}
          </section>
          {view === 'graph' && focus && focusDomain && graph.data ? (
            <ConceptInspector concept={focus} domain={focusDomain} graph={graph.data} tab={inspectorTab}
              onTabChange={setInspectorTab} onClose={() => openConcept(null)} onAddRelation={() => setRelating(true)}
              onOpenConcept={(id) => openConcept(id)} />
          ) : null}
        </div>
        <NewConceptDialog open={proposing} onOpenChange={setProposing} graph={graph.data} />
        <ReleasesDrawer open={releasesOpen} onOpenChange={setReleasesOpen} />
        {focus ? <RelationDialog source={focus} open={relating} onOpenChange={setRelating} /> : null}
      </Main>
    </>
  )
}
