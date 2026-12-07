import { createContext, useContext, type CSSProperties } from 'react'
import type { DashboardTheme } from '../contracts'
import type { VizTokens } from './echart-host'

/**
 * A dashboard's report theme (D3): the customer's own brand colours. They are
 * data, not app tokens, and apply only inside the dashboard page, which keeps
 * its light theme in dark mode (D7). Unset colours follow LakeSpace.
 */
export const ReportThemeContext = createContext<DashboardTheme | null>(null)
export const useReportTheme = () => useContext(ReportThemeContext)

/** Chart colours with the theme's series in front; the first is the single-series mark. */
export function themedTokens(tokens: VizTokens, theme: DashboardTheme | null): VizTokens {
  if (!theme?.series.length) return tokens
  const series = [...theme.series, ...tokens.series.slice(theme.series.length)]
  return { ...tokens, series, mark: theme.series[0] }
}

/** The page's own colours as CSS variables, for the items drawn inside it. */
export function themeVars(theme: DashboardTheme | null): CSSProperties {
  if (!theme) return {}
  return {
    // Both the raw tokens (item styles) and the utility colours (cards) read these.
    ...(theme.card_border ? { '--border': theme.card_border, '--color-border': theme.card_border,
      '--surface-border': theme.card_border, '--color-surface-border': theme.card_border } : {}),
    ...(theme.warning ? { '--status-warning': theme.warning, '--warning-strong': theme.warning, '--warning': theme.warning, '--color-warning': theme.warning,
      '--color-status-warning': theme.warning, '--color-warning-strong': theme.warning } : {}),
  } as CSSProperties
}

/** The theme's colour for an app token it replaces on the page, if any (for swatches outside the page). */
export function themeColor(token: string, theme: DashboardTheme | null): string | undefined {
  if (!theme) return undefined
  if (token === 'border' || token === 'surface-border') return theme.card_border ?? undefined
  if (token === 'status-warning' || token === 'warning-strong' || token === 'warning') return theme.warning ?? undefined
  const series = /^chart-(\d)$/.exec(token)
  return series ? theme.series[Number(series[1]) - 1] : undefined
}
