import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { metadataApi } from '@/features/agents/metadata-api'
import { useAuthStore } from '@/stores/auth-store'
import { ontologyApi, type GraphConcept, type GraphDomain, type GraphRelation, type OntologyGraph } from './api'
import { ConceptInspector } from './concept-inspector'
import { formatChange, formatFigure } from './figures'
import { GraphCanvas } from './graph-canvas'
import { layoutGraph } from './graph-layout'
import { NewConceptDialog } from './new-concept-dialog'
import { ReleasesDrawer } from './releases-drawer'
import '@/styles/index.css'

const domain = (id: string, name: string, tone: GraphDomain['tone']): GraphDomain => ({
  id, name, description: '', icon: 'users', tone, steward_roles: [`${name.toUpperCase()}_STEWARD`], can_review: true,
})

function concept(id: string, label: string, domainId: string, kind: GraphConcept['kind'] = 'BUSINESS_ENTITY', extra: Partial<GraphConcept> = {}): GraphConcept {
  return {
    id, revision: 1, qualified_name: label, domain_id: domainId, kind, slug: label.replace(/ /g, '_'), label,
    definition: `${label} as the business means it.`, aliases: [], unit: null, grain: null, time_semantics: null,
    exclusions: [], classification: 'INTERNAL', status: 'APPROVED', proposal_id: 'p', updated_at: '2026-11-18T00:00:00Z',
    stands_for: null, headline_label: null, icon: null, trust: 'certified', draft_release: null, views: ['sales'],
    tables: ['sales.orders'], certified_by: 'sam', certified_role: 'SALES_STEWARD', certified_at: '2026-11-18T00:00:00Z',
    owner: 'sam', checks_passed: true, steward_roles: [], has_headline: true, ...extra,
  }
}

function relation(id: string, source: string, target: string, extra: Partial<GraphRelation> = {}): GraphRelation {
  return { id, source_id: source, target_id: target, type: 'RELATED_TO', verb: 'places', cardinality: '1-n', join: null,
    justification: 'Each customer places many orders', approved_by: ['Customers', 'Sales'], draft: false, ...extra }
}

const graph: OntologyGraph = {
  release: { id: 'r3', sequence: 3, published_at: '2026-11-18T00:00:00Z' },
  draft: null,
  domains: [domain('d-fin', 'Finance', 'teal'), domain('d-sales', 'Sales', 'green'), domain('d-cust', 'Customers', 'lake')],
  concepts: [
    concept('customer', 'Customer', 'd-cust'),
    concept('order', 'Order', 'd-sales', 'BUSINESS_ENTITY', { grain: 'One row per order', aliases: ['purchase'] }),
    concept('revenue', 'Net revenue', 'd-sales', 'METRIC', { unit: 'currency' }),
    concept('margin', 'Gross margin', 'd-fin', 'METRIC', { unit: 'percent', trust: 'drift' }),
  ],
  relations: [
    relation('places', 'customer', 'order'),
    relation('measures', 'revenue', 'order', { type: 'MEASURES', verb: 'measures', cardinality: null, justification: 'Bound to sales.net_revenue' }),
    relation('derives', 'margin', 'revenue', { type: 'DERIVES', verb: 'derives from', cardinality: null, justification: 'From net revenue' }),
  ],
}

function mount(node: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>)
}

afterEach(async () => {
  await cleanup()
  vi.restoreAllMocks()
})

it('lays domains out in the direction their relations read, with metric domains as a band', () => {
  const layout = layoutGraph(graph.domains, graph.concepts, graph.relations, 1204)
  // Customers places Order in Sales, so Customers comes first; Finance holds only metrics.
  expect(layout.regions.map((region) => [region.domain.name, region.band])).toEqual([
    ['Customers', false], ['Sales', false], ['Finance', true],
  ])
  expect(layout.regionWidth).toBe(340)
  // The entity sits above the metric in its region.
  expect(layout.cards.get('order')!.y).toBeLessThan(layout.cards.get('revenue')!.y)
  // Gross margin sits in the band under Net revenue, the concept it derives from.
  expect(layout.cards.get('margin')!.x).toBe(layout.cards.get('revenue')!.x)
  // A relation between rows of one column is a straight vertical line.
  const derives = layout.edges.find((edge) => edge.relation.id === 'derives')!
  expect(derives.path).toMatch(/^M(\d+) \d+L\1 \d+$/)
})

it('formats figures and their change as the cards show them', () => {
  expect(formatFigure(48200, null)).toBe('48.2K')
  expect(formatFigure(12480, null)).toBe('12,480')
  expect(formatFigure(4820000, 'currency')).toBe('$4.82M')
  expect(formatFigure(6.12, 'currency')).toBe('$6.12')
  expect(formatFigure(0.386, 'percent')).toBe('38.6%')
  const base = { label: '', as_role: null, series: [] }
  expect(formatChange({ ...base, value: 94.1, previous: 95.3, unit: 'percent' })).toEqual({ text: '−1.2 pt', direction: 'down' })
  expect(formatChange({ ...base, value: 12480, previous: 12455, unit: null })).toEqual({ text: '+0.2%', direction: 'flat' })
  expect(formatChange({ ...base, value: 1, previous: null, unit: null })).toBeNull()
})

it('shows each card with its live figure, or the reason there is none, and focuses on select', async () => {
  vi.spyOn(ontologyApi, 'headline').mockImplementation(async (id) => id === 'order'
    ? { label: 'Orders · 30 days', as_role: 'ANALYST', value: 48200, previous: 45817, series: [1, 2, 3], unit: null }
    : { label: 'Last 30 days', as_role: 'ANALYST', value: null, previous: null, series: [], unit: null, reason: 'No figure: you cannot query this metric as ANALYST.' })
  const onFocus = vi.fn()
  const screen = await mount(<GraphCanvas graph={graph} focusId={null} onFocus={onFocus} onOpenRelation={() => {}} view='graph' onViewChange={() => {}} />)
  await expect.element(screen.getByText('48.2K')).toBeVisible()
  await expect.element(screen.getByText('+5.2%')).toBeVisible()
  // No placeholder numbers when the caller cannot query a figure.
  await expect.element(screen.getByText('No figure: you cannot query this metric as ANALYST.').first()).toBeVisible()
  await expect.element(screen.getByRole('button', { name: /^Gross margin/ }).getByText('Drift')).toBeVisible()
  await expect.element(screen.getByRole('region', { name: 'Customers domain' })).toBeInTheDocument()
  await screen.getByRole('button', { name: /^Order, Business entity in Sales/ }).click()
  expect(onFocus).toHaveBeenCalledWith('order')
})

it('explains a relation and its join check, run as the caller, when its verb is hovered', async () => {
  vi.spyOn(ontologyApi, 'headline').mockResolvedValue({ label: 'x', as_role: null, value: null, previous: null, series: [], unit: null, reason: 'None' })
  const check = vi.spyOn(ontologyApi, 'joinCheck').mockResolvedValue({ match_rate: 0.998, rows: 1000, as_role: 'ANALYST' })
  const onOpenRelation = vi.fn()
  const screen = await mount(<GraphCanvas graph={graph} focusId={null} onFocus={() => {}} onOpenRelation={onOpenRelation} view='graph' onViewChange={() => {}} />)
  await userEvent.hover(screen.getByRole('button', { name: 'Relation places' }))
  const card = screen.getByRole('dialog', { name: 'Customer places Order' })
  await expect.element(card.getByText('99.8% of rows match')).toBeVisible()
  await expect.element(card.getByText('Customers and Sales')).toBeVisible()
  expect(check).toHaveBeenCalledWith('places')
  await card.getByRole('button', { name: 'Open relation' }).click()
  expect(onOpenRelation).toHaveBeenCalledWith(graph.relations[0])
})

it('shows a focused concept, its relations and the data that stands for it as your role', async () => {
  const order = graph.concepts[1]
  vi.spyOn(ontologyApi, 'headline').mockResolvedValue({ label: 'Orders · 30 days', as_role: 'ANALYST', value: 48200, previous: 45817, series: [], unit: null })
  vi.spyOn(ontologyApi, 'joinCheck').mockResolvedValue({ match_rate: 0.998, rows: 10, as_role: 'ANALYST' })
  vi.spyOn(ontologyApi, 'conceptData').mockResolvedValue({
    table: 'sales.orders', keys: ['order_id'], as_role: 'ANALYST', rows: 48210904, updated_at: null,
    metrics: [{ name: 'net_revenue', view: 'sales' }], sample: { columns: ['order_id', 'amount'], rows: [['A-1', 264]] },
  })
  let tab: 'details' | 'relations' | 'data' = 'details'
  const screen = await mount(<ConceptInspector concept={order} domain={graph.domains[1]} graph={graph} tab={tab}
    onTabChange={(next) => { tab = next }} onClose={() => {}} onAddRelation={() => {}} onOpenConcept={() => {}} />)
  await expect.element(screen.getByText('Certified by SALES_STEWARD on Nov 18')).toBeVisible()
  await expect.element(screen.getByText('Joins verified on 2 of 2 relations')).toBeVisible()
  await expect.element(screen.getByText('One row per order')).toBeVisible()
  await screen.rerender(<QueryClientProvider client={new QueryClient()}><ConceptInspector concept={order} domain={graph.domains[1]} graph={graph}
    tab='relations' onTabChange={() => {}} onClose={() => {}} onAddRelation={() => {}} onOpenConcept={() => {}} /></QueryClientProvider>)
  // Joining relations come before the metrics that measure the concept.
  const rows = screen.getByRole('list', { name: 'Relations' }).getByRole('listitem')
  await expect.element(rows.nth(0)).toHaveTextContent(/Customer\s*places\s*Order/)
  await expect.element(rows.nth(1)).toHaveTextContent('Bound to sales.net_revenue')
  await screen.rerender(<QueryClientProvider client={new QueryClient()}><ConceptInspector concept={order} domain={graph.domains[1]} graph={graph}
    tab='data' onTabChange={() => {}} onClose={() => {}} onAddRelation={() => {}} onOpenConcept={() => {}} /></QueryClientProvider>)
  await expect.element(screen.getByText('48,210,904')).toBeVisible()
  await expect.element(screen.getByText('As ANALYST')).toBeVisible()
  await expect.element(screen.getByText('264.00')).toBeVisible()
})

it('publishes the draft release by preparing then publishing it, for an administrator only', async () => {
  vi.spyOn(ontologyApi, 'releaseDraft').mockResolvedValue({
    sequence: 4, can_publish: true, checks: { passed: true, issues: [], unbound: [] },
    changes: [{ kind: 'added', text: 'Added concept Shipment to Supply' }],
  })
  const published = { id: 'r3', revision: 1, sequence: 3, base_release_id: null, manifest_hash: 'h', status: 'PUBLISHED' as const, note: '',
    published_at: '2026-11-18T00:00:00Z', created_at: '2026-11-18T00:00:00Z', actor: { principal: 'sara', active_role: 'ACCOUNTADMIN' },
    member_counts: { concept: 7, relation: 7, domain: 4 } }
  vi.spyOn(ontologyApi, 'releases').mockResolvedValue([published, { ...published, id: 'r2', sequence: 2, note: 'Added Segment' }])
  vi.spyOn(ontologyApi, 'currentRelease').mockResolvedValue({ release: published, previous_release_id: 'r2' })
  const prepare = vi.spyOn(ontologyApi, 'prepareRelease').mockResolvedValue({ ...published, id: 'r4', sequence: 4, status: 'PREPARED' })
  const publish = vi.spyOn(ontologyApi, 'publishRelease').mockResolvedValue({ ...published, id: 'r4', sequence: 4 })
  const rollback = vi.spyOn(ontologyApi, 'rollback').mockResolvedValue({ release_id: 'r2', previous_release_id: 'r3' })
  const screen = await mount(<ReleasesDrawer open onOpenChange={() => {}} />)
  await expect.element(screen.getByText('Added concept Shipment to Supply')).toBeVisible()
  await expect.element(screen.getByText('7 concepts · 7 relations · 4 domains')).toBeVisible()
  await screen.getByRole('button', { name: 'Publish v4' }).click()
  await vi.waitFor(() => expect(publish).toHaveBeenCalledWith('r4'))
  expect(prepare).toHaveBeenCalledWith('Release v4')
  await screen.getByRole('button', { name: 'Roll back' }).click()
  await vi.waitFor(() => expect(rollback).toHaveBeenCalledWith('r2', 'Roll back to v2'))
})

it('hides publishing and rolling back from a steward the server does not allow', async () => {
  vi.spyOn(ontologyApi, 'releaseDraft').mockResolvedValue({
    sequence: 4, can_publish: false, checks: { passed: true, issues: [], unbound: [] }, changes: [{ kind: 'added', text: 'Added X' }],
  })
  vi.spyOn(ontologyApi, 'releases').mockResolvedValue([])
  vi.spyOn(ontologyApi, 'currentRelease').mockResolvedValue({ release: null, previous_release_id: null })
  const screen = await mount(<ReleasesDrawer open onOpenChange={() => {}} />)
  await expect.element(screen.getByText('Added X')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Publish v4' }).query()).toBeNull()
})

it('proposes a concept with its table, relations and synonyms in one proposal', async () => {
  useAuthStore.setState((state) => ({ ...state, auth: { ...state.auth, user: { username: 'jon', roles: ['SUPPLY_STEWARD'], activeRole: 'SUPPLY_STEWARD' } } }))
  vi.spyOn(metadataApi, 'listDatabases').mockResolvedValue(['lake.sales_db'])
  vi.spyOn(metadataApi, 'listTables').mockResolvedValue({ database: 'lake.sales_db', views: [], tables: [{ name: 'shipments' } as never] })
  vi.spyOn(metadataApi, 'getTableDetail').mockResolvedValue({ database: 'lake.sales_db', table: 'shipments', columns: [{ name: 'shipment_id' } as never] })
  const propose = vi.spyOn(ontologyApi, 'propose').mockResolvedValue({ id: 'p1' } as never)
  const screen = await mount(<NewConceptDialog open onOpenChange={() => {}} graph={graph} />)
  await screen.getByRole('textbox').first().fill('Shipment')
  await screen.getByRole('combobox', { name: 'Domain' }).click()
  await screen.getByRole('option', { name: 'Sales' }).click()
  await screen.getByRole('textbox').nth(1).fill('Parcels sent for an order.')
  await screen.getByRole('combobox', { name: 'Stands for' }).click()
  await screen.getByRole('option', { name: 'lake.sales_db.shipments' }).click()
  await screen.getByRole('combobox', { name: 'Key column' }).click()
  await screen.getByRole('option', { name: 'shipment_id' }).click()
  await screen.getByRole('button', { name: 'Add relation' }).click()
  await screen.getByRole('combobox', { name: 'Related concept 1' }).click()
  await screen.getByRole('option', { name: 'Order' }).click()
  await expect.element(screen.getByText('Order · 1—n')).toBeVisible()
  await screen.getByRole('button', { name: 'Add a synonym' }).click()
  await userEvent.keyboard('parcel{Enter}')
  await expect.element(screen.getByText('Sales stewards review it before the next release')).toBeVisible()
  await screen.getByRole('button', { name: 'Propose concept' }).click()
  await vi.waitFor(() => expect(propose).toHaveBeenCalled())
  const body = propose.mock.calls[0][0]
  expect(body.changes[0]).toMatchObject({
    target: 'concept', op: 'create',
    body: { label: 'Shipment', slug: 'Shipment', domain_id: 'd-sales', aliases: ['parcel'], stands_for: { table: 'lake.sales_db.shipments', keys: ['shipment_id'] } },
  })
  // "is part of" is stored from the other concept: Order includes Shipment, one to many.
  expect(body.changes[1]).toMatchObject({ target: 'relation', op: 'create', type: 'HAS_PART', source_id: 'order', target_id: '@0', verb: 'includes', cardinality: '1-n' })
})
