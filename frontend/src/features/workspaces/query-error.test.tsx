import { describe, expect, it } from "vitest";
import { render } from "vitest-browser-react";
import { page } from "vitest/browser";
import { engineErrorText, QueryErrorView, resultProblem } from "./query-error";
import type { QueryResponse } from "./types";
import "@/styles/index.css";

const refused: QueryResponse = {
  success: false,
  columns: [],
  rows: [],
  row_count: 0,
  affected_rows: 0,
  elapsed_ms: 0,
  original_sql: "",
  executed_sql: "",
  warnings: [],
  error: "file_format is not a LakeSpace property",
  error_code: "LAKESPACE_SYNONYM_NOT_ALLOWED",
  engine_error: {
    code: "LAKESPACE_SYNONYM_NOT_ALLOWED",
    sqlstate: "42601",
    message: "file_format is not a LakeSpace property",
    hint: "use FORMAT =",
    line: 2,
    column: 3,
  },
};

describe("a LakeSpace engine error", () => {
  it("takes its position from the engine", () => {
    expect(resultProblem(refused)).toMatchObject({ line: 2, column: 3, column_ref: null });
  });

  it("copies the code, SQLSTATE, position, message and fix", () => {
    expect(engineErrorText(refused)).toBe(
      "LAKESPACE_SYNONYM_NOT_ALLOWED (42601) at line 2, column 3: file_format is not a LakeSpace property\n  hint: use FORMAT =",
    );
    expect(engineErrorText({ ...refused, engine_error: null })).toBeNull();
  });

  it("shows the engine's message, fix and exact code in the result panel", async () => {
    render(
      <QueryErrorView
        result={refused}
        role="ACCOUNTADMIN"
        queryId={null}
        problem={resultProblem(refused)}
        suggestion={null}
        table={null}
        onReplace={null}
        onAskFix={() => {}}
      />,
    );
    await expect.element(page.getByRole("alert")).toHaveTextContent("file_format is not a LakeSpace property");
    await expect.element(page.getByText("Line 2, column 3. Hint: use FORMAT =")).toBeVisible();
    await expect.element(page.getByText("LAKESPACE_SYNONYM_NOT_ALLOWED", { exact: true })).toBeVisible();
    await expect.element(page.getByText("LAKESPACE SYNONYM NOT ALLOWED")).not.toBeInTheDocument();
  });
});
