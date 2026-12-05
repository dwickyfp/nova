import {
  BringToFront, ClipboardPaste, Copy, Group, Layers, LayoutGrid, Lock, LockOpen, PaintBucket, Pin, PinOff, Scissors, SendToBack, Settings2,
  Spline, Trash2, Ungroup,
} from 'lucide-react'
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { AlignSubmenu, gridCommand } from './arrange-menu'
import * as commands from './commands'
import * as insert from './insert'
import type { Page } from './layout'

const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)
const MOD = MAC ? '⌘' : 'Ctrl+'
const SHIFT = MAC ? '⇧' : 'Shift+'

type Run = (command: commands.Command) => void

/** Whether a restack would change anything, so items that would not are shown greyed out. */
function changes(page: Page, selection: readonly string[], how: 'front' | 'forward' | 'backward' | 'back') {
  return commands.restackCommand(page, selection, how).changes !== null
}

/**
 * The right-click menu on the canvas (LakeSpace D12d): clipboard, order,
 * layers, group, lock, pin to a card and delete, for the selection. Opened at
 * the pointer; the note at the bottom says where the shape stacks now. It opens
 * beside the pointer, 10 px clear of it (more than the 8 px slide-in), so it moves
 * up to fit the window and a quick right-click is never released on an item.
 */
export function ShapeContextMenu({ page, selection, at, run, onClose, onPageSettings, onPageBackground }: {
  page: Page; selection: readonly string[]; at: { x: number; y: number } | null; run: Run; onClose: () => void
  /** Open the page and grid settings, or the page background in the Format panel (empty page only). */
  onPageSettings: () => void; onPageBackground: () => void
}) {
  const items = commands.chosen(page, selection).flatMap(item => item.element ? [item.element] : [])
  const one = items.length === 1 ? items[0] : null
  const layered = items.length > 0 && items.every(insert.layered)
  const band = one ? insert.bandOf(one) : null
  const locked = items.length > 0 && items.every(item => item.locked)
  const act = (command: commands.Command) => { run(command); onClose() }
  const entry = (label: string, icon: React.ReactNode, command: () => commands.Command, enabled = true, shortcut?: string, variant?: 'destructive') =>
    <DropdownMenuItem disabled={!enabled} variant={variant} onSelect={() => act(command())}>
      {icon ?? <span aria-hidden className='size-4' />}{label}{shortcut && <DropdownMenuShortcut>{shortcut}</DropdownMenuShortcut>}
    </DropdownMenuItem>
  const any = items.length > 0
  const pinned = one?.kind === 'shape' && one.pinned_to
  const note = !layered ? null : band === 'front'
    ? 'Already in front of every visual. “Send behind visuals” turns it into a background shape.'
    : band === 'behind' ? 'Behind the visuals. “Bring in front of visuals” puts it back above the charts.'
      : band === 'background' ? 'Part of the page background, behind everything else.' : 'Stacks among the visuals in page order.'
  const shapeOnly = items.length === 1 && layered
  const grouped = items.some(item => item.kind === 'group')
  const showGrid = page.canvas?.grid?.show ?? true
  if (!any) return <DropdownMenu open={Boolean(at)} onOpenChange={open => { if (!open) onClose() }}>
    <DropdownMenuTrigger asChild>
      <span aria-hidden className='pointer-events-none fixed size-px' style={{ left: at?.x ?? 0, top: at?.y ?? 0 }} />
    </DropdownMenuTrigger>
    <DropdownMenuContent side='right' align='start' sideOffset={10} collisionPadding={8} className='w-[248px]' aria-label='Page menu'>
      {entry('Paste', <ClipboardPaste />, () => insert.pasteCommand(page, () => crypto.randomUUID()), insert.canPaste(), `${MOD}V`)}
      {entry('Auto-arrange page', <LayoutGrid />, () => commands.autoArrangeCommand(page, []))}
      <DropdownMenuSeparator />
      <DropdownMenuCheckboxItem checked={showGrid} onSelect={() => act(gridCommand(page, !showGrid))}>Show grid</DropdownMenuCheckboxItem>
      <DropdownMenuItem onSelect={() => { onClose(); onPageSettings() }}><Settings2 />Page and grid settings…</DropdownMenuItem>
      <DropdownMenuItem onSelect={() => { onClose(); onPageBackground() }}><PaintBucket />Page background…</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
  return <DropdownMenu open={Boolean(at)} onOpenChange={open => { if (!open) onClose() }}>
    <DropdownMenuTrigger asChild>
      <span aria-hidden className='pointer-events-none fixed size-px' style={{ left: at?.x ?? 0, top: at?.y ?? 0 }} />
    </DropdownMenuTrigger>
    <DropdownMenuContent side='right' align='start' sideOffset={10} collisionPadding={8} className='w-[248px]' aria-label='Item menu'>
      {entry('Cut', <Scissors />, () => {
        const copied = insert.copyCommand(page, selection)
        const removed = commands.removeCommand(page, selection)
        return removed.changes ? { ...removed, message: `Cut ${copied.message.replace(/^Copied /, '')}` } : copied
      }, any, `${MOD}X`)}
      {entry('Copy', <Copy />, () => insert.copyCommand(page, selection), any, `${MOD}C`)}
      {entry('Paste', <ClipboardPaste />, () => insert.pasteCommand(page, () => crypto.randomUUID()), insert.canPaste(), `${MOD}V`)}
      {entry('Duplicate', null, () => commands.duplicateCommand(page, selection, () => crypto.randomUUID()), any, `${MOD}D`)}
      <DropdownMenuSeparator />
      {entry('Bring to front', <BringToFront />, () => commands.restackCommand(page, selection, 'front'), any && changes(page, selection, 'front'), `${SHIFT}${MOD}]`)}
      {entry('Bring forward', null, () => commands.restackCommand(page, selection, 'forward'), any && changes(page, selection, 'forward'), `${MOD}]`)}
      {entry('Send backward', null, () => commands.restackCommand(page, selection, 'backward'), any && changes(page, selection, 'backward'), `${MOD}[`)}
      {entry('Send to back', <SendToBack />, () => commands.restackCommand(page, selection, 'back'), any && changes(page, selection, 'back'), `${SHIFT}${MOD}[`)}
      {layered && (band === 'front' || band === 'visuals'
        ? entry('Send behind visuals', <Layers />, () => insert.bandCommand(page, selection, 'behind'))
        : entry('Bring in front of visuals', <Layers />, () => insert.bandCommand(page, selection, 'front')))}
      {/* Align and space; one shape on its own keeps the D12d menu. */}
      {!shapeOnly && <AlignSubmenu page={page} selection={selection} run={act} />}
      <DropdownMenuSeparator />
      {grouped
        ? entry('Ungroup', <Ungroup />, () => commands.ungroupCommand(page, selection), true, `${SHIFT}${MOD}G`)
        : entry('Group', <Group />, () => commands.groupCommand(page, selection, crypto.randomUUID()), items.length > 1, `${MOD}G`)}
      {items.length === 2 && entry('Connect with a line', <Spline />, () => insert.connectCommand(page, selection, crypto.randomUUID()))}
      {entry(locked ? 'Unlock' : 'Lock', locked ? <LockOpen /> : <Lock />, () => commands.toggleCommand(page, selection, 'locked'), any)}
      {one?.kind === 'shape' && (pinned
        ? entry('Unpin from the card', <PinOff />, () => insert.pinCommand(page, one.element_id, null))
        : entry('Pin to a card', <Pin />, () => insert.pinCommand(page, one.element_id, 'under')))}
      <DropdownMenuSeparator />
      {entry('Delete', <Trash2 />, () => commands.removeCommand(page, selection), any, MAC ? '⌫' : 'Del', 'destructive')}
      {note && <p className='mt-1 rounded-md bg-subtle px-2 py-1.5 type-caption text-muted-foreground'>{note}</p>}
    </DropdownMenuContent>
  </DropdownMenu>
}
