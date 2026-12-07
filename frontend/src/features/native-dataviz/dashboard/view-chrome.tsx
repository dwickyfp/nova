import { useIsFetching, useQueryClient } from '@tanstack/react-query'
import { Maximize, Minus, Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

export const AS_OF = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

/**
 * When the charts on screen last read their data: the newest chart result in
 * the cache. It updates as charts load or refresh, so "data as of" never
 * claims a time no chart was read at.
 */
export function useDataAsOf(): Date | null {
  const client = useQueryClient()
  // Re-render whenever chart queries start or finish.
  useIsFetching({ queryKey: ['native-dataviz', 'chart-data'] })
  let newest = 0
  for (const query of client.getQueryCache().findAll({ queryKey: ['native-dataviz', 'chart-data'] })) {
    if (query.state.status === 'success') newest = Math.max(newest, query.state.dataUpdatedAt)
  }
  return newest ? new Date(newest) : null
}

const STEPS = [0.25, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2]

/** D2 page tabs: −, the zoom in percent, + and Fit. Zoom changes only this viewer's view. */
export function ZoomControl({ zoom, fit, onChange }: { zoom: number | null; fit: number; onChange: (zoom: number | null) => void }) {
  const current = zoom ?? fit
  const out = [...STEPS].reverse().find(step => step < current - 0.001)
  const into = STEPS.find(step => step > current + 0.001)
  return <div role='group' aria-label='Zoom' className='flex shrink-0 items-center gap-0.5'>
    <Tooltip><TooltipTrigger asChild>
      <Button variant='ghost' size='icon-sm' aria-label='Zoom out' disabled={!out} onClick={() => out && onChange(out)}><Minus /></Button>
    </TooltipTrigger><TooltipContent>Zoom out</TooltipContent></Tooltip>
    <span aria-live='polite' className='min-w-9 text-center type-caption text-ink-secondary tabular-nums'>{Math.round(current * 100)}%</span>
    <Tooltip><TooltipTrigger asChild>
      <Button variant='ghost' size='icon-sm' aria-label='Zoom in' disabled={!into} onClick={() => into && onChange(into)}><Plus /></Button>
    </TooltipTrigger><TooltipContent>Zoom in</TooltipContent></Tooltip>
    <Tooltip><TooltipTrigger asChild>
      <Button variant='ghost' size='icon-sm' aria-label='Fit the page' aria-pressed={zoom === null} onClick={() => onChange(null)}><Maximize /></Button>
    </TooltipTrigger><TooltipContent>Fit the page</TooltipContent></Tooltip>
  </div>
}
