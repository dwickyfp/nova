/** The Queries page tabs. Kept apart from the page so the route's search
 * schema does not pull the page into the app's first load. */
export const QUERY_TABS = ['running', 'history', 'cost', 'autopilot'] as const
export type QueryTab = (typeof QUERY_TABS)[number]
