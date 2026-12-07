import { Info, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

/**
 * Kit pieces of the explorer object pages (explorer.mjs `insightsBar`, `spark`,
 * `itemRow`, kit `props`), shared by the stream, pipe, routine load and task
 * pages (frames 04l–04o).
 */

/** `insightsBar`: Insights, the period, then the usage note on the right. */
export function InsightsHeading({ period, note = 'Usage can be up to 15 minutes behind' }: { period: string; note?: string }) {
  return (
    <div className='flex min-h-[22px] flex-wrap items-center gap-2'>
      <h2 className='type-title-section text-foreground'>Insights</h2>
      <span className='me-auto type-caption text-muted-foreground'>{period}</span>
      <span className='inline-flex items-center gap-2 type-caption text-muted-foreground'>
        <Info aria-hidden='true' className='size-[13px]' />
        {note}
      </span>
    </div>
  )
}

/**
 * `spark`: bars of width floor(w / n) − 2 with a 2 px gap, bottom aligned in a
 * w × h box, radius 1.5, each at least 2 px tall.
 */
export function Spark({
  values,
  width,
  height,
  label,
  tones,
  titles,
}: {
  values: number[]
  width: number
  height: number
  label: string
  /** A class per bar (`bg-status-danger`); lake when absent. */
  tones?: (string | undefined)[]
  titles?: string[]
}) {
  const max = Math.max(1, ...values)
  const bar = Math.max(1, Math.floor(width / Math.max(1, values.length)) - 2)
  return (
    <div role='img' aria-label={label} className='flex shrink-0 items-end gap-0.5' style={{ width, height }}>
      {values.map((value, index) => (
        <span
          key={index}
          title={titles?.[index]}
          className={cn('shrink-0 rounded-[1.5px]', tones?.[index] ?? 'bg-lake')}
          style={{ width: bar, height: Math.max(2, Math.round((value / max) * height)) }}
        />
      ))}
    </div>
  )
}

/** `itemRow`: a 22 px row with a 13 px icon, the name and a muted Caption on the right. */
export function ItemRow({
  icon: Icon,
  name,
  meta,
  mono,
}: {
  icon?: LucideIcon
  name: string
  meta?: string
  mono?: boolean
}) {
  return (
    <div className='flex h-[22px] items-center gap-2'>
      {Icon ? <Icon aria-hidden='true' className='size-[13px] shrink-0 text-muted-foreground' /> : null}
      <span className={cn('min-w-0 flex-1 truncate text-foreground', mono ? 'type-mono' : 'type-body')}>{name}</span>
      {meta ? <span className='shrink-0 type-caption text-muted-foreground tabular-nums'>{meta}</span> : null}
    </div>
  )
}

/** Kit `props`: rows of `rowH`, a `kw` wide muted key, gap 12, the value in Body or Mono. */
export function KitProps({
  items,
  keyWidth,
  rowHeight = 24,
}: {
  items: { key: string; value: string; mono?: boolean }[]
  keyWidth: number
  rowHeight?: number
}) {
  return (
    <dl className='flex flex-col'>
      {items.map((item) => (
        <div key={item.key} className='flex items-center gap-3' style={{ height: rowHeight }}>
          <dt className='shrink-0 type-body text-muted-foreground' style={{ width: keyWidth }}>
            {item.key}
          </dt>
          <dd className={cn('min-w-0 flex-1 truncate text-foreground', item.mono ? 'type-mono' : 'type-body')}>{item.value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** `figs`: figures side by side, each a flexible column, 16 apart. */
export function Figures({ children }: { children: React.ReactNode }) {
  return <div className='flex gap-4'>{children}</div>
}

/**
 * Kit `lineChart` with one series: a `width` × `height` plot with four grid
 * lines (the base in border, the rest in divider), a 1.75 px chart/1 line and
 * Caption labels spread evenly below, 4 px under the plot.
 */
export function KitLine({
  values,
  width,
  height,
  labels,
  label,
}: {
  values: number[]
  width: number
  height: number
  labels: string[]
  label: string
}) {
  const max = Math.max(1, ...values) * 1.15
  const span = Math.max(1, values.length - 1)
  const path = values
    .map((value, index) => `${index ? 'L' : 'M'}${((index * width) / span).toFixed(1)} ${(height - (value / max) * height).toFixed(1)}`)
    .join('')
  return (
    <figure role='img' aria-label={label} className='relative shrink-0' style={{ width, height: height + 20 }}>
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className='block overflow-visible'>
        {[0, 1, 2, 3].map((i) => {
          const y = Math.round(height - (height * i) / 3) - (i === 0 ? 0.5 : -0.5)
          return <line key={i} x1={0} x2={width} y1={y} y2={y} className={i === 0 ? 'stroke-border' : 'stroke-divider'} strokeWidth={1} />
        })}
        <path d={path} fill='none' className='stroke-chart-1' strokeWidth={1.75} strokeLinejoin='round' />
      </svg>
      {labels.map((text, index) => (
        <span
          key={`${text}-${index}`}
          className='absolute top-[calc(100%-16px)] type-caption whitespace-nowrap text-muted-foreground'
          style={{ left: (index * width) / Math.max(1, labels.length - 1) - (index === labels.length - 1 && index > 0 ? 34 : 0) }}
        >
          {text}
        </span>
      ))}
    </figure>
  )
}
