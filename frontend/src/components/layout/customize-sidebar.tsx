import { useState } from 'react'
import { Eye, EyeOff, GripVertical, Lock, PanelLeft, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Switch } from '@/components/ui/switch'
import { sidebarData } from './data/sidebar-data'
import {
  DEFAULT_SIDEBAR,
  REQUIRED_PAGES,
  type SectionKey,
  type SidebarLayout,
  useSaveSidebar,
  useSidebarState,
} from './sidebar-layout'

const focusRing = 'focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
const sectionOf = new Map(sidebarData.sections.map((section) => [section.key as SectionKey, section]))

/**
 * Frame S5, from the account menu: switch sections off, hide single pages and
 * drag sections into your own order. Sections the active role cannot use are
 * listed last with a lock; they are never drawn in the sidebar. The choice is
 * the person's own and never changes what they can open.
 */
export function CustomizeSidebarDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const state = useSidebarState()
  const save = useSaveSidebar()
  const [draft, setDraft] = useState<SidebarLayout>(state.layout)
  const [dragging, setDragging] = useState<SectionKey | null>(null)
  const role = state.role ?? 'your role'

  const usable = draft.order.filter((key) => state.available.includes(key))
  const locked = draft.order.filter((key) => !state.available.includes(key))

  const move = (key: SectionKey, to: number) =>
    setDraft((current) => {
      // Sections the role cannot use keep their place after the usable ones.
      const list = current.order.filter((item) => state.available.includes(item) && item !== key)
      list.splice(Math.max(0, Math.min(to, list.length)), 0, key)
      return { ...current, order: [...list, ...current.order.filter((item) => !state.available.includes(item))] }
    })
  const toggleSection = (key: SectionKey, on: boolean) =>
    setDraft((current) => ({
      ...current,
      hidden: on ? current.hidden.filter((item) => item !== key) : [...current.hidden, key],
    }))
  const togglePage = (url: string) =>
    setDraft((current) => ({
      ...current,
      hidden_pages: current.hidden_pages.includes(url)
        ? current.hidden_pages.filter((item) => item !== url)
        : [...current.hidden_pages, url],
    }))

  const onSave = () =>
    save.mutate(draft, {
      onSuccess: () => onOpenChange(false),
      onError: () => toast.error('Your sidebar could not be saved. Try again later.'),
    })

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) setDraft(state.layout)
        onOpenChange(next)
      }}
    >
      <DialogContent placement='top' className='gap-0 sm:top-[90px] sm:max-w-[520px]'>
        <DialogHeader className='flex-row items-center gap-2.5 pb-3.5'>
          <span aria-hidden='true' className='flex size-7 shrink-0 items-center justify-center rounded-lg bg-tile-slate-bg text-tile-slate [&_svg]:size-4'>
            <PanelLeft />
          </span>
          <div className='flex min-w-0 flex-col gap-0.5'>
            <DialogTitle>Customize sidebar</DialogTitle>
            <DialogDescription className='type-caption text-muted-foreground'>
              Choose what you see. Your role decides which sections are available.
            </DialogDescription>
          </div>
        </DialogHeader>
        <ul aria-label='Sidebar sections' className='-mx-5 flex max-h-[calc(100dvh-250px)] flex-col gap-3.5 overflow-y-auto px-5 pt-1 pb-[18px]'>
          {usable.map((key, index) => {
            const section = sectionOf.get(key)!
            const on = !draft.hidden.includes(key)
            return (
              <li
                key={key}
                draggable
                onDragStart={() => setDragging(key)}
                onDragEnd={() => setDragging(null)}
                onDragOver={(event) => {
                  event.preventDefault()
                  if (dragging && dragging !== key) move(dragging, index)
                }}
                className='flex flex-col overflow-hidden rounded-[10px] border border-border'
              >
                <div className='flex h-10 items-center gap-2.5 bg-subtle px-3'>
                  <button
                    type='button'
                    aria-label={`Move ${section.title}. Use the arrow keys to reorder.`}
                    onKeyDown={(event) => {
                      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                        event.preventDefault()
                        move(key, index + (event.key === 'ArrowUp' ? -1 : 1))
                      }
                    }}
                    className={cn('flex size-3.5 shrink-0 cursor-grab items-center justify-center rounded-xs text-disabled [&_svg]:size-3.5', focusRing)}
                  >
                    <GripVertical aria-hidden='true' />
                  </button>
                  <section.icon aria-hidden='true' className='size-[15px] shrink-0 text-ink-secondary' />
                  <span className='min-w-0 flex-1 truncate type-body-medium text-foreground'>{section.title}</span>
                  <Switch checked={on} onCheckedChange={(value) => toggleSection(key, value)} aria-label={`Show ${section.title}`} />
                </div>
                {on ? (
                  <div className='flex flex-wrap gap-1.5 pt-2.5 pe-3 pb-3 ps-12'>
                    {section.items.filter((item) => !REQUIRED_PAGES.has(String(item.url))).map((item) => {
                      const url = String(item.url)
                      const shown = !draft.hidden_pages.includes(url)
                      return (
                        <button
                          key={url}
                          type='button'
                          aria-pressed={shown}
                          aria-label={`Show ${item.title}`}
                          onClick={() => togglePage(url)}
                          className={cn(
                            'flex h-6 items-center gap-[5px] rounded-md border px-2 type-caption [&_svg]:size-3',
                            shown ? 'border-input bg-surface text-foreground [&_svg]:text-ink-secondary' : 'border-border bg-subtle text-muted-foreground [&_svg]:text-disabled',
                            focusRing
                          )}
                        >
                          {shown ? <Eye aria-hidden='true' /> : <EyeOff aria-hidden='true' />}
                          {item.title}
                        </button>
                      )
                    })}
                  </div>
                ) : null}
              </li>
            )
          })}
          {locked.map((key) => {
            const section = sectionOf.get(key)!
            return (
              <li key={key} className='flex h-10 items-center gap-2.5 overflow-hidden rounded-[10px] border border-border bg-subtle px-3'>
                <GripVertical aria-hidden='true' className='size-3.5 shrink-0 text-disabled' />
                <section.icon aria-hidden='true' className='size-[15px] shrink-0 text-disabled' />
                <span className='min-w-0 flex-1 truncate type-body-medium text-muted-foreground'>{section.title}</span>
                <span className='flex shrink-0 items-center gap-1 type-caption text-muted-foreground'>
                  <Lock aria-hidden='true' className='size-3' />
                  Not available to {role}
                </span>
              </li>
            )
          })}
        </ul>
        <DialogFooter className='mt-0 items-center sm:justify-between'>
          <Button variant='ghost' size='sm' onClick={() => setDraft(DEFAULT_SIDEBAR)}>
            <RotateCcw />
            Reset to default
          </Button>
          <div className='flex gap-2'>
            <Button variant='ghost' onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button onClick={onSave} disabled={save.isPending}>
              Save
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
