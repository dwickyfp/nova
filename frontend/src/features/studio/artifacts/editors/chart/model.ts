/**
 * The Chart body (`chart/1`): one native chart definition, the binding that
 * names its dataset, and the dataset's field list (names and roles only, as
 * they were when the chart was made) for the designer's field panel. Rows
 * are never stored: the preview reads them with the viewer's role.
 *
 * The shelves are a view of the definition: X is the first dimension, Y the
 * measures, Color the colour dimension, Size the scatter size and Filter the
 * chart's own predicates (one level of AND).
 */
import type {
  CartesianEncoding, ChartDefinition, Dimension, Measure, Predicate, ScatterEncoding,
} from "@/features/native-dataviz/contracts";
import type { ArtifactContent } from "../../editor-contract";

export type FieldRole = "dimension" | "measure";
export type ChartField = { field_id: string; name: string; role: FieldRole };
export type ChartBody = { chart: ChartDefinition; binding_id: string; fields: ChartField[] };
export type Shelf = "x" | "y" | "color" | "size" | "filter";
export type Mark = "bar" | "line" | "area" | "scatter" | "pie" | "table";

export const SHELVES: { id: Shelf; label: string; path: string }[] = [
  { id: "x", label: "X", path: "/chart/encoding/dimensions" },
  { id: "y", label: "Y", path: "/chart/encoding/measures" },
  { id: "color", label: "Color", path: "/chart/encoding/color" },
  { id: "size", label: "Size", path: "/chart/encoding/size" },
  { id: "filter", label: "Filter", path: "/chart/filters" },
];

export function chartBody(content: { body: Record<string, unknown> }): ChartBody {
  const b = content.body as Partial<ChartBody>;
  return { chart: b.chart as ChartDefinition, binding_id: b.binding_id ?? "", fields: Array.isArray(b.fields) ? b.fields : [] };
}

export function emptyChart(): ArtifactContent<"chart"> {
  return { kind: "chart", schema: "chart/1", bindings: [], body: { chart: null, binding_id: "", fields: [] } };
}

const AGG_LABEL: Record<string, string> = { sum: "SUM", avg: "AVG", min: "MIN", max: "MAX", count: "COUNT", count_distinct: "COUNTD", median: "MEDIAN" };

/** A chip on a shelf: what it reads and whether it is a dimension or a measure. */
export type Chip = { key: string; label: string; role: FieldRole };

function nameOf(fields: ChartField[], id: string) {
  return fields.find((f) => f.field_id === id)?.name ?? (id.charAt(0).toUpperCase() + id.slice(1).replace(/_/g, " "));
}

export function predicates(chart: ChartDefinition): Predicate[] {
  const e = chart.filters?.expression as Predicate | { type: "and"; children: Predicate[] } | undefined;
  if (!e) return [];
  if (e.type === "and") return e.children.filter((c): c is Predicate => !c.type || c.type === "predicate");
  return !e.type || e.type === "predicate" ? [e as Predicate] : [];
}

const OPS: Partial<Record<Predicate["op"], string>> = { eq: "=", neq: "≠", lt: "<", lte: "≤", gt: ">", gte: "≥", in: "in", not_in: "not in" };

/** The chips of one shelf. */
export function chipsOf(body: ChartBody, shelf: Shelf): Chip[] {
  const { chart, fields } = body;
  if (!chart) return [];
  const enc = chart.encoding as Partial<CartesianEncoding & ScatterEncoding>;
  const dim = (d: Dimension | null | undefined): Chip[] => (d ? [{ key: d.field_id, label: nameOf(fields, d.field_id), role: "dimension" }] : []);
  const mea = (m: Measure): Chip => ({ key: `${m.aggregation}:${m.field_id}`, label: `${AGG_LABEL[m.aggregation] ?? m.aggregation.toUpperCase()}(${nameOf(fields, m.field_id)})`, role: "measure" });
  if (shelf === "x") return enc.kind === "scatter" ? [{ key: String(enc.x), label: nameOf(fields, String(enc.x)), role: "measure" }] : dim(enc.dimensions?.[0]);
  if (shelf === "y") return enc.kind === "scatter" ? [{ key: String(enc.y), label: nameOf(fields, String(enc.y)), role: "measure" }] : (enc.measures ?? []).map(mea);
  if (shelf === "color") return dim(enc.color);
  if (shelf === "size") return enc.kind === "scatter" && enc.size ? [{ key: enc.size, label: nameOf(fields, enc.size), role: "measure" }] : [];
  return predicates(chart).map((p) => ({
    key: `${p.field.field_id}:${p.op}:${(p.values ?? []).map((v) => v.value).join(",")}`,
    label: `${nameOf(fields, p.field.field_id)} ${OPS[p.op] ?? p.op} ${(p.values ?? []).map((v) => v.value).join(", ")}`.trim(),
    role: "dimension",
  }));
}

/** The encoding for a mark, carrying over the fields the shelves already hold. */
export function encodingFor(chart: ChartDefinition, mark: Mark): ChartDefinition["encoding"] {
  const enc = chart.encoding as Partial<CartesianEncoding & ScatterEncoding>;
  const dims = enc.kind === "scatter" ? [] : enc.dimensions ?? [];
  const measures = enc.kind === "scatter" ? [] : enc.measures ?? [];
  if (mark === "pie") return { kind: "category", category: dims[0] ?? { field_id: "" }, measure: measures[0] ?? { field_id: "", aggregation: "sum" } };
  if (mark === "table") return { kind: "table", dimensions: dims, measures };
  if (mark === "scatter") return { kind: "scatter", x: measures[0]?.field_id ?? "", y: measures[1]?.field_id ?? measures[0]?.field_id ?? "", color: enc.color ?? null };
  return { kind: "cartesian", dimensions: dims, measures, color: enc.color ?? null };
}

export const markOf = (chart: ChartDefinition | null): Mark => {
  const v = chart?.visual;
  return v === "bar" || v === "line" || v === "area" || v === "scatter" || v === "pie" || v === "table" ? v : "bar";
};
