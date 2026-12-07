import type { ConceptKind, GraphConcept, GraphDomain, GraphRelation } from './api'

/**
 * Where everything sits on the Business Ontology canvas (frame 16). The
 * numbers are the design generator's (`ontologyCanvas` in s2.mjs): domains are
 * regions in three columns, domains of metrics only form a band below them,
 * and concepts are 174 px cards in rows inside their region.
 */
export const GEOMETRY = { M: 20, GAP: 72, PAD: 14, CH: 174, TOP: 52, HEAD: 40, RG: 44 } as const

export type Rect = { x: number; y: number; w: number; h: number }

export type RegionBox = Rect & { domain: GraphDomain; count: number; band: boolean }

export type EdgePath = {
  relation: GraphRelation
  path: string
  arrow: string
  /** The middle of the line, where the verb pill sits. */
  label: { x: number; y: number }
}

export type GraphLayout = {
  width: number
  height: number
  regionWidth: number
  regions: RegionBox[]
  cards: Map<string, Rect>
  edges: EdgePath[]
  /** The free corner under the first column: legend, minimap and zoom. */
  legend: Rect
  minimap: Rect
  zoom: Rect
  /** True when the first column's steward role fits in its region head. */
  stewardFits: boolean
}

const METRIC_KINDS = new Set<ConceptKind>(['METRIC', 'MEASURE'])
const KIND_ORDER: ConceptKind[] = ['BUSINESS_ENTITY', 'BUSINESS_EVENT_TYPE', 'PROCESS', 'DIMENSION', 'TERM',
  'MEASURE', 'METRIC', 'GOAL', 'POLICY', 'ACTION_TYPE']
const BAND_COLUMNS = [1, 2]

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name)

/** Entities first, certified before draft, then by name. */
function conceptOrder(a: GraphConcept, b: GraphConcept): number {
  return KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind)
    || Number(a.trust === 'draft') - Number(b.trust === 'draft')
    || a.label.localeCompare(b.label)
}

/**
 * Column domains in the direction their relations read: Customers places
 * Order in Sales, and Sales contains Product in Supply, so Customers, Sales,
 * Supply. A domain no relation points into comes first; ties go by name.
 */
function flowOrder(domains: GraphDomain[], concepts: GraphConcept[], relations: GraphRelation[]): GraphDomain[] {
  const domainOf = new Map(concepts.map((concept) => [concept.id, concept.domain_id]))
  const into = new Map<string, Set<string>>(domains.map((domain) => [domain.id, new Set()]))
  for (const relation of relations) {
    const from = domainOf.get(relation.source_id)
    const to = domainOf.get(relation.target_id)
    if (from && to && from !== to && into.has(from) && into.has(to) && relation.cardinality) into.get(to)!.add(from)
  }
  const placed: GraphDomain[] = []
  const left = [...domains].sort(byName)
  while (left.length) {
    const ready = left.find((domain) => [...into.get(domain.id)!].every((from) => placed.some((item) => item.id === from))) ?? left[0]
    placed.push(ready)
    left.splice(left.indexOf(ready), 1)
  }
  return placed
}

export function layoutGraph(
  domains: GraphDomain[],
  concepts: GraphConcept[],
  relations: GraphRelation[],
  width: number,
): GraphLayout {
  const { M, GAP, PAD, CH, TOP, HEAD, RG } = GEOMETRY
  const W = Math.max(width, 640)
  const RW = Math.floor((W - 2 * M - 2 * GAP) / 3)
  const CW = RW - 2 * PAD
  const rx = (column: number) => M + column * (RW + GAP)

  const members = new Map<string, GraphConcept[]>()
  for (const concept of concepts) members.set(concept.domain_id, [...(members.get(concept.domain_id) ?? []), concept])
  for (const list of members.values()) list.sort(conceptOrder)
  const present = domains.filter((domain) => members.get(domain.id)?.length)
  const metricOnly = (domain: GraphDomain) => members.get(domain.id)!.every((concept) => METRIC_KINDS.has(concept.kind))
  const flowing = flowOrder(present.filter((domain) => !metricOnly(domain)), concepts, relations)
  const columns = flowing.slice(0, 3)
  const bands = [...flowing.slice(3), ...present.filter(metricOnly).sort(byName)]

  const rows = Math.max(1, ...columns.map((domain) => members.get(domain.id)!.length))
  const regionH = HEAD + rows * CH + (rows - 1) * RG + PAD
  const cards = new Map<string, Rect>()
  const column = new Map<string, number>()
  const regions: RegionBox[] = []
  columns.forEach((domain, index) => {
    const list = members.get(domain.id)!
    regions.push({ domain, count: list.length, band: false, x: rx(index), y: TOP, w: RW, h: regionH })
    list.forEach((concept, row) => {
      cards.set(concept.id, { x: rx(index) + PAD, y: TOP + HEAD + row * (CH + RG), w: CW, h: CH })
      column.set(concept.id, index)
    })
  })

  // A band card sits under the concept it measures or derives from, in the
  // second or third column; the first keeps the legend and minimap.
  let bandY = TOP + regionH + 16
  for (const domain of bands) {
    const list = members.get(domain.id)!
    const slots: (string | null)[][] = []
    const want = (concept: GraphConcept) => {
      for (const relation of relations) {
        const other = relation.source_id === concept.id ? relation.target_id : relation.target_id === concept.id ? relation.source_id : null
        const at = other ? column.get(other) : undefined
        if (at !== undefined && BAND_COLUMNS.includes(at)) return at
      }
      return BAND_COLUMNS[0]
    }
    for (const concept of list) {
      const preferred = want(concept)
      const order = [preferred, ...BAND_COLUMNS.filter((item) => item !== preferred)]
      let placed = false
      for (let row = 0; !placed; row++) {
        slots[row] ??= BAND_COLUMNS.map(() => null)
        for (const at of order) {
          const slot = BAND_COLUMNS.indexOf(at)
          if (slots[row][slot] === null) {
            slots[row][slot] = concept.id
            cards.set(concept.id, { x: rx(at) + PAD, y: bandY + HEAD + row * (CH + RG), w: CW, h: CH })
            column.set(concept.id, at)
            placed = true
            break
          }
        }
      }
    }
    const used = BAND_COLUMNS.filter((_, slot) => slots.some((row) => row[slot] !== null))
    const first = Math.min(...used)
    const last = Math.max(...used)
    const bandH = HEAD + slots.length * CH + (slots.length - 1) * RG + PAD
    regions.push({ domain, count: list.length, band: true, x: rx(first), y: bandY, w: rx(last) + RW - rx(first), h: bandH })
    bandY += bandH + 16
  }
  const firstBand = regions.find((region) => region.band)
  const legendY = firstBand?.y ?? TOP + regionH + 16
  const bottom = Math.max(bandY - 16, legendY + HEAD + CH + PAD)
  const bandRows = new Set(regions.filter((region) => region.band).flatMap((region) => [region.y + HEAD]))

  const edges: EdgePath[] = []
  for (const relation of relations) {
    const A = cards.get(relation.source_id)
    const B = cards.get(relation.target_id)
    if (!A || !B || relation.source_id === relation.target_id) continue
    let path: string
    let arrow: string
    let label: { x: number; y: number }
    if (A.y === B.y) {
      const l2r = A.x < B.x
      const sx = l2r ? A.x + A.w : A.x
      const ex = l2r ? B.x - 3 : B.x + B.w + 3
      const y = A.y + 86
      path = `M${sx} ${y}L${ex} ${y}`
      arrow = l2r ? `M${ex - 6} ${y - 4}L${ex} ${y}L${ex - 6} ${y + 4}` : `M${ex + 6} ${y - 4}L${ex} ${y}L${ex + 6} ${y + 4}`
      label = { x: (sx + ex) / 2, y }
    } else if (A.x === B.x) {
      const down = A.y < B.y
      const inBand = [...bandRows].some((y) => A.y >= y || B.y >= y)
      const x = A.x + (inBand ? Math.round(A.w * 0.7) : Math.round(A.w / 2))
      const sy = down ? A.y + A.h : A.y
      const ey = down ? B.y - 3 : B.y + B.h + 3
      path = `M${x} ${sy}L${x} ${ey}`
      arrow = down ? `M${x - 4} ${ey - 6}L${x} ${ey}L${x + 4} ${ey - 6}` : `M${x - 4} ${ey + 6}L${x} ${ey}L${x + 4} ${ey + 6}`
      label = { x, y: (sy + ey) / 2 }
    } else {
      const l2r = A.x < B.x
      const sx = l2r ? A.x + A.w : A.x
      const ex = l2r ? B.x - 3 : B.x + B.w + 3
      const sy = A.y + 134
      const ey = B.y + 52
      const mx = Math.round((sx + (l2r ? B.x : B.x + B.w)) / 2)
      const r = 10
      const h = l2r ? 1 : -1
      const v = ey > sy ? 1 : -1
      path = `M${sx} ${sy}L${mx - h * r} ${sy}Q${mx} ${sy} ${mx} ${sy + v * r}L${mx} ${ey - v * r}Q${mx} ${ey} ${mx + h * r} ${ey}L${ex} ${ey}`
      arrow = l2r ? `M${ex - 6} ${ey - 4}L${ex} ${ey}L${ex - 6} ${ey + 4}` : `M${ex + 6} ${ey - 4}L${ex} ${ey}L${ex + 6} ${ey + 4}`
      label = { x: mx, y: (sy + ey) / 2 }
    }
    edges.push({ relation, path, arrow, label })
  }

  const legend = { x: rx(0), y: legendY, w: RW, h: 112 }
  const mmY = legendY + 124
  const minimap = { x: rx(0), y: mmY, w: RW - 40, h: Math.max(60, legendY + HEAD + CH + PAD - mmY) }
  return {
    width: W,
    height: bottom + 20,
    regionWidth: RW,
    regions,
    cards,
    edges,
    legend,
    minimap,
    zoom: { x: rx(0) + RW - 32, y: mmY, w: 32, h: minimap.h },
    stewardFits: RW > 300,
  }
}

/** "1-n" as the design writes it, "1—n". */
export function cardinalityText(value: string | null | undefined): string {
  return value ? value.replace('-', '—') : ''
}
