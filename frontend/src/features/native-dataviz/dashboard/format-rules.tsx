import { useEffect, useId, useState } from 'react'
import { ChevronDown, ChevronUp, Ellipsis, GripVertical, Plus, Trash2 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn } from '@/lib/utils'
import { themeColor, useReportTheme } from '../charts/report-theme'
import type { ChartDefinition, ConditionalFormat, FilterTree } from '../contracts'
import { useChartData, useDatasetDefinition } from '../charts/chart-data'
import { cellNumber } from '../charts/chart-query'
import { measureFormat, numberFormatter } from '../charts/number-format'
import { firstRule } from '../charts/pivot'

type Tone = NonNullable<ConditionalFormat['tone']>
type Effect = NonNullable<ConditionalFormat['effect']>
type Operator = NonNullable<ConditionalFormat['operator']>

const TONE_WORDS: Record<Tone, string> = { negative: 'red', warning: 'amber', positive: 'green', accent: 'blue' }
const TONE_LABELS: Record<Tone, string> = { negative: 'Red', warning: 'Amber', positive: 'Green', accent: 'Blue' }
const TONE_TOKENS: Record<Tone, string> = { negative: 'status-danger', warning: 'status-warning', positive: 'status-success', accent: 'chart-1' }
const EFFECT_WORDS: Record<Effect, string> = { border_and_value: 'Border and value', value: 'Value', fill: 'Card fill' }
const OPERATORS: Record<Operator, string> = { gt: 'Above', gte: 'At least', lt: 'Below', lte: 'At most', eq: 'Equal to', between: 'Between' }
const SYMBOLS: Record<Exclude<Operator, 'between'>, string> = { gt: '>', gte: '≥', lt: '<', lte: '≤', eq: '=' }

/** The tone square on a rule card (10 px, radius 3). */
function ToneSquare({ token }: { token: string }) {
  // D3: a themed dashboard's own amber, as the card draws it.
  const brand = themeColor(token, useReportTheme())
  return <span aria-hidden className='size-2.5 shrink-0 rounded-[3px]' style={{ background: brand ?? `var(--${token})` }} />
}

/**
 * D14 Conditional formatting for a KPI card: rules on its value, run top to
 * bottom; the first match wins and its card shows "Matches". Each change saves
 * the chart once.
 */
export function FormatRules({ chart, context, onChange }: {
  chart: ChartDefinition; context?: FilterTree; onChange: (chart: ChartDefinition) => void
}) {
  const encoding = chart.encoding.kind === 'single_measure' ? chart.encoding : null
  const dataset = useDatasetDefinition(chart.dataset_id, chart.dataset_revision)
  const data = useChartData({ chart, draft: true, context, enabled: Boolean(encoding) })
  const basedId = useId()
  const [open, setOpen] = useState<number | null>(null)
  if (!encoding) return <p className='type-caption text-muted-foreground'>Rules colour a KPI card. Open Edit chart to shade a table's values.</p>
  const formats = chart.style?.conditional_formats ?? []
  const fieldId = encoding.measure.field_id
  const name = dataset.data?.fields.find(field => field.field_id === fieldId)?.name ?? fieldId.replace(/^calc:/, '')
  const measured = measureFormat(chart, 0)
  const format = numberFormatter(measured)
  const value = cellNumber(data.data?.rows[0]?.[0] ?? null)
  const matched = firstRule(formats, fieldId, value)
  const save = (next: ConditionalFormat[]) => onChange({ ...chart, style: { ...chart.style, conditional_formats: next } } as ChartDefinition)
  const update = (index: number, change: Partial<ConditionalFormat>) => save(formats.map((item, i) => i === index ? { ...item, ...change } as ConditionalFormat : item))
  const move = (index: number, by: number) => {
    const next = [...formats]
    const [item] = next.splice(index, 1)
    next.splice(index + by, 0, item)
    save(next)
    setOpen(null)
  }
  const remove = (index: number) => { save(formats.filter((_, i) => i !== index)); setOpen(null) }
  const add = () => {
    save([...formats, { field_id: fieldId, kind: 'rule', operator: 'gt', value: { type: 'decimal', value: '0' }, tone: 'negative', effect: 'border_and_value' }])
    setOpen(formats.length)
  }
  const shown = (text: string | undefined) => {
    const number = Number(text)
    if (!Number.isFinite(number)) return '0'
    // A limit reads with the measure's decimals, as the rule card in the frame shows it (4.0 %).
    return measured?.kind === 'percent' ? `${(number * 100).toFixed(measured.decimals ?? 1)} %` : format.format(number)
  }
  const condition = (rule: ConditionalFormat) => rule.operator === 'between'
    ? `${shown(rule.value?.value)} to ${shown(rule.maximum?.value)}`
    : `${SYMBOLS[rule.operator ?? 'gt']} ${shown(rule.value?.value)}`
  return <div className='flex flex-col gap-2'>
    <div className='grid grid-cols-2 gap-2'>
      <div className='flex min-w-0 flex-col gap-1'>
        <Label htmlFor={basedId} className='type-caption text-muted-foreground'>Based on</Label>
        <Select value={fieldId} onValueChange={() => undefined}>
          <SelectTrigger id={basedId} className='h-[26px] w-full type-mono'><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value={fieldId} className='type-mono'>{name}</SelectItem></SelectContent>
        </Select>
      </div>
      <div className='flex min-w-0 flex-col gap-1'>
        <Label htmlFor={`${basedId}-by`} className='type-caption text-muted-foreground'>Format by</Label>
        <Select value='rules' onValueChange={() => undefined}>
          <SelectTrigger id={`${basedId}-by`} className='h-[26px] w-full'><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value='rules'>Rules</SelectItem></SelectContent>
        </Select>
      </div>
    </div>
    <p className='type-caption text-muted-foreground'>Rules run top to bottom. The first match wins.</p>
    <ol aria-label='Rules' className='flex flex-col gap-2'>
      {formats.map((rule, index) => rule.kind !== 'rule' ? null : <li key={index} aria-label={`Rule ${index + 1}`}
        className={cn('flex flex-col rounded-lg border', rule === matched ? 'border-lake bg-lake-subtle' : 'border-border bg-surface')}>
        <div className='flex items-center gap-2 py-2 ps-1.5 pe-2'>
          <GripVertical aria-hidden className='size-3 shrink-0 text-disabled' />
          <button type='button' aria-expanded={open === index} onClick={() => setOpen(open === index ? null : index)}
            className='flex min-w-0 flex-1 flex-col items-start gap-0.5 rounded-xs text-start outline-none focus-visible:ring-2 focus-visible:ring-ring'>
            <span className='max-w-full truncate type-mono text-foreground'>{condition(rule)}</span>
            <span className='flex max-w-full items-center gap-1.5 type-caption text-ink-secondary'>
              <ToneSquare token={TONE_TOKENS[rule.tone ?? 'accent']} />
              <span className='truncate'>{EFFECT_WORDS[rule.effect ?? 'fill']} {TONE_WORDS[rule.tone ?? 'accent']}</span>
            </span>
          </button>
          {rule === matched ? <Badge variant='destructive' className='type-caption-medium'><span aria-hidden className='size-1.5 rounded-full bg-current' />Matches</Badge>
            : <RuleMenu index={index} last={formats.length - 1} onEdit={() => setOpen(index)} onMove={move} onRemove={remove} />}
        </div>
        {open === index && <RuleEditor rule={rule} onChange={change => update(index, change)} onRemove={() => remove(index)}
          onMove={by => move(index, by)} first={index === 0} last={index === formats.length - 1} />}
      </li>)}
      <li className='flex items-center gap-2 rounded-lg border border-border bg-surface py-2 ps-1.5 pe-2'>
        <GripVertical aria-hidden className='size-3 shrink-0 text-disabled' />
        <span className='flex min-w-0 flex-1 flex-col gap-0.5'>
          <span className='type-mono text-foreground'>Otherwise</span>
          <span className='flex items-center gap-1.5 type-caption text-ink-secondary'><ToneSquare token='border' />Default style</span>
        </span>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant='ghost' size='icon-sm' className='text-ink-secondary' aria-label='Otherwise actions'><Ellipsis /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align='end'><DropdownMenuItem onSelect={add}><Plus />Add a rule above</DropdownMenuItem></DropdownMenuContent>
        </DropdownMenu>
      </li>
    </ol>
    {formats.length < 16 && <Button variant='ghost' size='sm' className='self-start' onClick={add}><Plus />Add rule</Button>}
  </div>
}

function RuleMenu({ index, last, onEdit, onMove, onRemove }: {
  index: number; last: number; onEdit: () => void; onMove: (index: number, by: number) => void; onRemove: (index: number) => void
}) {
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button variant='ghost' size='icon-sm' className='text-ink-secondary' aria-label={`Rule ${index + 1} actions`}><Ellipsis /></Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align='end'>
      <DropdownMenuItem onSelect={onEdit}>Edit rule</DropdownMenuItem>
      <DropdownMenuItem disabled={index === 0} onSelect={() => onMove(index, -1)}><ChevronUp />Move up</DropdownMenuItem>
      <DropdownMenuItem disabled={index === last} onSelect={() => onMove(index, 1)}><ChevronDown />Move down</DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem variant='destructive' onSelect={() => onRemove(index)}><Trash2 />Remove</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
}

/** A rule's settings, open under its card. Limits save when you leave the field or press Enter. */
function RuleEditor({ rule, onChange, onRemove, onMove, first, last }: {
  rule: ConditionalFormat; onChange: (change: Partial<ConditionalFormat>) => void; onRemove: () => void
  onMove: (by: number) => void; first: boolean; last: boolean
}) {
  const between = (operator: Operator): Partial<ConditionalFormat> => operator === 'between'
    ? { operator, maximum: rule.maximum ?? rule.value ?? { type: 'decimal', value: '0' } } : { operator, maximum: null }
  return <div className='grid grid-cols-2 gap-2 border-t border-divider px-2 pt-2 pb-2'>
    <Select value={rule.operator ?? 'gt'} onValueChange={operator => onChange(between(operator as Operator))}>
      <SelectTrigger aria-label='Comparison' className='h-[26px] w-full'><SelectValue /></SelectTrigger>
      <SelectContent>{Object.entries(OPERATORS).map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
    </Select>
    <span className='flex gap-1'>
      <Limit label={rule.operator === 'between' ? 'From' : 'Limit'} value={rule.value?.value} onCommit={value => onChange({ value: { type: 'decimal', value } })} />
      {rule.operator === 'between' && <Limit label='To' value={rule.maximum?.value} onCommit={value => onChange({ maximum: { type: 'decimal', value } })} />}
    </span>
    <Select value={rule.tone ?? 'accent'} onValueChange={tone => onChange({ tone: tone as Tone })}>
      <SelectTrigger aria-label='Colour' className='h-[26px] w-full'><SelectValue /></SelectTrigger>
      <SelectContent>{(Object.keys(TONE_LABELS) as Tone[]).map(tone => <SelectItem key={tone} value={tone}>
        <ToneSquare token={TONE_TOKENS[tone]} />{TONE_LABELS[tone]}
      </SelectItem>)}</SelectContent>
    </Select>
    <Select value={rule.effect ?? 'fill'} onValueChange={effect => onChange({ effect: effect as Effect })}>
      <SelectTrigger aria-label='Effect' className='h-[26px] w-full'><SelectValue /></SelectTrigger>
      <SelectContent>{(Object.keys(EFFECT_WORDS) as Effect[]).map(effect => <SelectItem key={effect} value={effect}>{EFFECT_WORDS[effect]}</SelectItem>)}</SelectContent>
    </Select>
    <span className='col-span-2 flex items-center gap-1'>
      <Button variant='ghost' size='sm' disabled={first} onClick={() => onMove(-1)}><ChevronUp />Move up</Button>
      <Button variant='ghost' size='sm' disabled={last} onClick={() => onMove(1)}><ChevronDown />Move down</Button>
      <Button variant='ghost' size='sm' className='ms-auto text-status-danger' onClick={onRemove}><Trash2 />Remove</Button>
    </span>
  </div>
}

function Limit({ label, value, onCommit }: { label: string; value?: string; onCommit: (value: string) => void }) {
  const [draft, setDraft] = useState(value ?? '')
  useEffect(() => setDraft(value ?? ''), [value])
  const commit = () => {
    const clean = draft.trim()
    if (clean !== (value ?? '') && /^-?\d+(\.\d+)?$/.test(clean)) onCommit(clean)
    else setDraft(value ?? '')
  }
  return <Input aria-label={label} inputMode='decimal' value={draft} className='h-[26px] min-w-0 flex-1 px-2 type-mono'
    onChange={event => setDraft(event.target.value)} onBlur={commit}
    onKeyDown={event => {
      if (event.key === 'Enter') { event.preventDefault(); commit() }
      if (event.key === 'Escape') { event.stopPropagation(); setDraft(value ?? '') }
    }} />
}
