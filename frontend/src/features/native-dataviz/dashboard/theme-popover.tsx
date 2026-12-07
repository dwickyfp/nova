import { useId, useState } from 'react'
import { Palette } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { readLightToken } from '@/lib/read-token'
import type { DashboardTheme } from '../contracts'
import { InsertItem } from './insert-menu'

const HEX = /^#[0-9A-Fa-f]{6}$/
type Slot = { key: string; label: string; token: string }
const SERIES: Slot[] = [1, 2, 3, 4, 5].map(index => ({ key: `series-${index}`, label: `Series ${index}`, token: `--chart-${index}` }))
const PAGE: Slot[] = [
  { key: 'page', label: 'Page', token: '--background' },
  { key: 'card_border', label: 'Card border', token: '--border' },
  { key: 'warning', label: 'Warning', token: '--status-warning' },
]

/** The colours to start from: the theme's own, else LakeSpace's light values. */
function startFrom(theme: DashboardTheme | null): Record<string, string> {
  const light = (token: string) => readLightToken(token, '').toUpperCase()
  const values: Record<string, string> = { name: theme?.name ?? '' }
  SERIES.forEach((slot, index) => { values[slot.key] = theme?.series[index] ?? light(slot.token) })
  values.page = theme?.page ?? light('--background')
  values.card_border = theme?.card_border ?? light('--border')
  values.warning = theme?.warning ?? light('--status-warning')
  return values
}

function ColourRow({ slot, value, onChange }: { slot: Slot; value: string; onChange: (value: string) => void }) {
  const id = useId()
  const valid = HEX.test(value)
  return <div className='flex items-center gap-2'>
    <Label htmlFor={id} className='w-24 shrink-0 type-caption text-muted-foreground'>{slot.label}</Label>
    <input type='color' aria-label={`${slot.label} colour`} value={(valid ? value : readLightToken(slot.token, '')).toLowerCase()}
      onChange={event => onChange(event.target.value.toUpperCase())}
      className='size-[26px] shrink-0 cursor-pointer rounded-[7px] border border-input bg-surface p-0.5' />
    <Input id={id} value={value} maxLength={7} aria-invalid={!valid} spellCheck={false}
      onChange={event => onChange(event.target.value.trim().toUpperCase())} className='h-[26px] type-mono' />
  </div>
}

/**
 * D3 Theme: the insert bar's Theme item. A report theme is the customer's own
 * brand colours for this dashboard; LakeSpace colours apply until one is set.
 */
export function ThemeItem({ theme, iconOnly, disabled, onApply }: {
  theme: DashboardTheme | null; iconOnly: boolean; disabled: boolean; onApply: (theme: DashboardTheme | null) => void
}) {
  const [open, setOpen] = useState(false)
  const [values, setValues] = useState<Record<string, string>>({})
  const nameId = useId()
  const set = (key: string, value: string) => setValues(current => ({ ...current, [key]: value }))
  const colours = [...SERIES, ...PAGE]
  const valid = Boolean(values.name?.trim()) && colours.every(slot => HEX.test(values[slot.key] ?? ''))
  const apply = () => {
    onApply({ name: values.name.trim().slice(0, 64), series: SERIES.map(slot => values[slot.key]),
      page: values.page, card_border: values.card_border, warning: values.warning })
    setOpen(false)
  }
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverAnchor asChild><span className='flex'>
      <InsertItem label='Theme' iconOnly={iconOnly} disabled={disabled} onClick={() => { setValues(startFrom(theme)); setOpen(!open) }}><Palette /></InsertItem>
    </span></PopoverAnchor>
    <PopoverContent align='start' className='flex w-[320px] flex-col gap-3 p-3.5' aria-label='Report theme'>
      <div className='flex flex-col gap-0.5'>
        <p className='type-body-medium text-foreground'>Report theme</p>
        <p className='type-caption text-muted-foreground'>Your brand colours for this dashboard. They apply to its pages only, in light and dark mode.</p>
      </div>
      <div className='flex flex-col gap-1'>
        <Label htmlFor={nameId} className='type-caption text-muted-foreground'>Name</Label>
        <Input id={nameId} value={values.name ?? ''} maxLength={64} placeholder='Your brand' className='h-[26px]' onChange={event => set('name', event.target.value)} />
      </div>
      <div className='flex flex-col gap-1.5'>
        {SERIES.map(slot => <ColourRow key={slot.key} slot={slot} value={values[slot.key] ?? ''} onChange={value => set(slot.key, value)} />)}
      </div>
      <div className='flex flex-col gap-1.5 border-t border-divider pt-3'>
        {PAGE.map(slot => <ColourRow key={slot.key} slot={slot} value={values[slot.key] ?? ''} onChange={value => set(slot.key, value)} />)}
      </div>
      {!valid && <p role='alert' className='type-caption text-muted-foreground'>Give the theme a name and every colour as #RRGGBB.</p>}
      <div className='flex items-center justify-between gap-2'>
        <Button variant='ghost' size='sm' disabled={!theme} onClick={() => { onApply(null); setOpen(false) }}>Use LakeSpace colours</Button>
        <Button size='sm' disabled={!valid} onClick={apply}>Apply theme</Button>
      </div>
    </PopoverContent>
  </Popover>
}
