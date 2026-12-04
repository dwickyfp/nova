import { createContext, useCallback, useContext, useMemo, useState } from 'react'
import type { DashboardDefinition, DatasetQueryRequest, QueryContext, WhatIfParameter } from '../contracts'

/** Where a chart's calculated fields come from: a dashboard the caller can read, and the viewer's what-if values. */
type Scope = {
  context: QueryContext
  values: Record<string, string>
  setValue: (parameterId: string, value: string) => void
  parameters: WhatIfParameter[]
}

const CalculationScope = createContext<Scope | null>(null)

export const CALC_PREFIX = 'calc:'
/** Aggregate functions and level-of-detail braces: a formula with one is read as written ("agg"); the server checks it again. */
const AGGREGATE_FORMULA = /\b(SUM|AVG|MIN|MAX|COUNTD?|MEDIAN|STDEVP?|VARP?|ATTR|PERCENTILE|WINDOW_[A-Z]+|RUNNING_[A-Z]+|TOTAL|RANK[A-Z_]*|INDEX|LOOKUP)\s*\(|\{/i
export const isAggregateFormula = (formula: string) => AGGREGATE_FORMULA.test(formula)
export const isCalculated = (fieldId: string) => fieldId.startsWith(CALC_PREFIX)

export function whatIfParameters(definition: Pick<DashboardDefinition, 'parameters'>): WhatIfParameter[] {
  return (definition.parameters ?? []).filter((item): item is WhatIfParameter => (item.kind ?? 'what_if') === 'what_if')
}

/**
 * Charts inside this provider send the dashboard as the query context when
 * they use a calculated field. The server reads the formulas from that
 * dashboard as the caller; the browser never sends an expression.
 */
export function CalculationScopeProvider({ dashboardId, revision, draft, definition, children }: {
  dashboardId: string; revision: number; draft: boolean; definition: DashboardDefinition; children: React.ReactNode
}) {
  const [values, setValues] = useState<Record<string, string>>({})
  const parameters = useMemo(() => whatIfParameters(definition), [definition])
  const setValue = useCallback((parameterId: string, value: string) => setValues(current => ({ ...current, [parameterId]: value })), [])
  const scope = useMemo<Scope | null>(() => revision > 0 ? {
    context: {
      dashboard_id: dashboardId, revision, draft,
      what_if: parameters.filter(item => values[item.parameter_id] !== undefined && values[item.parameter_id] !== item.default.value)
        .map(item => ({ parameter_id: item.parameter_id, value: { type: 'decimal', value: values[item.parameter_id] } })),
    },
    values, setValue, parameters,
  } : null, [dashboardId, revision, draft, parameters, values, setValue])
  return <CalculationScope.Provider value={scope}>{children}</CalculationScope.Provider>
}

export function useCalculationScope() {
  return useContext(CalculationScope)
}

/** A what-if parameter's current value for this viewer: their own choice, else its default. */
export function useWhatIf(parameterId: string): { parameter: WhatIfParameter | null; value: string; setValue: (value: string) => void } {
  const scope = useContext(CalculationScope)
  const parameter = scope?.parameters.find(item => item.parameter_id === parameterId) ?? null
  return {
    parameter,
    value: scope?.values[parameterId] ?? parameter?.default.value ?? '0',
    setValue: value => scope?.setValue(parameterId, value),
  }
}

/** Adds the dashboard context to a request that reads a calculated field; other requests are unchanged. */
export function withCalculations<T extends Pick<DatasetQueryRequest, 'measures'>>(request: T, context: QueryContext | undefined): T {
  if (!context || !(request.measures ?? []).some(item => Boolean(item.field_id && isCalculated(item.field_id)))) return request
  return { ...request, context }
}
