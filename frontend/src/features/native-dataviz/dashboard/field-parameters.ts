import { createContext, useContext } from 'react'
import type { ChartDefinition, DashboardDefinition, FieldParameter } from '../contracts'

/**
 * D18 field parameters: a viewer switches which field a chart is split by.
 * The choice is the viewer's own and lasts while the page is open; the saved
 * charts never change.
 */

/** The field parameter that drives this visual, if any. */
export function fieldParameterFor(definition: DashboardDefinition, elementId: string): FieldParameter | undefined {
  return (definition.parameters ?? []).find((item): item is FieldParameter =>
    item.kind === 'fields' && (item as FieldParameter).targets?.includes(elementId) === true)
}

/** The chart split by `fieldId`: its first dimension (a pie's category) follows the choice. */
export function withField(chart: ChartDefinition, fieldId: string): ChartDefinition {
  const encoding = chart.encoding
  if (encoding.kind === 'category') {
    if (encoding.category.field_id === fieldId) return chart
    return { ...chart, encoding: { ...encoding, category: { field_id: fieldId } } } as ChartDefinition
  }
  if (encoding.kind === 'cartesian' || encoding.kind === 'table') {
    const [first, ...rest] = encoding.dimensions ?? []
    if (!first || first.field_id === fieldId) return chart
    // A sort on the old field no longer applies.
    const sort = (chart.sort ?? []).filter(item => item.field_id !== first.field_id)
    return { ...chart, sort, encoding: { ...encoding, dimensions: [{ field_id: fieldId }, ...rest] } } as ChartDefinition
  }
  return chart
}

export type FieldChoices = { choices: Record<string, string>; choose: (parameterId: string, fieldId: string) => void }
export const FieldChoiceContext = createContext<FieldChoices>({ choices: {}, choose: () => undefined })
export const useFieldChoices = () => useContext(FieldChoiceContext)
