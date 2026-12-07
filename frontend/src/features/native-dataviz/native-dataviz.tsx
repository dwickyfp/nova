import { useCallback, useEffect, useState } from 'react'
import { DashboardEditor, type NativeDashboardContext } from './dashboard/editor'
import { DashboardHome } from './dashboard/dashboard-home'
import { NATIVE_DASHBOARD_OPEN, type LinkedSelection, type NativeDashboardOpen } from './dashboard/events'

const OPEN_KEY = 'lakespace.dataviz.native.open'
type Open = { dashboardId: string; workspaceId: string }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A shared dashboard link (`?tab=dataviz&dashboard=…&space=…`) wins over the dashboard last open here. */
function readLink(): Open | null {
  if (typeof window === 'undefined') return null
  const search = new URLSearchParams(window.location.search)
  const dashboardId = search.get('dashboard'), workspaceId = search.get('space')
  return dashboardId && UUID.test(dashboardId) && workspaceId && workspaceId.length <= 128 ? { dashboardId, workspaceId } : null
}

function readOpen(): Open | null {
  const linked = readLink()
  if (linked) return linked
  try {
    const value = JSON.parse(localStorage.getItem(OPEN_KEY) ?? 'null') as Open | null
    return value && typeof value.dashboardId === 'string' && typeof value.workspaceId === 'string' ? value : null
  } catch {
    return null
  }
}

function writeOpen(value: Open | null) {
  try {
    if (value) localStorage.setItem(OPEN_KEY, JSON.stringify(value)); else localStorage.removeItem(OPEN_KEY)
  } catch { /* a per-browser convenience */ }
}

/** Native Dataviz: the dashboard list and the shared Canvas/Data editor. */
export function NativeDataviz({ onContextChange, onAskAstro, onCrumbsChange, refreshToken, density }: {
  onContextChange?: (context: NativeDashboardContext | null) => void
  /** The open dashboard's title (and "Edit"), for the host's top bar. */
  onCrumbsChange?: (crumbs: string[] | null) => void
  onAskAstro?: (prompt: string) => void
  refreshToken?: number
  density?: 'full' | 'panel'
}) {
  const [open, setOpen] = useState<Open | null>(readOpen)
  // Values a dashboard link carried in; they apply once, to the dashboard opened.
  const [linked, setLinked] = useState<{ dashboardId: string; selections: LinkedSelection[] } | null>(null)
  const select = useCallback((value: Open | null) => { setOpen(value); writeOpen(value) }, [])
  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<NativeDashboardOpen>).detail
      if (!detail?.dashboardId || !detail.workspaceId) return
      setLinked(detail.selections?.length ? { dashboardId: detail.dashboardId, selections: detail.selections } : null)
      select({ dashboardId: detail.dashboardId, workspaceId: detail.workspaceId })
    }
    window.addEventListener(NATIVE_DASHBOARD_OPEN, listener)
    return () => window.removeEventListener(NATIVE_DASHBOARD_OPEN, listener)
  }, [select])
  if (!open) return <DashboardHome onOpen={select} />
  const selections = linked?.dashboardId === open.dashboardId ? linked.selections : undefined
  return <DashboardEditor key={`${open.dashboardId}:${selections ? JSON.stringify(selections) : ''}`}
    dashboardId={open.dashboardId} workspaceId={open.workspaceId} initialSelections={selections}
    onBack={() => select(null)} onContextChange={onContextChange} onAskAstro={onAskAstro} onCrumbsChange={onCrumbsChange} refreshToken={refreshToken} density={density} />
}
