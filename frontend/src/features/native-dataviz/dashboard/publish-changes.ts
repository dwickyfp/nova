import type { DashboardDefinition, Page } from '../contracts'

/** One line of D10's "Changes since version N": what the draft changes against the published version. */
export type PublishChange = {
  kind: 'added' | 'changed' | 'removed' | 'calculation' | 'connector'
  text: string
}

type Element = NonNullable<Page['elements']>[number]

const KIND: Record<string, string> = {
  visual: 'chart', filter: 'filter', text: 'text box', image: 'image', shape: 'shape', icon: 'icon', button: 'button',
  parameter: 'parameter', connector: 'connector', annotation: 'note', group: 'group',
}

function kindOf(element: Element) {
  return KIND[element.kind ?? 'visual'] ?? 'item'
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

function byId<T>(items: readonly T[] | undefined, id: (item: T) => string) {
  return new Map((items ?? []).map(item => [id(item), item]))
}

/** "chart “Weekly revenue”", or just the kind when the item has no name. */
function named(element: Element, titleOf: (element: Element) => string | undefined) {
  const title = titleOf(element)
  return title ? `${kindOf(element)} “${title}”` : kindOf(element)
}

/**
 * The changes a draft makes against the published version, in plain words, for
 * the Publish dialog and the version's release notes. Both definitions come from
 * the document service; nothing here is invented.
 */
export function publishChanges(published: DashboardDefinition | undefined, draft: DashboardDefinition,
  titleOf: (element: Element) => string | undefined = element => element.name || ('title' in element && typeof element.title === 'string' ? element.title : undefined) || undefined): PublishChange[] {
  if (!published) {
    const pages = draft.pages.filter(page => page.kind !== 'tooltip')
    const items = pages.reduce((sum, page) => sum + (page.elements?.length ?? 0), 0)
    return [{ kind: 'added', text: `First version: ${pages.length} ${pages.length === 1 ? 'page' : 'pages'} with ${items} ${items === 1 ? 'item' : 'items'}` }]
  }
  const changes: PublishChange[] = []
  if (published.title !== draft.title) changes.push({ kind: 'changed', text: `Renamed from “${published.title}” to “${draft.title}”` })
  const before = byId(published.pages, page => page.page_id)
  const after = byId(draft.pages, page => page.page_id)
  for (const page of draft.pages) {
    const old = before.get(page.page_id)
    const label = page.kind === 'tooltip' ? 'tooltip page' : 'page'
    if (!old) {
      const count = page.elements?.length ?? 0
      changes.push({ kind: 'added', text: `New ${label} “${page.title}”${count ? ` with ${count} ${count === 1 ? 'item' : 'items'}` : ''}` })
      continue
    }
    if (old.title !== page.title) changes.push({ kind: 'changed', text: `Page “${old.title}” renamed to “${page.title}”` })
    const was = byId(old.elements, element => element.element_id)
    const now = byId(page.elements, element => element.element_id)
    const added = (page.elements ?? []).filter(element => !was.has(element.element_id))
    const removed = (old.elements ?? []).filter(element => !now.has(element.element_id))
    for (const element of added) {
      changes.push({ kind: element.kind === 'connector' ? 'connector' : 'added', text: `${page.title}: new ${named(element, titleOf)}` })
    }
    for (const element of page.elements ?? []) {
      const prior = was.get(element.element_id)
      if (!prior || same(prior, element)) continue
      const { geometry: g1, style: s1, ...rest1 } = prior
      const { geometry: g2, style: s2, ...rest2 } = element
      const parts = [!same(g1, g2) && 'moved', !same(s1, s2) && 'restyled', !same(rest1, rest2) && 'changed'].filter(Boolean)
      changes.push({ kind: 'changed', text: `${page.title}: ${named(element, titleOf)} ${parts.join(' and ')}` })
    }
    for (const element of removed) changes.push({ kind: 'removed', text: `${page.title}: removed ${named(element, titleOf)}` })
    if (!same(old.canvas, page.canvas)) changes.push({ kind: 'changed', text: `${page.title}: page size or background changed` })
  }
  for (const page of published.pages) {
    if (!after.has(page.page_id)) changes.push({ kind: 'removed', text: `Removed page “${page.title}”` })
  }
  if (!same(published.filters, draft.filters)) changes.push({ kind: 'changed', text: 'Dashboard filters changed' })
  if (!same(published.actions, draft.actions)) changes.push({ kind: 'changed', text: 'Interactions between visuals changed' })
  const calculations = byId(published.calculations, item => item.calculation_id)
  for (const field of draft.calculations ?? []) {
    const prior = calculations.get(field.calculation_id)
    if (!prior) changes.push({ kind: 'calculation', text: `New calculated field ${field.name}` })
    else if (!same(prior, field)) changes.push({ kind: 'calculation', text: `Calculated field ${field.name} changed` })
  }
  const kept = new Set((draft.calculations ?? []).map(item => item.calculation_id))
  for (const field of published.calculations ?? []) {
    if (!kept.has(field.calculation_id)) changes.push({ kind: 'removed', text: `Removed calculated field ${field.name}` })
  }
  if (!same(published.parameters, draft.parameters)) changes.push({ kind: 'changed', text: 'What-if parameters changed' })
  if (!same(published.bookmarks, draft.bookmarks)) changes.push({ kind: 'changed', text: 'Bookmarks changed' })
  if (!same(published.datasets, draft.datasets)) changes.push({ kind: 'changed', text: 'Datasets used by the dashboard changed' })
  return changes
}

/** Release notes for a version: the change list, one change per line, within the 2000 characters the contract allows. */
export function releaseNotes(changes: PublishChange[]) {
  const lines: string[] = []
  let length = 0
  for (const [index, change] of changes.entries()) {
    const rest = changes.length - index
    if (length + change.text.length + 1 > 1960) { lines.push(`and ${rest} more ${rest === 1 ? 'change' : 'changes'}`); break }
    lines.push(change.text)
    length += change.text.length + 1
  }
  return lines.join('\n')
}
