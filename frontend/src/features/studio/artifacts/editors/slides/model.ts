/**
 * The Slides body (`slides/1`). Element geometry is in slide units on a
 * 960 × 540 page and is scaled to the stage; text keeps its type size. A chart
 * element holds a native chart definition, read with the viewer's role.
 */
import type { ChartDefinition } from "@/features/native-dataviz/contracts";
import type { ArtifactContent } from "../../editor-contract";

export const SLIDE_W = 960;
export const SLIDE_H = 540;

export type SlideLayout = "title" | "two_columns" | "big_number" | "chart";
export type TextRole = "title" | "subtitle" | "figure" | "body" | "note";
type Box = { element_id: string; x: number; y: number; w: number; h: number; group?: string };
export type TextElement = Box & { type: "text"; role: TextRole; text: string };
export type ChartElement = Box & { type: "chart"; binding_id: string; chart: ChartDefinition; highlight?: string | null; unit?: string };
export type ShapeElement = Box & { type: "shape"; shape: "rect" | "ellipse" };
export type TableElement = Box & { type: "table"; rows: string[][] };
export type SlideElement = TextElement | ChartElement | ShapeElement | TableElement;
export type Slide = { slide_id: string; layout: SlideLayout; elements: SlideElement[]; notes: string };
export type SlideTheme = "lake" | "ink" | "teal";
export type SlidesBody = { theme: SlideTheme; slides: Slide[] };

export const LAYOUTS: { value: SlideLayout; label: string }[] = [
  { value: "title", label: "Title" },
  { value: "two_columns", label: "Two columns" },
  { value: "big_number", label: "Big number" },
  { value: "chart", label: "Chart" },
];

export function slidesBody(content: { body: Record<string, unknown> }): SlidesBody {
  const body = content.body as Partial<SlidesBody>;
  return { theme: body.theme ?? "lake", slides: Array.isArray(body.slides) ? body.slides : [] };
}

export const newId = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

export function blankSlide(): Slide {
  return { slide_id: newId("s"), layout: "title", notes: "", elements: [
    { element_id: newId("e"), type: "text", role: "title", text: "Title", x: 51, y: 48, w: 600, h: 52 },
  ] };
}

export function emptySlides(): ArtifactContent<"slides"> {
  return { kind: "slides", schema: "slides/1", bindings: [], body: { theme: "lake", slides: [blankSlide()] } };
}

const M = 51; // page margin in slide units (28 px at the panel's 524 px slide)

/**
 * Where each element goes in a layout: the title and its subtitle stay on top;
 * Two columns puts text on the left and the chart on the right column; Big
 * number keeps only the number large on the left; Chart gives the chart the
 * full width under the title.
 */
export function applyLayout(slide: Slide, layout: SlideLayout): Slide {
  const col = SLIDE_W / 2 + 4;
  let textY = 190;
  const elements = slide.elements.map((el): SlideElement => {
    if (el.type === "text" && (el.role === "title" || el.role === "subtitle")) return el;
    if (el.type === "chart") {
      if (layout === "two_columns") return { ...el, x: col, y: 168, w: SLIDE_W - col - M + 8, h: 315 };
      if (layout === "chart" || layout === "title") return { ...el, x: M, y: 168, w: SLIDE_W - 2 * M, h: 330 };
      return { ...el, x: col, y: 168, w: SLIDE_W - col - M + 8, h: 315 };
    }
    if (el.type === "text") {
      const y = textY;
      textY += el.role === "figure" ? 52 : 33;
      return { ...el, x: M, y, w: layout === "two_columns" || layout === "big_number" ? col - M - 16 : SLIDE_W - 2 * M };
    }
    return el;
  });
  return { ...slide, layout, elements };
}

export function contains(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) {
  return b.x < a.x + a.w && b.x + b.w > a.x && b.y < a.y + a.h && b.y + b.h > a.y;
}
