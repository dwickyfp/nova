/**
 * The Canvas body (`canvas/1`): a declarative app built from a fixed set of
 * governed parts (Page, Segmented, Slider, Metric, BarChart, Section). The
 * preview draws it; every number comes from a native dataset query run with
 * the viewer's role, with the controls passed as dataset parameters. No code
 * runs in the browser: `App.tsx` in the Code tab is the readable form of this
 * body, generated from it, and `canvas.json` is the body itself.
 */
import type { ChartDefinition } from "@/features/native-dataviz/contracts";
import type { ArtifactContent } from "../../editor-contract";

export type ChoiceParam = { id: string; kind: "choice"; options: string[]; default: string };
export type NumberParam = { id: string; kind: "number"; label: string; min: number; max: number; unit: string; default: number; baseline?: number };
export type CanvasParam = ChoiceParam | NumberParam;
export type CanvasQuery = { id: string; var: string; binding_id: string; dataset_id: string; dataset_revision: number; fields: string[]; params: string[]; sql?: string };
export type ValueFormat = { prefix?: string; suffix?: string; scale?: number; decimals: number; percent?: boolean };
export type CanvasBlock =
  | { block_id: string; type: "segmented"; param: string }
  | { block_id: string; type: "slider"; param: string }
  | { block_id: string; type: "metric"; label: string; query: string; field: string; delta_field: string; format: ValueFormat; delta_format: ValueFormat; better: "up" | "down" | "estimate"; note?: string }
  | { block_id: string; type: "bar_chart"; title: string; query: string; x: string; y: string; chart: ChartDefinition }
  | { block_id: string; type: "section"; title: string; query: string; narrative: string };
export type CanvasBody = { title: string; subtitle: string; params: CanvasParam[]; queries: CanvasQuery[]; blocks: CanvasBlock[]; published?: number | null };

export function canvasBody(content: { body: Record<string, unknown> }): CanvasBody {
  const b = content.body as Partial<CanvasBody>;
  return { title: b.title ?? "Untitled canvas", subtitle: b.subtitle ?? "", params: b.params ?? [], queries: b.queries ?? [], blocks: b.blocks ?? [], published: b.published ?? null };
}

export function emptyCanvas(): ArtifactContent<"canvas"> {
  return { kind: "canvas", schema: "canvas/1", bindings: [], body: { title: "Untitled canvas", subtitle: "", params: [], queries: [], blocks: [] } };
}

/** Problems that keep a body from drawing; the Code tab lists them for `canvas.json`. */
export function validate(body: unknown): string[] {
  const problems: string[] = [];
  if (!body || typeof body !== "object" || Array.isArray(body)) return ["canvas.json must be an object."];
  const b = body as Record<string, unknown>;
  if (typeof b.title !== "string") problems.push("title must be text.");
  for (const key of ["params", "queries", "blocks"]) if (!Array.isArray(b[key])) problems.push(`${key} must be a list.`);
  if (problems.length) return problems;
  const c = b as unknown as CanvasBody;
  const params = new Set(c.params.map((p) => p.id));
  const queries = new Set(c.queries.map((q) => q.id));
  c.blocks.forEach((block, i) => {
    if ((block.type === "segmented" || block.type === "slider") && !params.has(block.param)) problems.push(`Block ${i + 1} uses the unknown control "${block.param}".`);
    if ((block.type === "metric" || block.type === "bar_chart" || block.type === "section") && !queries.has(block.query)) problems.push(`Block ${i + 1} reads the unknown query "${block.query}".`);
    if (!["segmented", "slider", "metric", "bar_chart", "section"].includes(block.type)) problems.push(`Block ${i + 1} is not a part the canvas can draw.`);
  });
  return problems;
}

export function formatValue(value: number | null, f: ValueFormat, signed = false): string {
  if (value === null || !Number.isFinite(value)) return "–";
  const v = f.percent ? value * 100 : value / (f.scale ?? 1);
  const text = Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: f.decimals, maximumFractionDigits: f.decimals });
  const sign = signed ? (v < 0 ? "−" : "+") : v < 0 ? "−" : "";
  return `${sign}${f.prefix ?? ""}${text}${f.percent ? "%" : ""}${f.suffix ?? ""}`;
}

/** A part's title with control values filled in: "What changes at {discount}% discount". */
export function fill(template: string, values: Record<string, string | number>) {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? `{${key}}`));
}

const pascal = (s: string) => s.replace(/[^A-Za-z0-9 ]/g, " ").split(/\s+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join("") || "Canvas";
const quote = (s: string) => `'${s.replace(/'/g, "\\'")}'`;
const UNIT_WORD: Record<string, string> = { "%": "percent" };

/**
 * `App.tsx`: the readable form of the body, line by line, with the lines each
 * block owns (1-based, inclusive) so a change to a block marks its lines.
 */
export function appSource(c: CanvasBody): { lines: string[]; blocks: Map<string, [number, number]> } {
  const used = ["Page", ...new Set(c.blocks.map((b) => ({ segmented: "Segmented", slider: "Slider", metric: "Metric", bar_chart: "BarChart", section: "Section" })[b.type]))];
  const lines = [
    `import { ${used.join(", ")} } from '@lakespace/canvas';`,
    "import { useQuery, useParam } from '@lakespace/canvas/data';",
    "",
    "// Every query runs as the person viewing the canvas, under their active role.",
    `export default function ${pascal(c.title)}() {`,
    ...c.params.map((p) => p.kind === "choice"
      ? `  const ${p.id} = useParam(${quote(p.id)}, ${quote(p.default)});`
      : `  const ${p.id} = useParam(${quote(p.id)}, ${p.default}); // ${UNIT_WORD[p.unit] ?? p.unit}, ${p.min} to ${p.max}`),
    "",
    ...c.queries.map((q) => `  const ${q.var} = useQuery(${quote(q.id)}, { ${q.params.join(", ")} });`),
    "",
    "  return (",
    `    <Page title=${quote(c.title)} subtitle=${quote(c.subtitle)}>`,
  ];
  const blocks = new Map<string, [number, number]>();
  const varOf = (id: string) => c.queries.find((q) => q.id === id)?.var ?? id;
  for (const b of c.blocks) {
    const start = lines.length + 1;
    if (b.type === "segmented") {
      const p = c.params.find((x) => x.id === b.param);
      lines.push(`      <Segmented param=${quote(b.param)} options={[${p?.kind === "choice" ? p.options.map(quote).join(", ") : ""}]} />`);
    } else if (b.type === "slider") {
      const p = c.params.find((x) => x.id === b.param);
      lines.push(p?.kind === "number" ? `      <Slider param=${quote(b.param)} label=${quote(p.label)} min={${p.min}} max={${p.max}} unit=${quote(p.unit)} />` : `      <Slider param=${quote(b.param)} />`);
    } else if (b.type === "metric") {
      lines.push(`      <Metric label=${quote(b.label)} value={${varOf(b.query)}.${b.field}} delta={${varOf(b.query)}.${b.delta_field}} />`);
    } else if (b.type === "bar_chart") {
      lines.push(`      <BarChart title=${quote(b.title)} data={${varOf(b.query)}} x=${quote(b.x)} y=${quote(b.y)} />`);
    } else {
      lines.push(`      <Section title={\`${b.title.replace(/\{(\w+)\}/g, "$${$1}")}\`} source={${varOf(b.query)}}>`, `        {${varOf(b.query)}.narrative}`, "      </Section>");
    }
    blocks.set(b.block_id, [start, lines.length]);
  }
  lines.push("    </Page>", "  );", "}");
  return { lines, blocks };
}
