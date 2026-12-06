import type { ShapeElement } from '../contracts'

/**
 * The shapes a dashboard can hold (LakeSpace D12): their names, the picker
 * groups, a starting size, and the outline of each at any size. An outline is
 * an SVG path in the shape's own box. The yellow-diamond handles change the
 * `adjust` values, in percent of the box: a block arrow's head length and
 * shaft thickness, a callout's tail, a star's inner points.
 */

export type ShapeKind = NonNullable<ShapeElement['shape']>
type Point = { x: number; y: number }
type Box = { x: number; y: number; w: number; h: number }

export type ShapeGroup = 'Basic shapes' | 'Block arrows' | 'Flowchart' | 'Callouts' | 'Stars and banners'

type Spec = { name: string; group: ShapeGroup | null; w: number; h: number; adjust: readonly number[] }

export const SHAPES: Record<ShapeKind, Spec> = {
  rect: { name: 'Rectangle', group: 'Basic shapes', w: 240, h: 160, adjust: [] },
  'rounded-rect': { name: 'Rounded rectangle', group: 'Basic shapes', w: 240, h: 160, adjust: [16] },
  ellipse: { name: 'Ellipse', group: 'Basic shapes', w: 160, h: 160, adjust: [] },
  triangle: { name: 'Triangle', group: 'Basic shapes', w: 160, h: 140, adjust: [50] },
  diamond: { name: 'Diamond', group: 'Basic shapes', w: 160, h: 160, adjust: [] },
  pentagon: { name: 'Pentagon', group: 'Basic shapes', w: 160, h: 152, adjust: [] },
  hexagon: { name: 'Hexagon', group: 'Basic shapes', w: 180, h: 156, adjust: [25] },
  line: { name: 'Line', group: null, w: 240, h: 16, adjust: [] },
  pill: { name: 'Pill', group: null, w: 200, h: 48, adjust: [] },
  'arrow-right': { name: 'Right arrow', group: 'Block arrows', w: 320, h: 100, adjust: [30, 50] },
  'arrow-left': { name: 'Left arrow', group: 'Block arrows', w: 320, h: 100, adjust: [30, 50] },
  'arrow-up': { name: 'Up arrow', group: 'Block arrows', w: 100, h: 240, adjust: [30, 50] },
  'arrow-down': { name: 'Down arrow', group: 'Block arrows', w: 100, h: 240, adjust: [30, 50] },
  'arrow-left-right': { name: 'Left-right arrow', group: 'Block arrows', w: 320, h: 100, adjust: [20, 50] },
  'arrow-striped': { name: 'Striped right arrow', group: 'Block arrows', w: 320, h: 100, adjust: [30, 50] },
  'arrow-notched': { name: 'Notched right arrow', group: 'Block arrows', w: 320, h: 100, adjust: [30, 50] },
  'arrow-pentagon': { name: 'Pentagon arrow', group: 'Block arrows', w: 240, h: 80, adjust: [25] },
  'arrow-chevron': { name: 'Chevron', group: 'Block arrows', w: 240, h: 80, adjust: [25] },
  'arrow-u-turn': { name: 'Bent-up arrow', group: 'Block arrows', w: 160, h: 160, adjust: [30, 30] },
  'arrow-curved': { name: 'Curved right arrow', group: 'Block arrows', w: 200, h: 160, adjust: [30, 30] },
  'arrow-circular': { name: 'Circular arrow', group: 'Block arrows', w: 160, h: 160, adjust: [22] },
  'flow-process': { name: 'Process', group: 'Flowchart', w: 200, h: 100, adjust: [] },
  'flow-decision': { name: 'Decision', group: 'Flowchart', w: 200, h: 120, adjust: [] },
  'flow-data': { name: 'Data', group: 'Flowchart', w: 200, h: 100, adjust: [20] },
  'flow-terminator': { name: 'Terminator', group: 'Flowchart', w: 200, h: 80, adjust: [] },
  'callout-rect': { name: 'Rectangle callout', group: 'Callouts', w: 216, h: 72, adjust: [25, 78] },
  'callout-rounded': { name: 'Rounded callout', group: 'Callouts', w: 216, h: 72, adjust: [25, 78] },
  'callout-oval': { name: 'Oval callout', group: 'Callouts', w: 200, h: 96, adjust: [25, 80] },
  'star-5': { name: '5-point star', group: 'Stars and banners', w: 140, h: 134, adjust: [38] },
  'star-4': { name: '4-point star', group: 'Stars and banners', w: 140, h: 140, adjust: [30] },
  seal: { name: 'Seal', group: 'Stars and banners', w: 140, h: 140, adjust: [84] },
  banner: { name: 'Banner', group: 'Stars and banners', w: 240, h: 72, adjust: [12] },
}

export const SHAPE_GROUPS: ShapeGroup[] = ['Basic shapes', 'Block arrows', 'Flowchart', 'Callouts', 'Stars and banners']

export const shapeName = (kind: ShapeKind) => SHAPES[kind]?.name ?? 'Shape'

/** The adjust values in force: the stored ones, else the shape's defaults. */
export function adjustOf(kind: ShapeKind, adjust: readonly number[] | null | undefined): number[] {
  const defaults = SHAPES[kind]?.adjust ?? []
  return defaults.map((value, index) => clamp(adjust?.[index] ?? value, 0, 100))
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))
const poly = (points: Point[]) => `M ${points.map(point => `${round(point.x)} ${round(point.y)}`).join(' L ')} Z`
const round = (value: number) => Math.round(value * 100) / 100

/** Which way a block arrow points, as a map from its own frame (along, across) to the box. */
type Direction = 'right' | 'left' | 'up' | 'down'
const DIRECTION: Partial<Record<ShapeKind, Direction>> = {
  'arrow-right': 'right', 'arrow-left': 'left', 'arrow-up': 'up', 'arrow-down': 'down',
}

function frame(direction: Direction, w: number, h: number) {
  const across = direction === 'right' || direction === 'left'
  const length = across ? w : h
  const thick = across ? h : w
  const map = ({ x: along, y: side }: Point): Point => {
    switch (direction) {
      case 'right': return { x: along, y: side }
      case 'left': return { x: w - along, y: side }
      case 'down': return { x: side, y: along }
      case 'up': return { x: side, y: h - along }
    }
  }
  const unmap = ({ x, y }: Point): Point => {
    switch (direction) {
      case 'right': return { x, y }
      case 'left': return { x: w - x, y }
      case 'down': return { x: y, y: x }
      case 'up': return { x: y, y: h - y }
    }
  }
  return { length, thick, map, unmap }
}

/** A right arrow's points in its own frame: head length and shaft thickness from the adjust values. */
function arrowPoints(length: number, thick: number, [head, shaft]: number[]): Point[] {
  const headLength = Math.min(length, length * head / 100)
  const half = thick * shaft / 200
  const mid = thick / 2
  const neck = length - headLength
  return [
    { x: 0, y: mid - half }, { x: neck, y: mid - half }, { x: neck, y: 0 }, { x: length, y: mid },
    { x: neck, y: thick }, { x: neck, y: mid + half }, { x: 0, y: mid + half },
  ]
}

function star(w: number, h: number, points: number, inner: number): Point[] {
  const out: Point[] = []
  for (let index = 0; index < points * 2; index++) {
    const angle = -Math.PI / 2 + index * Math.PI / points
    const radius = index % 2 ? inner / 100 : 1
    out.push({ x: w / 2 + Math.cos(angle) * radius * w / 2, y: h / 2 + Math.sin(angle) * radius * h / 2 })
  }
  return out
}

/** A regular polygon with a point at the top, stretched to fill the box. */
function regular(w: number, h: number, sides: number): Point[] {
  const unit = Array.from({ length: sides }, (_, index) => {
    const angle = -Math.PI / 2 + index * 2 * Math.PI / sides
    return { x: Math.cos(angle), y: Math.sin(angle) }
  })
  const fit = boxOf(unit)
  return unit.map(point => ({ x: (point.x - fit.x) / fit.w * w, y: (point.y - fit.y) / fit.h * h }))
}

/**
 * The outline of a shape in its own box, with the box that holds its words.
 * `line` is drawn as an open path through the middle.
 */
export function shapeOutline(kind: ShapeKind, w: number, h: number, stored?: readonly number[] | null): { d: string; text: Box; open?: boolean } {
  const a = adjustOf(kind, stored)
  const full: Box = { x: 0, y: 0, w, h }
  const direction = DIRECTION[kind]
  if (direction) {
    const { length, thick, map } = frame(direction, w, h)
    const points = arrowPoints(length, thick, a).map(map)
    const half = thick * a[1] / 200
    const neck = length - length * a[0] / 100
    const corners = [map({ x: 0, y: thick / 2 - half }), map({ x: neck, y: thick / 2 + half })]
    return { d: poly(points), text: boxOf(corners) }
  }
  switch (kind) {
    case 'ellipse': return { d: ellipse(w / 2, h / 2, w / 2, h / 2), text: inset(full, 0.15) }
    case 'pill':
    case 'flow-terminator': return { d: rounded(full, Math.min(w, h) / 2), text: inset(full, 0, h / 4) }
    case 'rounded-rect': return { d: rounded(full, Math.min(w, h) * a[0] / 100), text: full }
    case 'line': return { d: `M 0 ${round(h / 2)} L ${round(w)} ${round(h / 2)}`, text: full, open: true }
    case 'triangle': return { d: poly([{ x: w * a[0] / 100, y: 0 }, { x: w, y: h }, { x: 0, y: h }]), text: { x: w / 4, y: h / 2, w: w / 2, h: h / 2 } }
    case 'diamond':
    case 'flow-decision': return { d: poly([{ x: w / 2, y: 0 }, { x: w, y: h / 2 }, { x: w / 2, y: h }, { x: 0, y: h / 2 }]), text: inset(full, 0.25) }
    case 'pentagon': return { d: poly(regular(w, h, 5)), text: inset(full, 0.2) }
    case 'hexagon': {
      const cut = Math.min(w / 2, w * a[0] / 100)
      return { d: poly([{ x: cut, y: 0 }, { x: w - cut, y: 0 }, { x: w, y: h / 2 }, { x: w - cut, y: h }, { x: cut, y: h }, { x: 0, y: h / 2 }]), text: { x: cut, y: 0, w: Math.max(1, w - 2 * cut), h } }
    }
    case 'arrow-left-right': {
      const head = Math.min(w / 2, w * a[0] / 100)
      const half = h * a[1] / 200
      const mid = h / 2
      return { d: poly([{ x: 0, y: mid }, { x: head, y: 0 }, { x: head, y: mid - half }, { x: w - head, y: mid - half }, { x: w - head, y: 0 },
        { x: w, y: mid }, { x: w - head, y: h }, { x: w - head, y: mid + half }, { x: head, y: mid + half }, { x: head, y: h }]),
      text: { x: head, y: mid - half, w: Math.max(1, w - 2 * head), h: 2 * half } }
    }
    case 'arrow-striped': {
      const points = arrowPoints(w, h, a)
      const half = h * a[1] / 200
      const top = h / 2 - half
      const stripes = [0, 0.05, 0.08, 0.11].map(f => f * w)
      const bars = `M 0 ${round(top)} L ${round(stripes[1])} ${round(top)} L ${round(stripes[1])} ${round(top + 2 * half)} L 0 ${round(top + 2 * half)} Z `
        + `M ${round(stripes[2])} ${round(top)} L ${round(stripes[3])} ${round(top)} L ${round(stripes[3])} ${round(top + 2 * half)} L ${round(stripes[2])} ${round(top + 2 * half)} Z `
      const body = poly(points.map((point, index) => index === 0 || index === 6 ? { ...point, x: 0.14 * w } : point))
      return { d: bars + body, text: { x: 0.14 * w, y: top, w: Math.max(1, w - w * a[0] / 100 - 0.14 * w), h: 2 * half } }
    }
    case 'arrow-notched': {
      const points = arrowPoints(w, h, a)
      const notch = Math.min(w * 0.12, h / 2)
      points.push({ x: notch, y: h / 2 })
      const half = h * a[1] / 200
      return { d: poly(points), text: { x: notch, y: h / 2 - half, w: Math.max(1, w - w * a[0] / 100 - notch), h: 2 * half } }
    }
    case 'arrow-pentagon': {
      const head = Math.min(w, w * a[0] / 100)
      return { d: poly([{ x: 0, y: 0 }, { x: w - head, y: 0 }, { x: w, y: h / 2 }, { x: w - head, y: h }, { x: 0, y: h }]), text: { x: 0, y: 0, w: Math.max(1, w - head / 2), h } }
    }
    case 'arrow-chevron': {
      const head = Math.min(w / 2, w * a[0] / 100)
      return { d: poly([{ x: 0, y: 0 }, { x: w - head, y: 0 }, { x: w, y: h / 2 }, { x: w - head, y: h }, { x: 0, y: h }, { x: head, y: h / 2 }]), text: { x: head, y: 0, w: Math.max(1, w - 2 * head), h } }
    }
    case 'arrow-u-turn': {
      // A bent-up arrow: a shaft along the bottom that turns up into a head at the top right.
      const thick = Math.min(w, h) * a[1] / 100
      const head = Math.min(h, h * a[0] / 100)
      const headHalf = Math.min(w / 2, thick * 1.1)
      const cx = w - headHalf
      return { d: poly([{ x: 0, y: h - thick }, { x: cx - thick / 2, y: h - thick }, { x: cx - thick / 2, y: head }, { x: cx - headHalf, y: head },
        { x: cx, y: 0 }, { x: w, y: head }, { x: cx + thick / 2, y: head }, { x: cx + thick / 2, y: h }, { x: 0, y: h }]),
      text: { x: 0, y: h - thick, w: Math.max(1, cx - thick / 2), h: thick } }
    }
    case 'arrow-curved': {
      // A band bending up and to the right, ending in a head.
      const thick = h * a[1] / 100
      const head = w * a[0] / 100
      const neck = w - head
      const tip = h * 0.3
      return { d: `M 0 ${round(h)} Q 0 ${round(tip)} ${round(neck)} ${round(tip - thick / 2)} L ${round(neck)} ${round(Math.max(0, tip - thick))} `
        + `L ${round(w)} ${round(tip)} L ${round(neck)} ${round(Math.min(h, tip + thick))} L ${round(neck)} ${round(tip + thick / 2)} `
        + `Q ${round(thick)} ${round(tip + thick)} ${round(thick)} ${round(h)} Z`, text: inset(full, 0.25) }
    }
    case 'arrow-circular': {
      const rx = w / 2
      const ry = h / 2
      const band = Math.min(rx, ry) * a[0] / 100
      const outer = { rx, ry }
      const inner = { rx: Math.max(1, rx - band), ry: Math.max(1, ry - band) }
      const at = (r: { rx: number; ry: number }, degrees: number) => ({ x: rx + r.rx * Math.cos(degrees * Math.PI / 180), y: ry + r.ry * Math.sin(degrees * Math.PI / 180) })
      const start = 200
      const end = 470
      const o0 = at(outer, start)
      const o1 = at(outer, end)
      const i0 = at(inner, start)
      const i1 = at(inner, end)
      const tip = at({ rx: rx - band / 2, ry: ry - band / 2 }, end + 28)
      const spread = { x: (o1.x - i1.x) * 0.45, y: (o1.y - i1.y) * 0.45 }
      return { d: `M ${round(o0.x)} ${round(o0.y)} A ${round(outer.rx)} ${round(outer.ry)} 0 1 1 ${round(o1.x)} ${round(o1.y)} `
        + `L ${round(o1.x + spread.x)} ${round(o1.y + spread.y)} L ${round(tip.x)} ${round(tip.y)} L ${round(i1.x - spread.x)} ${round(i1.y - spread.y)} `
        + `L ${round(i1.x)} ${round(i1.y)} A ${round(inner.rx)} ${round(inner.ry)} 0 1 0 ${round(i0.x)} ${round(i0.y)} Z`,
      text: inset(full, 0.3) }
    }
    case 'flow-data': {
      const skew = Math.min(w / 2, w * a[0] / 100)
      return { d: poly([{ x: skew, y: 0 }, { x: w, y: 0 }, { x: w - skew, y: h }, { x: 0, y: h }]), text: { x: skew, y: 0, w: Math.max(1, w - 2 * skew), h } }
    }
    case 'callout-rect':
    case 'callout-rounded':
    case 'callout-oval': {
      const tail = { x: w * a[0] / 100, y: h }
      const bottom = Math.max(8, h * a[1] / 100)
      const body: Box = { x: 0, y: 0, w, h: bottom }
      const spread = Math.min(w / 8, 14)
      const foot = clamp(tail.x, spread * 2, w - spread * 2)
      if (kind === 'callout-oval') {
        return { d: `${ellipse(w / 2, bottom / 2, w / 2, bottom / 2)} M ${round(foot - spread)} ${round(bottom * 0.92)} L ${round(tail.x)} ${round(tail.y)} L ${round(foot + spread)} ${round(bottom * 0.92)} Z`,
          text: inset(body, 0.15) }
      }
      const r = kind === 'callout-rounded' ? Math.min(12, bottom / 3) : 0
      return { d: `M ${r} 0 L ${round(w - r)} 0 Q ${round(w)} 0 ${round(w)} ${r} L ${round(w)} ${round(bottom - r)} Q ${round(w)} ${round(bottom)} ${round(w - r)} ${round(bottom)} `
        + `L ${round(foot + spread)} ${round(bottom)} L ${round(tail.x)} ${round(tail.y)} L ${round(foot - spread)} ${round(bottom)} L ${r} ${round(bottom)} `
        + `Q 0 ${round(bottom)} 0 ${round(bottom - r)} L 0 ${r} Q 0 0 ${r} 0 Z`, text: body }
    }
    case 'star-5': return { d: poly(star(w, h, 5, a[0])), text: inset(full, 0.3) }
    case 'star-4': return { d: poly(star(w, h, 4, a[0])), text: inset(full, 0.3) }
    case 'seal': return { d: poly(star(w, h, 16, a[0])), text: inset(full, 0.2) }
    case 'banner': {
      const notch = Math.min(w / 4, w * a[0] / 100)
      return { d: poly([{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w - notch, y: h / 2 }, { x: w, y: h }, { x: 0, y: h }, { x: notch, y: h / 2 }]), text: { x: notch, y: 0, w: Math.max(1, w - 2 * notch), h } }
    }
    case 'flow-process':
    case 'rect':
    default: return { d: `M 0 0 L ${round(w)} 0 L ${round(w)} ${round(h)} L 0 ${round(h)} Z`, text: full }
  }
}

function ellipse(cx: number, cy: number, rx: number, ry: number) {
  return `M ${round(cx - rx)} ${round(cy)} A ${round(rx)} ${round(ry)} 0 1 0 ${round(cx + rx)} ${round(cy)} A ${round(rx)} ${round(ry)} 0 1 0 ${round(cx - rx)} ${round(cy)} Z`
}

function rounded({ w, h }: Box, radius: number) {
  const r = Math.min(radius, w / 2, h / 2)
  return `M ${round(r)} 0 L ${round(w - r)} 0 A ${round(r)} ${round(r)} 0 0 1 ${round(w)} ${round(r)} L ${round(w)} ${round(h - r)} `
    + `A ${round(r)} ${round(r)} 0 0 1 ${round(w - r)} ${round(h)} L ${round(r)} ${round(h)} A ${round(r)} ${round(r)} 0 0 1 0 ${round(h - r)} `
    + `L 0 ${round(r)} A ${round(r)} ${round(r)} 0 0 1 ${round(r)} 0 Z`
}

function inset(box: Box, fraction: number, absolute = 0): Box {
  const dx = box.w * fraction + absolute
  const dy = box.h * fraction
  return { x: box.x + dx, y: box.y + dy, w: Math.max(1, box.w - 2 * dx), h: Math.max(1, box.h - 2 * dy) }
}

function boxOf(points: Point[]): Box {
  const xs = points.map(point => point.x)
  const ys = points.map(point => point.y)
  const x = Math.min(...xs)
  const y = Math.min(...ys)
  return { x, y, w: Math.max(1, Math.max(...xs) - x), h: Math.max(1, Math.max(...ys) - y) }
}

/** One yellow-diamond handle: where it sits in the box and what dragging it changes. */
export type AdjustHandle = { at: Point; hint: string }

/** The yellow-diamond handles of a shape, in its own box. */
export function adjustHandles(kind: ShapeKind, w: number, h: number, stored?: readonly number[] | null): AdjustHandle[] {
  const a = adjustOf(kind, stored)
  const direction = DIRECTION[kind] ?? (kind === 'arrow-striped' || kind === 'arrow-notched' ? 'right' : undefined)
  if (direction) {
    const { length, thick, map } = frame(direction, w, h)
    const neck = length - length * a[0] / 100
    const half = thick * a[1] / 200
    return [
      { at: map({ x: neck, y: 0 }), hint: 'Drag to change the head' },
      { at: map({ x: length * 0.2, y: thick / 2 - half }), hint: 'Drag to change the shaft' },
    ]
  }
  switch (kind) {
    case 'arrow-left-right': return [
      { at: { x: w * a[0] / 100, y: 0 }, hint: 'Drag to change the heads' },
      { at: { x: w / 2, y: h / 2 - h * a[1] / 200 }, hint: 'Drag to change the shaft' },
    ]
    case 'arrow-pentagon':
    case 'arrow-chevron': return [{ at: { x: w - w * a[0] / 100, y: 0 }, hint: 'Drag to change the point' }]
    case 'arrow-u-turn': return [
      { at: { x: w, y: h * a[0] / 100 }, hint: 'Drag to change the head' },
      { at: { x: 0, y: h - Math.min(w, h) * a[1] / 100 }, hint: 'Drag to change the shaft' },
    ]
    case 'arrow-curved': return [
      { at: { x: w - w * a[0] / 100, y: 0 }, hint: 'Drag to change the head' },
      { at: { x: 0, y: h - h * a[1] / 100 }, hint: 'Drag to change the band' },
    ]
    case 'arrow-circular': return [{ at: { x: w / 2, y: Math.min(w, h) / 2 * a[0] / 100 }, hint: 'Drag to change the band' }]
    case 'rounded-rect': return [{ at: { x: Math.min(w, h) * a[0] / 100, y: 0 }, hint: 'Drag to change the corners' }]
    case 'triangle': return [{ at: { x: w * a[0] / 100, y: 0 }, hint: 'Drag to move the top point' }]
    case 'hexagon': return [{ at: { x: w * a[0] / 100, y: 0 }, hint: 'Drag to change the sides' }]
    case 'flow-data': return [{ at: { x: w * a[0] / 100, y: 0 }, hint: 'Drag to change the slant' }]
    case 'banner': return [{ at: { x: w * a[0] / 100, y: h / 2 }, hint: 'Drag to change the notch' }]
    case 'callout-rect':
    case 'callout-rounded':
    case 'callout-oval': return [{ at: { x: w * a[0] / 100, y: h }, hint: 'Drag to move the tail' }]
    case 'star-5':
    case 'star-4':
    case 'seal': {
      const points = kind === 'star-5' ? 5 : kind === 'star-4' ? 4 : 16
      const angle = -Math.PI / 2 + Math.PI / points
      return [{ at: { x: w / 2 + Math.cos(angle) * a[0] / 100 * w / 2, y: h / 2 + Math.sin(angle) * a[0] / 100 * h / 2 }, hint: 'Drag to change the points' }]
    }
    default: return []
  }
}

/** The adjust values after dragging handle `index` to `point`, in the shape's own box. */
export function adjustTo(kind: ShapeKind, w: number, h: number, stored: readonly number[] | null | undefined, index: number, point: Point): number[] {
  const a = adjustOf(kind, stored)
  const pct = (value: number, of: number) => Math.round(clamp(value / Math.max(1, of) * 100, 0, 100))
  const direction = DIRECTION[kind] ?? (kind === 'arrow-striped' || kind === 'arrow-notched' ? 'right' : undefined)
  if (direction) {
    const { length, thick, unmap } = frame(direction, w, h)
    const local = unmap(point)
    if (index === 0) a[0] = clamp(pct(length - local.x, length), 5, 95)
    else a[1] = clamp(pct((thick / 2 - local.y) * 2, thick), 5, 100)
    return a
  }
  switch (kind) {
    case 'arrow-left-right': if (index === 0) a[0] = clamp(pct(point.x, w), 5, 50); else a[1] = clamp(pct((h / 2 - point.y) * 2, h), 5, 100); break
    case 'arrow-pentagon':
    case 'arrow-chevron': a[0] = clamp(pct(w - point.x, w), 2, kind === 'arrow-chevron' ? 50 : 100); break
    case 'arrow-u-turn': if (index === 0) a[0] = clamp(pct(point.y, h), 5, 90); else a[1] = clamp(pct(h - point.y, Math.min(w, h)), 5, 60); break
    case 'arrow-curved': if (index === 0) a[0] = clamp(pct(w - point.x, w), 5, 80); else a[1] = clamp(pct(h - point.y, h), 5, 60); break
    case 'arrow-circular': a[0] = clamp(pct(point.y, Math.min(w, h) / 2), 5, 80); break
    case 'rounded-rect': a[0] = clamp(pct(point.x, Math.min(w, h)), 0, 50); break
    case 'triangle':
    case 'flow-data':
    case 'banner': a[0] = clamp(pct(point.x, w), 0, kind === 'triangle' ? 100 : 25); break
    case 'hexagon': a[0] = clamp(pct(point.x, w), 0, 50); break
    case 'callout-rect':
    case 'callout-rounded':
    case 'callout-oval': a[0] = pct(point.x, w); break
    case 'star-5':
    case 'star-4':
    case 'seal': {
      const dx = (point.x - w / 2) / Math.max(1, w / 2)
      const dy = (point.y - h / 2) / Math.max(1, h / 2)
      a[0] = clamp(Math.round(Math.hypot(dx, dy) * 100), 5, 95)
      break
    }
  }
  return a
}
