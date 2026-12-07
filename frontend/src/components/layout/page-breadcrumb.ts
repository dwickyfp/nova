import { useEffect, useSyncExternalStore } from 'react'

// A page may replace the top bar's section > page breadcrumb with its own
// trail, such as Workspaces > folder > file or a database object path.
let current: readonly string[] | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function usePageBreadcrumbTrail(): readonly string[] | null {
  return useSyncExternalStore(subscribe, () => current, () => null)
}

/** Shows `trail` in the top bar while the calling page is mounted. */
export function usePageBreadcrumb(trail: readonly string[] | null): void {
  const key = trail ? JSON.stringify(trail) : null
  useEffect(() => {
    if (key === null) return
    const value = JSON.parse(key) as string[]
    current = value
    emit()
    return () => {
      if (current === value) {
        current = null
        emit()
      }
    }
  }, [key])
}
