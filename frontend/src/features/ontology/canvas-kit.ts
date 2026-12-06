import { useQueries } from '@tanstack/react-query'
import {
  Box, Building, Calendar, ChartColumn, Globe, Layers, Package, Percent, Receipt, Sigma, Store, Tag as TagIcon, Truck,
  Users, Wallet, type LucideIcon,
} from 'lucide-react'
import { ASK_ASTRO_EVENT } from '@/features/assistant/assistant-provider'
import { ontologyApi, type ConceptIcon, type DomainTone, type GraphConcept, type Headline } from './api'
import { useOntologyKey } from './model'

/** Shared by the Business Ontology canvas, inspector and dialogs (frames 16-16f). */
export const ICONS: Record<ConceptIcon, LucideIcon> = {
  users: Users, receipt: Receipt, truck: Truck, percent: Percent, box: Box, wallet: Wallet, chart: ChartColumn,
  building: Building, globe: Globe, tag: TagIcon, layers: Layers, sigma: Sigma, package: Package, calendar: Calendar,
  store: Store,
}

/** A concept without its own picture: a metric is a sigma, anything else a tag. */
export function conceptIcon(concept: Pick<GraphConcept, 'icon' | 'kind'>): LucideIcon {
  if (concept.icon) return ICONS[concept.icon]
  return concept.kind === 'METRIC' || concept.kind === 'MEASURE' ? Sigma : TagIcon
}

export type Tone = Exclude<DomainTone, 'violet'>
export const toneOf = (tone: DomainTone | null | undefined): Tone => (tone && tone !== 'violet' ? tone : 'lake')

export const TILE: Record<Tone, string> = {
  lake: 'bg-tile-lake-bg text-tile-lake', green: 'bg-tile-green-bg text-tile-green', amber: 'bg-tile-amber-bg text-tile-amber',
  teal: 'bg-tile-teal-bg text-tile-teal', rose: 'bg-tile-rose-bg text-tile-rose', slate: 'bg-tile-slate-bg text-tile-slate',
}
export const REGION: Record<Tone, string> = {
  lake: 'bg-tile-lake-bg', green: 'bg-tile-green-bg', amber: 'bg-tile-amber-bg', teal: 'bg-tile-teal-bg',
  rose: 'bg-tile-rose-bg', slate: 'bg-tile-slate-bg',
}
export const STROKE: Record<Tone, string> = {
  lake: 'var(--tile-lake)', green: 'var(--tile-green)', amber: 'var(--tile-amber)', teal: 'var(--tile-teal)',
  rose: 'var(--tile-rose)', slate: 'var(--tile-slate)',
}

export function useHeadlines(concepts: GraphConcept[]) {
  const key = useOntologyKey('headline')
  const results = useQueries({
    queries: concepts.map((concept) => ({
      queryKey: [...key, concept.id],
      queryFn: () => ontologyApi.headline(concept.id),
      enabled: concept.has_headline || concept.kind !== 'METRIC',
      staleTime: 60_000,
      retry: false,
    })),
  })
  return new Map(concepts.map((concept, index) => [concept.id, results[index]?.data as Headline | undefined]))
}

export function askAstro(prompt: string) {
  window.dispatchEvent(new CustomEvent(ASK_ASTRO_EVENT, { detail: prompt }))
}

