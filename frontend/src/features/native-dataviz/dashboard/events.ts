/** Window event raised when the Dataviz assistant commits a change to a native dashboard. */
export const NATIVE_DASHBOARD_CHANGED = 'lakespace:native-dashboard-changed'

export type NativeDashboardChanged = { dashboard_id: string; revision: number }

/** Window event: a change the Dataviz assistant makes on a native dashboard, and how it went. */
export const NATIVE_DASHBOARD_ACTIVITY = 'lakespace:native-dashboard-activity'

export type AstroAction = 'add' | 'change' | 'move' | 'remove' | 'arrange' | 'filter' | 'data' | 'publish'
/** saving: the assistant is making the change; saved, failed and stopped are final. */
export type AstroState = 'saving' | 'saved' | 'failed' | 'stopped'
export type NativeDashboardActivity =
  | { kind: 'proposed'; tool_call_id: string; dashboard_id: string; action: AstroAction; widget_ids: string[]; page_id?: string; state: 'saving' }
  | { kind: 'status'; tool_call_id: string; state: AstroState }

/** Window event that asks the Dataviz tab to open one native dashboard. */
export const NATIVE_DASHBOARD_OPEN = 'lakespace:native-dashboard-open'

import type { CrossFilter } from './filter-model'

/** A value carried into the opened dashboard, applied like a chart selection. */
export type LinkedSelection = Omit<CrossFilter, 'source_widget_id'>

export type NativeDashboardOpen = { dashboardId: string; workspaceId: string; selections?: LinkedSelection[] }
