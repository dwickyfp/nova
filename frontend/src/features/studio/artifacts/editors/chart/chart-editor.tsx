/**
 * Chart designer artifact editor (AR7). Geometry follows `studio_art.mjs`
 * `arChart`: a 188 px field panel on bg/subtle (search, Dimensions, Measures,
 * New calculation), then the designer (padding 12 16, gap 12): the Mark row
 * with a 28 px segmented mark picker and Add to Dataviz, five 34 px shelves
 * (X, Y, Color, Size, Filter) and the preview card.
 *
 * Astro's pending changes show on their shelf: the removed chip struck in
 * red, the new chip solid lake with the sparkle, the shelf outlined in lake
 * with its own Accept and Reject. The preview already draws them.
 */
import {
  ChartArea, ChartColumn, ChartLine, ChartPie, ChartScatter, Check, GripVertical, LayoutDashboard, Search, Sparkle,
  SquareFunction, Table, X, type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { NativeChart } from "@/features/native-dataviz/charts/native-chart";
import { LegendSlot } from "@/features/native-dataviz/charts/legend-slot";
import type { CartesianEncoding, ChartDefinition, Predicate, ScatterEncoding } from "@/features/native-dataviz/contracts";
import { cn } from "@/lib/utils";
import type { ArtifactCursor, ArtifactEditorProps, ArtifactRegion, BodyPatch } from "../../editor-contract";
import { LiveCursor, toneOf, type Point } from "../shared/collab";
import { pendingViews, pendingPatches } from "../shared/patch";
import { useEdits } from "../shared/use-edits";
import { chartBody, chipsOf, encodingFor, markOf, predicates, SHELVES, type ChartField, type Chip, type Mark, type Shelf } from "./model";

type Props = ArtifactEditorProps<"chart">;

const MARKS: { id: Mark; icon: LucideIcon; label: string }[] = [
  { id: "bar", icon: ChartColumn, label: "Bars" },
  { id: "line", icon: ChartLine, label: "Lines" },
  { id: "area", icon: ChartArea, label: "Area" },
  { id: "scatter", icon: ChartScatter, label: "Points" },
  { id: "pie", icon: ChartPie, label: "Pie" },
  { id: "table", icon: Table, label: "Table" },
];

function ChipView({ chip, state, onRemove }: { chip: Chip; state: "plain" | "insert" | "delete"; onRemove?: () => void }) {
  const look = cn("inline-flex h-[22px] shrink-0 items-center gap-1 rounded-[6px] px-2 type-caption-medium outline-none focus-visible:ring-2 focus-visible:ring-ring",
    state === "insert" ? "bg-lake text-[var(--text-inverse)]"
      : state === "delete" ? "bg-status-danger-bg text-status-danger line-through"
        : chip.role === "measure" ? "bg-status-success-bg text-status-success" : "bg-lake-subtle text-lake-strong");
  if (onRemove && state === "plain") {
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild><button type="button" className={look}>{chip.label}</button></DropdownMenuTrigger>
        <DropdownMenuContent align="start"><DropdownMenuItem variant="destructive" onSelect={onRemove}>Remove {chip.label}</DropdownMenuItem></DropdownMenuContent>
      </DropdownMenu>
    );
  }
  return (
    <span className={look}>
      {state === "insert" && <Sparkle aria-hidden className="size-2.5" strokeWidth={2} />}
      {state === "insert" && <span className="sr-only">Added by Astro: </span>}
      {state === "delete" && <span className="sr-only">Removed by Astro: </span>}
      {chip.label}
    </span>
  );
}

export function ChartEditor(props: Props) {
  const { layout, revision, readOnly, region, onSelectionChange, onProposeChange, changes, onReview, cursors, following, onStopFollowing } = props;
  const body = useMemo(() => chartBody(revision.content), [revision.content]);
  const { before, after } = useMemo(() => {
    const v = pendingViews(revision.content.body, changes);
    return { before: chartBody({ body: v.before }), after: chartBody({ body: v.after }) };
  }, [revision.content.body, changes]);
  const edits = useEdits("chart", revision.content.body, onProposeChange);
  const root = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const shelfRefs = useRef(new Map<Shelf, HTMLDivElement | null>());
  const [legend, setLegend] = useState<HTMLDivElement | null>(null);
  const [query, setQuery] = useState("");
  const [over, setOver] = useState<Shelf | null>(null);
  const [filterDraft, setFilterDraft] = useState<ChartField | null>(null);
  const [, relayout] = useState(0);
  const trails = useRef(new Map<string, Point[]>());
  const last = useRef(new Map<string, Point>());
  const chart = after.chart;
  const stored = body.chart;
  const binding = revision.content.bindings.find((b) => b.binding_id === body.binding_id);
  const datasetRef = chart ? { dataset_id: chart.dataset_id, dataset_revision: chart.dataset_revision } : null;

  // Which pending changes touch which shelf, for the shelf's own Accept and Reject.
  const pendingByShelf = useMemo(() => {
    const out = new Map<Shelf | "mark", string[]>();
    for (const { patch, change } of pendingPatches(changes)) {
      const shelf = patch.path.startsWith("/chart/visual") ? "mark" : SHELVES.find((s) => patch.path.startsWith(s.path))?.id;
      if (!shelf) continue;
      out.set(shelf, [...new Set([...(out.get(shelf) ?? []), change.change_id])]);
    }
    // A recorded run is already in the body: compare before and after shelf by shelf.
    for (const s of SHELVES) {
      if (out.has(s.id)) continue;
      const a = JSON.stringify(chipsOf(before, s.id)), b = JSON.stringify(chipsOf(after, s.id));
      if (a !== b) out.set(s.id, changes.filter((c) => c.status === "pending" && c.inverse).map((c) => c.change_id));
    }
    return out;
  }, [changes, before, after]);
  const anyPending = changes.some((c) => c.status === "pending");

  const report = useCallback((shelf: Shelf | null) => {
    const el = shelf ? shelfRefs.current.get(shelf) : null;
    if (!el || !root.current) { onSelectionChange(null); return null; }
    const o = root.current.getBoundingClientRect(), r = el.getBoundingClientRect();
    const label = SHELVES.find((s) => s.id === shelf)!.label;
    const next: ArtifactRegion = {
      anchor: { type: "elements", container: null, element_ids: [shelf!] }, label: `${label} shelf`, detail: null, icon: "text-cursor",
      rect: { x: r.left - o.left, y: r.top - o.top, width: r.width, height: r.height },
    };
    onSelectionChange({ region: next, summary: null });
    return next;
  }, [onSelectionChange]);

  // Astro's pointer sits at the end of the shelf it is changing.
  const pointerAt = (c: ArtifactCursor): Point | null => {
    if (c.anchor.type !== "elements" || !root.current) return null;
    const el = shelfRefs.current.get(c.anchor.element_ids[0] as Shelf);
    if (!el) return null;
    const o = root.current.getBoundingClientRect(), r = el.getBoundingClientRect();
    const items = el.querySelectorAll("[data-shelf-content] > *");
    const end = items.length ? items[items.length - 1].getBoundingClientRect().right : r.left + 48;
    return [Math.round(end - o.left + 18), Math.round(r.top - o.top + 10)];
  };
  useEffect(() => { relayout((n) => n + 1); }, [cursors, legend]);
  const astro = cursors.map((c) => ({ c, at: pointerAt(c) })).filter((x): x is { c: ArtifactCursor; at: Point } => Boolean(x.at));
  const trailKey = astro.map(({ c, at }) => `${c.label}:${at.join(",")}`).join("|");
  useEffect(() => {
    for (const { c, at } of astro) {
      const prev = last.current.get(c.label);
      if (prev && (prev[0] !== at[0] || prev[1] !== at[1])) trails.current.set(c.label, [...(trails.current.get(c.label) ?? []), prev].slice(-2));
      last.current.set(c.label, at);
    }
     
  }, [trailKey]);

  if (!chart || !stored) {
    return (
      <div data-artifact-editor="chart" className="flex min-h-0 flex-1 items-center justify-center p-6 type-body text-muted-foreground">
        This chart has no data yet. Ask Astro to build it from a semantic view.
      </div>
    );
  }

  const set = (path: string, value: unknown, summary: string, target: string) =>
    void edits.edit([{ op: "set", path, value }] as BodyPatch[], target, summary);

  const drop = (shelf: Shelf, field: ChartField) => {
    if (readOnly) return;
    if (following) onStopFollowing();
    const enc = stored.encoding as Partial<CartesianEncoding & ScatterEncoding>;
    const label = SHELVES.find((s) => s.id === shelf)!.label;
    if (shelf === "filter") { setFilterDraft(field); return; }
    if (enc.kind === "scatter") {
      const key = shelf === "x" ? "x" : shelf === "y" ? "y" : shelf === "size" ? "size" : null;
      if (key && field.role === "measure") set(`/chart/encoding/${key}`, field.field_id, `${label}: ${field.name}`, `${label} shelf`);
      if (shelf === "color" && field.role === "dimension") set("/chart/encoding/color", { field_id: field.field_id }, `Color: ${field.name}`, "Color shelf");
      return;
    }
    if (shelf === "size") return;
    if (shelf === "x" && field.role === "dimension") set("/chart/encoding/dimensions", [{ field_id: field.field_id }, ...(enc.dimensions ?? []).slice(1)], `X: ${field.name}`, "X shelf");
    if (shelf === "color" && field.role === "dimension") set("/chart/encoding/color", { field_id: field.field_id }, `Color: ${field.name}`, "Color shelf");
    if (shelf === "y" && field.role === "measure" && !(enc.measures ?? []).some((m) => m.field_id === field.field_id)) {
      void edits.edit([{ op: "insert", path: "/chart/encoding/measures/-", value: { field_id: field.field_id, aggregation: "sum" } }], "Y shelf", `Y: SUM(${field.name})`);
    }
  };
  const removeChip = (shelf: Shelf, i: number) => {
    const label = SHELVES.find((s) => s.id === shelf)!.label;
    if (shelf === "y") void edits.edit([{ op: "remove", path: `/chart/encoding/measures/${i}` }], "Y shelf", "Removed a measure");
    if (shelf === "x") set("/chart/encoding/dimensions", ((stored.encoding as CartesianEncoding).dimensions ?? []).slice(1), "Removed X", "X shelf");
    if (shelf === "color") set("/chart/encoding/color", null, "Removed Color", "Color shelf");
    if (shelf === "size") set("/chart/encoding/size", null, "Removed Size", "Size shelf");
    if (shelf === "filter") {
      const rest = predicates(stored).filter((_, k) => k !== i);
      set("/chart/filters", rest.length ? { expression: { type: "and", children: rest } } : null, "Removed a filter", `${label} shelf`);
    }
  };
  const addFilter = (field: ChartField, value: string) => {
    setFilterDraft(null);
    if (!value.trim()) return;
    const p: Predicate = { type: "predicate", field: { dataset_id: stored.dataset_id, dataset_revision: stored.dataset_revision, field_id: field.field_id }, op: "eq", values: [{ type: "string", value: value.trim() }], source: "chart" };
    set("/chart/filters", { expression: { type: "and", children: [...predicates(stored), p] } }, `Filter: ${field.name} = ${value.trim()}`, "Filter shelf");
  };
  const setMark = (mark: Mark) => {
    if (readOnly || mark === markOf(stored)) return;
    void edits.edit([{ op: "set", path: "/chart/visual", value: mark }, { op: "set", path: "/chart/encoding", value: encodingFor(stored, mark) }], "Mark", `Mark: ${MARKS.find((m) => m.id === mark)?.label}`);
  };

  const fieldsShown = after.fields.filter((f) => f.name.toLowerCase().includes(query.trim().toLowerCase()));
  const dragField = (e: DragEvent, f: ChartField) => { e.dataTransfer.setData("application/x-chart-field", f.field_id); e.dataTransfer.effectAllowed = "copy"; };
  const fieldOf = (e: DragEvent) => after.fields.find((f) => f.field_id === e.dataTransfer.getData("application/x-chart-field"));

  const fieldRow = (f: ChartField) => (
    <DropdownMenu key={f.field_id}>
      <DropdownMenuTrigger asChild disabled={readOnly}>
        <button type="button" draggable={!readOnly} onDragStart={(e) => dragField(e, f)} aria-label={`${f.name}, ${f.role}`}
          className="flex h-[26px] w-full shrink-0 items-center gap-1.5 rounded-[6px] px-1.5 text-left outline-none hover:bg-emphasis/60 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-100">
          <GripVertical aria-hidden className="size-3 shrink-0 text-disabled" />
          <span className={cn("w-4 shrink-0 font-mono type-caption", f.role === "measure" ? "text-status-success" : "text-lake")}>{f.role === "measure" ? "#" : "Aa"}</span>
          <span className="min-w-0 flex-1 truncate type-body text-foreground">{f.name}</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="right" className="w-[160px]">
        <DropdownMenuLabel>Add {f.name} to</DropdownMenuLabel>
        {SHELVES.filter((s) => s.id === "filter" || (f.role === "measure" ? s.id === "y" || s.id === "size" : s.id === "x" || s.id === "color")).map((s) => (
          <DropdownMenuItem key={s.id} onSelect={() => drop(s.id, f)}>{s.label}</DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const mark = markOf(chart);
  const astroOn = new Set(cursors.flatMap((c) => (c.anchor.type === "elements" ? c.anchor.element_ids : [])));
  const dims = after.fields.filter((f) => f.role === "dimension");
  const measures = after.fields.filter((f) => f.role === "measure");

  return (
    <div ref={root} data-artifact-editor="chart" className="relative flex min-h-0 flex-1"
      onKeyDown={(e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); e.stopPropagation(); search.current?.focus(); } }}>
      <aside aria-label="Fields" className={cn("w-[188px] shrink-0 flex-col gap-1 overflow-y-auto border-r border-border bg-subtle px-2.5 py-3", layout === "phone" ? "hidden" : "flex")}>
        <label className="flex h-[26px] shrink-0 items-center gap-1.5 rounded-(--radius-nav) border border-shell bg-surface ps-2 pe-[5px] focus-within:ring-2 focus-within:ring-ring">
          <Search aria-hidden className="size-[13px] shrink-0 text-muted-foreground" />
          <input ref={search} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search fields" aria-label="Search fields"
            className="min-w-0 flex-1 bg-transparent type-body text-foreground outline-none placeholder:text-muted-foreground" />
          <kbd className="pointer-events-none inline-flex h-4 shrink-0 items-center rounded-xs bg-muted px-[5px] font-sans type-caption text-muted-foreground">⌘K</kbd>
        </label>
        <span className="mt-0 shrink-0 type-caption text-muted-foreground">Dimensions</span>
        {fieldsShown.filter((f) => f.role === "dimension").map(fieldRow)}
        <span className="shrink-0 type-caption text-muted-foreground">Measures</span>
        {fieldsShown.filter((f) => f.role === "measure").map(fieldRow)}
        {!readOnly && (
          <button type="button" onClick={() => { const r = report("y"); if (r) region.ask({ ...r, icon: "square-function", label: "New calculation" }); }}
            className="flex h-7 shrink-0 items-center gap-1.5 rounded-[6px] border border-dashed border-border px-1.5 text-left outline-none hover:bg-surface focus-visible:ring-2 focus-visible:ring-ring">
            <SquareFunction aria-hidden className="size-[13px] text-muted-foreground" />
            <span className="type-caption text-ink-secondary">New calculation</span>
          </button>
        )}
        {!dims.length && !measures.length && <p className="type-caption text-muted-foreground">No fields in this chart's data.</p>}
      </aside>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3" onWheel={following ? onStopFollowing : undefined}>
        <div className="flex h-7 shrink-0 items-center gap-2">
          <span className="w-[46px] shrink-0 type-caption text-muted-foreground">Mark</span>
          <div role="radiogroup" aria-label="Mark" className="flex h-7 items-center gap-0.5 rounded-[7px] bg-muted p-0.5">
            {MARKS.map((m) => (
              <Tooltip key={m.id}>
                <TooltipTrigger asChild>
                  <button type="button" role="radio" aria-checked={mark === m.id} aria-label={m.label} disabled={readOnly && mark !== m.id} onClick={() => setMark(m.id)}
                    className={cn("flex h-6 w-7 items-center justify-center rounded-[6px] outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-100",
                      mark === m.id ? "bg-surface text-foreground" : "text-muted-foreground hover:text-foreground")}>
                    <m.icon aria-hidden className="size-3.5" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>{m.label}</TooltipContent>
              </Tooltip>
            ))}
          </div>
          <span className="min-w-0 flex-1" />
          {!readOnly && (
            <Button type="button" variant="secondary" size="sm" onClick={() => { const r = report("x"); if (r) region.ask({ ...r, icon: "layout-dashboard", label: "Add to Dataviz" }); }}>
              <LayoutDashboard />Add to Dataviz
            </Button>
          )}
        </div>

        <div className="flex shrink-0 flex-col gap-1.5">
          {SHELVES.map((s) => {
            const ids = pendingByShelf.get(s.id) ?? [];
            const pending = ids.length > 0;
            const was = chipsOf(before, s.id), now = chipsOf(after, s.id);
            const removed = was.filter((c) => !now.some((n) => n.key === c.key));
            const added = new Set(now.filter((c) => !was.some((w) => w.key === c.key)).map((c) => c.key));
            const drawn: { chip: Chip; state: "plain" | "insert" | "delete"; i: number }[] = [
              ...was.filter((c) => !removed.includes(c) || pending).map((c) => ({ chip: c, state: removed.includes(c) ? "delete" as const : "plain" as const, i: now.findIndex((n) => n.key === c.key) })),
              ...now.filter((c) => added.has(c.key)).map((c) => ({ chip: c, state: pending ? "insert" as const : "plain" as const, i: now.findIndex((n) => n.key === c.key) })),
            ];
            return (
              <div key={s.id} ref={(el) => { shelfRefs.current.set(s.id, el); }} role="group" aria-label={`${s.label} shelf`}
                onDragOver={(e) => { if (!readOnly) { e.preventDefault(); setOver(s.id); } }} onDragLeave={() => setOver(null)}
                onDrop={(e) => { e.preventDefault(); setOver(null); const f = fieldOf(e); if (f) drop(s.id, f); }}
                onClick={() => report(s.id)}
                className={cn("flex h-[34px] items-center gap-1.5 rounded-[8px] border px-2",
                  astroOn.has(s.id) || over === s.id ? "border-lake bg-lake/[0.03]" : "border-border bg-surface")}>
                <span className="w-10 shrink-0 type-caption text-muted-foreground">{s.label}</span>
                <div data-shelf-content className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
                  {drawn.map(({ chip, state, i }) => <ChipView key={`${state}:${chip.key}`} chip={chip} state={state} onRemove={readOnly ? undefined : () => removeChip(s.id, i)} />)}
                  {filterDraft && s.id === "filter" && (
                    <span className="inline-flex h-[22px] items-center gap-1 rounded-[6px] bg-lake-subtle pl-2 type-caption-medium text-lake-strong">
                      {filterDraft.name} =
                      <input autoFocus aria-label={`${filterDraft.name} equals`} className="h-[18px] w-20 rounded-[4px] bg-surface px-1 type-caption text-foreground outline-none"
                        onKeyDown={(e) => { if (e.key === "Enter") addFilter(filterDraft, e.currentTarget.value); if (e.key === "Escape") setFilterDraft(null); }}
                        onBlur={(e) => addFilter(filterDraft, e.currentTarget.value)} />
                    </span>
                  )}
                  {!drawn.length && !(filterDraft && s.id === "filter") && <span className="type-caption text-disabled">Drop a field here</span>}
                </div>
                {pending && onReview && (
                  <>
                    <Button type="button" variant="secondary" size="sm" className="shrink-0" onClick={() => onReview("accept", ids)}><Check />Accept</Button>
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={`Reject the ${s.label} change`} onClick={() => onReview("reject", ids)}><X /></Button>
                  </>
                )}
              </div>
            );
          })}
        </div>

        <section aria-label="Preview" className="flex shrink-0 flex-col gap-2 rounded-[12px] border border-border bg-surface px-3.5 py-3">
          <div className={cn("flex gap-2", layout === "phone" ? "flex-col" : "items-center")}>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate type-title-section text-foreground">{chart.title}</span>
              <span className="truncate type-caption text-muted-foreground">
                {anyPending ? "Preview includes Astro’s pending changes" : binding ? `Live from ${binding.source.label}, read with your role` : "Read with your role"}
              </span>
            </div>
            <div ref={setLegend} className="shrink-0" />
          </div>
          <div className="flex h-[250px] flex-col" aria-label={`${chart.title}, ${mark} chart`}>
            {datasetRef && (
              <LegendSlot.Provider value={legend}>
                <NativeChart chart={{ ...chart, style: { ...chart.style, show_title: false } } as ChartDefinition} draft={false} />
              </LegendSlot.Provider>
            )}
          </div>
        </section>
      </div>

      <div aria-hidden className="pointer-events-none absolute inset-0 z-10">
        {astro.map(({ c, at }) => (
          <LiveCursor key={c.label} at={at} tone={toneOf(c.actor, c.tone)} label={c.label} astro={c.actor.type === "astro"} trail={trails.current.get(c.label) ?? []} />
        ))}
      </div>
    </div>
  );
}
