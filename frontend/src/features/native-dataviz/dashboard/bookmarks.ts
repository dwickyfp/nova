import type { Bookmark, BookmarkFilter, DashboardDefinition } from '../contracts'
import type { FilterDefinition, FilterValue } from './filter-model'
import type { Element, Page } from './layout'
type Raw = NonNullable<BookmarkFilter['values']>[number]

/** What a bookmark brings back when it is applied in view mode. */
export type BookmarkView = {
  pageId: string | null
  /** Filter values to set, or null when the bookmark leaves filters as they are. */
  values: Record<string, FilterValue> | null
  /** Element ids hidden on the bookmark's page, or null when it leaves visibility as it is. */
  hidden: string[] | null
}

/** A filter's current value in the stored form; undefined when the filter is clear. */
export function bookmarkFilter(filterId: string, value: FilterValue | undefined): BookmarkFilter | undefined {
  if (!value) return undefined
  switch (value.kind) {
    case 'members': return { filter_id: filterId, values: value.values as Raw[] }
    case 'range': return { filter_id: filterId, values: [value.from as Raw, value.to as Raw] }
    case 'text': return value.value ? { filter_id: filterId, values: [{ type: 'string', value: value.value }] } : undefined
    case 'boolean': return { filter_id: filterId, values: [value.value === null ? null : { type: 'boolean', value: value.value }] }
    case 'relative': return { filter_id: filterId, relative: { unit: value.unit, count: value.count, mode: value.mode } }
  }
}

/** A stored filter value read back by its filter's kind; undefined when it no longer fits. */
export function filterValueOf(filter: FilterDefinition, stored: BookmarkFilter): FilterValue | undefined {
  const values = stored.values ?? []
  if (stored.relative) return { kind: 'relative', unit: stored.relative.unit, count: stored.relative.count ?? 1, mode: stored.relative.mode ?? 'rolling' }
  if (filter.kind === 'date_range' || filter.kind === 'number_range_slider') {
    return { kind: 'range', from: (values[0] ?? null) as never, to: (values[1] ?? null) as never }
  }
  if (filter.kind === 'text_entry') {
    const first = values[0]
    return first && first.type === 'string' ? { kind: 'text', value: first.value } : undefined
  }
  if (filter.kind === 'boolean_switch') {
    const first = values[0]
    return { kind: 'boolean', value: first && first.type === 'boolean' ? first.value : null }
  }
  return values.length ? { kind: 'members', values: values as never } : undefined
}

function walk(elements: readonly Element[], visit: (element: Element) => void) {
  for (const element of elements) {
    visit(element)
    if (element.kind === 'group') walk(element.children as Element[], visit)
  }
}

/** Ids of the items hidden on a page, nested groups included. */
export function hiddenOn(page: Page): string[] {
  const hidden: string[] = []
  walk(page.elements ?? [], element => { if (element.hidden) hidden.push(element.element_id) })
  return hidden
}

/** A new bookmark of the current view: the page, its filter values and which items are shown. */
export function captureBookmark(input: {
  id: string; name: string; page: Page; values: Record<string, FilterValue>
  definition: DashboardDefinition; data?: boolean; display?: boolean; pageCapture?: boolean
}): Bookmark {
  const data = input.data ?? true
  const display = input.display ?? true
  const filters = data ? (input.definition.filters ?? [])
    .map(filter => bookmarkFilter(filter.filter_id, input.values[filter.filter_id]))
    .filter((item): item is BookmarkFilter => Boolean(item)) : []
  return {
    bookmark_id: input.id, name: input.name,
    page_id: input.pageCapture === false ? null : input.page.page_id,
    data, display, filters, hidden: display ? hiddenOn(input.page) : [],
  }
}

/** What applying a bookmark sets, read against the dashboard as it is now. */
export function bookmarkView(definition: DashboardDefinition, bookmark: Bookmark): BookmarkView {
  const filters = new Map((definition.filters ?? []).map(filter => [filter.filter_id, filter]))
  let values: Record<string, FilterValue> | null = null
  if (bookmark.data ?? true) {
    values = {}
    for (const stored of bookmark.filters ?? []) {
      const filter = filters.get(stored.filter_id)
      const value = filter ? filterValueOf(filter, stored) : undefined
      if (value) values[stored.filter_id] = value
    }
  }
  return {
    pageId: bookmark.page_id && definition.pages.some(page => page.page_id === bookmark.page_id) ? bookmark.page_id : null,
    values,
    hidden: bookmark.display ?? true ? [...(bookmark.hidden ?? [])] : null,
  }
}

/** The page with a bookmark's visibility in place of the saved one; a way of viewing, never saved. */
export function withHidden(page: Page, hidden: readonly string[] | null): Page {
  if (!hidden) return page
  const set = new Set(hidden)
  const apply = (elements: readonly Element[]): Element[] => elements.map(element => {
    const next = { ...element, hidden: set.has(element.element_id) } as Element
    return element.kind === 'group' ? { ...next, children: apply(element.children as Element[]) } as Element : next
  })
  return { ...page, elements: apply(page.elements ?? []) }
}
