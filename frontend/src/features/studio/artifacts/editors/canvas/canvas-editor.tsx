/**
 * Canvas artifact editor (AR5 Preview, AR5b Code). Geometry follows
 * `studio_art.mjs` `arCanvas` / `arCanvasCode`: the app card 820 wide at
 * (30, 18) on bg/muted with padding 20 and 14 between parts, a 30 px footer,
 * and the Code tab in `code-view.tsx`.
 *
 * The preview draws the body's governed parts; controls are per viewer and
 * reach the queries as dataset parameters, so every number is read with the
 * viewer's role. Astro's rewrite of a part is a pending change: the part is
 * outlined dashed and its new words are marked until the person reviews it.
 */
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { Laptop, Monitor, Play, Redo2, RefreshCw, Search, ShieldCheck, Undo2, Upload } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Button } from "@/components/ui/button";
import { NativeChart } from "@/features/native-dataviz/charts/native-chart";
import { LegendSlot } from "@/features/native-dataviz/charts/legend-slot";
import type { ChartDefinition, DatasetQueryResult, ParameterInput } from "@/features/native-dataviz/contracts";
import { nativeDocuments } from "@/features/native-dataviz/documents";
import { Segmented } from "@/features/native-dataviz/lake-kit";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/auth-store";
import type { ArtifactEditorProps } from "../../editor-contract";
import { AstroTag, LiveCursor, toneOf, type Point } from "../shared/collab";
import { cellOf } from "../shared/governed";
import { pendingViews } from "../shared/patch";
import { EditorToolbar, ToolButton, ToolDivider } from "../shared/toolbar";
import { useEdits } from "../shared/use-edits";
import { diffWords } from "../doc/model";
import { MarkedWords } from "../doc/marked-words";
import { CodeView, type CodeFile } from "./code-view";
import { appSource, canvasBody, fill, formatValue, validate, type CanvasBlock, type CanvasBody, type CanvasQuery, type NumberParam } from "./model";

type Props = ArtifactEditorProps<"canvas">;
type Values = Record<string, string | number>;

const APP_X = 30;
const APP_Y = 18;
const APP_W = { monitor: 820, laptop: 640 } as const;

function paramInputs(query: CanvasQuery, values: Values): ParameterInput[] {
  return query.params.map((id) => {
    const v = values[id];
    return { parameter_id: id, values: [typeof v === "number" ? { type: "decimal", value: String(v) } : { type: "string", value: String(v) }] } as ParameterInput;
  });
}

/** One read per query for the metrics and sections, with the controls as parameters. */
function useCanvasData(body: CanvasBody, values: Values) {
  const epoch = useAuthStore((state) => state.securityEpoch);
  const reads = body.queries.filter((q) => body.blocks.some((b) => (b.type === "metric" || b.type === "section") && b.query === q.id));
  const results = useQueries({
    queries: reads.map((q) => {
      const request = { revision: q.dataset_revision, measures: q.fields.map((f) => ({ field_id: f, aggregation: "sum" as const })), parameters: paramInputs(q, values) };
      return {
        queryKey: ["studio-artifacts", "canvas", epoch, q.dataset_id, JSON.stringify(request)],
        queryFn: ({ signal }: { signal: AbortSignal }) => nativeDocuments(epoch).queryDataset(q.dataset_id, request, { signal }),
        staleTime: 30_000,
        refetchOnWindowFocus: false,
      };
    }),
  });
  const byId = new Map<string, { data?: DatasetQueryResult; error: unknown; pending: boolean; updatedAt: number }>();
  reads.forEach((q, i) => byId.set(q.id, { data: results[i]?.data, error: results[i]?.error, pending: Boolean(results[i]?.isPending), updatedAt: results[i]?.dataUpdatedAt ?? 0 }));
  return byId;
}

function valueOf(result: DatasetQueryResult | undefined, field: string): number | null {
  if (!result) return null;
  const i = result.columns.findIndex((c) => c.field_id === field);
  const v = i >= 0 ? cellOf(result.rows[0]?.[i] ?? null) : null;
  return typeof v === "number" ? v : null;
}

function Slider({ param, value, onChange }: { param: NumberParam; value: number; onChange: (v: number) => void }) {
  const track = useRef<HTMLDivElement>(null);
  const frac = (value - param.min) / (param.max - param.min || 1);
  const setFrom = (clientX: number) => {
    const r = track.current!.getBoundingClientRect();
    const v = param.min + Math.round(((clientX - r.left) / r.width) * (param.max - param.min));
    onChange(Math.max(param.min, Math.min(param.max, v)));
  };
  return (
    <div ref={track} role="slider" tabIndex={0} aria-label={param.label} aria-valuemin={param.min} aria-valuemax={param.max} aria-valuenow={value}
      aria-valuetext={`${value}${param.unit}`}
      className="relative h-4 min-w-0 flex-1 cursor-pointer rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onPointerDown={(e: ReactPointerEvent) => {
        setFrom(e.clientX);
        const move = (ev: PointerEvent) => setFrom(ev.clientX);
        const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
      }}
      onKeyDown={(e) => {
        const step = e.key === "ArrowRight" || e.key === "ArrowUp" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowDown" ? -1 : 0;
        if (e.key === "Home") onChange(param.min);
        if (e.key === "End") onChange(param.max);
        if (step) { e.preventDefault(); onChange(Math.max(param.min, Math.min(param.max, value + step))); }
      }}>
      <span className="absolute top-1.5 left-0 h-1 w-full rounded-[2px] bg-emphasis" />
      <span className="absolute top-1.5 left-0 h-1 rounded-[2px] bg-lake" style={{ width: `${frac * 100}%` }} />
      <span className="absolute top-0 size-4 rounded-full border-2 border-lake bg-surface" style={{ left: `calc(${frac * 100}% - 8px)` }} />
    </div>
  );
}

export function CanvasEditor(props: Props) {
  const { revision, readOnly, region, onProposeChange, changes, cursors, activity, following, onStopFollowing } = props;
  const queryClient = useQueryClient();
  const { before, after } = useMemo(() => {
    const v = pendingViews(revision.content.body, changes);
    return { before: canvasBody({ body: v.before }), after: canvasBody({ body: v.after }) };
  }, [revision.content.body, changes]);
  const body = after;
  const edits = useEdits("canvas", revision.content.body, onProposeChange);
  const [tab, setTab] = useState<"preview" | "code">("preview");
  const [width, setWidth] = useState<keyof typeof APP_W>("monitor");
  const [searching, setSearching] = useState(false);
  const [search, setSearch] = useState("");
  const [values, setValues] = useState<Values>(() => Object.fromEntries(body.params.map((p) => [p.id, p.default])));
  const data = useCanvasData(body, values);
  const canvas = useRef<HTMLDivElement>(null);
  const trails = useRef(new Map<string, Point[]>());
  const last = useRef(new Map<string, Point>());

  const changedBlocks = useMemo(() => {
    const ids = new Set<string>();
    for (const b of body.blocks) {
      const old = before.blocks.find((x) => x.block_id === b.block_id);
      if (!old || JSON.stringify(old) !== JSON.stringify(b)) ids.add(b.block_id);
    }
    return ids;
  }, [before, body]);
  const working = activity?.state === "working";

  // Astro's pointer over the preview, with its trail (AR0 §2).
  const pointers = cursors.filter((c) => c.anchor.type === "area" && c.anchor.container === "preview");
  const posKey = pointers.map((c) => (c.anchor.type === "area" ? `${c.label}:${c.anchor.x},${c.anchor.y}` : "")).join("|");
  useEffect(() => {
    for (const c of pointers) {
      if (c.anchor.type !== "area") continue;
      const p: Point = [c.anchor.x, c.anchor.y];
      const prev = last.current.get(c.label);
      if (prev && (prev[0] !== p[0] || prev[1] !== p[1])) trails.current.set(c.label, [...(trails.current.get(c.label) ?? []), prev].slice(-2));
      last.current.set(c.label, p);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- posKey is the pointers' positions.
  }, [posKey]);
  // Following keeps the part Astro rewrites in view.
  useEffect(() => {
    if (!following || !canvas.current) return;
    const el = canvas.current.querySelector<HTMLElement>("[data-changed]");
    el?.scrollIntoView({ block: "nearest" });
  }, [following, changedBlocks]);

  const source = useMemo(() => appSource(body), [body]);
  const files: CodeFile[] = useMemo(() => {
    const changedLines = [...changedBlocks].map((id) => source.blocks.get(id)).filter((r): r is [number, number] => Boolean(r));
    const span: [number, number] | null = changedLines.length ? [Math.min(...changedLines.map((r) => r[0])), Math.max(...changedLines.map((r) => r[1]))] : null;
    return [
      { path: "App.tsx", lines: source.lines, editable: false, changed: span, language: "TSX" },
      ...body.queries.map((q): CodeFile => ({ path: `queries/${q.id}.sql`, lines: (q.sql ?? `-- ${q.id} reads the dataset bound as ${q.binding_id}`).split("\n"), editable: false, changed: null, language: "SQL" })),
      { path: "canvas.json", lines: JSON.stringify(revision.content.body, null, 2).split("\n"), editable: true, changed: null, language: "JSON" },
    ];
  }, [source, body.queries, changedBlocks, revision.content.body]);

  const saveJson = useCallback(async (text: string) => {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch (error) { return [`canvas.json is not valid JSON: ${(error as Error).message}`]; }
    const problems = validate(parsed);
    if (problems.length) return problems;
    const result = await onProposeChange([{ op: "canvas.replace", target: "canvas.json", args: { body: parsed as Record<string, unknown> } }], "Edited canvas.json");
    return result.status === "applied" ? [] : [result.status === "conflict" ? "Someone changed this canvas. Reload to see the latest." : result.message];
  }, [onProposeChange]);

  const refresh = () => void queryClient.invalidateQueries({ queryKey: ["studio-artifacts", "canvas"] }).then(() => queryClient.invalidateQueries({ queryKey: ["native-dataviz", "chart-data"] }));
  const updated = Math.max(0, ...[...data.values()].map((d) => d.updatedAt));
  const published = body.published === revision.revision;
  const publish = () => void edits.edit([{ op: "set", path: "/published", value: revision.revision }], "Canvas", `Published v${revision.revision}`);
  const viewCount = body.queries.length + body.blocks.filter((b) => b.type === "bar_chart").length;
  const sliders = body.blocks.filter((b) => b.type === "slider").length;
  const lineCount = files.reduce((n, f) => n + f.lines.length, 0);
  const baseline = (body.params.find((p) => p.kind === "number") as NumberParam | undefined)?.baseline;

  const part = (b: CanvasBlock) => {
    const changed = changedBlocks.has(b.block_id) && changes.some((c) => c.status === "pending");
    if (b.type === "segmented" || b.type === "metric") return null; // drawn in the header and metrics rows
    if (b.type === "slider") {
      const p = body.params.find((x) => x.id === b.param);
      if (p?.kind !== "number") return null;
      const v = Number(values[p.id] ?? p.default);
      return (
        <div key={b.block_id} className="flex items-center gap-3">
          <span className="w-[120px] shrink-0 type-body-medium text-foreground">{p.label}</span>
          <Slider param={p} value={v} onChange={(next) => setValues((s) => ({ ...s, [p.id]: next }))} />
          <span className="flex h-6 w-[50px] shrink-0 items-center justify-center rounded-[6px] border border-border type-figure-small text-foreground">{v}{p.unit}</span>
          {p.baseline !== undefined && <span className="shrink-0 type-caption text-muted-foreground">today {p.baseline}{p.unit}</span>}
        </div>
      );
    }
    if (b.type === "bar_chart") return <ChartCard key={b.block_id} block={b} body={body} values={values} />;
    const result = data.get(b.query);
    const old = before.blocks.find((x) => x.block_id === b.block_id);
    const runs = changed && old?.type === "section" ? diffWords(old.narrative, b.narrative) : null;
    return (
      <section key={b.block_id} data-changed={changed || undefined} aria-label={fill(b.title, values)}
        className={cn("relative flex flex-col gap-2 rounded-[8px] p-3.5", changed ? "bg-lake/[0.03]" : "border border-border")}>
        {changed && <svg aria-hidden className="pointer-events-none absolute inset-0 overflow-visible" width="100%" height="100%">
          <rect x={0.5} y={0.5} width="calc(100% - 1px)" height="calc(100% - 1px)" rx={7.5} className="fill-none stroke-lake" strokeDasharray="5 4" />
        </svg>}
        <div className="flex items-center gap-1.5">
          <h3 className="min-w-0 flex-1 type-title-section text-foreground">{fill(b.title, values)}</h3>
          {changed && working && <AstroTag solid>Astro is rewriting this section</AstroTag>}
          {changed && !working && <AstroTag>Changed by Astro</AstroTag>}
        </div>
        <p className="type-body-prose text-foreground">
          {result?.error ? <span className="text-status-danger">This section's numbers could not be read with your role.</span>
            : runs ? runs.map((r, i) => <MarkedWords key={i} text={r.text} mark={r.mark} />) : fill(b.narrative, values)}
        </p>
        {changed && working && (
          <div aria-hidden className="flex flex-col gap-1.5">
            <span className="h-2 w-[700px] max-w-full rounded-[4px] bg-lake/12" />
            <span className="h-2 w-[520px] max-w-full rounded-[4px] bg-lake/12" />
          </div>
        )}
      </section>
    );
  };

  const metrics = body.blocks.filter((b): b is Extract<CanvasBlock, { type: "metric" }> => b.type === "metric");
  const choices = body.blocks.filter((b) => b.type === "segmented").map((b) => body.params.find((p) => p.kind === "choice" && p.id === (b as { param: string }).param)).filter(Boolean);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col" data-artifact-editor="canvas">
      <EditorToolbar
        right={tab === "preview" ? (
          <>
            {updated > 0 && <span className="mr-0.5 type-caption text-muted-foreground tabular-nums">Data as of {new Date(updated).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}</span>}
            {!readOnly && <Button type="button" variant="secondary" size="sm" onClick={publish} disabled={published}><Upload />{published ? `Published v${revision.revision}` : "Publish"}</Button>}
          </>
        ) : (
          <>
            <span className="mr-0.5 type-caption text-muted-foreground">Preview runs governed queries only · no infrastructure access</span>
            <Button type="button" variant="secondary" size="sm" onClick={() => { setTab("preview"); refresh(); }}><Play />Run preview</Button>
            {!readOnly && <Button type="button" variant="secondary" size="sm" onClick={publish} disabled={published}><Upload />{published ? `Published v${revision.revision}` : "Publish"}</Button>}
          </>
        )}
      >
        <Segmented role="tablist" label="Canvas view" items={[{ value: "preview", label: "Preview" }, { value: "code", label: "Code" }]} value={tab} onChange={setTab} />
        <ToolDivider />
        {tab === "preview" ? (
          <>
            <ToolButton icon={Monitor} label="Desktop width" pressed={width === "monitor"} onClick={() => setWidth("monitor")} />
            <ToolButton icon={Laptop} label="Laptop width" pressed={width === "laptop"} onClick={() => setWidth("laptop")} />
            <ToolDivider />
            <ToolButton icon={RefreshCw} label="Read the data again" onClick={refresh} />
          </>
        ) : (
          <>
            {!readOnly && <><ToolButton icon={Undo2} label="Undo" onClick={() => void edits.undo()} /><ToolButton icon={Redo2} label="Redo" onClick={() => void edits.redo()} /><ToolDivider /></>}
            <ToolButton icon={Search} label="Find in file" pressed={searching} onClick={() => { setSearching(!searching); setSearch(""); }} />
            {searching && <input aria-label="Find in file" autoFocus value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Find"
              className="ml-1 h-[22px] w-40 rounded-[6px] border border-border bg-surface px-2 type-caption text-foreground outline-none placeholder:text-disabled focus-visible:border-lake" />}
          </>
        )}
      </EditorToolbar>
      {tab === "code" ? (
        <CodeView files={files} data={{ name: body.queries[0] ? (revision.content.bindings.find((x) => x.binding_id === body.queries[0].binding_id)?.source.label ?? "") : "", detail: `${revision.content.bindings[0]?.source.kind === "semantic_view" ? "Semantic view" : "Dataset"} · ${body.queries.length} ${body.queries.length === 1 ? "query" : "queries"}` }}
          astroEditing={working} readOnly={readOnly} onSaveJson={saveJson} search={search}
          onAddQuery={() => region.ask({ anchor: { type: "elements", container: "code", element_ids: [] }, label: "New query", detail: null, icon: "file-code", rect: { x: 0, y: 38, width: 196, height: 40 } })} />
      ) : (
        <>
          <div ref={canvas} className="relative min-h-0 flex-1 overflow-auto bg-muted" onWheel={following ? onStopFollowing : undefined} onPointerDown={following ? onStopFollowing : undefined}>
            <div className="relative" style={{ paddingLeft: APP_X, paddingTop: APP_Y, paddingBottom: APP_Y, width: APP_W[width] + 2 * APP_X }}>
              <article aria-label={body.title} className="flex flex-col gap-3.5 rounded-[10px] border border-border bg-surface p-5" style={{ width: APP_W[width] }}>
                <div className="flex items-center">
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <h2 className="type-title-page text-foreground">{body.title}</h2>
                    <span className="type-caption text-muted-foreground">{body.subtitle}</span>
                  </div>
                  {choices.map((p) => p && p.kind === "choice" && (
                    <Segmented key={p.id} label={p.id} items={p.options.map((o) => ({ value: o, label: o }))} value={String(values[p.id] ?? p.default)}
                      onChange={(v) => setValues((s) => ({ ...s, [p.id]: v }))} />
                  ))}
                </div>
                {body.blocks.filter((b) => b.type === "slider").map(part)}
                {metrics.length > 0 && (
                  <div className="flex gap-2.5">
                    {metrics.map((m) => {
                      const result = data.get(m.query);
                      const value = valueOf(result?.data, m.field);
                      const delta = valueOf(result?.data, m.delta_field);
                      const tone = m.better === "estimate" ? "text-status-warning" : delta === null ? "text-muted-foreground"
                        : (delta >= 0) === (m.better === "up") ? "text-status-success" : "text-status-danger";
                      return (
                        <section key={m.block_id} aria-label={m.label} className="flex min-w-0 flex-1 flex-col gap-1 rounded-[12px] border border-border bg-surface px-3.5 py-3">
                          <span className="type-caption text-muted-foreground">{m.label}</span>
                          <span className="type-figure-large text-foreground">{result?.error ? "–" : formatValue(value, m.format)}</span>
                          <span className={cn("type-caption", result?.error ? "text-status-danger" : tone)}>
                            {result?.error ? "Not readable with your role" : `${formatValue(delta, m.delta_format, true)}${m.note ? `, ${m.note}` : ""}${baseline !== undefined ? ` vs ${baseline}%` : ""}`}
                          </span>
                        </section>
                      );
                    })}
                  </div>
                )}
                {body.blocks.filter((b) => b.type === "bar_chart" || b.type === "section").map(part)}
              </article>
              {pointers.map((c) => c.anchor.type === "area" && (
                <LiveCursor key={c.label} at={[c.anchor.x, c.anchor.y]} tone={toneOf(c.actor, c.tone)} label={c.label} astro={c.actor.type === "astro"} trail={trails.current.get(c.label)} />
              ))}
            </div>
          </div>
          <footer className="flex h-[30px] shrink-0 items-center gap-1.5 border-t border-border bg-subtle px-3.5">
            <ShieldCheck aria-hidden className="size-3 text-status-success" />
            <span className="min-w-0 flex-1 truncate type-caption text-ink-secondary">Every viewer sees only the rows their own role can read.</span>
            <span className="shrink-0 type-caption text-muted-foreground tabular-nums">{viewCount} views · {sliders} {sliders === 1 ? "slider" : "sliders"} · {lineCount} lines</span>
          </footer>
        </>
      )}
    </div>
  );
}

function ChartCard({ block, body, values }: { block: Extract<CanvasBlock, { type: "bar_chart" }>; body: CanvasBody; values: Values }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const query = body.queries.find((q) => q.id === block.query);
  const parameters = useMemo(() => (query ? paramInputs(query, values) : []), [query, values]);
  const chart = useMemo<ChartDefinition>(() => block.chart, [block.chart]);
  return (
    <section aria-label={block.title} className="flex flex-col gap-2 rounded-[12px] border border-border bg-surface px-3.5 py-3">
      <div className="flex h-[18px] items-center gap-2">
        <h3 className="min-w-0 flex-1 type-title-section text-foreground">{block.title}</h3>
        <span ref={setSlot} className="flex items-center" />
      </div>
      <div className="flex h-[110px] flex-col">
        <LegendSlot.Provider value={slot}>
          <NativeChart chart={chart} draft={false} parameters={parameters} />
        </LegendSlot.Provider>
      </div>
    </section>
  );
}
