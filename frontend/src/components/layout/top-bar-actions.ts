import { useSyncExternalStore } from 'react'

// The top bar exposes one element where the current page may render its own
// actions through a portal, such as SQL's Files button on Medium (frame T3).
let target: HTMLElement | null = null
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Ref callback for the top bar's action slot. */
export function setTopBarActionsTarget(element: HTMLElement | null): void {
  if (target === element) return
  target = element
  for (const listener of listeners) listener()
}

/** The element a page portals its top-bar actions into, or null before the top bar mounts. */
export function useTopBarActionsTarget(): HTMLElement | null {
  return useSyncExternalStore(subscribe, () => target, () => null)
}
