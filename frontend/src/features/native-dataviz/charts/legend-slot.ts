import { createContext } from 'react'

/**
 * Where a dashboard card wants its chart's legend: a place in the card's title
 * row, top right, as the dashboard design draws it. Outside a card the chart
 * keeps its own legend.
 */
export const LegendSlot = createContext<HTMLElement | null>(null)

export type LegendItem = { name: string; color: string }

/** The legend entries an ECharts option would draw, or none when it draws no legend. */
export function legendItems(option: { legend?: unknown; color?: unknown; series?: unknown }): LegendItem[] {
  const legend = option.legend as { show?: boolean } | undefined
  if (!legend || legend.show === false) return []
  const colors = Array.isArray(option.color) ? option.color as string[] : []
  const series = Array.isArray(option.series) ? option.series as { name?: string }[] : []
  if (series.length < 2 || !colors.length) return []
  return series.map((item, index) => ({ name: String(item.name ?? ''), color: colors[index % colors.length] }))
}
