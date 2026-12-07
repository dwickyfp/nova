import { useId } from 'react'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import type { DashboardDefinition, NumberFormat, ParameterElement, QueryContext, WhatIfParameter } from '../contracts'
import { nativeDocuments } from '../documents'
import { isAggregateFormula, useCalculationScope, useWhatIf } from '../charts/calculation-scope'
import { queryError } from '../charts/chart-data'

// LakeSpace D18: a what-if card on the canvas. Moving the slider changes this
// viewer's value only; the result is read through the governed query path.
const numberOf = (value: string) => Number(value)

function shown(value: string, parameter: WhatIfParameter) {
  return parameter.unit === 'percent' ? `${value} %` : value
}

function formatResult(value: number, format?: NumberFormat, signed = false): string {
  const options: Intl.NumberFormatOptions = format?.kind === 'currency' && format.currency
    ? { style: 'currency', currency: format.currency, notation: Math.abs(value) >= 1e6 ? 'compact' : 'standard', maximumFractionDigits: Math.abs(value) >= 1e6 ? 2 : format.decimals ?? 0 }
    : format?.kind === 'percent' ? { style: 'percent', maximumFractionDigits: format.decimals ?? 1 }
      : { notation: Math.abs(value) >= 1e6 ? 'compact' : 'standard', maximumFractionDigits: format?.decimals ?? 2 }
  if (signed) options.signDisplay = 'exceptZero'
  try { return new Intl.NumberFormat(format?.locale ?? undefined, options).format(value) } catch { return String(value) }
}

function useResult(definition: DashboardDefinition, name: string | null | undefined, context: QueryContext | undefined) {
  const epoch = useAuthStore(state => state.securityEpoch)
  const calculation = (definition.calculations ?? []).find(item => item.name === name)
  const dataset = calculation && (definition.datasets ?? []).find(item => item.dataset_id === calculation.dataset_id)
  return useQuery({
    queryKey: ['native-dataviz', 'what-if', epoch, definition.dashboard_id, name, JSON.stringify(context)],
    queryFn: async ({ signal }) => {
      const result = await nativeDocuments(epoch).queryDataset(dataset!.dataset_id, {
        revision: dataset!.revision, draft: context?.draft ?? false, limit: 1, context,
        measures: [{ field_id: `calc:${calculation!.name}`, aggregation: isAggregateFormula(calculation!.formula) ? 'agg' : 'sum' }],
      }, { signal })
      const cell = result.rows[0]?.[0]
      return cell ? Number(cell.value) : null
    },
    enabled: Boolean(calculation && dataset && context),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    retry: false,
  })
}

export function ParameterCard({ element, definition }: { element: ParameterElement; definition: DashboardDefinition }) {
  const id = useId()
  const scope = useCalculationScope()
  const { parameter, value, setValue } = useWhatIf(element.parameter_id)
  const calculation = (definition.calculations ?? []).find(item => item.name === element.result)
  const atDefault = scope ? { ...scope.context, what_if: (scope.context.what_if ?? []).filter(item => item.parameter_id !== element.parameter_id) } : undefined
  const current = useResult(definition, element.result, scope?.context)
  const baseline = useResult(definition, element.result, atDefault)
  if (!parameter) return <div className='flex size-full items-center justify-center rounded-lg border border-dashed border-border p-3 type-caption text-muted-foreground'>
    This what-if parameter was removed.
  </div>
  const min = numberOf(parameter.minimum.value)
  const max = numberOf(parameter.maximum.value)
  const mid = min + (max - min) / 2
  const delta = current.data != null && baseline.data != null ? current.data - baseline.data : null
  return <div className='flex size-full min-w-0 flex-col gap-2 overflow-hidden rounded-lg border border-border bg-surface px-3.5 py-3'>
    <div className='min-w-0'>
      <h3 id={id} className='truncate type-title-section text-foreground'>{element.title || parameter.title}</h3>
      <p className='truncate type-caption text-muted-foreground'>Parameter {parameter.parameter_id} · {shown(parameter.minimum.value, { ...parameter, unit: 'number' })} to {shown(parameter.maximum.value, parameter)}</p>
    </div>
    <div className='flex items-center gap-3'>
      <div className='flex w-[200px] min-w-0 flex-col gap-1'>
        <input type='range' aria-labelledby={id} min={min} max={max} step={numberOf(parameter.step.value)} value={numberOf(value)}
          aria-valuetext={shown(value, parameter)}
          className='h-4 w-full cursor-pointer accent-lake' onChange={event => setValue(event.target.value)} />
        <div aria-hidden className='flex justify-between type-caption text-muted-foreground'>
          <span>{parameter.minimum.value}</span><span>{Number.isInteger(mid) ? mid : mid.toFixed(1)}</span><span>{shown(parameter.maximum.value, parameter)}</span>
        </div>
      </div>
      <output htmlFor={id} className='type-body-medium text-foreground tabular-nums'>{shown(value, parameter)}</output>
    </div>
    {calculation && <p className='flex min-w-0 items-baseline gap-2' aria-live='polite'>
      <span className='type-caption text-muted-foreground'>{humanize(calculation.name)} would be</span>
      {current.isError ? <span className='type-caption text-status-danger'>{queryError(current.error)}</span> : <>
        <span className='type-body-medium text-foreground tabular-nums'>{current.data != null ? formatResult(current.data, calculation.format) : '…'}</span>
        {delta != null && delta !== 0 && <span className={cn('type-caption font-medium tabular-nums', delta > 0 ? 'text-status-success' : 'text-status-danger')}>
          {formatResult(delta, calculation.format, true)}
        </span>}
      </>}
    </p>}
  </div>
}

function humanize(name: string) {
  const words = name.replace(/_/g, ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}
