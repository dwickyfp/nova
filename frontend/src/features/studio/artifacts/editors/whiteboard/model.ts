/**
 * The Whiteboard body (`whiteboard/1`): a free board of sketched shapes,
 * sticky notes, text, arrows and pen strokes, in board units (CSS px at
 * 100 %). Arrows may name the shapes they connect so a move keeps them
 * attached. A board holds no governed rows: a note Astro writes from data is
 * plain text with its source in the author line.
 */
import type { ArtifactContent } from "../../editor-contract";

export type Tone = "lake" | "green" | "rose" | "slate" | "amber" | "teal" | "none";
export type Pt = [number, number];
export type BoxShape = { shape_id: string; type: "rect" | "ellipse" | "diamond"; x: number; y: number; w: number; h: number; fill: Tone; text: string };
export type StickyShape = { shape_id: string; type: "sticky"; x: number; y: number; w: number; h: number; fill: Tone; text: string; author: string };
export type TextShape = { shape_id: string; type: "text"; x: number; y: number; w: number; h: number; text: string };
export type PathShape = {
  shape_id: string; type: "arrow" | "line" | "pen"; points: Pt[];
  label?: { text: string; x: number; y: number } | null; from?: string | null; to?: string | null;
};
export type BoardShape = BoxShape | StickyShape | TextShape | PathShape;
export type WhiteboardBody = { shapes: BoardShape[]; locked?: boolean };

export function boardBody(content: { body: Record<string, unknown> }): WhiteboardBody {
  const b = content.body as Partial<WhiteboardBody>;
  return { shapes: Array.isArray(b.shapes) ? b.shapes : [], locked: Boolean(b.locked) };
}

export function emptyWhiteboard(): ArtifactContent<"whiteboard"> {
  return { kind: "whiteboard", schema: "whiteboard/1", bindings: [], body: { shapes: [] } };
}

export const isPath = (s: BoardShape): s is PathShape => s.type === "arrow" || s.type === "line" || s.type === "pen";

export type Box = { x: number; y: number; w: number; h: number };

export function boundsOf(s: BoardShape): Box {
  if (!isPath(s)) return { x: s.x, y: s.y, w: s.w, h: s.h };
  const xs = s.points.map((p) => p[0]), ys = s.points.map((p) => p[1]);
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

export const inside = (outer: Box, inner: Box) =>
  inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;

export const hits = (box: Box, x: number, y: number, pad = 4) =>
  x >= box.x - pad && x <= box.x + box.w + pad && y >= box.y - pad && y <= box.y + box.h + pad;

export function newShapeId(): string {
  return `w${Math.random().toString(36).slice(2, 9)}`;
}

/** "3 shapes", "1 shape". */
export const shapeCount = (n: number) => `${n} ${n === 1 ? "shape" : "shapes"}`;
