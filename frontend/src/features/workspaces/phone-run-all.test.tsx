import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { PhoneRunAllResults } from "./phone-run-all";
import type { RunStep } from "./run-all";
import { failureSentence, statementLabel } from "./run-all-text";
import type { QueryResponse } from "./types";

const SOURCE = `-- Q3 review
SELECT region_name FROM sales_db.orders;

-- Revenue by category
SELECT category, COUNT(*) AS orders, SUM(amount) AS revenue FROM sales_db.orders;

SELECT * FROM sales_db.returns_q3;`;

const ok = (sql: string, columns: string[], types: string[], rows: unknown[][], ms: number): QueryResponse =>
  ({ success: true, columns, column_types: types, rows, row_count: rows.length, affected_rows: 0, elapsed_ms: ms, original_sql: sql, executed_sql: sql, warnings: [] }) as unknown as QueryResponse;
const failed = {
  success: false, columns: [], rows: [], row_count: 0, affected_rows: 0, elapsed_ms: 31,
  original_sql: "SELECT * FROM sales_db.returns_q3", executed_sql: "", warnings: [],
  error: "SQL error: (5502) Getting analyzing error. Detail message: Unknown table 'sales_db.returns_q3'.",
} as unknown as QueryResponse;

const results = [
  ok("SELECT region_name FROM sales_db.orders", ["REGION_NAME"], ["VARCHAR"], [["North"]], 100),
  ok("SELECT category, COUNT(*) AS orders, SUM(amount) AS revenue FROM sales_db.orders", ["CATEGORY", "ORDERS", "REVENUE"], ["VARCHAR", "BIGINT", "DECIMAL(18,2)"], [["Electronics", 4212, 1802440]], 312),
  failed,
];
const steps: RunStep[] = [
  { line: 2, endLine: 2, state: "success", resultIndex: 0, startedAt: 0 },
  { line: 5, endLine: 5, state: "success", resultIndex: 1, startedAt: 0 },
  { line: 7, endLine: 7, state: "error", resultIndex: 2, startedAt: 0 },
];

describe("Run all text", () => {
  it("names a query by the comment above it, not the file's opening comment", () => {
    expect(statementLabel(SOURCE, steps[1], results[1].original_sql!)).toBe("Revenue by category");
    expect(statementLabel(SOURCE, steps[0], results[0].original_sql!)).toBe("From sales_db.orders");
  });

  it("says what was not found in plain words", () => {
    expect(failureSentence(failed)).toBe("returns_q3 was not found in sales_db");
  });
});

describe("PhoneRunAllResults", () => {
  it("shows totals, the selected result as rows and where the failure is", async () => {
    const onSelect = vi.fn();
    const onBack = vi.fn();
    const screen = await render(
      <PhoneRunAllResults
        title="orders_by_region.sql" source={SOURCE} steps={steps} results={results} selected={1} running={false}
        onFail="continue" onFailChange={() => {}} onSelect={onSelect} onBack={onBack} onRunAgain={() => {}}
        onDownload={null} errorView={null}
      />,
    );
    await expect.element(screen.getByRole("dialog", { name: "Run all results" })).toBeVisible();
    await expect.element(screen.getByText("Run all · 3 queries · 443 ms")).toBeVisible();
    await expect.element(screen.getByText("2 succeeded")).toBeVisible();
    await expect.element(screen.getByText("Revenue by category · 1 row · 312 ms")).toBeVisible();
    await expect.element(screen.getByText("4,212 orders")).toBeVisible();
    await expect.element(screen.getByText("1,802,440.00")).toBeVisible();
    await expect
      .element(screen.getByText("Query 3 failed: returns_q3 was not found in sales_db. Tap 3 for the error and Fix with Astro."))
      .toBeVisible();
    await screen.getByRole("button", { name: "Result 3, Failed" }).click();
    expect(onSelect).toHaveBeenCalledWith(2);
    await screen.getByRole("button", { name: "Back to the editor" }).click();
    expect(onBack).toHaveBeenCalled();
  });
});
