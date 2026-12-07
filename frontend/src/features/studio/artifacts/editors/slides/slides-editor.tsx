/**
 * Slides artifact editor (AR4, AR9d). Geometry follows `studio_art.mjs`
 * `arSlides`: a 132 px slide rail with 92 × 52 thumbnails, the stage on
 * bg/muted with the slide fitted to the stage (at most 668 px wide in the
 * panel), speaker notes under it and, while an element is selected or Astro
 * works on one, a 196 px Properties panel.
 *
 * Astro's move streams as a pointer cursor on the element (`area` anchor with
 * the element id); the element follows the pointer, the target is the pending
 * change's position, drawn dashed with the snapping guides.
 */
import { useQueryClient } from "@tanstack/react-query";
import {
  BringToFront, ChartColumn, ChevronDown, ChevronLeft, ChevronRight, Group, ImagePlus, Play, Redo2, RefreshCw, SendToBack,
  Shapes, Table, Type, Undo2, X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { NativeChart } from "@/features/native-dataviz/charts/native-chart";
import type { ChartDefinition } from "@/features/native-dataviz/contracts";
import { cn } from "@/lib/utils";
import type { ArtifactCursor, ArtifactEditorProps, ArtifactRegion, BodyPatch } from "../../editor-contract";
import { AstroMark, DashedBox, LiveCursor, toneOf, type Point } from "../shared/collab";
import { pendingViews, pointer } from "../shared/patch";
import { EditorToolbar, ToolButton, ToolDivider, ToolSelect } from "../shared/toolbar";
import { useEdits } from "../shared/use-edits";
import {
  applyLayout, blankSlide, contains, LAYOUTS, newId, SLIDE_H, SLIDE_W, slidesBody,
  type ChartElement, type Slide, type SlideElement, type SlideLayout, type SlideTheme, type TextRole,
} from "./model";

type Props = ArtifactEditorProps<"slides">;
type Rect = { x: number; y: number; w: number; h: number };

const RAIL_W = 132;
const PROPS_W = 196;
const PANEL_MAX = 668;

const ROLE: Record<TextRole, string> = {
  title: "type-title-document text-foreground",
  subtitle: "type-caption text-muted-foreground",
  figure: "type-title-document text-foreground",
  body: "type-caption text-ink-secondary",
  note: "type-caption text-muted-foreground",
};

/** The chart palette each slide theme asks the Dataviz engine for. */
const THEME_PALETTE: Record<SlideTheme, NonNullable<ChartDefinition["style"]>["palette"]> = { lake: "neutral", ink: "single_tone", teal: "categorical" };
const THEMES: { value: SlideTheme; label: string; dots: [string, string] }[] = [
  { value: "lake", label: "Lake", dots: ["bg-chart-1", "bg-chart-2"] },
  { value: "ink", label: "Ink", dots: ["bg-foreground", "bg-chart-3"] },
  { value: "teal", label: "Teal", dots: ["bg-tile-teal", "bg-chart-5"] },
];
const HANDLES: [number, number][] = [[0, 0], [1, 0], [0, 1], [1, 1], [0.5, 0], [0.5, 1], [0, 0.5], [1, 0.5]];

/** A schematic thumbnail: the title line, then the number and bars of a chart slide, or three text lines. No data reads. */
function Thumbnail({ slide, astro }: { slide: Slide; astro: boolean }) {
  const chart = slide.elements.some((e) => e.type === "chart");
  const figure = slide.elements.some((e) => e.type === "text" && e.role === "figure");
  return (
    <>
      <span className="absolute top-2 left-[7px] h-1 w-[50px] rounded-[2px] bg-ink-secondary" />
      {chart ? (
        <>
          {figure && <span className="absolute top-5 left-[7px] h-2.5 w-6 rounded-[2px] bg-emphasis" />}
          {[14, 22, 18, 28].map((h, k) => <span key={k} className="absolute w-1.5 rounded-[1px] bg-chart-1" style={{ left: 50 + k * 9, top: 44 - h, height: h }} />)}
        </>
      ) : [40, 60, 34].map((w, k) => <span key={k} className="absolute left-[7px] h-[3px] rounded-[1px] bg-emphasis" style={{ top: 18 + k * 7, width: w }} />)}
      {astro && <AstroMark size={12} className="absolute top-1 left-[74px]" />}
    </>
  );
}

function Field({ label, value, options, onChange, action }: {
  label: string; value: string; options: { value: string; label: string }[]; onChange?: (value: string) => void;
  action?: { label: string; run: () => void };
}) {
  const current = options.find((o) => o.value === value)?.label ?? value;
  return (
    <div className="flex flex-col gap-[3px]">
      <span className="type-caption text-muted-foreground">{label}</span>
      <DropdownMenu>
        <DropdownMenuTrigger asChild disabled={!onChange && !action}>
          <button type="button" aria-label={`${label}: ${current}`}
            className="flex h-[26px] w-full items-center rounded-[6px] border border-border px-2 text-left outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-100">
            <span className="min-w-0 flex-1 truncate type-caption text-foreground">{current}</span>
            <ChevronDown aria-hidden className="size-[11px] shrink-0 text-muted-foreground" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-[172px]">
          <DropdownMenuRadioGroup value={value} onValueChange={(v) => onChange?.(v)}>
            {options.map((o) => <DropdownMenuRadioItem key={o.value} value={o.value} disabled={!onChange}>{o.label}</DropdownMenuRadioItem>)}
          </DropdownMenuRadioGroup>
          {action && <><DropdownMenuSeparator /><DropdownMenuItem onSelect={action.run}>{action.label}</DropdownMenuItem></>}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function MiniLayout({ layout }: { layout: SlideLayout }) {
  return (
    <span className="relative block h-[30px] w-[72px] shrink-0 rounded-[3px] bg-subtle">
      {layout === "two_columns" ? (
        <>
          <span className="absolute top-1 left-1 h-[22px] w-[30px] rounded-[2px] bg-emphasis" />
          <span className="absolute top-1 left-[38px] h-[22px] w-[30px] rounded-[2px] bg-lake/35" />
        </>
      ) : <span className="absolute top-1 left-1 h-1.5 w-[50px] rounded-[2px] bg-emphasis" />}
    </span>
  );
}

/** One element on the slide, at stage scale. Text keeps its type size. */
function ElementView({ el, scale, theme, editing, onText, ghost }: {
  el: SlideElement; scale: number; theme: SlideTheme; editing: boolean; onText?: (text: string) => void; ghost?: boolean;
}) {
  if (el.type === "text") {
    return (
      <div contentEditable={editing} suppressContentEditableWarning spellCheck={editing}
        onBlur={editing ? (e) => onText?.(e.currentTarget.textContent ?? "") : undefined}
        className={cn("h-full w-full whitespace-pre-wrap outline-none", ROLE[el.role], editing && "cursor-text")}>
        {el.text}
      </div>
    );
  }
  if (el.type === "shape") return <div className={cn("h-full w-full border border-border bg-subtle", el.shape === "ellipse" ? "rounded-full" : "rounded-[4px]")} />;
  if (el.type === "table") {
    return (
      <table className="h-full w-full border-collapse type-caption">
        <tbody>{el.rows.map((row, r) => <tr key={r}>{row.map((cell, c) => <td key={c} className={cn("border border-border px-1.5", r === 0 && "type-caption-medium bg-subtle")}>{cell}</td>)}</tr>)}</tbody>
      </table>
    );
  }
  return <ChartView el={el} compact={el.w * scale < 260} theme={theme} ghost={ghost} />;
}

function ChartView({ el, compact, theme, ghost }: { el: ChartElement; compact: boolean; theme: SlideTheme; ghost?: boolean }) {
  // One chart object per definition and theme, so the engine's cache and its own state stay put across renders.
  const chart = useMemo<ChartDefinition>(() => ({ ...el.chart, style: { ...el.chart.style, palette: THEME_PALETTE[theme] } }), [el.chart, theme]);
  return (
    <div className={cn("flex h-full w-full flex-col", compact ? "gap-1.5 p-2.5" : "gap-2 p-3", ghost && "bg-surface opacity-[0.94]")}>
      <span className="truncate type-caption-medium text-foreground">{el.chart.title}</span>
      <div className="flex min-h-0 flex-1 flex-col"><NativeChart chart={chart} draft={false} selectedLabel={el.highlight ?? null} /></div>
    </div>
  );
}

function Present({ slides, theme, start, onClose }: { slides: Slide[]; theme: SlideTheme; start: number; onClose: () => void }) {
  const [index, setIndex] = useState(start);
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 960, h: 540 });
  useLayoutEffect(() => {
    const fit = () => { const w = Math.min(window.innerWidth - 64, ((window.innerHeight - 96) * 16) / 9); setSize({ w, h: (w * 9) / 16 }); };
    fit();
    window.addEventListener("resize", fit);
    box.current?.focus();
    return () => window.removeEventListener("resize", fit);
  }, []);
  const slide = slides[index];
  const s = size.w / SLIDE_W;
  return createPortal(
    <div ref={box} tabIndex={-1} role="dialog" aria-modal aria-label={`Presenting slide ${index + 1} of ${slides.length}`}
      className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-4 bg-ink outline-none"
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
        if (["ArrowRight", "PageDown", " "].includes(e.key)) setIndex((i) => Math.min(slides.length - 1, i + 1));
        if (["ArrowLeft", "PageUp"].includes(e.key)) setIndex((i) => Math.max(0, i - 1));
      }}>
      <div className="relative overflow-hidden rounded-[4px] bg-surface" style={{ width: size.w, height: size.h }}>
        {slide?.elements.map((el) => (
          <div key={el.element_id} className="absolute" style={{ left: el.x * s, top: el.y * s, width: el.w * s, height: el.h * s }}>
            <ElementView el={el} scale={s} theme={theme} editing={false} />
          </div>
        ))}
      </div>
      <div className="flex items-center gap-2 text-[var(--text-inverse)]">
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Previous slide" className="text-[var(--text-inverse)]" onClick={() => setIndex((i) => Math.max(0, i - 1))}><ChevronLeft /></Button>
        <span className="type-caption tabular-nums">{index + 1} of {slides.length}</span>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Next slide" className="text-[var(--text-inverse)]" onClick={() => setIndex((i) => Math.min(slides.length - 1, i + 1))}><ChevronRight /></Button>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Stop presenting" className="text-[var(--text-inverse)]" onClick={onClose}><X /></Button>
      </div>
    </div>,
    document.body,
  );
}

export function SlidesEditor(props: Props) {
  const { revision, readOnly, layout, region, onSelectionChange, onProposeChange, changes, cursors, activity, following, onStopFollowing } = props;
  const queryClient = useQueryClient();
  const body = useMemo(() => slidesBody(revision.content), [revision.content]);
  const { before, after } = useMemo(() => {
    const v = pendingViews(revision.content.body, changes);
    return { before: slidesBody({ body: v.before }), after: slidesBody({ body: v.after }) };
  }, [revision.content.body, changes]);
  const edits = useEdits("slides", revision.content.body, onProposeChange);
  const [current, setCurrent] = useState<number | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [editingText, setEditingText] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ ids: string[]; dx: number; dy: number; resize?: { handle: [number, number]; base: Rect } } | null>(null);
  const [marquee, setMarquee] = useState<Rect | null>(null);
  const [presenting, setPresenting] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const [stageSize, setStageSize] = useState({ w: 0, h: 0 });
  const grabs = useRef(new Map<string, Point>());
  const trails = useRef(new Map<string, Point[]>());
  const last = useRef(new Map<string, Point>());

  useLayoutEffect(() => {
    const el = stage.current;
    if (!el) return;
    const measure = () => setStageSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Astro's cursors on slides: which slide it works on, and where its pointer is (slide units).
  const astroCursors = cursors.filter((c) => c.anchor.type === "area" || c.anchor.type === "elements");
  const astroSlide = (() => {
    const c = cursors.find((x) => x.actor.type === "astro" && (x.anchor.type === "area" || x.anchor.type === "elements"));
    const container = c && (c.anchor.type === "area" || c.anchor.type === "elements") ? c.anchor.container : null;
    return container ? after.slides.findIndex((s) => s.slide_id === container) : -1;
  })();
  // The slide Astro works on stays open while following, and until the person opens another one.
  const marked = region.region?.anchor;
  const regionSlide = marked && (marked.type === "elements" || marked.type === "area") ? after.slides.findIndex((sl) => sl.slide_id === marked.container) : -1;
  const fallback = regionSlide >= 0 ? regionSlide : Math.max(0, astroSlide);
  const index = Math.min(following && astroSlide >= 0 ? astroSlide : current ?? fallback, Math.max(0, after.slides.length - 1));
  const slide = after.slides[index];
  const storedSlide = body.slides[index];
  const beforeSlide = before.slides.find((s) => s.slide_id === slide?.slide_id);

  // An element Astro is moving: the pointer drags it by the point where it took hold.
  const moving = new Map<string, { at: Point; rect: Rect; cursor: ArtifactCursor }>();
  for (const cursor of astroCursors) {
    const a = cursor.anchor;
    if (a.type !== "area" || a.container !== slide?.slide_id || !a.element_ids.length) continue;
    const id = a.element_ids[0];
    const base = beforeSlide?.elements.find((e) => e.element_id === id) ?? slide.elements.find((e) => e.element_id === id);
    if (!base) continue;
    const key = `${cursor.label}:${id}`;
    if (!grabs.current.has(key)) grabs.current.set(key, [a.x - base.x, a.y - base.y]);
    const [gx, gy] = grabs.current.get(key)!;
    moving.set(id, { at: [a.x, a.y], rect: { x: a.x - gx, y: a.y - gy, w: base.w, h: base.h }, cursor });
  }
  // Keep the last two positions of each moving cursor for its trail (AR0 §2).
  const trailKey = astroCursors.map((c) => (c.anchor.type === "area" ? `${c.label}:${c.anchor.x},${c.anchor.y}` : c.label)).join("|");
  useEffect(() => {
    for (const cursor of astroCursors) {
      if (cursor.anchor.type !== "area") continue;
      const p: Point = [cursor.anchor.x, cursor.anchor.y];
      const prev = last.current.get(cursor.label);
      if (prev && (prev[0] !== p[0] || prev[1] !== p[1])) trails.current.set(cursor.label, [...(trails.current.get(cursor.label) ?? []), prev].slice(-2));
      last.current.set(cursor.label, p);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- trailKey is the cursors' positions.
  }, [trailKey]);

  const page = layout === "page";
  const propsOpen = !readOnly && slide && (selected.length > 0 || moving.size > 0);
  const slideW = Math.max(160, page ? Math.min(stageSize.w - 80, ((stageSize.h - 60) * 16) / 9) : Math.min(PANEL_MAX, stageSize.w - 28));
  const slideH = (slideW * 9) / 16;
  const s = slideW / SLIDE_W;
  const slideX = Math.round((stageSize.w - slideW) / 2);
  const slideY = page ? Math.max(24, Math.round((stageSize.h - slideH) / 2)) : Math.round(slideW / 24 + 8.2);

  const elIndex = (id: string) => storedSlide?.elements.findIndex((e) => e.element_id === id) ?? -1;
  const elPath = (id: string, ...rest: (string | number)[]) => pointer("slides", index, "elements", elIndex(id), ...rest);
  const target = `Slide ${index + 1}`;

  const report = useCallback((ids: string[]) => {
    if (!slide || !ids.length || !root.current || !stage.current) { onSelectionChange(null); return; }
    const els = slide.elements.filter((e) => ids.includes(e.element_id));
    const x0 = Math.min(...els.map((e) => e.x)), y0 = Math.min(...els.map((e) => e.y));
    const x1 = Math.max(...els.map((e) => e.x + e.w)), y1 = Math.max(...els.map((e) => e.y + e.h));
    const o = root.current.getBoundingClientRect(), st = stage.current.getBoundingClientRect();
    const names = els.map((e) => (e.type === "chart" ? "chart" : e.type === "text" ? (e.role === "title" ? "title" : "text") : e.type));
    const label = `Slide ${index + 1} · ${[...new Set(names)].join(" and ")}`;
    const r: ArtifactRegion = {
      anchor: { type: "elements", container: slide.slide_id, element_ids: ids }, label, detail: ids.length > 1 ? `${ids.length} items` : null,
      icon: "square-dashed-mouse-pointer",
      rect: { x: st.left - o.left + slideX + x0 * s, y: st.top - o.top + slideY + y0 * s, width: (x1 - x0) * s, height: (y1 - y0) * s },
    };
    onSelectionChange({ region: r, summary: null });
    return r;
  }, [slide, index, onSelectionChange, s, slideX, slideY]);
  useEffect(() => { report(selected); }, [selected, report]);

  const commitMove = (ids: string[], dx: number, dy: number) => {
    const patches: BodyPatch[] = [];
    for (const id of ids) {
      const el = storedSlide?.elements.find((e) => e.element_id === id);
      if (!el) continue;
      patches.push({ op: "set", path: elPath(id, "x"), value: Math.round(Math.max(-el.w / 2, Math.min(SLIDE_W - el.w / 2, el.x + dx))) });
      patches.push({ op: "set", path: elPath(id, "y"), value: Math.round(Math.max(-el.h / 2, Math.min(SLIDE_H - el.h / 2, el.y + dy))) });
    }
    if (patches.length) void edits.edit(patches, target, ids.length > 1 ? `Moved ${ids.length} items` : "Moved an item");
  };

  const onElementDown = (event: ReactPointerEvent, el: SlideElement) => {
    if (readOnly || editingText === el.element_id || event.button !== 0) return;
    event.stopPropagation();
    if (following) onStopFollowing();
    const group = el.group ? storedSlide.elements.filter((e) => e.group === el.group).map((e) => e.element_id) : [el.element_id];
    const ids = event.shiftKey ? [...new Set([...selected, ...group])] : selected.includes(el.element_id) ? selected : group;
    setSelected(ids);
    const x0 = event.clientX, y0 = event.clientY;
    (event.target as Element).setPointerCapture?.(event.pointerId);
    const move = (e: PointerEvent) => setDrag({ ids, dx: (e.clientX - x0) / s, dy: (e.clientY - y0) / s });
    const up = (e: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setDrag(null);
      const dx = (e.clientX - x0) / s, dy = (e.clientY - y0) / s;
      if (Math.abs(dx) + Math.abs(dy) > 2 / s) commitMove(ids, dx, dy);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const onHandleDown = (event: ReactPointerEvent, el: SlideElement, handle: [number, number]) => {
    event.stopPropagation();
    const x0 = event.clientX, y0 = event.clientY;
    const base = { x: el.x, y: el.y, w: el.w, h: el.h };
    const move = (e: PointerEvent) => setDrag({ ids: [el.element_id], dx: (e.clientX - x0) / s, dy: (e.clientY - y0) / s, resize: { handle, base } });
    const up = (e: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setDrag(null);
      const r = resized(base, handle, (e.clientX - x0) / s, (e.clientY - y0) / s);
      void edits.edit([
        { op: "set", path: elPath(el.element_id, "x"), value: Math.round(r.x) }, { op: "set", path: elPath(el.element_id, "y"), value: Math.round(r.y) },
        { op: "set", path: elPath(el.element_id, "w"), value: Math.round(r.w) }, { op: "set", path: elPath(el.element_id, "h"), value: Math.round(r.h) },
      ], target, "Resized an item");
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  // Drag on the empty slide: a marquee that selects, or marks a region for Astro while the shell asks for one.
  const onStageDown = (event: ReactPointerEvent) => {
    if (event.button !== 0 || !stage.current || !slide) return;
    if (following) onStopFollowing();
    setEditingText(null);
    const box = stage.current.getBoundingClientRect();
    const sx = (event.clientX - box.left - slideX) / s, sy = (event.clientY - box.top - slideY) / s;
    setSelected([]);
    const rectOf = (e: PointerEvent): Rect => {
      const ex = (e.clientX - box.left - slideX) / s, ey = (e.clientY - box.top - slideY) / s;
      return { x: Math.min(sx, ex), y: Math.min(sy, ey), w: Math.abs(ex - sx), h: Math.abs(ey - sy) };
    };
    const regionOf = (r: Rect, final: boolean) => {
      const ids = slide.elements.filter((e) => contains(r, e)).map((e) => e.element_id);
      const o = root.current!.getBoundingClientRect();
      region.mark({
        anchor: { type: "area", container: slide.slide_id, x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.w), height: Math.round(r.h), element_ids: ids },
        // One item is named by its kind ("chart"), as the region chip describes it; more are counted.
        label: `Slide ${index + 1} · area`,
        detail: ids.length === 1 ? slide.elements.find((e) => e.element_id === ids[0])!.type : ids.length ? `${ids.length} items` : null,
        icon: "square-dashed-mouse-pointer",
        rect: { x: box.left - o.left + slideX + r.x * s, y: box.top - o.top + slideY + r.y * s, width: r.w * s, height: r.h * s },
      }, { final });
    };
    const move = (e: PointerEvent) => { const r = rectOf(e); setMarquee(r); if (region.marking) regionOf(r, false); };
    const up = (e: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setMarquee(null);
      const r = rectOf(e);
      if (r.w * s < 4 && r.h * s < 4) return;
      if (region.marking) regionOf(r, true);
      else setSelected(slide.elements.filter((el) => contains(r, el)).map((el) => el.element_id));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (readOnly || editingText || !selected.length) return;
    const step = event.shiftKey ? 10 : 1;
    const arrows: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    if (arrows[event.key]) { event.preventDefault(); commitMove(selected, ...arrows[event.key]); return; }
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      const order = selected.map(elIndex).filter((i) => i >= 0).sort((a, b) => b - a);
      void edits.edit(order.map((i) => ({ op: "remove", path: pointer("slides", index, "elements", i) })), target, selected.length > 1 ? `Deleted ${selected.length} items` : "Deleted an item");
      setSelected([]);
    }
    if (event.key === "Escape") setSelected([]);
  };

  const addElement = (el: SlideElement) => {
    void edits.edit([{ op: "insert", path: pointer("slides", index, "elements", "-"), value: el }], target, `Added ${el.type === "text" ? "text" : `a ${el.type}`}`);
    setSelected([el.element_id]);
  };
  const reorder = (front: boolean) => {
    if (!storedSlide || selected.length !== 1) return;
    const from = elIndex(selected[0]);
    const el = storedSlide.elements[from];
    if (!el) return;
    void edits.edit([
      { op: "remove", path: pointer("slides", index, "elements", from) },
      { op: "insert", path: pointer("slides", index, "elements", front ? "-" : 0), value: el },
    ], target, front ? "Brought to front" : "Sent to back");
  };
  const group = () => {
    if (selected.length < 2) return;
    const grouped = selected.every((id) => storedSlide.elements.find((e) => e.element_id === id)?.group === storedSlide.elements.find((e) => e.element_id === selected[0])?.group && storedSlide.elements.find((e) => e.element_id === id)?.group);
    const id = newId("g");
    void edits.edit(selected.map((el) => (grouped ? { op: "remove", path: elPath(el, "group") } : { op: "set", path: elPath(el, "group"), value: id })) as BodyPatch[],
      target, grouped ? "Ungrouped" : `Grouped ${selected.length} items`);
  };
  const setLayout = (next: SlideLayout) => {
    if (!storedSlide) return;
    void edits.edit([{ op: "set", path: pointer("slides", index), value: applyLayout(storedSlide, next) }], target, `Layout: ${LAYOUTS.find((l) => l.value === next)?.label}`);
  };
  const askAt = (icon: string, label: string) => {
    const r = report(selected.length ? selected : slide ? slide.elements.map((e) => e.element_id) : []);
    if (r) region.ask({ ...r, icon, label: `Slide ${index + 1} · ${label}` });
  };
  const slideOps = (op: "new" | "duplicate" | "delete", at: number) => {
    if (op === "delete" && body.slides.length > 1) void edits.edit([{ op: "remove", path: pointer("slides", at) }], `Slide ${at + 1}`, "Deleted a slide");
    if (op === "new") void edits.edit([{ op: "insert", path: pointer("slides", at + 1), value: blankSlide() }], `Slide ${at + 2}`, "Added a slide");
    if (op === "duplicate") {
      const copy = structuredClone(body.slides[at]);
      copy.slide_id = newId("s");
      copy.elements = copy.elements.map((e) => ({ ...e, element_id: newId("e") }));
      void edits.edit([{ op: "insert", path: pointer("slides", at + 1), value: copy }], `Slide ${at + 2}`, "Duplicated a slide");
    }
  };

  const selectedChart = slide?.elements.find((e): e is ChartElement => e.type === "chart" && (selected.includes(e.element_id) || moving.has(e.element_id)));
  const bindings = revision.content.bindings;

  const elementRect = (el: SlideElement): Rect => {
    if (drag?.ids.includes(el.element_id)) {
      return drag.resize ? resized(drag.resize.base, drag.resize.handle, drag.dx, drag.dy) : { x: el.x + drag.dx, y: el.y + drag.dy, w: el.w, h: el.h };
    }
    return el;
  };
  const changedIds = new Set<string>();
  if (beforeSlide && slide) for (const el of slide.elements) {
    const old = beforeSlide.elements.find((e) => e.element_id === el.element_id);
    if (!old || JSON.stringify(old) !== JSON.stringify(el)) changedIds.add(el.element_id);
  }

  const notes = (
    <div className={cn("flex shrink-0 flex-col gap-1 border-t border-border bg-surface px-3.5 py-2", propsOpen ? "h-[74px]" : "h-[60px]")}>
      <span className="type-caption text-muted-foreground">Speaker notes</span>
      <textarea key={`${slide?.slide_id}:${slide?.notes}`} aria-label="Speaker notes" defaultValue={slide?.notes ?? ""} readOnly={readOnly} rows={2}
        onBlur={(e) => { if (slide && e.target.value !== storedSlide?.notes) void edits.edit([{ op: "set", path: pointer("slides", index, "notes"), value: e.target.value }], target, "Edited speaker notes"); }}
        className="min-h-0 flex-1 resize-none bg-transparent type-body text-ink-secondary outline-none placeholder:text-disabled" placeholder="Add notes for the presenter" />
    </div>
  );

  const stageView = (
    <div ref={stage} className="relative min-h-0 min-w-0 flex-1 overflow-hidden bg-muted" tabIndex={-1} onKeyDown={onKeyDown}
      onPointerDown={onStageDown} onWheel={following ? onStopFollowing : undefined}>
      {slide && stageSize.w > 0 && (
        <div className="absolute rounded-[4px] bg-surface shadow-(--shadow-surface)" aria-label={`Slide ${index + 1}`} role="group"
          style={{ left: slideX, top: slideY, width: slideW, height: slideH }}>
          {slide.elements.map((el) => {
            if (moving.has(el.element_id)) return null;
            const r = elementRect(el);
            return (
              <div key={el.element_id} className={cn("absolute", !readOnly && "cursor-move")}
                style={{ left: r.x * s, top: r.y * s, width: r.w * s, height: r.h * s }}
                onPointerDown={(e) => onElementDown(e, el)}
                onDoubleClick={() => { if (!readOnly && el.type === "text") setEditingText(el.element_id); }}>
                <ElementView el={el} scale={s} theme={after.theme} editing={editingText === el.element_id}
                  onText={(text) => { setEditingText(null); if (el.type === "text" && text !== el.text) void edits.edit([{ op: "set", path: elPath(el.element_id, "text"), value: text }], target, "Edited text"); }} />
                {changedIds.has(el.element_id) && !moving.size && <DashedBox x={-1} y={-1} width={r.w * s + 2} height={r.h * s + 2} dash={[4, 3]} />}
              </div>
            );
          })}
          {/* Astro moving an element: guides, the target position and the element on the pointer. */}
          {[...moving.entries()].map(([id, m]) => {
            const el = slide.elements.find((e) => e.element_id === id)!;
            const t = { x: el.x * s, y: el.y * s, w: el.w * s, h: el.h * s };
            const g = { x: m.rect.x * s, y: m.rect.y * s, w: m.rect.w * s, h: m.rect.h * s };
            const tone = toneOf(m.cursor.actor, m.cursor.tone);
            return (
              <div key={id} className="pointer-events-none absolute inset-0">
                <span className="absolute top-0 h-full w-px bg-chart-5" style={{ left: Math.round(t.x) - 2 }} />
                <span className="absolute left-0 h-px w-full bg-chart-5" style={{ top: Math.round(t.y) }} />
                <DashedBox x={t.x} y={t.y} width={t.w} height={t.h} dash={[5, 4]} strokeWidth={1.5} radius={3} />
                <span className="absolute type-caption text-lake" style={{ left: t.x, top: t.y + t.h + 6 }}>Snaps to the {t.x > slideW / 2 - 8 ? "right" : "left"} column</span>
                <div className="absolute" style={{ left: g.x, top: g.y, width: g.w, height: g.h }}>
                  <ElementView el={el} scale={s} theme={after.theme} editing={false} ghost />
                </div>
                <svg aria-hidden className="absolute overflow-visible" style={{ left: g.x, top: g.y }} width={g.w} height={g.h}>
                  <rect x={0} y={0} width={g.w} height={g.h} className="fill-none stroke-lake" strokeWidth={1.5} />
                </svg>
                {HANDLES.map(([hx, hy], k) => <span key={k} className="absolute size-[7px] border border-lake bg-surface" style={{ left: g.x + hx * g.w - 3.5, top: g.y + hy * g.h - 3.5 }} />)}
                <LiveCursor at={[m.at[0] * s, m.at[1] * s]} tone={tone} label={m.cursor.label} astro trail={(trails.current.get(m.cursor.label) ?? []).map((p) => [p[0] * s, p[1] * s] as Point)} />
              </div>
            );
          })}
          {/* The person's selection: box and 8 handles on a single item. */}
          {!readOnly && selected.map((id) => {
            const el = slide.elements.find((e) => e.element_id === id);
            if (!el) return null;
            const r = elementRect(el);
            return (
              <div key={`sel-${id}`} className="pointer-events-none absolute" style={{ left: r.x * s, top: r.y * s, width: r.w * s, height: r.h * s }}>
                <span className="absolute inset-0 border-[1.5px] border-lake" />
                {selected.length === 1 && HANDLES.map((h, k) => (
                  <span key={k} onPointerDown={(e) => onHandleDown(e, el, h)}
                    className="pointer-events-auto absolute size-[7px] cursor-nwse-resize border border-lake bg-surface"
                    style={{ left: h[0] * r.w * s - 3.5, top: h[1] * r.h * s - 3.5 }} />
                ))}
              </div>
            );
          })}
          {marquee && <DashedBox x={marquee.x * s} y={marquee.y * s} width={marquee.w * s} height={marquee.h * s} dash={[5, 4]} strokeWidth={1.5} fillClass="fill-lake/[0.06]" />}
        </div>
      )}
      {!slide && <p className="p-6 type-body text-muted-foreground">This deck has no slides yet.</p>}
    </div>
  );

  return (
    <div ref={root} className="relative flex min-h-0 flex-1 flex-col" data-artifact-editor="slides">
      {!readOnly && (
        <EditorToolbar right={<Button type="button" variant="secondary" size="sm" onClick={() => setPresenting(true)}><Play />Present</Button>}>
          <ToolButton icon={Undo2} label="Undo" onClick={() => void edits.undo()} />
          <ToolButton icon={Redo2} label="Redo" onClick={() => void edits.redo()} />
          <ToolDivider />
          <ToolSelect label="Slide layout" value={slide?.layout ?? "title"} options={LAYOUTS} onChange={setLayout} />
          <ToolDivider />
          <ToolButton icon={Type} label="Add text" onClick={() => addElement({ element_id: newId("e"), type: "text", role: "body", text: "Text", x: 80, y: 420, w: 300, h: 30 })} />
          <ToolButton icon={ImagePlus} label="Ask Astro for an image" onClick={() => askAt("image", "image")} />
          <ToolButton icon={Shapes} label="Add a shape" onClick={() => addElement({ element_id: newId("e"), type: "shape", shape: "rect", x: 400, y: 220, w: 160, h: 100 })} />
          <ToolButton icon={ChartColumn} label="Ask Astro for a chart" onClick={() => askAt("chart-column", "chart")} />
          <ToolButton icon={Table} label="Add a table" onClick={() => addElement({ element_id: newId("e"), type: "table", rows: [["", ""], ["", ""], ["", ""]], x: 300, y: 200, w: 360, h: 120 })} />
          <ToolDivider />
          <ToolButton icon={BringToFront} label="Bring to front" onClick={() => reorder(true)} />
          <ToolButton icon={SendToBack} label="Send to back" onClick={() => reorder(false)} />
          <ToolButton icon={Group} label="Group" onClick={group} />
        </EditorToolbar>
      )}
      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex min-h-0 flex-1">
            <nav aria-label="Slides" className="flex shrink-0 flex-col gap-2.5 overflow-hidden border-r border-border bg-subtle p-3" style={{ width: RAIL_W }}>
              {after.slides.map((sl, i) => (
                <ContextMenu key={sl.slide_id}>
                  <ContextMenuTrigger asChild disabled={readOnly}>
                    <button type="button" aria-label={`Slide ${i + 1}`} aria-current={i === index ? "true" : undefined}
                      onClick={() => { setCurrent(i); setSelected([]); if (following) onStopFollowing(); }}
                      className="flex shrink-0 items-start gap-1.5 rounded-[4px] text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
                      <span className={cn("w-2.5 type-caption", i === index ? "text-lake" : "text-muted-foreground")}>{i + 1}</span>
                      <span className={cn("relative h-[52px] w-[92px] overflow-hidden rounded-[4px] border bg-surface", i === index ? "border-lake ring-1 ring-inset ring-lake" : "border-border")}>
                        <Thumbnail slide={sl} astro={i === astroSlide && Boolean(activity)} />
                      </span>
                    </button>
                  </ContextMenuTrigger>
                  <ContextMenuContent>
                    <ContextMenuItem onSelect={() => slideOps("new", i)}>New slide after</ContextMenuItem>
                    <ContextMenuItem onSelect={() => slideOps("duplicate", i)}>Duplicate</ContextMenuItem>
                    <ContextMenuSeparator />
                    <ContextMenuItem variant="destructive" disabled={after.slides.length < 2} onSelect={() => slideOps("delete", i)}>Delete slide</ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
              ))}
            </nav>
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              {stageView}
              {propsOpen && notes}
            </div>
          </div>
          {!propsOpen && notes}
        </div>
        {propsOpen && (
          <aside aria-label="Properties" className="flex shrink-0 flex-col gap-3 overflow-hidden border-l border-border p-3" style={{ width: PROPS_W }}>
            <span className="type-caption-medium text-foreground">Layout</span>
            <div className="flex w-[172px] flex-wrap gap-x-1.5 gap-y-2.5">
              {LAYOUTS.map((l) => (
                <button key={l.value} type="button" aria-pressed={slide.layout === l.value} onClick={() => setLayout(l.value)}
                  className={cn("flex h-14 w-[83px] flex-col gap-[3px] rounded-[6px] border bg-surface p-[5px] text-left outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    slide.layout === l.value ? "border-lake ring-1 ring-inset ring-lake" : "border-border")}>
                  <MiniLayout layout={l.value} />
                  <span className={cn("type-caption", slide.layout === l.value ? "text-lake-strong" : "text-ink-secondary")}>{l.label}</span>
                </button>
              ))}
            </div>
            <span className="type-caption-medium text-foreground">Theme</span>
            <div className="flex gap-1.5">
              {THEMES.map((t) => (
                <button key={t.value} type="button" aria-label={`${t.label} theme`} aria-pressed={after.theme === t.value}
                  onClick={() => { if (after.theme !== t.value) void edits.edit([{ op: "set", path: "/theme", value: t.value }], "Deck", `Theme: ${t.label}`); }}
                  className={cn("flex h-7 w-[50px] items-center justify-center gap-[3px] rounded-[6px] border outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    after.theme === t.value ? "border-lake ring-1 ring-inset ring-lake" : "border-border")}>
                  {t.dots.map((d) => <span key={d} className={cn("size-3 rounded-full", d)} />)}
                </button>
              ))}
            </div>
            {selectedChart && (() => {
              const id = selectedChart.element_id;
              const measure = selectedChart.chart.encoding.kind === "cartesian" || selectedChart.chart.encoding.kind === undefined
                ? (selectedChart.chart.encoding as { measures: { format?: { decimals?: number } }[] }).measures[0] : undefined;
              const decimals = String(measure?.format?.decimals ?? 1);
              const unit = selectedChart.unit ?? "Value";
              const binding = bindings.find((b) => b.binding_id === selectedChart.binding_id);
              return (
                <>
                  <span className="type-caption-medium text-foreground">Chart</span>
                  <Field label="Type" value={selectedChart.chart.visual}
                    options={[{ value: "bar", label: "Bar" }, { value: "line", label: "Line" }, { value: "area", label: "Area" }]}
                    onChange={(v) => void edits.edit([{ op: "set", path: elPath(id, "chart", "visual"), value: v }], target, "Changed the chart type")} />
                  <Field label="Data" value={selectedChart.binding_id} options={binding ? [{ value: binding.binding_id, label: binding.source.label }] : []}
                    action={{ label: "Ask Astro to use other data…", run: () => askAt("database", "chart data") }} />
                  <Field label="Highlight" value={selectedChart.highlight ?? ""}
                    options={[{ value: "", label: "None" }, ...(selectedChart.highlight ? [{ value: selectedChart.highlight, label: selectedChart.highlight }] : [])]}
                    onChange={(v) => void edits.edit([{ op: "set", path: elPath(id, "highlight"), value: v || null }], target, v ? `Highlighted ${v}` : "Removed the highlight")} />
                  <Field label="Labels" value={decimals}
                    options={[0, 1, 2].map((d) => ({ value: String(d), label: `${unit}, ${d === 0 ? "no decimals" : d === 1 ? "1 decimal" : `${d} decimals`}` }))}
                    onChange={(v) => void edits.edit([{ op: "set", path: elPath(id, "chart", "encoding", "measures", 0, "format", "decimals"), value: Number(v) }], target, "Changed the labels")} />
                  <Button type="button" variant="ghost" size="sm" className="self-start"
                    onClick={() => void queryClient.invalidateQueries({ queryKey: ["native-dataviz", "chart-data"] })}>
                    <RefreshCw />Refresh data
                  </Button>
                </>
              );
            })()}
          </aside>
        )}
      </div>
      {presenting && <Present slides={after.slides} theme={after.theme} start={index} onClose={() => setPresenting(false)} />}
    </div>
  );
}

function resized(base: Rect, [hx, hy]: [number, number], dx: number, dy: number): Rect {
  let { x, y, w, h } = base;
  if (hx === 0) { x += dx; w -= dx; } else if (hx === 1) w += dx;
  if (hy === 0) { y += dy; h -= dy; } else if (hy === 1) h += dy;
  return { x: w < 20 ? base.x + base.w - 20 : x, y: h < 12 ? base.y + base.h - 12 : y, w: Math.max(20, w), h: Math.max(12, h) };
}
