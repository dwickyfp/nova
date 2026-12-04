import { useState } from 'react'
import {
  AlignCenterHorizontal, AlignCenterVertical, AlignEndHorizontal, AlignEndVertical, AlignHorizontalSpaceAround,
  AlignStartHorizontal, AlignStartVertical, AlignVerticalSpaceAround, LayoutGrid,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import type { PageCanvas } from '../contracts'
import * as commands from './commands'
import { frameGrid, pageSize } from './frame'
import type { Page } from './layout'

/** Preset page sizes; the server holds the same table. */
const PAGE_SIZES: Record<Exclude<NonNullable<PageCanvas['size']>, 'custom'>, { width: number; height: number; label: string }> = {
  '16:9': { width: 1280, height: 720, label: 'Widescreen 16:9' },
  '4:3': { width: 1024, height: 768, label: 'Standard 4:3' },
  'a4-landscape': { width: 1123, height: 794, label: 'A4 landscape' },
  'letter-landscape': { width: 1056, height: 816, label: 'Letter landscape' },
}

/** The page's canvas settings in full, filling what an older page leaves out. */
export function canvasOf(page: Page): Required<Omit<PageCanvas, 'background'>> & Pick<PageCanvas, 'background'> {
  const { width, height } = pageSize(page)
  const grid = page.canvas?.grid
  return {
    size: page.canvas?.size ?? 'custom', width, height, fit: page.canvas?.fit ?? 'page', background: page.canvas?.background ?? null,
    grid: { ...frameGrid(page), show: grid?.show ?? true, snap: grid?.snap ?? true, snap_to_elements: grid?.snap_to_elements ?? true },
  }
}

type Run = (command: commands.Command) => void

/** Turn the editing grid on or off for everyone editing the page. */
export function gridCommand(page: Page, show: boolean): commands.Command {
  const canvas = canvasOf(page)
  return { changes: [{ op: 'page.canvas.set', page_id: page.page_id, canvas: { ...canvas, grid: { ...canvas.grid, show } } }],
    message: show ? 'Grid shown' : 'Grid hidden' }
}

const RATIOS: [number, string][] = [[16 / 9, '16:9'], [16 / 10, '16:10'], [4 / 3, '4:3'], [3 / 2, '3:2'], [5 / 3, '5:3'], [1, '1:1'],
  [21 / 9, '21:9'], [Math.SQRT2, 'A4'], [11 / 8.5, 'Letter']]

/** "1140 × 641 · 16:9": the page size and its nearest common shape, as the page tabs show it (D3). */
export function pageLabel(page: Page) {
  const { width, height } = pageSize(page)
  const ratio = width / height
  const near = RATIOS.find(([value]) => Math.abs(value - ratio) / value < 0.015)?.[1]
  return `${width} × ${height}${near ? ` · ${near}` : ''}`
}

/**
 * Align and space for the right-click menu (the toolbar has no Arrange
 * menu in D3). One item lines up with the page, several with each other.
 */
export function AlignSubmenu({ page, selection, run }: { page: Page; selection: readonly string[]; run: Run }) {
  const count = commands.chosen(page, selection).length
  const item = (label: string, icon: React.ReactNode, command: () => commands.Command, enabled = true) =>
    <DropdownMenuItem disabled={!enabled} onSelect={() => run(command())}>{icon}{label}</DropdownMenuItem>
  return <DropdownMenuSub>
    <DropdownMenuSubTrigger><AlignStartVertical />Align and space</DropdownMenuSubTrigger>
    <DropdownMenuSubContent className='w-56'>
      {item('Align left', <AlignStartVertical />, () => commands.alignCommand(page, selection, 'left'))}
      {item('Align centre', <AlignCenterVertical />, () => commands.alignCommand(page, selection, 'center'))}
      {item('Align right', <AlignEndVertical />, () => commands.alignCommand(page, selection, 'right'))}
      {item('Align top', <AlignStartHorizontal />, () => commands.alignCommand(page, selection, 'top'))}
      {item('Align middle', <AlignCenterHorizontal />, () => commands.alignCommand(page, selection, 'middle'))}
      {item('Align bottom', <AlignEndHorizontal />, () => commands.alignCommand(page, selection, 'bottom'))}
      <DropdownMenuSeparator />
      {item('Space evenly across', <AlignHorizontalSpaceAround />, () => commands.distributeCommand(page, selection, 'x'), count > 2)}
      {item('Space evenly down', <AlignVerticalSpaceAround />, () => commands.distributeCommand(page, selection, 'y'), count > 2)}
      {item(count > 1 ? 'Auto-arrange selected' : 'Auto-arrange page', <LayoutGrid />, () => commands.autoArrangeCommand(page, selection))}
    </DropdownMenuSubContent>
  </DropdownMenuSub>
}

/** The page size beside the page tabs; it opens the page and grid settings. */
export function PageSizeButton({ page, disabled, run }: { page: Page; disabled: boolean; run: Run }) {
  const [open, setOpen] = useState(false)
  return <>
    <Button variant='ghost' size='sm' className='h-7 shrink-0 px-2 type-caption text-ink-secondary tabular-nums' disabled={disabled}
      aria-label={`Page and grid settings, page ${pageLabel(page)}`} onClick={() => setOpen(true)}>Page {pageLabel(page)}</Button>
    {open && <PageSettings page={page} open onOpenChange={setOpen} run={run} />}
  </>
}

type Draft = { size: NonNullable<PageCanvas['size']>; width: string; height: string; fit: NonNullable<PageCanvas['fit']>;
  columns: string; gutter: string; margin: string; baseline: string; snapToElements: boolean; show: boolean }

const LIMITS = {
  width: [320, 4096], height: [200, 750_000], columns: [1, 24], gutter: [0, 64], margin: [0, 256], baseline: [2, 64],
} as const

export function PageSettings({ page, open, onOpenChange, run }: { page: Page; open: boolean; onOpenChange: (open: boolean) => void; run: Run }) {
  const canvas = canvasOf(page)
  const [draft, setDraft] = useState<Draft>({
    size: canvas.size, width: String(canvas.width), height: String(canvas.height), fit: canvas.fit,
    columns: String(canvas.grid.columns), gutter: String(canvas.grid.gutter), margin: String(canvas.grid.margin),
    baseline: String(canvas.grid.baseline), snapToElements: canvas.grid.snap_to_elements ?? true, show: canvas.grid.show ?? true,
  })
  const set = (patch: Partial<Draft>) => setDraft(current => ({ ...current, ...patch }))
  const number = (key: keyof typeof LIMITS) => {
    const value = Number(draft[key])
    const [low, high] = LIMITS[key]
    return Number.isInteger(value) && value >= low && value <= high ? value : null
  }
  const values = { width: number('width'), height: number('height'), columns: number('columns'), gutter: number('gutter'),
    margin: number('margin'), baseline: number('baseline') }
  const invalid = (Object.keys(values) as (keyof typeof values)[]).filter(key => values[key] === null)
  const fits = !invalid.length && values.width! - 2 * values.margin! - (values.columns! - 1) * values.gutter! >= 8 * values.columns!
  const error = invalid.length
    ? `Enter a whole number for ${invalid.map(key => `${key} (${LIMITS[key][0]}–${LIMITS[key][1].toLocaleString()})`).join(', ')}.`
    : fits ? null : 'The columns do not fit the page width. Use fewer columns or a smaller gutter or margin.'
  const save = () => {
    if (error) return
    const next: PageCanvas = { ...canvas, size: draft.size, width: values.width!, height: values.height!, fit: draft.fit,
      grid: { ...canvas.grid, columns: values.columns!, gutter: values.gutter!, margin: values.margin!, baseline: values.baseline!, snap_to_elements: draft.snapToElements, show: draft.show } }
    run({ changes: [{ op: 'page.canvas.set', page_id: page.page_id, canvas: next }], message: 'Page settings saved' })
    onOpenChange(false)
  }
  const field = (key: keyof typeof LIMITS, label: string, disabled = false) => <div className='grid gap-1.5'>
    <Label htmlFor={`page-${key}`}>{label}</Label>
    <Input id={`page-${key}`} inputMode='numeric' value={draft[key]} disabled={disabled} aria-invalid={values[key] === null}
      onChange={event => set({ [key]: event.target.value } as Partial<Draft>)} />
  </div>
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className='sm:max-w-md'>
      <DialogHeader>
        <DialogTitle>Page and grid settings</DialogTitle>
        <DialogDescription>The grid guides placement while you edit. Viewers do not see it.</DialogDescription>
      </DialogHeader>
      <form className='grid gap-4' onSubmit={event => { event.preventDefault(); save() }}>
        <div className='grid gap-1.5'>
          <Label htmlFor='page-size'>Page size</Label>
          <Select value={draft.size} onValueChange={value => {
            const size = value as Draft['size']
            const preset = size === 'custom' ? null : PAGE_SIZES[size]
            set(preset ? { size, width: String(preset.width), height: String(preset.height) } : { size })
          }}>
            <SelectTrigger id='page-size'><SelectValue /></SelectTrigger>
            <SelectContent>
              {Object.entries(PAGE_SIZES).map(([key, preset]) => <SelectItem key={key} value={key}>{preset.label} ({preset.width} × {preset.height})</SelectItem>)}
              <SelectItem value='custom'>Custom</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className='grid grid-cols-2 gap-3'>
          {field('width', 'Width (px)', draft.size !== 'custom')}
          {field('height', 'Height (px)', draft.size !== 'custom')}
        </div>
        <div className='grid gap-1.5'>
          <Label htmlFor='page-fit'>Show the page</Label>
          <Select value={draft.fit} onValueChange={value => set({ fit: value as Draft['fit'] })}>
            <SelectTrigger id='page-fit'><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value='page'>Whole page</SelectItem>
              <SelectItem value='width'>Fit to width</SelectItem>
              <SelectItem value='actual'>Actual size</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <fieldset className='grid grid-cols-2 gap-3'>
          <legend className='mb-2 type-body-medium'>Grid</legend>
          {field('columns', 'Columns')}
          {field('gutter', 'Gutter (px)')}
          {field('margin', 'Margin (px)')}
          {field('baseline', 'Row height (px)')}
        </fieldset>
        <div className='flex items-center justify-between gap-3'>
          <Label htmlFor='page-show-grid'>Show the grid while editing</Label>
          <Switch id='page-show-grid' checked={draft.show} onCheckedChange={checked => set({ show: checked === true })} />
        </div>
        <div className='flex items-center justify-between gap-3'>
          <Label htmlFor='page-snap-elements'>Snap to other items’ edges and centres</Label>
          <Switch id='page-snap-elements' checked={draft.snapToElements} onCheckedChange={checked => set({ snapToElements: checked === true })} />
        </div>
        {error && <p role='alert' className='type-body text-status-danger'>{error}</p>}
        <DialogFooter>
          <Button type='button' variant='outline' onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button type='submit' disabled={Boolean(error)}>Save</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}
