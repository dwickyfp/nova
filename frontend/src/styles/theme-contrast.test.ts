import { afterEach, describe, expect, it } from 'vitest'
import './index.css'

/**
 * WCAG AA for the LakeSpace tokens, measured on the real stylesheet in both
 * modes so a palette edit in theme.css cannot quietly drop below the bar
 * (DESIGN.md B4, RULES.md 4 and 5a).
 */

/** Text on the surfaces it actually appears on (4.5:1). */
const TEXT: Array<[foreground: string, background: string]> = [
  // The three text colours on the canvas, the surface and the subtle fill.
  ['--foreground', '--background'],
  ['--foreground', '--card'],
  ['--ink-secondary', '--background'],
  ['--ink-secondary', '--card'],
  ['--muted-foreground', '--background'],
  ['--muted-foreground', '--card'],
  ['--muted-foreground', '--surface-1'],
  ['--muted-foreground', '--muted'],
  // Navigation sits on the canvas; the active item on its white pill.
  ['--sidebar-foreground', '--sidebar'],
  ['--foreground', '--sidebar-active'],
  // Lake: links, the selected row and primary buttons.
  ['--brand', '--card'],
  ['--brand', '--background'],
  ['--accent-foreground', '--accent'],
  ['--foreground', '--accent'],
  ['--primary-foreground', '--primary'],
  ['--primary-foreground', '--primary-hover'],
  // Status labels on their soft backgrounds (RULES.md 9: dot + label).
  ['--status-success', '--status-success-bg'],
  ['--status-warning', '--status-warning-bg'],
  ['--status-danger', '--status-danger-bg'],
  ['--status-info', '--status-info-bg'],
  ['--status-neutral', '--status-neutral-bg'],
  ['--status-success', '--card'],
  ['--status-warning', '--card'],
  ['--status-danger', '--card'],
  // Icon tiles carry a glyph, held to the text bar.
  ['--tile-lake', '--tile-lake-bg'],
  ['--tile-green', '--tile-green-bg'],
  ['--tile-amber', '--tile-amber-bg'],
  ['--tile-rose', '--tile-rose-bg'],
  ['--tile-teal', '--tile-teal-bg'],
  ['--tile-slate', '--tile-slate-bg'],
  // Code on the surface.
  ['--code-keyword', '--card'],
  ['--code-string', '--card'],
  ['--code-number', '--card'],
  ['--search-highlight-foreground', '--search-highlight'],
]

/**
 * Non-text marks: the focus ring and every data series (3:1). `--chart-7` is
 * the de-emphasis grey for "Other" (DESIGN.md 2.5); it always carries a
 * label, so it is held to legend contrast instead (see below).
 */
const SERIES = [1, 2, 3, 4, 5, 6, 8, 9].map(index => `--chart-${index}`)
const NON_TEXT: Array<[mark: string, background: string]> = [
  ['--ring', '--background'],
  ['--ring', '--card'],
  ['--viz-highlight', '--card'],
  ['--viz-mark', '--card'],
  ...SERIES.map(name => [name, '--card'] as [string, string]),
]

function rgb(color: string): [number, number, number] {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1
  const context = canvas.getContext('2d')!
  context.fillStyle = color
  context.fillRect(0, 0, 1, 1)
  const [r, g, b] = context.getImageData(0, 0, 1, 1).data
  return [r, g, b]
}

function luminance(color: string): number {
  const [r, g, b] = rgb(color).map(value => {
    const channel = value / 255
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function ratio(foreground: string, background: string): number {
  const a = luminance(foreground)
  const b = luminance(background)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

function token(name: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  expect(value, `${name} is defined`).not.toBe('')
  return value
}

/** OKLab coordinates, where Euclidean distance tracks perceived difference. */
function oklab(color: string): [number, number, number] {
  const [r, g, b] = rgb(color).map(value => {
    const channel = value / 255
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ]
}

function distance(a: string, b: string): number {
  const [x, y] = [oklab(a), oklab(b)]
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2])
}

describe.each(['light', 'dark'] as const)('theme contrast (%s)', mode => {
  afterEach(() => document.documentElement.classList.remove('dark'))

  const apply = () => document.documentElement.classList.toggle('dark', mode === 'dark')

  it.each(TEXT)('%s on %s is at least 4.5:1', (foreground, background) => {
    apply()
    expect(ratio(token(foreground), token(background))).toBeGreaterThanOrEqual(4.5)
  })

  it.each(NON_TEXT)('%s on %s is at least 3:1', (mark, background) => {
    apply()
    expect(ratio(token(mark), token(background))).toBeGreaterThanOrEqual(3)
  })

  it('keeps Lake as the one accent: the primary action is Lake, apart from destructive', () => {
    apply()
    expect(distance(token('--primary'), token('--destructive'))).toBeGreaterThan(0.2)
    expect(distance(token('--brand'), token('--destructive'))).toBeGreaterThan(0.2)
    // The ring, links and selection are one colour (RULES.md 4).
    expect(token('--ring')).toBe(token('--brand'))
    expect(token('--viz-highlight')).toBe(token('--brand'))
  })

  it('never puts two look-alike series next to each other', () => {
    apply()
    const series = [...SERIES, '--chart-7'].map(name => [name, token(name)] as const)
    // Every pair, not only neighbours: a nine-series chart shows all of them.
    for (let a = 0; a < series.length; a += 1) {
      for (let b = a + 1; b < series.length; b += 1) {
        expect(distance(series[a][1], series[b][1]), `${series[a][0]} vs ${series[b][0]}`).toBeGreaterThan(0.08)
      }
    }
  })

  it('keeps the "Other" grey apart from the surface and from every series', () => {
    apply()
    // A legend swatch, not a text: it must still read as a mark on the card.
    expect(distance(token('--chart-7'), token('--card'))).toBeGreaterThan(0.1)
  })

  it('has no glass shell left: the canvas and surface are opaque tokens', () => {
    apply()
    for (const name of ['--background', '--card', '--sidebar']) {
      expect(token(name), name).toMatch(/^#[0-9a-f]{6}$/i)
    }
    expect(getComputedStyle(document.documentElement).getPropertyValue('--shell-backdrop').trim()).toBe('')
  })
})
