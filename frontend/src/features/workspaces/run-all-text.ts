import { parseEngineProblem } from "./query-error";
import { queryErrorMessages } from "./query-messages";
import type { RunStep } from "./run-all";
import type { QueryResponse } from "./types";

/**
 * What a statement is about, for the line under "Results N of M": the comment
 * right above it, else the first table it reads.
 */
export function statementLabel(source: string, step: RunStep, sql: string): string | null {
  const lines = source.split("\n");
  const above = lines[step.line - 2]?.trim() ?? "";
  // The file's own opening comment describes the whole file, not one query.
  if (step.line > 2 && above.startsWith("--")) {
    const text = above.replace(/^--+\s*/, "").trim();
    if (text) return text;
  }
  const from = /\bfrom\s+([\w.`"]+)/i.exec(sql);
  return from ? `From ${from[1].replace(/[`"]/g, "")}` : null;
}

/** "returns_q3 was not found in sales_db", or the engine message in plain words. */
export function failureSentence(result: QueryResponse): string {
  const problem = parseEngineProblem(result.error, result.original_sql ?? "");
  if (problem?.column_ref) return `${problem.column_ref} was not found`;
  if (problem?.table_ref) {
    const schema = problem.table_schema ?? result.context_schema ?? null;
    return `${problem.table_ref} was not found${schema ? ` in ${schema}` : ""}`;
  }
  return queryErrorMessages(result)[0].replace(/\.$/, "");
}

