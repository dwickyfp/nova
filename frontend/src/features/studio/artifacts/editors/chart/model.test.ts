import { describe, expect, it } from "vitest";
import { chipsOf, encodingFor, type ChartBody } from "./model";

const body = {
  binding_id: "b",
  fields: [{ field_id: "week", name: "Week", role: "dimension" }, { field_id: "city", name: "City", role: "dimension" }, { field_id: "revenue", name: "Revenue", role: "measure" }],
  chart: {
    chart_id: "c", title: "t", dataset_id: "d", dataset_revision: 1, visual: "line",
    encoding: { kind: "cartesian", dimensions: [{ field_id: "week" }], measures: [{ field_id: "revenue", aggregation: "sum" }], color: { field_id: "city" } },
    filters: { expression: { type: "and", children: [{ type: "predicate", field: { dataset_id: "d", dataset_revision: 1, field_id: "year" }, op: "eq", values: [{ type: "string", value: "2026" }] }] } },
  },
} as unknown as ChartBody;

describe("chart shelves", () => {
  it("reads every shelf from the definition", () => {
    expect(chipsOf(body, "x").map((c) => c.label)).toEqual(["Week"]);
    expect(chipsOf(body, "y").map((c) => c.label)).toEqual(["SUM(Revenue)"]);
    expect(chipsOf(body, "color").map((c) => c.label)).toEqual(["City"]);
    expect(chipsOf(body, "size")).toEqual([]);
    expect(chipsOf(body, "filter").map((c) => c.label)).toEqual(["Year = 2026"]);
  });
  it("keeps the shelves when the mark changes", () => {
    expect(encodingFor(body.chart, "pie")).toMatchObject({ kind: "category", category: { field_id: "week" }, measure: { field_id: "revenue" } });
    expect(encodingFor(body.chart, "bar")).toMatchObject({ kind: "cartesian", color: { field_id: "city" } });
  });
});
