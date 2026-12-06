/**
 * Whiteboard artifact editor (AR6, AR9e). Geometry follows `studio_art.mjs`
 * `arBoard` and `arRegionBoard`: a dotted bg/subtle board (2 px dots every
 * 32), a floating tool palette at (226, 14) with 30 px tools, sketched
 * shapes with a 1.4 px ink outline, 150 × 104 sticky notes, the zoom control
 * at the bottom left and undo / redo at the bottom right.
 *
 * Astro's drawing streams as a cursor on the path it is adding: the line runs
 * from the path's start to Astro's pen tip, lake and without a head, until
 * the change lands. Shapes a pending change touches get a dashed lake outline.
 */
import {
  Circle, Diamond, Eraser, Hand, ImagePlus, Lock, LockOpen, ArrowRight, Minus, MousePointer2, PenTool, Plus, Redo2,
  Square, SquareDashedMousePointer, StickyNote, Type, Undo2, type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { ArtifactCursor, ArtifactEditorProps, ArtifactRegion, BodyPatch } from "../../editor-contract";
import { DashedBox, LiveCursor, Pointer, NameTag, toneOf, type Point } from "../shared/collab";
import { pendingViews, pointer } from "../shared/patch";
import { useEdits } from "../shared/use-edits";
import {
  boardBody, boundsOf, hits, inside, isPath, newShapeId, shapeCount,
  type BoardShape, type Box, type PathShape, type Pt, type Tone,
} from "./model";

type Props = ArtifactEditorProps<"whiteboard">;
type Tool = "select" | "area" | "hand" | "rect" | "ellipse" | "diamond" | "arrow" | "line" | "pen" | "text" | "sticky" | "image" | "eraser";

const DOT = 32;
const FILL: Record<Tone, string> = {
  lake: "fill-tile-lake-bg", green: "fill-tile-green-bg", rose: "fill-tile-rose-bg", slate: "fill-tile-slate-bg",
  amber: "fill-tile-amber-bg", teal: "fill-tile-teal-bg", none: "fill-none",
};
const STICKY: Record<Tone, string> = {
  lake: "bg-tile-lake-bg", green: "bg-tile-green-bg", rose: "bg-tile-rose-bg", slate: "bg-tile-slate-bg",
  amber: "bg-tile-amber-bg", teal: "bg-tile-teal-bg", none: "bg-surface",
};
const TOOLS: Record<Tool, { icon: LucideIcon; label: string }> = {
  select: { icon: MousePointer2, label: "Select" },
  area: { icon: SquareDashedMousePointer, label: "Mark an area for Astro" },
  hand: { icon: Hand, label: "Pan" },
  rect: { icon: Square, label: "Rectangle" },
  ellipse: { icon: Circle, label: "Ellipse" },
  diamond: { icon: Diamond, label: "Decision" },
  arrow: { icon: ArrowRight, label: "Arrow" },
  line: { icon: Minus, label: "Line" },
  pen: { icon: PenTool, label: "Pen" },
  text: { icon: Type, label: "Text" },
  sticky: { icon: StickyNote, label: "Sticky note" },
  image: { icon: ImagePlus, label: "Ask Astro for an image" },
  eraser: { icon: Eraser, label: "Eraser" },
};
/** AR6: the full palette and the board lock. AR9e: while an area is marked, the palette leads with Mark an area. */
const BOARD_TOOLS: Tool[] = ["select", "hand", "rect", "ellipse", "diamond", "arrow", "line", "pen", "text", "sticky", "image", "eraser"];
const AREA_TOOLS: Tool[] = ["select", "area", "hand", "rect", "ellipse", "diamond", "arrow", "pen", "text", "sticky", "eraser"];

const fmt = (n: number) => +n.toFixed(1);
function arrowHead(a: Pt, b: Pt): string {
  const ang = Math.atan2(b[1] - a[1], b[0] - a[0]), L = 9;
  const p1 = [b[0] - L * Math.cos(ang - 0.45), b[1] - L * Math.sin(ang - 0.45)], p2 = [b[0] - L * Math.cos(ang + 0.45), b[1] - L * Math.sin(ang + 0.45)];
  return `M${fmt(p1[0])} ${fmt(p1[1])}L${b[0]} ${b[1]}L${fmt(p2[0])} ${fmt(p2[1])}`;
}
const polyline = (pts: readonly Pt[]) => pts.map((p, i) => `${i ? "L" : "M"}${fmt(p[0])} ${fmt(p[1])}`).join("");

type Shift = { ids: string[]; dx: number; dy: number } | null;
/** A shape moved with the dragged ones; arrows keep their attached ends on a moved shape. */
function shifted(s: BoardShape, d: Shift): BoardShape {
  if (!d) return s;
  const { dx, dy } = d;
  if (d.ids.includes(s.shape_id)) {
    return isPath(s)
      ? { ...s, points: s.points.map(([x, y]) => [x + dx, y + dy] as Pt), label: s.label ? { ...s.label, x: s.label.x + dx, y: s.label.y + dy } : s.label }
      : { ...s, x: s.x + dx, y: s.y + dy };
  }
  if ((s.type === "arrow" || s.type === "line") && ((s.from && d.ids.includes(s.from)) || (s.to && d.ids.includes(s.to)))) {
    const pts = s.points.map((p) => [...p] as Pt);
    if (s.from && d.ids.includes(s.from)) pts[0] = [pts[0][0] + dx, pts[0][1] + dy];
    if (s.to && d.ids.includes(s.to)) { const k = pts.length - 1; pts[k] = [pts[k][0] + dx, pts[k][1] + dy]; }
    return { ...s, points: pts };
  }
  return s;
}

/** A box shape's sketched outline, drawn in its own box (0, 0, w, h). */
function Outline({ shape }: { shape: Extract<BoardShape, { type: "rect" | "ellipse" | "diamond" }> }) {
  const { w, h } = shape;
  const fill = FILL[shape.fill] ?? FILL.none;
  return (
    <svg aria-hidden className="pointer-events-none absolute inset-0 overflow-visible" width={w} height={h}>
      {shape.type === "rect" && (
        <>
          <path d={`M2 0L${w - 1} 2L${w + 1} ${h - 2}L-1 ${h + 1}Z`} className={cn(fill, "stroke-foreground")} strokeWidth={1.4} />
          <path d={`M-2 3L${w + 1} -1M${w - 2} ${h + 2}L3 ${h - 1}`} className="fill-none stroke-ink-secondary" strokeWidth={0.8} />
        </>
      )}
      {shape.type === "diamond" && (
        <path d={`M${w / 2} 0L${w + 2} ${h / 2 + 1}L${w / 2 - 1} ${h + 1}L0 ${h / 2 - 1}Z`} className={cn(fill, "stroke-foreground")} strokeWidth={1.4} />
      )}
      {shape.type === "ellipse" && <ellipse cx={w / 2} cy={h / 2} rx={w / 2} ry={h / 2} className={cn(fill, "stroke-foreground")} strokeWidth={1.4} />}
    </svg>
  );
}

function PathView({ shape, pending }: { shape: PathShape; pending: boolean }) {
  const pts = shape.points;
  if (pts.length < 2) return null;
  return (
    <>
      <path d={polyline(pts)} className={cn("fill-none", pending ? "stroke-lake" : "stroke-foreground")} strokeWidth={shape.type === "pen" ? 1.8 : 1.4}
        strokeLinecap="round" strokeLinejoin="round" />
      {shape.type === "arrow" && <path d={arrowHead(pts[pts.length - 2], pts[pts.length - 1])} className={cn("fill-none", pending ? "stroke-lake" : "stroke-foreground")} strokeWidth={1.4} />}
    </>
  );
}

function Tool({ tool, active, disabled, onClick }: { tool: Tool; active: boolean; disabled?: boolean; onClick: () => void }) {
  const { icon: Icon, label } = TOOLS[tool];
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" aria-label={label} aria-pressed={active} disabled={disabled} onClick={onClick}
          className={cn("flex size-[30px] shrink-0 items-center justify-center rounded-[7px] outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40",
            active ? "bg-lake-subtle text-lake" : "text-ink-secondary hover:bg-subtle")}>
          <Icon aria-hidden className="size-[15px]" />
        </button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

export function WhiteboardEditor(props: Props) {
  const { revision, readOnly, region, onSelectionChange, onProposeChange, changes, cursors, following, onStopFollowing, viewer, layout } = props;
  const phone = layout === "phone";
  const body = useMemo(() => boardBody(revision.content), [revision.content]);
  const { before, after } = useMemo(() => {
    const v = pendingViews(revision.content.body, changes);
    return { before: boardBody({ body: v.before }), after: boardBody({ body: v.after }) };
  }, [revision.content.body, changes]);
  const edits = useEdits("whiteboard", revision.content.body, onProposeChange);
  const root = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [tool, setTool] = useState<Tool>(() => (region.region ? "area" : "select"));
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<Pt>([0, 0]);
  const [selected, setSelected] = useState<string[]>([]);
  const [drag, setDrag] = useState<{ ids: string[]; dx: number; dy: number } | null>(null);
  const [draft, setDraft] = useState<BoardShape | null>(null);
  const [marquee, setMarquee] = useState<Box | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const trails = useRef(new Map<string, Point[]>());
  const last = useRef(new Map<string, Point>());
  const locked = Boolean(body.locked);
  const canEdit = !readOnly && !locked;
  const areaMode = region.marking || Boolean(region.region) || tool === "area";

  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const toScreen = useCallback((x: number, y: number): Point => [pan[0] + x * zoom, pan[1] + y * zoom], [pan, zoom]);
  const toBoard = (event: { clientX: number; clientY: number }): Pt => {
    const box = root.current!.getBoundingClientRect();
    return [(event.clientX - box.left - pan[0]) / zoom, (event.clientY - box.top - pan[1]) / zoom];
  };
  const index = (id: string) => body.shapes.findIndex((s) => s.shape_id === id);
  const shapeAt = (x: number, y: number) => [...after.shapes].reverse().find((s) => hits(boundsOf(s), x, y));
  const screenBox = useCallback((b: Box) => {
    const [x, y] = toScreen(b.x, b.y);
    return { x, y, width: b.w * zoom, height: b.h * zoom };
  }, [toScreen, zoom]);
  const unionOf = (shapes: BoardShape[]): Box => {
    const bs = shapes.map(boundsOf);
    const x = Math.min(...bs.map((b) => b.x)), y = Math.min(...bs.map((b) => b.y));
    return { x, y, w: Math.max(...bs.map((b) => b.x + b.w)) - x, h: Math.max(...bs.map((b) => b.y + b.h)) - y };
  };

  const report = useCallback((ids: string[]): ArtifactRegion | null => {
    const shapes = after.shapes.filter((s) => ids.includes(s.shape_id));
    if (!shapes.length) { onSelectionChange(null); return null; }
    const r: ArtifactRegion = {
      anchor: { type: "elements", container: null, element_ids: ids }, label: "Selection", detail: shapeCount(ids.length),
      icon: "square-dashed-mouse-pointer", rect: screenBox(unionOf(shapes)),
    };
    onSelectionChange({ region: r, summary: null });
    return r;
     
  }, [after.shapes, onSelectionChange, screenBox]);
  useEffect(() => { report(selected); }, [selected, report]);

  // Astro's pointer positions, for the dotted trail (AR0 §2).
  const astroPoints = cursors.filter((c) => c.anchor.type === "area");
  const trailKey = astroPoints.map((c) => (c.anchor.type === "area" ? `${c.label}:${c.anchor.x},${c.anchor.y}` : "")).join("|");
  useEffect(() => {
    for (const c of astroPoints) {
      if (c.anchor.type !== "area" || c.actor.type !== "astro") continue;
      const p: Point = [c.anchor.x, c.anchor.y];
      const prev = last.current.get(c.label);
      if (prev && (prev[0] !== p[0] || prev[1] !== p[1])) trails.current.set(c.label, [...(trails.current.get(c.label) ?? []), prev].slice(-2));
      last.current.set(c.label, p);
    }
    // Following: keep Astro's pen in view.
    const astro = astroPoints.find((c) => c.actor.type === "astro");
    if (following && astro?.anchor.type === "area" && size.w) {
      const [sx, sy] = toScreen(astro.anchor.x, astro.anchor.y);
      if (sx < 40 || sy < 70 || sx > size.w - 40 || sy > size.h - 60) setPan([size.w / 2 - astro.anchor.x * zoom, size.h / 2 - astro.anchor.y * zoom]);
    }
     
  }, [trailKey, following]);

  // Paths Astro is drawing right now: drawn to its pen, not to their end.
  const drawing = new Map<string, ArtifactCursor>();
  for (const c of cursors) {
    if (c.actor.type !== "astro" || c.anchor.type !== "area") continue;
    const id = c.anchor.element_ids[0];
    const s = id ? after.shapes.find((x) => x.shape_id === id) : undefined;
    if (s && isPath(s)) drawing.set(id, c);
  }
  const changed = new Set<string>();
  for (const s of after.shapes) {
    const old = before.shapes.find((x) => x.shape_id === s.shape_id);
    if (!old || JSON.stringify(old) !== JSON.stringify(s)) changed.add(s.shape_id);
  }

  const commitMove = (ids: string[], dx: number, dy: number) => {
    const d = { ids, dx, dy };
    const patches: BodyPatch[] = [];
    body.shapes.forEach((s, i) => {
      const next = shifted(s, d);
      if (next === s) return;
      if (isPath(next)) {
        patches.push({ op: "set", path: pointer("shapes", i, "points"), value: next.points.map(([x, y]) => [Math.round(x), Math.round(y)]) });
        if (ids.includes(s.shape_id) && next.label) patches.push({ op: "set", path: pointer("shapes", i, "label"), value: { ...next.label, x: Math.round(next.label.x), y: Math.round(next.label.y) } });
      } else {
        patches.push({ op: "set", path: pointer("shapes", i, "x"), value: Math.round(next.x) }, { op: "set", path: pointer("shapes", i, "y"), value: Math.round(next.y) });
      }
    });
    void edits.edit(patches, shapeCount(ids.length), ids.length > 1 ? `Moved ${ids.length} shapes` : "Moved a shape");
  };

  const add = (shape: BoardShape) => {
    void edits.edit([{ op: "insert", path: pointer("shapes", "-"), value: shape }], null, shape.type === "sticky" ? "Added a sticky note" : `Added ${shape.type === "text" ? "text" : `a ${shape.type}`}`);
    setSelected([shape.shape_id]);
    setTool("select");
    if (shape.type === "text" || shape.type === "sticky") setEditing(shape.shape_id);
  };
  const remove = (ids: string[]) => {
    const order = ids.map(index).filter((i) => i >= 0).sort((a, b) => b - a);
    if (order.length) void edits.edit(order.map((i) => ({ op: "remove", path: pointer("shapes", i) })), shapeCount(order.length), order.length > 1 ? `Deleted ${order.length} shapes` : "Deleted a shape");
    setSelected([]);
  };

  const markArea = (b: Box, final: boolean) => {
    const ids = after.shapes.filter((s) => inside(b, boundsOf(s))).map((s) => s.shape_id);
    region.mark({
      anchor: { type: "area", container: null, x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.w), height: Math.round(b.h), element_ids: ids },
      label: "Area", detail: ids.length ? shapeCount(ids.length) : null, icon: "square-dashed-mouse-pointer", rect: screenBox(b),
    }, { final });
  };

  const onBoardDown = (event: ReactPointerEvent) => {
    if (event.button !== 0 || !root.current || editing) return;
    if ((event.target as HTMLElement).closest("[data-board-chrome]")) return;
    if (following) onStopFollowing();
    const start = toBoard(event);
    const x0 = event.clientX, y0 = event.clientY;
    const active: Tool = readOnly ? "hand" : region.marking ? "area" : tool;
    const listen = (move: (e: PointerEvent) => void, up: (e: PointerEvent) => void) => {
      const done = (e: PointerEvent) => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", done); up(e); };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", done);
    };
    const boxTo = (e: PointerEvent): Box => { const [ex, ey] = toBoard(e); return { x: Math.min(start[0], ex), y: Math.min(start[1], ey), w: Math.abs(ex - start[0]), h: Math.abs(ey - start[1]) }; };

    if (active === "hand") {
      const p0 = pan;
      listen((e) => setPan([p0[0] + e.clientX - x0, p0[1] + e.clientY - y0]), () => {});
      return;
    }
    if (active === "area" || (active === "select" && !shapeAt(...start))) {
      if (active === "select") setSelected(event.shiftKey ? selected : []);
      listen((e) => { const b = boxTo(e); setMarquee(b); if (active === "area") markArea(b, false); }, (e) => {
        setMarquee(null);
        const b = boxTo(e);
        if (b.w * zoom < 4 && b.h * zoom < 4) return;
        if (active === "area") markArea(b, true);
        else setSelected(after.shapes.filter((s) => inside(b, boundsOf(s))).map((s) => s.shape_id));
      });
      return;
    }
    if (!canEdit) return;
    if (active === "select") {
      const hit = shapeAt(...start)!;
      const ids = event.shiftKey ? [...new Set([...selected, hit.shape_id])] : selected.includes(hit.shape_id) ? selected : [hit.shape_id];
      setSelected(ids);
      listen((e) => setDrag({ ids, dx: (e.clientX - x0) / zoom, dy: (e.clientY - y0) / zoom }), (e) => {
        setDrag(null);
        const dx = (e.clientX - x0) / zoom, dy = (e.clientY - y0) / zoom;
        if (Math.abs(dx) + Math.abs(dy) > 2 / zoom) commitMove(ids, dx, dy);
      });
      return;
    }
    if (active === "eraser") { const hit = shapeAt(...start); if (hit) remove([hit.shape_id]); return; }
    if (active === "image") { askImage(); return; }
    const id = newShapeId();
    if (active === "sticky") { add({ shape_id: id, type: "sticky", x: Math.round(start[0]), y: Math.round(start[1]), w: 150, h: 104, fill: "amber", text: "", author: viewer.display_name.split(" ")[0] }); return; }
    if (active === "text") { add({ shape_id: id, type: "text", x: Math.round(start[0]), y: Math.round(start[1]), w: 160, h: 24, text: "Text" }); return; }
    if (active === "rect" || active === "ellipse" || active === "diamond") {
      const base = active === "diamond" ? { w: 160, h: 96 } : { w: 140, h: 60 };
      listen((e) => { const b = boxTo(e); setDraft({ shape_id: id, type: active, ...b, fill: "lake", text: "" }); }, (e) => {
        setDraft(null);
        const b = boxTo(e);
        const big = b.w * zoom > 8 && b.h * zoom > 8;
        add({ shape_id: id, type: active, fill: active === "diamond" ? "green" : "lake", text: "",
          ...(big ? { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.w), h: Math.round(b.h) } : { x: Math.round(start[0] - base.w / 2), y: Math.round(start[1] - base.h / 2), ...base }) });
      });
      return;
    }
    // Arrow, line and pen: drag a path. Arrows and lines attach to the shapes at their ends.
    const pts: Pt[] = [start];
    listen((e) => {
      const p = toBoard(e);
      if (active === "pen") pts.push(p); else pts[1] = p;
      setDraft({ shape_id: id, type: active as "arrow" | "line" | "pen", points: [...pts] });
    }, () => {
      setDraft(null);
      if (pts.length < 2) return;
      const rounded = pts.map(([x, y]) => [Math.round(x), Math.round(y)] as Pt);
      const ends = active === "pen" ? {} : { from: shapeAt(...pts[0])?.shape_id ?? null, to: shapeAt(...pts[pts.length - 1])?.shape_id ?? null };
      add({ shape_id: id, type: active as "arrow" | "line" | "pen", points: rounded, ...ends });
    });
  };

  const askImage = () => {
    const r = report(selected) ?? report(after.shapes.map((s) => s.shape_id));
    if (r) region.ask({ ...r, icon: "image", label: "Image" });
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (!canEdit || editing || !selected.length) return;
    const step = event.shiftKey ? 10 : 1;
    const arrows: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    if (arrows[event.key]) { event.preventDefault(); commitMove(selected, ...arrows[event.key]); }
    if (event.key === "Delete" || event.key === "Backspace") { event.preventDefault(); remove(selected); }
    if (event.key === "Escape") setSelected([]);
  };
  const setText = (id: string, text: string) => {
    setEditing(null);
    const s = body.shapes[index(id)];
    if (!s || isPath(s) || s.text === text) return;
    void edits.edit([{ op: "set", path: pointer("shapes", index(id), "text"), value: text }], null, "Edited text");
  };

  const zoomBy = (factor: number) => {
    const next = Math.min(4, Math.max(0.25, Math.round(zoom * factor * 4) / 4));
    const cx = size.w / 2, cy = size.h / 2;
    setPan([cx - ((cx - pan[0]) / zoom) * next, cy - ((cy - pan[1]) / zoom) * next]);
    setZoom(next);
  };

  const shapes = after.shapes.map((x) => shifted(x, drag));
  const boxes = shapes.filter((s): s is Exclude<BoardShape, PathShape> => !isPath(s));
  const paths = shapes.filter(isPath);
  const chromeTop = Math.min(590, Math.max(60, size.h - 50));
  const palette = areaMode ? AREA_TOOLS : BOARD_TOOLS;

  return (
    <div ref={root} data-artifact-editor="whiteboard" tabIndex={-1} onKeyDown={onKeyDown} onPointerDown={onBoardDown}
      onWheel={(e) => {
        if (following) onStopFollowing();
        if (e.ctrlKey || e.metaKey) zoomBy(e.deltaY < 0 ? 1.25 : 0.8);
        else setPan(([x, y]) => [x - e.deltaX, y - e.deltaY]);
      }}
      className={cn("relative min-h-0 flex-1 touch-none overflow-hidden bg-subtle outline-none",
        readOnly ? "cursor-grab" : tool === "hand" ? "cursor-grab" : tool === "select" ? "cursor-default" : "cursor-crosshair")}>
      <svg aria-hidden className="pointer-events-none absolute inset-0 size-full">
        <defs>
          <pattern id="board-dots" width={DOT * zoom} height={DOT * zoom} patternUnits="userSpaceOnUse"
            x={pan[0] % (DOT * zoom)} y={pan[1] % (DOT * zoom)}>
            <rect x={12 * zoom} y={12 * zoom} width={2} height={2} rx={1} className="fill-input" />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill="url(#board-dots)" />
      </svg>

      <div role="group" aria-label="Board" className="absolute top-0 left-0 origin-top-left" style={{ transform: `translate(${pan[0]}px, ${pan[1]}px) scale(${zoom})` }}>
        {boxes.map((s) => (
          s.type === "sticky" ? (
            <div key={s.shape_id} data-shape={s.shape_id} onDoubleClick={() => canEdit && setEditing(s.shape_id)}
              className={cn("absolute flex flex-col gap-1.5 p-2.5 text-foreground shadow-(--shadow-surface)", STICKY[s.fill] ?? STICKY.amber)}
              style={{ left: s.x, top: s.y, width: s.w, minHeight: s.h }}>
              <p className="type-body whitespace-pre-line">{s.text}</p>
              <span className="mt-auto truncate type-caption text-muted-foreground">{s.author}</span>
            </div>
          ) : (
            <div key={s.shape_id} data-shape={s.shape_id} onDoubleClick={() => canEdit && setEditing(s.shape_id)}
              className={cn("absolute flex items-center justify-center", s.type === "text" && "justify-start")}
              style={{ left: s.x, top: s.y, width: s.w, height: s.h }}>
              {s.type !== "text" && <Outline shape={s} />}
              <p className={cn("relative type-body whitespace-pre-line text-foreground", s.type === "text" ? "text-left" : "text-center", s.type === "diamond" && "px-2.5")}>{s.text}</p>
            </div>
          )
        ))}
        <svg aria-hidden className="pointer-events-none absolute top-0 left-0 overflow-visible" width={1} height={1}>
          {paths.map((s) => {
            const astro = drawing.get(s.shape_id);
            if (!astro || astro.anchor.type !== "area") return <PathView key={s.shape_id} shape={s} pending={changed.has(s.shape_id)} />;
            const tip: Pt = [astro.anchor.x - 1, astro.anchor.y - 2];
            return (
              <g key={s.shape_id}>
                <path d={polyline([s.points[0], tip])} className="fill-none stroke-lake" strokeWidth={1.4} />
                <circle cx={tip[0]} cy={tip[1]} r={4} className="fill-lake" />
              </g>
            );
          })}
          {draft && isPath(draft) && <PathView shape={draft} pending />}
        </svg>
        {paths.filter((s) => s.label).map((s) => (
          <span key={`l-${s.shape_id}`} className={cn("pointer-events-none absolute whitespace-nowrap type-caption", changed.has(s.shape_id) ? "text-lake-strong" : "text-muted-foreground")}
            style={{ left: s.label!.x, top: s.label!.y }}>{s.label!.text}</span>
        ))}
        {draft && !isPath(draft) && <div className="absolute opacity-60" style={{ left: draft.x, top: draft.y, width: draft.w, height: draft.h }}><Outline shape={draft as Extract<BoardShape, { type: "rect" }>} /></div>}
        {/* Shapes a pending change touches (AR9e "aligned to"), except the path Astro is still drawing. */}
        {shapes.filter((s) => changed.has(s.shape_id) && !isPath(s)).map((s) => {
          const b = boundsOf(s);
          return <DashedBox key={`p-${s.shape_id}`} x={b.x} y={b.y} width={b.w} height={b.h} dash={[3, 3]} radius={2} />;
        })}
        {!readOnly && selected.map((id) => {
          const s = shapes.find((x) => x.shape_id === id);
          if (!s) return null;
          const b = boundsOf(s);
          return <span key={`s-${id}`} className="pointer-events-none absolute rounded-[3px] border-[1.5px] border-lake" style={{ left: b.x - 4, top: b.y - 4, width: b.w + 8, height: b.h + 8 }} />;
        })}
        {marquee && <DashedBox x={marquee.x} y={marquee.y} width={marquee.w} height={marquee.h} dash={[5, 4]} strokeWidth={1.5} fillClass="fill-lake/[0.06]" />}
        {editing && (() => {
          const s = shapes.find((x) => x.shape_id === editing);
          if (!s || isPath(s)) return null;
          return (
            <textarea autoFocus aria-label="Shape text" defaultValue={s.text} onBlur={(e) => setText(s.shape_id, e.target.value)}
              onKeyDown={(e) => { if (e.key === "Escape") e.currentTarget.blur(); e.stopPropagation(); }}
              className="absolute resize-none rounded-[4px] border border-lake bg-surface p-2 type-body text-foreground outline-none"
              style={{ left: s.x, top: s.y, width: Math.max(s.w, 120), height: Math.max(s.h, 48) }} />
          );
        })()}
      </div>

      {/* Other people's and Astro's cursors and selections, above the board. */}
      <div aria-hidden className="pointer-events-none absolute inset-0 z-10">
        {cursors.map((c, i) => {
          const tone = toneOf(c.actor, c.tone);
          const astro = c.actor.type === "astro";
          if (c.shape === "selection" && (c.anchor.type === "elements" || c.anchor.type === "area")) {
            const sel = shapes.filter((s) => (c.anchor as { element_ids: string[] }).element_ids.includes(s.shape_id));
            if (!sel.length) return null;
            const b = screenBox(unionOf(sel));
            return astro
              ? <DashedBox key={i} x={b.x - 4 * zoom} y={b.y - 4 * zoom} width={b.width + 8 * zoom} height={b.height + 10 * zoom} dash={[4, 3]} radius={3} />
              : <span key={i} className={cn("absolute rounded-[3px] border-[1.5px]", tone.border)} style={{ left: b.x - 4 * zoom, top: b.y - 4 * zoom, width: b.width + 8 * zoom, height: b.height + 8 * zoom }} />;
          }
          if (c.anchor.type !== "area") return null;
          const at = toScreen(c.anchor.x, c.anchor.y);
          if (!astro) return <span key={i}><Pointer x={at[0]} y={at[1]} tone={tone} /><NameTag x={at[0] + 11} y={at[1] + 16} tone={tone} label={c.label} astro={false} /></span>;
          return <LiveCursor key={i} at={at} tone={tone} label={c.label} astro trail={(trails.current.get(c.label) ?? []).map(([x, y]) => toScreen(x, y))} />;
        })}
      </div>

      {!readOnly && (
        <div data-board-chrome role="toolbar" aria-label="Drawing tools"
          className={cn("absolute top-3.5 z-10 flex items-center gap-0.5 rounded-[10px] border border-border bg-surface px-[3px] py-1 shadow-(--shadow-popover)", phone ? "right-3 left-3 overflow-x-auto" : "left-[226px]")}>
          {palette.map((t) => (
            <Tool key={t} tool={t} active={(region.marking ? "area" : tool) === t}
              disabled={locked && !["select", "hand", "area"].includes(t)}
              onClick={() => { if (t === "image") askImage(); else setTool(t); }} />
          ))}
          {!areaMode && (
            <>
              <span aria-hidden className="h-[18px] w-px shrink-0 bg-border" />
              <Tooltip>
                <TooltipTrigger asChild>
                  <button type="button" aria-label={locked ? "Unlock the board" : "Lock the board"} aria-pressed={locked}
                    onClick={() => void edits.edit([{ op: "set", path: "/locked", value: !locked }], null, locked ? "Unlocked the board" : "Locked the board")}
                    className="flex size-[30px] shrink-0 items-center justify-center rounded-[7px] text-muted-foreground outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring">
                    {locked ? <Lock aria-hidden className="size-3.5" /> : <LockOpen aria-hidden className="size-3.5" />}
                  </button>
                </TooltipTrigger>
                <TooltipContent>{locked ? "Unlock the board" : "Lock the board"}</TooltipContent>
              </Tooltip>
            </>
          )}
        </div>
      )}

      <div data-board-chrome className="absolute left-3.5 z-10 flex h-[30px] items-center gap-0.5 rounded-[8px] border border-border bg-surface px-1" style={{ top: chromeTop }}>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Zoom out" onClick={() => zoomBy(0.8)}><Minus /></Button>
        <span className="min-w-[29px] text-center type-caption text-ink-secondary tabular-nums">{Math.round(zoom * 100)}%</span>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Zoom in" onClick={() => zoomBy(1.25)}><Plus /></Button>
      </div>
      {!readOnly && (
        <div data-board-chrome className={cn("absolute z-10 flex h-[30px] items-center gap-0.5 rounded-[8px] border border-border bg-surface px-1", phone ? "right-3.5" : "right-[66px]")} style={{ top: chromeTop }}>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Undo" disabled={!edits.canUndo} onClick={() => void edits.undo()}><Undo2 /></Button>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Redo" disabled={!edits.canRedo} onClick={() => void edits.redo()}><Redo2 /></Button>
        </div>
      )}
      {!after.shapes.length && (
        <p className="pointer-events-none absolute top-1/2 left-1/2 -translate-1/2 type-body text-muted-foreground">
          {readOnly ? "This board is empty." : "Pick a tool and draw on the board, or ask Astro to sketch a process."}
        </p>
      )}
    </div>
  );
}
