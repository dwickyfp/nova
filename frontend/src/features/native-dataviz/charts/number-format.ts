import type { ChartDefinition, NumberFormat } from '../contracts'

/** A chart measure's declared number format, by its position in the query. */
export function measureFormat(chart: Pick<ChartDefinition, 'encoding'>, index: number): NumberFormat | undefined {
  const encoding = chart.encoding
  if (encoding.kind === 'single_measure') return index === 0 ? encoding.measure.format : encoding.comparison?.format
  if (encoding.kind === 'category' || encoding.kind === 'heatmap' || encoding.kind === 'hierarchy' || encoding.kind === 'flow') {
    return index === 0 ? ('measure' in encoding ? encoding.measure.format : encoding.value.format) : undefined
  }
  if (encoding.kind === 'map') return index === 0 ? encoding.value?.format : undefined
  return 'measures' in encoding ? encoding.measures?.[index]?.format : undefined
}

/**
 * A number formatter for a declared format. `compact` keeps three significant
 * digits (Rp 48.2B, 1.26M, 4.1%), as dashboard cards and axes show values;
 * currencies use their local symbol (Rp, $, €) rather than the ISO code.
 */
export function numberFormatter(format: NumberFormat | undefined, compact = false): Intl.NumberFormat {
  const options: Intl.NumberFormatOptions = compact
    ? { notation: 'compact', maximumSignificantDigits: 3 }
    : { maximumFractionDigits: format?.decimals ?? 2, minimumFractionDigits: 0 }
  if (format?.kind === 'currency' && format.currency) {
    Object.assign(options, { style: 'currency', currency: format.currency, currencyDisplay: 'narrowSymbol' })
    if (!compact) options.minimumFractionDigits = 0
  }
  if (format?.kind === 'percent') {
    options.style = 'percent'
    // A share keeps one decimal in its compact form: 4.1%, not 4.12%.
    if (compact) Object.assign(options, { notation: 'standard', maximumSignificantDigits: undefined, maximumFractionDigits: Math.min(format.decimals ?? 1, 1) })
  }
  if (format?.kind === 'scientific') Object.assign(options, { notation: 'scientific', maximumSignificantDigits: undefined })
  try {
    return new Intl.NumberFormat(format?.locale, options)
  } catch {
    return new Intl.NumberFormat(undefined, options)
  }
}

/** Compact only from ten thousand up: 9,820 stays as it is, 48,200,000,000 reads Rp 48.2B. */
export function formatMeasure(value: number | null, format: NumberFormat | undefined, compact = false): string {
  if (value === null || !Number.isFinite(value)) return '–'
  const short = compact && (format?.kind === 'percent' || Math.abs(value) >= 10_000)
  return numberFormatter(format, short).format(value)
}

/** U+2212 MINUS SIGN, so a negative change lines up with a positive one. */
const MINUS = '−'

/**
 * A change between two values, as a dashboard states it: a relative change
 * (+6.4%), or for a share the difference in percentage points (+0.8 pt).
 */
export function formatChange(value: number, base: number, format: NumberFormat | undefined): { text: string; delta: number } | null {
  if (format?.kind === 'percent') {
    const delta = value - base
    if (!Number.isFinite(delta)) return null
    return { delta, text: `${signOf(delta)}${Math.abs(delta * 100).toFixed(1)} pt` }
  }
  if (!base) return null
  const delta = (value - base) / Math.abs(base)
  if (!Number.isFinite(delta)) return null
  return { delta, text: `${signOf(delta)}${Math.abs(delta * 100).toFixed(1)}%` }
}

/** A signed share, as a table's change column shows it: +9.2%, −1.3%. */
export function formatSigned(text: string, value: number): string {
  if (value > 0) return `+${text}`
  if (value < 0) return text.replace(/^[-−]/, MINUS)
  return text
}

function signOf(value: number) {
  return value > 0 ? '+' : value < 0 ? MINUS : ''
}
