import { useEffect, useMemo, useState } from 'react'
import { Folder, Image as ImageIcon, ImagePlus, Link, Search, Shapes, Star, Upload, type LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { ICONS } from './icons'
import { IMAGE_ACCEPT, imageProblem, type UploadedImage } from './images'
import * as insert from './insert'
import { SHAPE_GROUPS, SHAPES, shapeName, shapeOutline, type ShapeGroup } from './shapes'

/**
 * A toolbar button's words: shown when the toolbar row has room, otherwise
 * only the icon shows and the words stay for screen readers (and the name).
 */
/** An insert bar item (LakeSpace D4): 28 high, Caption label, 14 px icon. */
export const INSERT_ITEM = "h-7 shrink-0 gap-[5px] rounded-sm px-[7px] has-[>svg]:px-[7px] type-caption text-ink-secondary hover:bg-emphasis hover:text-foreground [&_svg:not([class*='size-'])]:size-3.5"

export function ToolLabel({ children }: { children: React.ReactNode }) {
  // D3 keeps the labels beside a 288 px pane (about 910 px of bar); D4's 520 px pane drops them.
  return <span className='sr-only @[50rem]/toolbar:not-sr-only'>{children}</span>
}

/**
 * One insert-bar item. With a pane open (D3) it keeps only its icon and the
 * label moves to a tooltip and the accessible name.
 */
export function InsertItem({ label, iconOnly, disabled, onClick, children }: {
  label: string; iconOnly: boolean; disabled?: boolean; onClick: () => void; children: React.ReactNode
}) {
  const button = <Button variant='ghost' size='sm' className={INSERT_ITEM} aria-label={iconOnly ? label : undefined} disabled={disabled} onClick={onClick}>
    {children}{!iconOnly && <ToolLabel>{label}</ToolLabel>}
  </Button>
  return iconOnly ? <Tooltip><TooltipTrigger asChild>{button}</TooltipTrigger><TooltipContent>{label}</TooltipContent></Tooltip> : button
}

const CONNECTOR_TILES: Record<insert.ConnectorKind, React.ReactNode> = {
  line: <path d='M9 25L25 9' />,
  arrow: <><path d='M9 25L24 10' /><path d='M18 9L25 9L25 16' /></>,
  double: <><path d='M10 24L24 10' /><path d='M18 9L25 9L25 16' /><path d='M9 18L9 25L16 25' /></>,
  elbow: <><path d='M9 9L9 23L24 23' /><path d='M20 19L24 23L20 27' /></>,
  curved: <><path d='M9 26C9 15 14 10 24 10' /><path d='M20 6L24 10L20 14' /></>,
  dashed: <><path d='M9 25L24 10' strokeDasharray='3 3' /><path d='M18 9L25 9L25 16' /></>,
}

/** Icons the picker shows before a search; a search looks through every icon. */
const BUSINESS: insert.IconName[] = ['store', 'truck', 'package', 'shopping-cart', 'wallet', 'receipt', 'dollar-sign', 'trending-up', 'trending-down', 'map-pin']

/** A 34 px picker tile with the shape drawn in its outline. */
export function ShapeTile({ kind, onPick }: { kind: insert.ShapeKind; onPick: (pointer: boolean) => void }) {
  const { d, open } = shapeOutline(kind, 24, 18)
  return <button type='button' aria-label={shapeName(kind)} title={shapeName(kind)} onClick={event => onPick(event.detail > 0)}
    className='flex size-[34px] items-center justify-center rounded-[7px] border border-transparent outline-none hover:border-lake hover:bg-selected focus-visible:ring-2 focus-visible:ring-ring'>
    <svg aria-hidden width={24} height={18} viewBox='0 0 24 18' className='overflow-visible text-ink-secondary'>
      <path d={d} fill={open ? 'none' : 'var(--muted)'} stroke='currentColor' strokeWidth={1} strokeLinejoin='round' />
    </svg>
  </button>
}

function Band({ icon: Icon, title, note }: { icon: LucideIcon; title: string; note: string }) {
  return <div className='flex h-7 items-center gap-1.5 border-y border-divider bg-subtle px-2.5'>
    <Icon aria-hidden className='size-[13px] shrink-0 text-ink-secondary' />
    <span className='shrink-0 type-body-medium text-foreground'>{title}</span>
    <span className='min-w-0 truncate type-caption text-muted-foreground'>{note}</span>
  </div>
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return <div role='group' aria-label={title} className='flex min-w-0 flex-1 flex-col gap-1 px-2.5 py-1.5'>
    <span className='type-caption text-muted-foreground'>{title}</span>
    <div className='flex flex-wrap gap-1'>{children}</div>
  </div>
}

/**
 * Insert › Shapes and icons (LakeSpace D12): one 412 px picker with a search,
 * the connectors, every shape group, icons and an image upload. Picking a
 * connector, shape or icon adds it at a free spot on the front layer; Image
 * opens the upload dialog.
 */
export function ShapesPicker({ disabled, iconOnly = false, onShape, onConnector, onIcon, onImage, stageName, onStage }: {
  disabled: boolean; iconOnly?: boolean
  /** `pointer`: picked with the pointer, so it is drawn on the page; from the keyboard it is placed at once. */
  onShape: (shape: insert.ShapeKind, pointer: boolean) => void; onConnector: (kind: insert.ConnectorKind) => void
  onIcon: (icon: insert.IconName) => void; onImage: () => void
  /** D12: the stage the "From a stage" link opens, named as `@name`; absent when no stage is readable. */
  stageName?: string; onStage?: () => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const words = query.trim().toLowerCase()
  const matches = (name: string) => !words || name.toLowerCase().includes(words)
  const pick = (action: () => void) => { action(); setOpen(false); setQuery('') }
  const connectors = (Object.keys(insert.CONNECTORS) as insert.ConnectorKind[]).filter(kind => matches(insert.CONNECTORS[kind].name))
  const groups = SHAPE_GROUPS.map(group => ({ group, kinds: (Object.keys(SHAPES) as insert.ShapeKind[]).filter(kind => SHAPES[kind].group === group && matches(SHAPES[kind].name)) }))
  const icons = words ? NAMES.filter(item => item.words.toLowerCase().includes(words) || item.icon.includes(words)).map(item => item.icon) : BUSINESS
  const shapesShown = groups.some(item => item.kinds.length)
  const tiles = (group: ShapeGroup) => groups.find(item => item.group === group)!.kinds.map(kind =>
    <ShapeTile key={kind} kind={kind} onPick={pointer => pick(() => onShape(kind, pointer))} />)
  const flow = groups.find(item => item.group === 'Flowchart')!.kinds.length
  const callouts = groups.find(item => item.group === 'Callouts')!.kinds.length
  return <Popover open={open} onOpenChange={next => { setOpen(next); if (!next) setQuery('') }}>
    <Tooltip><TooltipTrigger asChild><PopoverTrigger asChild>
      <Button variant='ghost' size='sm' className={cn(INSERT_ITEM, open && 'bg-emphasis text-foreground')} disabled={disabled} aria-label='Shapes and icons'>
        <Shapes />{!iconOnly && <span>Shapes and icons</span>}
      </Button>
    </PopoverTrigger></TooltipTrigger>{iconOnly && <TooltipContent>Shapes and icons</TooltipContent>}</Tooltip>
    <PopoverContent align='start' sideOffset={4} className='flex max-h-[min(640px,var(--radix-popover-content-available-height))] w-[412px] flex-col gap-0 overflow-hidden rounded-xl p-0'>
      <div className='flex h-[30px] shrink-0 items-center gap-2 border-b border-divider px-2.5'>
        <Search aria-hidden className='size-3.5 shrink-0 text-muted-foreground' />
        <input autoFocus aria-label='Search shapes, icons and images' placeholder='Search shapes, icons and images' value={query}
          onChange={event => setQuery(event.target.value)}
          className='h-full min-w-0 flex-1 bg-transparent type-body text-foreground outline-none placeholder:text-muted-foreground' />
      </div>
      <div className='min-h-0 flex-1 overflow-y-auto'>
        {connectors.length > 0 && <>
          <Band icon={Link} title='Connectors' note='Snap to card anchors and follow the cards' />
          <Section title='Lines and arrows'>
            {connectors.map(kind => <button key={kind} type='button' aria-label={insert.CONNECTORS[kind].name} title={insert.CONNECTORS[kind].name}
              onClick={() => pick(() => onConnector(kind))}
              className='flex size-[34px] items-center justify-center rounded-[7px] border border-transparent outline-none hover:border-lake hover:bg-selected focus-visible:ring-2 focus-visible:ring-ring'>
              <svg aria-hidden width={34} height={34} viewBox='0 0 34 34' fill='none' stroke='currentColor' strokeWidth={1.5} strokeLinecap='round' strokeLinejoin='round' className='text-ink-secondary'>
                {CONNECTOR_TILES[kind]}
              </svg>
            </button>)}
          </Section>
        </>}
        {shapesShown && <>
          <Band icon={Shapes} title='Shapes' note='Free placement, any size · drag on the page to draw' />
          {groups.find(item => item.group === 'Basic shapes')!.kinds.length > 0 && <Section title='Basic shapes'>{tiles('Basic shapes')}</Section>}
          {groups.find(item => item.group === 'Block arrows')!.kinds.length > 0 && <Section title='Block arrows'>{tiles('Block arrows')}</Section>}
          {(flow > 0 || callouts > 0) && <div className='flex'>
            {flow > 0 && <Section title='Flowchart'>{tiles('Flowchart')}</Section>}
            {callouts > 0 && <Section title='Callouts'>{tiles('Callouts')}</Section>}
          </div>}
          {groups.find(item => item.group === 'Stars and banners')!.kinds.length > 0 && <Section title='Stars and banners'>{tiles('Stars and banners')}</Section>}
        </>}
        {icons.length > 0 && <>
          <Band icon={Star} title='Icons' note={`${NAMES.length} icons · insert at any size and colour`} />
          <Section title={words ? 'Matching icons' : 'Business'}>
            {icons.map(icon => {
              const Icon = ICONS[icon]
              const name = insert.iconWords(icon)
              return <button key={icon} type='button' aria-label={name} title={name} onClick={() => pick(() => onIcon(icon))}
                className='flex size-[34px] items-center justify-center rounded-[7px] outline-none hover:bg-selected focus-visible:ring-2 focus-visible:ring-ring'>
                <Icon aria-hidden className='size-5 text-ink-secondary' />
              </button>
            })}
          </Section>
        </>}
        {matches('image picture upload') || !words ? <>
          <Band icon={ImageIcon} title='Image' note='PNG, JPG or SVG up to 5 MB' />
          <div className='flex h-10 items-center gap-2 px-2.5'>
            <Button variant='outline' size='sm' onClick={() => pick(onImage)}><Upload />Upload image</Button>
            {stageName && onStage && <button type='button' onClick={() => pick(onStage)}
              className='flex min-w-0 items-center gap-1.5 rounded-sm px-1 type-body text-ink-secondary outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring'>
              <Folder aria-hidden className='size-[13px] shrink-0 text-muted-foreground' />From a stage
              <span className='truncate type-mono text-lake'>@{stageName}</span>
            </button>}
          </div>
        </> : null}
        {!connectors.length && !shapesShown && !icons.length && !matches('image picture upload') &&
          <p className='px-2.5 py-6 text-center type-caption text-muted-foreground'>Nothing matches “{query.trim()}”. Try arrow, star or cart.</p>}
      </div>
      <div className='flex h-7 shrink-0 items-center border-t border-divider bg-subtle px-2.5 type-caption text-muted-foreground'>
        Shift keeps proportions · Alt places without snapping
      </div>
    </PopoverContent>
  </Popover>
}

const NAMES = (Object.keys(ICONS) as insert.IconName[]).map(icon => ({ icon, words: insert.iconWords(icon) }))

/**
 * The icons a dashboard may use, searchable by name. Arrow keys move between
 * them; Enter or a click picks one and closes the dialog.
 */
export function IconPicker({ open, onOpenChange, onPick, current }: {
  open: boolean; onOpenChange: (open: boolean) => void; onPick: (icon: insert.IconName) => void; current?: insert.IconName
}) {
  const [query, setQuery] = useState('')
  const shown = useMemo(() => {
    const words = query.trim().toLowerCase()
    return words ? NAMES.filter(item => item.words.toLowerCase().includes(words) || item.icon.includes(words)) : NAMES
  }, [query])
  const choose = (icon: insert.IconName) => { onPick(icon); onOpenChange(false) }
  // Arrow keys move through the grid by its columns.
  const move = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const steps: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 6, ArrowUp: -6 }
    const step = steps[event.key]
    if (!step) return
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')]
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const next = buttons[Math.max(0, Math.min(buttons.length - 1, (at < 0 ? 0 : at + step)))]
    if (next) { event.preventDefault(); next.focus() }
  }
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className='sm:max-w-md'>
      <DialogHeader>
        <DialogTitle>{current ? 'Change icon' : 'Add an icon'}</DialogTitle>
        <DialogDescription>Icons come from the LakeSpace icon set, so they match the rest of the dashboard.</DialogDescription>
      </DialogHeader>
      <Input aria-label='Search icons' placeholder='Search icons' value={query} onChange={event => setQuery(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'ArrowDown') { event.preventDefault(); (event.currentTarget.parentElement?.querySelector('[data-icon-grid] button') as HTMLButtonElement | null)?.focus() }
          if (event.key === 'Enter' && shown.length === 1) { event.preventDefault(); choose(shown[0].icon) }
        }} />
      {shown.length ? <div data-icon-grid role='group' aria-label='Icons' onKeyDown={move}
        className='grid max-h-72 grid-cols-6 gap-1 overflow-y-auto'>
        {shown.map(({ icon, words }) => {
          const Icon = ICONS[icon]
          return <button key={icon} type='button' aria-label={words} title={words} aria-pressed={icon === current}
            onClick={() => choose(icon)}
            className={cn('flex aspect-square items-center justify-center rounded-md border border-transparent text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
              icon === current && 'border-lake bg-selected text-lake')}>
            <Icon className='size-5' aria-hidden />
          </button>
        })}
      </div> : <p className='type-caption text-muted-foreground py-6 text-center'>No icon matches “{query.trim()}”. Try a simpler word, such as cart or chart.</p>}
    </DialogContent>
  </Dialog>
}

type Upload = (file: File) => Promise<UploadedImage>

/** The Image tool: pick a picture, describe it, and it is added to the page. */
export function ImageButton({ disabled, upload, onAdd }: {
  disabled: boolean; upload: Upload; onAdd: (image: UploadedImage, alt: string) => void
}) {
  const [open, setOpen] = useState(false)
  return <>
    <Button variant='ghost' size='sm' className={INSERT_ITEM} disabled={disabled} onClick={() => setOpen(true)}><ImagePlus /><ToolLabel>Image</ToolLabel></Button>
    {open && <ImageDialog open onOpenChange={setOpen} upload={upload} onAdd={onAdd} />}
  </>
}

/** A picture from this computer, with the description screen readers announce. */
export function ImageDialog({ open, onOpenChange, upload, onAdd }: {
  open: boolean; onOpenChange: (open: boolean) => void; upload: Upload; onAdd: (image: UploadedImage, alt: string) => void
}) {
  const [file, setFile] = useState<File | null>(null)
  const [alt, setAlt] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const preview = useMemo(() => file ? URL.createObjectURL(file) : null, [file])
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview) }, [preview])
  const choose = (picked: File | undefined) => {
    setFile(null)
    setProblem(picked ? imageProblem(picked) : null)
    if (picked && !imageProblem(picked)) setFile(picked)
  }
  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!file || !alt.trim() || busy) return
    setBusy(true)
    setProblem(null)
    try {
      onAdd(await upload(file), alt.trim())
      onOpenChange(false)
    } catch (error) {
      setProblem(error instanceof Error && error.message ? error.message : 'The picture could not be added. Try again.')
    } finally {
      setBusy(false)
    }
  }
  return <Dialog open={open} onOpenChange={next => { if (!busy) onOpenChange(next) }}>
    <DialogContent className='sm:max-w-md'>
      <DialogHeader>
        <DialogTitle>Add an image</DialogTitle>
        <DialogDescription>A PNG, JPEG, WebP or SVG picture up to 5 MB. Everyone who can view this dashboard sees it.</DialogDescription>
      </DialogHeader>
      <form className='grid gap-4' onSubmit={submit}>
        <div className='grid gap-1.5'>
          <Label htmlFor='image-file'>Picture</Label>
          <Input id='image-file' type='file' accept={IMAGE_ACCEPT} disabled={busy}
            aria-describedby={problem ? 'image-problem' : undefined}
            onChange={event => choose(event.target.files?.[0])} />
        </div>
        {preview && <img src={preview} alt='' className='max-h-40 w-full rounded-md border bg-muted object-contain' />}
        <div className='grid gap-1.5'>
          <Label htmlFor='image-alt'>Description for screen readers</Label>
          <Textarea id='image-alt' value={alt} maxLength={1000} rows={2} disabled={busy} required
            placeholder='What the picture shows, such as “Jakarta warehouse at night”'
            onChange={event => setAlt(event.target.value)} />
        </div>
        {problem && <p id='image-problem' role='alert' className='type-body text-status-danger'>{problem}</p>}
        <DialogFooter>
          <Button type='button' variant='outline' disabled={busy} onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button type='submit' disabled={!file || !alt.trim() || busy}>{busy ? 'Adding…' : 'Add image'}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}
