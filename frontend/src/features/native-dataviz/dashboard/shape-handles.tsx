import { useState, useSyncExternalStore } from 'react'
import { RotateCw } from 'lucide-react'
import type { ElementPatch, Geometry, ShapeElement } from '../contracts'
import { adjustHandles, adjustTo, type ShapeKind } from './shapes'

/**
 * PowerPoint handles for one selected shape (LakeSpace D12b): a rotate handle
 * above the top edge and yellow diamonds that change the head, shaft, tail or
 * points. They sit inside the shape's rotated box, so they turn with it. A drag
 * previews live and saves once, on release; Escape cancels it.
 */

/** A shape being adjusted or turned: drawn from here until the drag ends. */
export type ShapeLive = { id: string; adjust?: number[]; rotation?: number } | null
export type ShapeLiveStore = { get: () => ShapeLive; set: (value: ShapeLive) => void; subscribe: (listener: () => void) => () => void }

export function shapeLiveStore(): ShapeLiveStore {
  let value: ShapeLive = null
  const listeners = new Set<() => void>()
  return {
    get: () => value,
    set: next => { value = next; listeners.forEach(listener => listener()) },
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}

/** The live adjust and rotation of one shape, or nothing while it is not being dragged. */
export function useShapeLive(store: ShapeLiveStore, id: string): ShapeLive {
  return useSyncExternalStore(store.subscribe, () => { const value = store.get(); return value?.id === id ? value : null })
}

type Patch = (id: string, set: ElementPatch, message: string) => void

/** Follow the pointer until it is released; Escape ends the drag without saving. */
function track(move: (event: PointerEvent) => void, done: (commit: boolean) => void) {
  const up = () => finish(true)
  const cancel = () => finish(false)
  const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); finish(false) } }
  function finish(commit: boolean) {
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
    window.removeEventListener('pointercancel', cancel)
    window.removeEventListener('keydown', escape, true)
    done(commit)
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up)
  window.addEventListener('pointercancel', cancel)
  window.addEventListener('keydown', escape, true)
}

/** The centre of an element on screen; a rotated box keeps its centre. */
function centreOf(node: Element) {
  const rect = node.getBoundingClientRect()
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
}

export function ShapeHandles({ element, box, scale, store, onPatch }: {
  element: ShapeElement; box: Geometry; scale: number; store: ShapeLiveStore; onPatch: Patch
}) {
  const live = useShapeLive(store, element.element_id)
  const [hint, setHint] = useState<number | null>(null)
  // The diamond's hint shows on hover too, as D12b draws it above the shape.
  const [hover, setHover] = useState<number | null>(null)
  const kind = (element.shape ?? 'rect') as ShapeKind
  const adjust = live?.adjust ?? element.adjust ?? []
  const rotation = live?.rotation ?? box.rotation ?? 0
  const handles = adjustHandles(kind, box.w, box.h, adjust)
  const shownAt = hint ?? hover
  const shown = shownAt === null ? undefined : handles[shownAt]

  const rotate = (event: React.PointerEvent<HTMLSpanElement>) => {
    if (event.button !== 0) return
    event.stopPropagation()
    event.preventDefault()
    const node = event.currentTarget.closest('[data-element-id]')
    if (!node) return
    const centre = centreOf(node)
    let angle = rotation
    track(next => {
      const degrees = Math.atan2(next.clientY - centre.y, next.clientX - centre.x) * 180 / Math.PI + 90
      const free = ((Math.round(degrees) % 360) + 360) % 360
      // Shift turns in 15° steps.
      angle = next.shiftKey ? (Math.round(free / 15) * 15) % 360 : free
      store.set({ id: element.element_id, rotation: angle })
    }, commit => {
      store.set(null)
      if (commit && angle !== (box.rotation ?? 0)) onPatch(element.element_id, { geometry: { ...box, rotation: angle } }, `Rotated to ${angle}°`)
    })
  }

  const drag = (index: number) => (event: React.PointerEvent<HTMLSpanElement>) => {
    if (event.button !== 0) return
    event.stopPropagation()
    event.preventDefault()
    const node = event.currentTarget.closest('[data-element-id]')
    if (!node) return
    const centre = centreOf(node)
    const radians = -rotation * Math.PI / 180
    let next: number[] = adjust
    setHint(index)
    track(move => {
      // Into the shape's own unrotated box, in page pixels.
      const dx = (move.clientX - centre.x) / scale
      const dy = (move.clientY - centre.y) / scale
      const point = { x: dx * Math.cos(radians) - dy * Math.sin(radians) + box.w / 2, y: dx * Math.sin(radians) + dy * Math.cos(radians) + box.h / 2 }
      next = adjustTo(kind, box.w, box.h, adjust, index, point)
      store.set({ id: element.element_id, adjust: next })
    }, commit => {
      store.set(null)
      setHint(null)
      if (commit && next.some((value, at) => value !== adjust[at])) onPatch(element.element_id, { adjust: next }, 'Changed the shape')
    })
  }

  return <>
    <span aria-hidden data-handle='rotate' title='Drag to rotate. Shift turns in 15° steps'
      className='absolute -top-[31px] left-1/2 z-10 flex size-4 -translate-x-1/2 cursor-grab items-center justify-center rounded-full border-[1.5px] border-lake bg-background text-lake'
      onPointerDown={rotate}>
      <RotateCw className='size-2.5' strokeWidth={2.5} />
    </span>
    <span aria-hidden className='pointer-events-none absolute -top-[15px] left-1/2 h-[14px] w-px -translate-x-1/2 bg-lake' />
    {handles.map((handle, index) => <span key={index} aria-hidden data-handle={`adjust-${index}`}
      className='absolute z-10 size-2.5 -translate-x-1/2 -translate-y-1/2 rotate-45 cursor-pointer border border-background bg-star shadow-[0_0_0_1px_rgb(0_0_0/0.25)]'
      style={{ left: handle.at.x * scale, top: handle.at.y * scale }}
      onPointerEnter={() => setHover(index)} onPointerLeave={() => setHover(null)}
      onPointerDown={drag(index)} />)}
    {shown && <span role='status' className='pointer-events-none absolute z-20 whitespace-nowrap rounded-[5px] bg-ink px-1.5 py-0.5 type-caption text-background'
      style={{ left: shown.at.x * scale + 10, top: shown.at.y * scale - 28 }}>{shown.hint}</span>}
  </>
}
