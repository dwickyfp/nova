import type { ButtonElement } from '../contracts'
import { cn } from '@/lib/utils'
import { boxStyle } from './frame'
import { ICONS } from './icons'

/**
 * D17 toggle button: one segment per state, each applying a bookmark. In view
 * mode a click runs the action; while editing the item is selected and moved
 * like any other, so the action needs Ctrl or Cmd held.
 */
export function ToggleButtonView({ element, active, editing, onApply }: {
  element: ButtonElement
  /** The bookmark applied last, which marks its segment as selected. */
  active: string | null
  editing: boolean
  onApply?: (bookmarkId: string) => void
}) {
  const track = element.style?.fill ? boxStyle({ ...element.style, stroke: null }) : undefined
  const selected = element.states.findIndex(state => state.bookmark_id === active)
  return <div role='radiogroup' aria-label={element.tooltip || element.name || 'Bookmarks'} title={element.tooltip || undefined}
    className={cn('flex size-full items-stretch gap-0.5 overflow-hidden p-0.5', !track && 'rounded-lg bg-ink')} style={track}>
    {element.states.map((state, index) => {
      const on = index === (selected < 0 ? 0 : selected)
      const Icon = state.icon ? ICONS[state.icon] : null
      return <button key={state.bookmark_id} type='button' role='radio' aria-checked={on}
        tabIndex={editing ? -1 : on ? 0 : -1}
        // While editing, Ctrl or Cmd with the press runs the action instead of selecting the item.
        onPointerDown={editing ? event => { if (event.ctrlKey || event.metaKey) event.stopPropagation() } : undefined}
        onClick={event => {
          if (editing && !(event.ctrlKey || event.metaKey)) return
          event.stopPropagation()
          onApply?.(state.bookmark_id)
        }}
        onKeyDown={event => {
          if (editing || (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft')) return
          event.preventDefault()
          const next = element.states[(index + (event.key === 'ArrowRight' ? 1 : element.states.length - 1)) % element.states.length]
          onApply?.(next.bookmark_id)
          const sibling = event.currentTarget.parentElement?.children[element.states.indexOf(next)] as HTMLElement | undefined
          sibling?.focus()
        }}
        className={cn('inline-flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md px-2.5 outline-none transition-colors',
          'focus-visible:ring-2 focus-visible:ring-ring', on ? 'type-body-medium' : 'type-body text-surface/75 hover:text-surface')}
        style={on ? { background: `var(--${element.selected_fill ?? 'card'})`, color: `var(--${element.selected_text ?? 'foreground'})` } : undefined}>
        {Icon && <Icon aria-hidden className='size-3.5 shrink-0' />}
        <span className='truncate'>{state.label}</span>
      </button>
    })}
  </div>
}
