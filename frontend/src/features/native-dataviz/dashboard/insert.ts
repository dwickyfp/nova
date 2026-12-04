import type { ConnectorElement, ElementPatch, ElementStyle, GradientFill, IconElement, ImageFill, PageCanvas, ShapeElement, SolidFill } from '../contracts'
import { index } from './authoring'
import { chosen, type Command } from './commands'
import { absoluteBoxes, clampBox, columnEdges, frameGrid, pageSize, tabOrder, toGeometry, type Box } from './frame'
import type { Element, Page } from './layout'
import { SHAPES } from './shapes'

/**
 * Commands that add items, format them and order them: the Insert tools, the
 * Format panel, the page background, Connect, and the selection pane's layer
 * and tab order. Like the Arrange commands, each returns one operation's
 * changes and the sentence announced for it.
 */

export type ShapeKind = NonNullable<ShapeElement['shape']>
export type IconName = IconElement['icon']
export type Token = SolidFill['token']
export type Fill = SolidFill | GradientFill | ImageFill

const FLAGS = { locked: false, hidden: false, decorative: false }
const none = (message: string): Command => ({ changes: null, message })

export const SHAPE_NAMES = Object.fromEntries(Object.entries(SHAPES).map(([kind, spec]) => [kind, spec.name])) as Record<ShapeKind, string>
const ICON_SIZE = 48

/** Whether two boxes come closer than `gap` (touching counts when the gap is above zero). */
function crowds(a: Box, b: Box, gap: number): boolean {
  return a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap
}

/**
 * Where a new item goes: the first place inside the margins, scanning down
 * the page in baseline rows and across in column starts, that keeps a gutter
 * from everything already on the page. A full page puts it at the top-left
 * margin.
 */
export function freeSpot(page: Page, w: number, h: number): Box {
  const grid = frameGrid(page)
  const { width, height } = pageSize(page)
  const taken = [...absoluteBoxes(page.elements ?? []).values()]
  const starts = columnEdges(grid, width).starts.map(Math.round)
  const step = Math.max(grid.baseline, 8)
  for (let y = grid.margin; y + h <= height - grid.margin; y += step) {
    for (const x of starts) {
      if (x + w > width - grid.margin) break
      const box = { x, y, w, h }
      if (!taken.some(other => crowds(box, other, grid.gutter))) return box
    }
  }
  return clampBox({ x: grid.margin, y: grid.margin, w, h }, page)
}

function added(page: Page, element: Element, message: string): Command {
  return { changes: [{ op: 'elements.add', page_id: page.page_id, elements: [element] }], select: [element.element_id], message }
}

/**
 * A new shape. It goes on the front layer, above every visual, at a free spot
 * or at the box drawn on the page. Block arrows, stars and banners start in
 * the first chart colour with light words; callouts in the brand colour; the
 * rest look like a card.
 */
export function addShapeCommand(page: Page, shape: ShapeKind, id: string, drawn?: Box): Command {
  const spec = SHAPES[shape]
  const box = drawn ? clampBox(drawn, page) : freeSpot(page, spec.w, spec.h)
  const count = (page.elements ?? []).filter(item => item.kind === 'shape' && (item.shape ?? 'rect') === shape).length
  const group = spec.group
  const bold = group === 'Block arrows' || group === 'Stars and banners'
  const style: ElementStyle = shape === 'line'
    ? { stroke: { token: 'foreground', width: 2, dash: 'solid' } }
    : bold ? { fill: { kind: 'solid', token: 'chart-1', opacity: 100 } }
      : group === 'Callouts' ? { fill: { kind: 'solid', token: 'brand', opacity: 100 } }
        : { fill: { kind: 'solid', token: 'card', opacity: 100 }, stroke: { token: 'border', width: 1, dash: 'solid' }, radius: shape === 'rect' ? 8 : 0 }
  const words = bold || group === 'Callouts'
  const element = { kind: 'shape', element_id: id, name: `${spec.name} ${count + 1}`, ...FLAGS, decorative: true,
    geometry: toGeometry(box), shape, style, layer: 'front',
    ...(words ? { text_style: { size: 13, token: 'card', align: 'center' } } : {}) } as Element
  return added(page, element, `Added a ${spec.name.toLowerCase()} at x ${box.x}, y ${box.y}`)
}

/** The connectors the Insert picker offers: a line or arrow between two points, attached to cards by dragging its ends. */
export const CONNECTORS = {
  line: { name: 'Line', head: 'none', tail: 'none', curve: 'straight', dash: 'solid' },
  arrow: { name: 'Arrow', head: 'arrow', tail: 'none', curve: 'straight', dash: 'solid' },
  double: { name: 'Double arrow', head: 'arrow', tail: 'arrow', curve: 'straight', dash: 'solid' },
  elbow: { name: 'Elbow arrow', head: 'arrow', tail: 'none', curve: 'elbow', dash: 'solid' },
  curved: { name: 'Curved arrow', head: 'arrow', tail: 'none', curve: 'arc', dash: 'solid' },
  dashed: { name: 'Dashed arrow', head: 'arrow', tail: 'none', curve: 'straight', dash: 'dash' },
} as const
export type ConnectorKind = keyof typeof CONNECTORS

export function addConnectorCommand(page: Page, kind: ConnectorKind, id: string, drawn?: Box): Command {
  const spec = CONNECTORS[kind]
  const box = drawn ? clampBox(drawn, page) : freeSpot(page, 200, 120)
  const count = (page.elements ?? []).filter(item => item.kind === 'connector').length
  const element = { kind: 'connector', element_id: id, name: `${spec.name} ${count + 1}`, ...FLAGS, decorative: true, geometry: toGeometry(box),
    start: { kind: 'point', x: box.x, y: box.y + box.h }, end: { kind: 'point', x: box.x + box.w, y: box.y },
    head: spec.head, tail: spec.tail, curve: spec.curve, layer: 'front',
    style: { stroke: { token: 'foreground', width: 2, dash: spec.dash } } } as Element
  return added(page, element, `Added a ${spec.name.toLowerCase()}. Drag its ends onto cards to attach them`)
}

/** A readable name from an icon's saved name: 'shopping-cart' is 'Shopping cart'. */
export function iconWords(icon: IconName): string {
  const words = icon.replace(/-\d+$/, '').replace(/-/g, ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

export function addIconCommand(page: Page, icon: IconName, id: string): Command {
  const box = freeSpot(page, ICON_SIZE, ICON_SIZE)
  // An icon starts decorative: a label makes it something a screen reader announces.
  const element = { kind: 'icon', element_id: id, name: iconWords(icon), ...FLAGS, decorative: true,
    geometry: toGeometry(box), icon, layer: 'front', label: '', style: { stroke: { token: 'foreground', width: 2, dash: 'solid' } } } as Element
  return added(page, element, `Added the ${iconWords(icon).toLowerCase()} icon at x ${box.x}, y ${box.y}`)
}

/**
 * A line from the first selected item to the second. Its ends are anchored to
 * the items, so it follows them when they move and goes when either is removed.
 */
export function connectCommand(page: Page, selection: readonly string[], id: string): Command {
  const items = chosen(page, selection).filter(item => item.element && item.element.kind !== 'connector' && item.element.kind !== 'annotation')
  if (items.length !== 2) return none('Select exactly two items to connect them')
  const boxes = absoluteBoxes(page.elements ?? [])
  const [a, b] = items.map(item => boxes.get(item.id)!)
  // The stored box only bounds the line for the selection pane; its path comes from the ends.
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  const bounds = { x, y, w: Math.max(1, Math.max(a.x + a.w, b.x + b.w) - x), h: Math.max(1, Math.max(a.y + a.h, b.y + b.h) - y) }
  const count = (page.elements ?? []).filter(item => item.kind === 'connector').length
  const element = { kind: 'connector', element_id: id, name: `Line ${count + 1}`, ...FLAGS, decorative: true, geometry: toGeometry(bounds),
    start: { kind: 'element', element_id: items[0].id, side: 'auto' }, end: { kind: 'element', element_id: items[1].id, side: 'auto' },
    head: 'arrow', curve: 'straight', layer: 'front', style: { stroke: { token: 'muted-foreground', width: 2, dash: 'solid' } } } as Element
  const names = items.map(item => itemName(item.element!))
  return added(page, element, `Connected ${names[0]} to ${names[1]}`)
}

/** Items a format change can apply to: not legacy spacers, and every kind but groups. */
function formattable(page: Page, selection: readonly string[]) {
  return chosen(page, selection).flatMap(item => item.element && item.element.kind !== 'group' ? [item.element] : [])
}

/** Merge a style change into every selected item (a group's style is its own frame, so groups count too). */
export function styleCommand(page: Page, selection: readonly string[], change: Partial<ElementStyle>, message: string): Command {
  const items = chosen(page, selection).flatMap(item => item.element ? [item.element] : [])
  if (!items.length) return none('Select an item to format it')
  return { changes: [{ op: 'elements.update', page_id: page.page_id,
    updates: items.map(item => ({ element_id: item.element_id, set: { style: { ...(item.style ?? {}), ...change } } })) }], message }
}

/** Set properties of one kind of item, such as a shape's outline or an icon's label. */
export function propertyCommand(page: Page, id: string, set: ElementPatch, message: string): Command {
  const element = formattable(page, [id])[0]
  if (!element) return none('Select an item to change it')
  return { changes: [{ op: 'elements.update', page_id: page.page_id, updates: [{ element_id: id, set }] }], message }
}

/**
 * Mark items decorative (skipped by screen readers and the keyboard) or not.
 * A decorative item also leaves the page's tab order, which may list only
 * items people can reach.
 */
export function decorativeCommand(page: Page, selection: readonly string[], decorative: boolean): Command {
  const items = formattable(page, selection)
  if (!items.length) return none('Select an item first')
  const ids = new Set(items.map(item => item.element_id))
  const changes: Command['changes'] & object = [{ op: 'elements.update', page_id: page.page_id,
    updates: items.map(item => ({ element_id: item.element_id, set: { decorative } })) }]
  const listed = page.tab_order ?? []
  if (decorative && listed.some(id => ids.has(id))) {
    changes.push({ op: 'page.tab_order.set', page_id: page.page_id, element_ids: listed.filter(id => !ids.has(id)) })
  }
  const what = items.length === 1 ? 'item is' : `${items.length} items are`
  return { changes, message: decorative ? `The ${what} now decorative and skipped by screen readers` : `The ${what} now read by screen readers` }
}

/** The page behind every item: a theme colour, a gradient between two, a picture, or none. */
export function backgroundCommand(page: Page, background: Fill | null): Command {
  const canvas: PageCanvas = { ...(page.canvas ?? {}), background }
  return { changes: [{ op: 'page.canvas.set', page_id: page.page_id, canvas }],
    message: background ? 'Page background changed' : 'Page background removed' }
}

/**
 * Move one top-level item to a place in the stack, counted from the front, as
 * the Layers list shows it. Items inside a group keep the group's order.
 */
export function layerCommand(page: Page, id: string, fromFront: number): Command {
  const order = (page.elements ?? []).map(item => item.element_id)
  const at = order.indexOf(id)
  if (at < 0) return none('Only items on the page, outside a group, can change stacking here')
  const target = order.length - 1 - Math.max(0, Math.min(order.length - 1, fromFront))
  if (target === at) return none(fromFront <= 0 ? 'Already at the front' : 'Already there')
  const next = order.filter(item => item !== id)
  next.splice(target, 0, id)
  const found = index(page).get(id)?.element
  const name = found ? itemName(found) : 'Item'
  return { changes: [{ op: 'elements.reorder', page_id: page.page_id, element_ids: next }],
    message: `${name} is now ${fromFront + 1} of ${order.length} from the front` }
}

/** Move one item in the order keyboard and screen-reader users reach items. */
export function tabOrderCommand(page: Page, id: string, position: number): Command {
  // Hidden items keep their place, so showing one again puts it back where it was.
  const order = tabOrder(page, { includeHidden: true }).map(item => item.element_id)
  const at = order.indexOf(id)
  if (at < 0) return none('Decorative items are not in the tab order')
  const target = Math.max(0, Math.min(order.length - 1, position))
  if (target === at) return none(target === 0 ? 'Already first' : target === order.length - 1 ? 'Already last' : 'Already there')
  const next = order.filter(item => item !== id)
  next.splice(target, 0, id)
  const found = index(page).get(id)?.element
  const name = found ? itemName(found) : 'Item'
  return { changes: [{ op: 'page.tab_order.set', page_id: page.page_id, element_ids: next }],
    message: `${name} is now ${target + 1} of ${order.length} in the tab order` }
}

/** Put the tab order back to reading order: top to bottom, then left to right. */
export function resetTabOrderCommand(page: Page): Command {
  if (!(page.tab_order ?? []).length) return none('The tab order already follows the page')
  return { changes: [{ op: 'page.tab_order.set', page_id: page.page_id, element_ids: [] }], message: 'The tab order follows the page again' }
}

/** Theme colours an item may use, by the names people see. */
export const TOKENS: { token: Token; label: string }[] = [
  { token: 'card', label: 'Card' }, { token: 'background', label: 'Page' }, { token: 'muted', label: 'Muted' },
  { token: 'accent', label: 'Accent' }, { token: 'brand', label: 'Brand' }, { token: 'primary', label: 'Primary' },
  { token: 'foreground', label: 'Text' }, { token: 'muted-foreground', label: 'Muted text' }, { token: 'border', label: 'Border' },
  { token: 'success', label: 'Success' }, { token: 'warning', label: 'Warning' }, { token: 'destructive', label: 'Danger' },
  ...Array.from({ length: 9 }, (_, n) => ({ token: `chart-${n + 1}` as Token, label: `Chart ${n + 1}` })),
]

const KIND_NAMES: Record<string, string> = {
  visual: 'Chart', filter: 'Filter', text: 'Text', image: 'Image', shape: 'Shape', icon: 'Icon',
  connector: 'Line', annotation: 'Note', group: 'Group',
}

/** What an item is called in the Layers and Tab order lists. */
export function itemName(element: Element): string {
  if (element.name) return element.name
  if ((element.kind === 'visual' || element.kind === 'text' || element.kind === 'filter' || element.kind === 'image') && element.title) return element.title
  if (element.kind === 'text') {
    const words = element.text?.runs?.map(run => 'text' in run ? run.text : '').join('').trim()
    if (words) return words.length > 40 ? `${words.slice(0, 40)}…` : words
  }
  return kindName(element)
}

/** What kind of item this is, in words: Chart, Text, Shape. */
export function kindName(element: Element): string {
  return KIND_NAMES[element.kind ?? ''] ?? 'Item'
}

// ── Layers: shapes in front, visuals, behind visuals, background ───────

/** Where an item stacks. Shapes saved before layers existed stack among the visuals, in page order. */
export type Band = 'front' | 'visuals' | 'behind' | 'background'
export const BANDS: { band: Band; label: string }[] = [
  { band: 'front', label: 'Shapes · in front' }, { band: 'visuals', label: 'Visuals' },
  { band: 'behind', label: 'Behind visuals' }, { band: 'background', label: 'Background' },
]
/** The z-index each band starts at; a page holds at most 150 items, so bands never meet. */
export const BAND_Z: Record<Band, number> = { background: 0, behind: 200, visuals: 400, front: 600 }

const LAYERED = new Set(['shape', 'icon', 'connector'])
export const layered = (element: Element): element is ShapeElement | IconElement | ConnectorElement => LAYERED.has(element.kind ?? '')

export function bandOf(element: Element): Band {
  return layered(element) ? element.layer ?? 'visuals' : 'visuals'
}

/** Top-level items by band, front first within each band, as the Layers pane lists them. */
export function bands(page: Page): Record<Band, Element[]> {
  const out: Record<Band, Element[]> = { front: [], visuals: [], behind: [], background: [] }
  for (const element of [...(page.elements ?? [])].reverse()) out[bandOf(element)].push(element)
  return out
}

const BAND_WORDS: Record<Exclude<Band, 'visuals'>, string> = { front: 'in front of the visuals', behind: 'behind the visuals', background: 'to the background' }

/** Put shapes, icons and lines in front of the visuals, behind them, or in the page background. */
export function bandCommand(page: Page, selection: readonly string[], band: Exclude<Band, 'visuals'>): Command {
  const items = chosen(page, selection).flatMap(item => item.element && item.parent === null && layered(item.element) ? [item.element] : [])
  if (!items.length) return none('Only shapes, icons and lines on the page can change layer')
  const moving = items.filter(item => item.layer !== band)
  if (!moving.length) return none(band === 'front' ? 'Already in front of every visual' : `Already ${BAND_WORDS[band]}`)
  const plural = moving.length === 1 ? 'the shape' : `${moving.length} shapes`
  return { changes: [{ op: 'elements.update', page_id: page.page_id, updates: moving.map(item => ({ element_id: item.element_id, set: { layer: band } })) }],
    message: `Moved ${plural} ${BAND_WORDS[band]}` }
}

/** Pin a shape to the card under it, so it moves with the card; or unpin it. */
export function pinCommand(page: Page, id: string, to: string | null | 'under'): Command {
  const found = index(page)
  const item = found.get(id)
  if (!item || item.element.kind !== 'shape') return none('Only a shape can be pinned to a card')
  if (to === null) {
    if (!item.element.pinned_to) return none('This shape is not pinned')
    return { changes: [{ op: 'elements.update', page_id: page.page_id, updates: [{ element_id: id, set: { pinned_to: null } }] }], message: 'Unpinned the shape' }
  }
  let target = to
  if (to === 'under') {
    const box = item.box
    const overlap = (other: Box) => Math.max(0, Math.min(box.x + box.w, other.x + other.w) - Math.max(box.x, other.x))
      * Math.max(0, Math.min(box.y + box.h, other.y + other.h) - Math.max(box.y, other.y))
    const cards = [...found.values()].filter(entry => entry.parent === null && bandOf(entry.element) === 'visuals' && !layered(entry.element) && entry.element.kind !== 'group')
      .map(entry => ({ id: entry.element.element_id, area: overlap(entry.box) })).filter(entry => entry.area > 0).sort((a, b) => b.area - a.area)
    if (!cards.length) return none('Move the shape over a card to pin it to that card')
    target = cards[0].id
  }
  const card = found.get(target)
  if (!card || target === id) return none('Pick another item to pin the shape to')
  return { changes: [{ op: 'elements.update', page_id: page.page_id, updates: [{ element_id: id, set: { pinned_to: target } }] }],
    message: `Pinned the shape to ${itemName(card.element)}. It moves with the card` }
}

/** Shapes pinned to any of these items, which follow them when they move. */
export function pinnedTo(page: Page, ids: ReadonlySet<string>): string[] {
  return (page.elements ?? []).filter(item => item.kind === 'shape' && item.pinned_to && ids.has(item.pinned_to) && !ids.has(item.element_id) && !item.locked)
    .map(item => item.element_id)
}

/** Turn snapping on or off for the page (the Snap switch). */
export function snapCommand(page: Page, on: boolean): Command {
  const { width, height } = pageSize(page)
  const canvas: PageCanvas = { size: 'custom', fit: 'page', background: null, ...(page.canvas ?? {}), width, height,
    grid: { ...frameGrid(page), show: page.canvas?.grid?.show ?? true, snap: on, snap_to_elements: on } }
  return { changes: [{ op: 'page.canvas.set', page_id: page.page_id, canvas }], message: on ? 'Snapping on' : 'Snapping off' }
}

// ── Clipboard: Cut, Copy and Paste on the canvas ──────────────────────

/** Copied items, kept in this tab only; pasting gives them new IDs. */
let clipboard: Element[] = []

export function copyCommand(page: Page, selection: readonly string[]): Command {
  const top = chosen(page, selection).flatMap(item => item.element && item.parent === null && item.element.kind !== 'annotation' ? [item.element] : [])
  if (!top.length) return none('Select an item on the page to copy it')
  clipboard = structuredClone(top)
  return { changes: null, message: top.length === 1 ? `Copied ${itemName(top[0])}` : `Copied ${top.length} items` }
}

export const canPaste = () => clipboard.length > 0

export function pasteCommand(page: Page, newId: () => string): Command {
  if (!clipboard.length) return none('Copy an item first')
  const ids = new Map<string, string>()
  const remember = (element: Element) => { ids.set(element.element_id, newId()); if (element.kind === 'group') element.children.forEach(remember) }
  clipboard.forEach(remember)
  const offset = frameGrid(page).baseline * 2
  const present = new Set(index(page).keys())
  const copy = (element: Element, outer: boolean): Element => {
    const moved = outer ? clampBox({ ...element.geometry, x: element.geometry.x + offset, y: element.geometry.y + offset }, page) : element.geometry
    const base = { ...element, element_id: ids.get(element.element_id)!, geometry: { ...element.geometry, ...moved } } as Element
    if (base.kind === 'group') return { ...base, children: base.children.map(child => copy(child, false)) as typeof base.children }
    if (base.kind === 'connector') {
      // An end joins the copy of its item, stays on the item if it is on this page, or stays where it was drawn.
      const end = (point: typeof base.start): typeof base.start => {
        if (!('element_id' in point)) return point
        const mapped = ids.get(point.element_id) ?? point.element_id
        if (ids.has(point.element_id) || present.has(mapped)) return { ...point, element_id: mapped }
        const box = absoluteBoxes(clipboard).get(point.element_id) ?? element.geometry
        return { kind: 'point', x: Math.round(box.x + box.w / 2), y: Math.round(box.y + box.h / 2) }
      }
      return { ...base, start: end(base.start), end: end(base.end) }
    }
    if (base.kind === 'shape' && base.pinned_to) {
      const pin = ids.get(base.pinned_to) ?? (present.has(base.pinned_to) ? base.pinned_to : null)
      return { ...base, pinned_to: pin }
    }
    return base
  }
  const elements = clipboard.map(item => copy(item, true))
  return { changes: [{ op: 'elements.add', page_id: page.page_id, elements }], select: elements.map(item => item.element_id),
    message: elements.length === 1 ? `Pasted ${itemName(elements[0])}` : `Pasted ${elements.length} items` }
}
