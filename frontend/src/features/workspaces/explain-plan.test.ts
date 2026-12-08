import { describe, expect, it } from "vitest";
import { explainPlanFromResult, explainSql } from "./explain-plan";
import type { QueryResponse } from "./types";

const ESC = String.fromCharCode(27);

function result(sql: string, rows: unknown[][], columns = ["Explain String"]) {
  return { success: true, original_sql: sql, columns, rows } as unknown as QueryResponse;
}

describe("explainPlanFromResult", () => {
  it("joins plan rows into text", () => {
    expect(
      explainPlanFromResult(result("EXPLAIN SELECT 1", [["PLAN FRAGMENT 0"], ["  RESULT SINK"]])),
    ).toBe("PLAN FRAGMENT 0\n  RESULT SINK");
  });

  it("drops the color codes EXPLAIN ANALYZE prints", () => {
    expect(
      explainPlanFromResult(
        result("EXPLAIN ANALYZE SELECT 1", [[`${ESC}[0mSummary${ESC}[0m`], [`    ${ESC}[1;31mQueryId: q${ESC}[0m`]]),
      ),
    ).toBe("Summary\n    QueryId: q");
  });

  it("ignores ordinary results", () => {
    expect(explainPlanFromResult(result("SELECT 1", [[1]], ["1"]))).toBeNull();
  });
});

describe("LakeSpace engine plans", () => {
  it("shows the plan column, not plan_type", () => {
    expect(
      explainPlanFromResult(
        result(
          "EXPLAIN SELECT * FROM orders",
          [
            ["logical_plan", "Projection: orders.id\n  TableScan: orders"],
            ["lakespace_policy", "the active role's access policy applies to lake.sales.orders"],
          ],
          ["plan_type", "plan"],
        ),
      ),
    ).toBe("Projection: orders.id\n  TableScan: orders\nthe active role's access policy applies to lake.sales.orders");
  });
});

describe("explainSql", () => {
  it("writes the engine's EXPLAIN form, never EXPLAIN COSTS", () => {
    expect(explainSql("SELECT 1;  ")).toBe("EXPLAIN SELECT 1");
    expect(explainSql("select * from t")).not.toMatch(/COSTS/i);
  });

  it("sends an EXPLAIN or DESCRIBE as written", () => {
    expect(explainSql("EXPLAIN LOGICAL SELECT 1;")).toBe("EXPLAIN LOGICAL SELECT 1");
    expect(explainSql("describe t")).toBe("describe t");
  });

  it("sends nothing for an empty statement", () => {
    expect(explainSql(" ; ")).toBeNull();
  });
});
