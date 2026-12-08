import type { QueryResponse } from "./types";

// EXPLAIN ANALYZE output carries terminal color codes; the plan view shows text.
const ANSI_COLOR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/**
 * Returns the plan text when a result set is an EXPLAIN plan, otherwise null.
 *
 * The check is on the leading keyword of the statement rather than on the
 * result shape: an EXPLAIN row set happens to hold one column today, but that
 * is an engine detail, while "the user asked for a plan" is the actual intent
 * we render for. The column-shape branch is kept only as a fallback for plans
 * loaded from history, where `original_sql` may have been rewritten.
 */
export function explainPlanFromResult(result: QueryResponse): string | null {
  if (!result.success || !result.rows.length) return null;
  const firstKeyword = result.original_sql
    .trim()
    .split(/\s+/, 1)[0]
    ?.toUpperCase();
  const looksLikePlan =
    firstKeyword === "EXPLAIN" ||
    (result.columns.length === 1 && /explain/i.test(result.columns[0] ?? ""));
  if (!looksLikePlan) return null;
  // The LakeSpace engine returns plan_type and plan columns: the plan text is
  // in plan, and each lakespace_policy row's plan names a governed table.
  const planColumn = Math.max(0, result.columns.findIndex((name) => name.toLowerCase() === "plan"));
  return result.rows
    .map((row) => String(row[planColumn] ?? "").replace(ANSI_COLOR, ""))
    .join("\n");
}

/**
 * The EXPLAIN statement for the statement at the cursor, in the form the
 * LakeSpace engine serves: `EXPLAIN statement`, which returns the optimized
 * plan. The engine has no separate cost form (no `EXPLAIN COSTS`), and
 * `EXPLAIN ANALYZE` would run the query, so Explain plan and Estimate cost
 * both send `EXPLAIN`.
 * A statement that already is an EXPLAIN or DESCRIBE is sent as written.
 */
export function explainSql(statement: string): string | null {
  const text = statement.replace(/;\s*$/, "").trim();
  if (!text) return null;
  return /^(explain|desc|describe)\b/i.test(text) ? text : `EXPLAIN ${text}`;
}

