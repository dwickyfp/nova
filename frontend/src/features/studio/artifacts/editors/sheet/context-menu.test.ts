import { describe, expect, it, vi } from "vitest";
import type { ArtifactRegion } from "../../editor-contract";
import { bindSheetMenu, sheetContextMenu } from "./context-menu";
import { fromTsv, shiftBlocked, shiftTab, toTsv, type SheetTab } from "./model";

const tab = (over: Partial<SheetTab> = {}): SheetTab => ({
  sheet_id: "s1", name: "Sheet 1", columns: [90, 80, 70], row_count: 10, header_rows: [1], total_rows: [6],
  cells: { A2: { value: "Jakarta" }, B2: { value: 4 }, B3: { value: 6 }, B6: { formula: "=SUM(B2:B5)" }, C6: { formula: "=B6*2" } },
  ranges: [], rules: [{ range: "A2:A5", equals: "Jakarta", tone: "success" }],
  comments: [{ comment_id: "c", cell: "B3", author: "astro", created_at: "2026-12-01T00:00:00Z", body: "Check", replies: [], resolved: false }],
  ...over,
});

const region = (range: string): ArtifactRegion => ({ anchor: { type: "cells", sheet: "s1", range }, label: range, detail: null, icon: "table", rect: { x: 0, y: 0, width: 1, height: 1 } });

describe("shiftTab", () => {
  it("inserts rows and moves cells, formulas, bands, rules and comments", () => {
    const next = shiftTab(tab(), { axis: "row", at: 2, count: 2 });
    expect(next.row_count).toBe(12);
    expect(next.cells.A2).toEqual({ value: "Jakarta" });
    expect(next.cells.B5).toEqual({ value: 6 });
    expect(next.cells.B8).toEqual({ formula: "=SUM(B2:B7)" });
    expect(next.cells.C8).toEqual({ formula: "=B8*2" });
    expect(next.total_rows).toEqual([8]);
    expect(next.header_rows).toEqual([1]);
    expect(next.rules[0].range).toBe("A2:A7");
    expect(next.comments[0].cell).toBe("B5");
  });

  it("deletes rows; references into them become #REF!", () => {
    const next = shiftTab(tab({ cells: { B2: { value: 4 }, B3: { value: 6 }, C5: { formula: "=B3+SUM(B2:B4)" } } }), { axis: "row", at: 2, count: -1 });
    expect(next.cells.B2).toEqual({ value: 4 });
    expect(next.cells.C4).toEqual({ formula: "=#REF!+SUM(B2:B3)" });
    expect(next.comments).toEqual([]);
    expect(next.row_count).toBe(9);
  });

  it("inserts columns with the neighbour's width", () => {
    const next = shiftTab(tab(), { axis: "col", at: 1, count: 1 });
    expect(next.columns).toEqual([90, 90, 80, 70]);
    expect(next.cells.C2).toEqual({ value: 4 });
    expect(next.cells.C6).toEqual({ formula: "=SUM(C2:C5)" });
    expect(next.cells.D6).toEqual({ formula: "=C6*2" });
  });

  it("refuses a shift inside a block that comes from data", () => {
    const ranges = [{ range: "A2:C5", binding_id: "b", fields: ["a", "b", "c"], query: { revision: 1, dimensions: [], measures: [] } }];
    expect(shiftBlocked(tab({ ranges }), { axis: "row", at: 3, count: 1 })).toBe("A2:C5 comes from data");
    expect(shiftBlocked(tab({ ranges }), { axis: "row", at: 1, count: 1 })).toBeNull();
    expect(shiftBlocked(tab({ ranges }), { axis: "row", at: 4, count: -2 })).toBe("A2:C5 comes from data");
  });
});

describe("clipboard text", () => {
  it("round-trips a block as tab-separated text", () => {
    expect(toTsv({ c0: 0, r0: 0, c1: 1, r1: 1 }, (c, r) => `${c}${r}`)).toBe("00\t10\n01\t11");
    expect(fromTsv("1,200\tJakarta\n=A1*2\t\n", { col: 1, row: 1 })).toEqual({
      B2: { value: 1200 }, C2: { value: "Jakarta" }, B3: { formula: "=A1*2" }, C3: { value: null },
    });
  });
});

describe("sheetContextMenu (AR9c)", () => {
  it("lists the frame's items for the bound sheet and runs them on the range", () => {
    const run = vi.fn();
    const unbind = bindSheetMenu({ sheetId: "s1", readOnly: false, blocked: () => null, run });
    const items = sheetContextMenu(region("B7:G13"));
    expect(items.map((i) => i?.label ?? "-")).toEqual([
      "Cut", "Copy", "Paste", "-", "Insert 7 rows above", "Insert 6 columns left", "Clear contents", "Delete rows 7–13", "-",
      "Add comment", "Format cells…", "Chart this range",
    ]);
    expect(items[7]?.danger).toBe(true);
    items[7]?.run();
    expect(run).toHaveBeenCalledWith("delete-rows", { c0: 1, r0: 6, c1: 6, r1: 12 });
    unbind();
    expect(sheetContextMenu(region("B7:G13"))).toEqual([]);
  });

  it("leaves only Copy and Chart this range for a reader", () => {
    const unbind = bindSheetMenu({ sheetId: "s1", readOnly: true, blocked: () => null, run: vi.fn() });
    const enabled = sheetContextMenu(region("A1")).filter((i) => i && !i.disabled).map((i) => i!.label);
    expect(enabled).toEqual(["Copy", "Chart this range"]);
    unbind();
  });
});
