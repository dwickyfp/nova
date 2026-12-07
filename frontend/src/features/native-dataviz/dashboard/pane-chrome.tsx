import { useState } from 'react'
import { ChevronDown, ChevronRight, X } from 'lucide-react'
import { Button } from '@/components/ui/button'

/** SPEC pane head, 48 high: a 14 px lake icon, a Body/Medium title over a Caption line, and Close. */
export function PaneTitle({ icon, title, subtitle, onClose, closeLabel }: {
  icon: React.ReactNode; title: string; subtitle?: string; onClose: () => void; closeLabel: string
}) {
  return <header className='flex h-12 shrink-0 items-center gap-2 border-b border-border ps-3.5 pe-2'>
    <span aria-hidden className='inline-flex shrink-0 text-lake [&_svg]:size-3.5'>{icon}</span>
    <div className='flex min-w-0 flex-1 flex-col'>
      <h2 className='truncate type-body-medium text-foreground'>{title}</h2>
      {subtitle && <p className='truncate type-caption text-muted-foreground'>{subtitle}</p>}
    </div>
    <Button variant='ghost' size='icon-sm' className='text-muted-foreground hover:text-foreground' aria-label={closeLabel} onClick={onClose}><X /></Button>
  </header>
}

/** SPEC pane group: padding 10/14/12/14, a 12 px chevron and a Body/Medium title, a subtle line under it. */
export function PaneGroup({ title, right, children, defaultOpen = true }: {
  title: string; right?: React.ReactNode; children: React.ReactNode; defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  const Chevron = open ? ChevronDown : ChevronRight
  return <section aria-label={title} className='group/pane flex flex-col gap-2 border-b border-divider px-3.5 pt-2.5 pb-3'>
    <div className='flex items-center gap-1.5'>
      <button type='button' aria-expanded={open} onClick={() => setOpen(!open)}
        className='flex min-w-0 flex-1 items-center gap-1.5 rounded-xs text-start outline-none focus-visible:ring-2 focus-visible:ring-ring'>
        <Chevron aria-hidden className='size-3 shrink-0 text-muted-foreground' />
        <h3 className='min-w-0 flex-1 truncate type-body-medium text-foreground'>{title}</h3>
      </button>
      {right}
    </div>
    {open && children}
  </section>
}
