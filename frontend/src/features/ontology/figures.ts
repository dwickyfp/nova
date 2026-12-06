import type { Headline } from './api'

/**
 * How a concept card shows its live figure (frame 16): money with a dollar
 * sign, shares as percent with point changes, and large counts compact.
 */
export type Direction = 'up' | 'down' | 'flat'

function isPercent(unit: string | null | undefined): boolean {
  return /^(%|percent|pct|ratio|share)$/i.test(unit ?? '')
}

function isMoney(unit: string | null | undefined): boolean {
  return /^(\$|usd|currency|money)$/i.test(unit ?? '')
}

/** Shares may come as 0.386 or as 38.6; both read 38.6%. */
function asPercent(value: number): number {
  return Math.abs(value) <= 1.5 ? value * 100 : value
}

function compact(value: number, digits: number): string {
  const abs = Math.abs(value)
  for (const [size, suffix] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']] as const) {
    if (abs >= size) return `${(value / size).toFixed(digits)}${suffix}`
  }
  return value.toLocaleString('en-US', { maximumFractionDigits: 2 })
}

export function formatFigure(value: number, unit: string | null | undefined): string {
  if (isPercent(unit)) return `${asPercent(value).toFixed(1)}%`
  if (isMoney(unit)) return Math.abs(value) >= 1e4 ? `$${compact(value, 2)}` : `$${value.toFixed(2)}`
  // Counts under 20,000 stay whole ("12,480"); larger ones read compact ("48.2K").
  if (Math.abs(value) < 2e4) return Math.round(value).toLocaleString('en-US')
  return compact(value, 1)
}

/** The change against the previous 30 days: points for a share, percent otherwise. */
export function formatChange(figure: Headline): { text: string; direction: Direction } | null {
  if (figure.value === null || figure.previous === null) return null
  const sign = (delta: number) => (delta > 0 ? '+' : delta < 0 ? '−' : '+')
  if (isPercent(figure.unit)) {
    const delta = asPercent(figure.value) - asPercent(figure.previous)
    return { text: `${sign(delta)}${Math.abs(delta).toFixed(1)} pt`, direction: Math.abs(delta) < 0.5 ? 'flat' : delta > 0 ? 'up' : 'down' }
  }
  if (figure.previous === 0) return null
  const change = ((figure.value - figure.previous) / Math.abs(figure.previous)) * 100
  return { text: `${sign(change)}${Math.abs(change).toFixed(1)}%`, direction: Math.abs(change) < 0.5 ? 'flat' : change > 0 ? 'up' : 'down' }
}
