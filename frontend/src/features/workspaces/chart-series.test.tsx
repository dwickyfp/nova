import { describe, expect, it } from "vitest";
import { render } from "vitest-browser-react";
import "@/styles/index.css";
import { ThemeProvider } from "@/context/theme-provider";
import { ChartVisualization } from "./chart-visualization";
import type { QueryResponse } from "./types";

const weeks = ["2026-07-06", "2026-07-13", "2026-07-20"];
const result: QueryResponse = {
  success: true,
  columns: ["ORDER_WEEK", "REGION_NAME", "REVENUE"],
  column_types: ["DATE", "VARCHAR", "DECIMAL(18,2)"],
  rows: weeks.flatMap((week, i) => [
    [week, "North America", 300 + i * 10],
    [week, "Europe", 200 + i * 10],
  ]),
  row_count: 6,
  affected_rows: 0,
  elapsed_ms: 12,
  original_sql: "SELECT 1",
  executed_sql: "SELECT 1",
  warnings: [],
};

describe("chart series (frame 02h)", () => {
  it("adds a second measure while grouped, as one series per group and measure", async () => {
    const screen = await render(
      <ThemeProvider>
        <div style={{ width: 960, height: 520 }}>
          <ChartVisualization queryResult={result} />
        </div>
      </ThemeProvider>,
    );
    await expect.element(screen.getByText("North America", { exact: true }).first()).toBeVisible();
    // Grouped by REGION_NAME and only one number column: the frame still offers Add series.
    await screen.getByRole("button", { name: "Add series" }).click();
    await expect.element(screen.getByRole("combobox", { name: "Aggregate for Y axis 2" })).toHaveTextContent("Average");
    await expect.element(screen.getByText("North America · Sum of REVENUE")).toBeVisible();
    await expect.element(screen.getByText("Europe · Average of REVENUE")).toBeVisible();
    await screen.getByRole("button", { name: "Remove REVENUE" }).last().click();
    await expect.element(screen.getByText("North America", { exact: true }).first()).toBeVisible();
  });
});
