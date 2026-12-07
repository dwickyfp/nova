import { describe, expect, it } from "vitest";
import { render } from "vitest-browser-react";
import { ResultGrid } from "./result-grid";
import "@/styles/index.css";

type Cell = string | number | boolean | null;

async function columnWidths(columns: string[], types: string[], rows: Cell[][], minWidth?: number) {
  const screen = await render(
    // Notebook output shrinks the table to its columns (outputs.tsx).
    <div style={{ width: 900 }} className={minWidth === undefined ? undefined : "[&_table]:w-0"}>
      <ResultGrid
        columns={columns}
        columnTypes={types}
        rows={rows}
        allRows={rows}
        firstRowNumber={1}
        sortColumn={null}
        sortDirection="asc"
        onSort={() => {}}
        onCellContextMenu={() => {}}
        minWidth={minWidth}
      />
    </div>,
  );
  const cols = [...screen.container.querySelectorAll("colgroup col")].slice(1);
  if (minWidth !== undefined)
    return [...screen.container.querySelectorAll("thead tr:first-child th")].map((th) => Math.round(th.getBoundingClientRect().width));
  return cols.map((col) => (col as HTMLElement).style.width);
}

describe("ResultGrid column widths", () => {
  it("keeps frame 02's widths for SQL results: 110 whole, 104 decimal, 130 long, 116 date", async () => {
    const widths = await columnWidths(
      ["REGION_NAME", "ORDERS", "REVENUE", "AVG_ORDER", "FIRST_ORDER"],
      ["VARCHAR", "BIGINT", "DECIMAL(18,2)", "DECIMAL(18,2)", "DATE"],
      [
        ["North America", 18204, 4812330.0, 264.36, "2026-07-01"],
        ["Africa", 2196, 402880.1, 183.46, "2026-07-02"],
      ],
    );
    expect(widths).toEqual(["", "110px", "130px", "104px", "116px"]);
  });

  it("fits short numbers to their header in notebook output (frame 03: CHURN_RATE 120, SEATS 90)", async () => {
    const widths = await columnWidths(
      ["PLAN", "CHURN_RATE", "SEATS"],
      ["VARCHAR", "DOUBLE", "BIGINT"],
      [
        ["Starter", 0.084, 3],
        ["Team", 0.041, 12],
        ["Enterprise", 0.012, 140],
      ],
    );
    // The last number column takes no spare width here: PLAN is text.
    expect(widths).toEqual(["", "120px", "90px"]);
  });

  it("frames notebook output at 420 px: PLAN takes the 168 px the numbers leave (frame 03)", async () => {
    const widths = await columnWidths(
      ["PLAN", "CHURN_RATE", "SEATS"],
      ["VARCHAR", "DOUBLE", "BIGINT"],
      [
        ["Starter", 0.084, 3],
        ["Team", 0.041, 12],
        ["Enterprise", 0.012, 140],
      ],
      418,
    );
    expect(widths).toEqual([40, 168, 120, 90]);
  });
});
