import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { cn } from '@/lib/utils'
import type { FilterTree, Page, TextElement, VisualElement } from '../contracts'
import { NativeChart } from '../charts/native-chart'
import { useChartDocument } from './hooks'

/** The tooltip page's own type roles, as a text item draws them on the canvas. */
const ROLE: Record<NonNullable<TextElement['role']>, string> = {
  title: 'type-title-section', heading: 'type-body-medium', body: 'type-body', caption: 'type-caption text-muted-foreground',
}
const GAP = 14

type Element = NonNullable<Page['elements']>[number]

function Visual({ element, draft, context, base, dataset }: {
  element: VisualElement; draft: boolean; context?: FilterTree; base?: FilterTree; dataset: string
}) {
  const chart = useChartDocument(element.chart_ref.chart_id, element.chart_ref.revision, draft).data
  if (!chart) return <div aria-busy='true' className='size-full rounded bg-muted/60 motion-safe:animate-pulse' />
  // Only a chart on the hovered chart's dataset can be narrowed to the hovered value.
  return <NativeChart chart={chart} draft={draft} context={chart.dataset_id === dataset ? context : base}
    kpiLabel={chart.visual === 'kpi' ? element.title || chart.title : undefined} />
}

function Item({ element, ...rest }: { element: Element; draft: boolean; context?: FilterTree; base?: FilterTree; dataset: string }) {
  const box = element.geometry
  const style = { left: box.x, top: box.y, width: box.w, height: box.h }
  if (element.hidden) return null
  if (element.kind === 'visual') return <div className='absolute flex flex-col' style={style}><Visual element={element as VisualElement} {...rest} /></div>
  if (element.kind === 'text') {
    const words = element.text?.runs?.map(run => 'text' in run ? run.text : '').join('') ?? ''
    return <p className={cn('absolute truncate text-foreground', ROLE[element.role ?? 'body'])} style={style}>{words}</p>
  }
  if (element.kind === 'group') return <>{(element.children as Element[]).map(child => <Item key={child.element_id} element={child} {...rest} />)}</>
  return null
}

/**
 * A tooltip page (D18): the page drawn for the value under the pointer, beside
 * the pointer. Holding Ctrl (Cmd on a Mac) pins it; Escape or a click outside
 * closes a pinned one. Like the dashboard page, it keeps the light theme.
 */
export function TooltipPageCard({ page, at, pinned, draft, context, base, dataset, onClose }: {
  page: Page; at: { x: number; y: number }; pinned: boolean; draft: boolean
  /** The hovered chart's filters with the hovered value. */
  context?: FilterTree
  /** The hovered chart's filters alone, for charts on another dataset. */
  base?: FilterTree
  /** The hovered chart's dataset. */
  dataset: string
  onClose: () => void
}) {
  const card = useRef<HTMLDivElement>(null)
  const width = page.canvas?.width ?? 270
  const height = page.canvas?.height ?? 160
  useEffect(() => {
    if (!pinned) return
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    const onDown = (event: PointerEvent) => { if (!card.current?.contains(event.target as Node)) onClose() }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onDown)
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('pointerdown', onDown) }
  }, [pinned, onClose])
  // Beside the pointer, kept inside the window.
  const left = Math.max(8, Math.min(at.x + GAP, window.innerWidth - width - 8))
  const top = Math.max(8, Math.min(at.y + GAP, window.innerHeight - height - 48))
  return createPortal(<div ref={card} role={pinned ? 'dialog' : 'tooltip'} aria-label={`Tooltip page ${page.title}`}
    className={cn('light fixed z-50 flex flex-col overflow-hidden rounded-xl border border-border bg-surface shadow-[0_12px_32px_rgb(24_24_27/0.16)]',
      !pinned && 'pointer-events-none')}
    style={{ left, top, width }}>
    <div className='relative' style={{ height }}>
      {(page.elements ?? []).map(element => <Item key={element.element_id} element={element} draft={draft} context={context} base={base} dataset={dataset} />)}
    </div>
    <p className='px-3.5 pb-3 type-caption text-muted-foreground'>
      {pinned ? `Tooltip page “${page.title}” · pinned, press Escape to close` : `Tooltip page “${page.title}” · hold Ctrl to pin it`}
    </p>
  </div>, document.body)
}
