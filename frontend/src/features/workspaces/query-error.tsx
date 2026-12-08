import { useQuery } from "@tanstack/react-query";
import { Check, CircleX, Copy, MessageSquare, Play, Sparkle } from "./icons";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api-client";
import { queryErrorMessages } from "./query-messages";
import type { QueryResponse } from "./types";

/** Where in the statement the engine stopped, and what it could not find. */
export type EngineProblem = {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  /** The unknown column as written (`o.ammount`), when that is the failure. */
  column_ref: string | null;
  /** The unknown table's own name (`returns_q3`), when that is the failure. */
  table_ref: string | null;
  /** The database the unknown table was looked for in (`sales_db`). */
  table_schema: string | null;
  code: number | null;
};

const POSITION = /line (\d+), column (\d+)(?: to line (\d+), column (\d+))?/i;
const UNKNOWN_COLUMN = /Column '([^']+)' cannot be resolved|Unknown column '([^']+)'/i;
const UNKNOWN_TABLE = /Unknown table '([^']+)'|Table '([^']+)' (?:does not exist|not found)/i;
const CODE = /\((\d{4})\)/;

/** Reads the position and the unknown column out of an engine error message. */
export function parseEngineProblem(message: string | null | undefined, sql = ""): EngineProblem | null {
  if (!message) return null;
  const unknown = UNKNOWN_COLUMN.exec(message);
  const columnRef = unknown ? (unknown[1] ?? unknown[2]) : null;
  const missingTable = columnRef ? null : UNKNOWN_TABLE.exec(message);
  const qualified = missingTable ? (missingTable[1] ?? missingTable[2]).replace(/[`"]/g, "") : null;
  const tableRef = qualified ? (qualified.split(".").pop() ?? qualified) : null;
  const tableSchema = qualified?.includes(".") ? (qualified.split(".").slice(-2)[0] ?? null) : null;
  const ref = columnRef ?? tableRef;
  const code = CODE.exec(message);
  const found = { column_ref: columnRef, table_ref: tableRef, table_schema: tableSchema, code: code ? Number(code[1]) : null };
  const position = POSITION.exec(message);
  if (position) {
    const line = Number(position[1]);
    const column = Number(position[2]);
    const endLine = position[3] ? Number(position[3]) : line;
    const endColumn = position[4] ? Number(position[4]) : column + (ref?.length ?? 1);
    return { line, column, endLine, endColumn, ...found };
  }
  if (ref) {
    // No position in the message: find the reference in the statement.
    const lines = sql.split("\n");
    for (let index = 0; index < lines.length; index++) {
      const at = lines[index].indexOf(ref);
      if (at >= 0)
        return { line: index + 1, column: at + 1, endLine: index + 1, endColumn: at + 1 + ref.length, ...found };
    }
  }
  return null;
}

/**
 * Where a failed statement stopped: the engine's own position when it sent
 * one, else what its message says.
 */
export function resultProblem(result: QueryResponse): EngineProblem | null {
  const engine = result.engine_error;
  if (engine?.line && engine.column) {
    return {
      line: engine.line,
      column: engine.column,
      endLine: engine.line,
      endColumn: engine.column + 1,
      column_ref: null,
      table_ref: null,
      table_schema: null,
      code: null,
    };
  }
  return parseEngineProblem(result.error ?? queryErrorMessages(result)[0], result.original_sql ?? "");
}

/** The engine's error as copied: code, SQLSTATE, position, message and hint. */
export function engineErrorText(result: QueryResponse): string | null {
  const engine = result.engine_error;
  if (!engine) return null;
  // The engine's own error format (ADR-002 §5).
  const state = engine.sqlstate ? ` (${engine.sqlstate})` : "";
  const where = engine.line && engine.column ? ` at line ${engine.line}, column ${engine.column}` : "";
  return [`${engine.code}${state}${where}: ${engine.message}`, engine.hint ? `  hint: ${engine.hint}` : null]
    .filter(Boolean)
    .join("\n");
}

/** The table an alias (or a bare table name) stands for in `FROM`/`JOIN` clauses. */
export function tableForAlias(sql: string, alias: string): string | null {
  const pattern = /\b(?:FROM|JOIN)\s+([\w.`"]+)(?:\s+(?:AS\s+)?([A-Za-z_]\w*))?/gi;
  for (const match of sql.matchAll(pattern)) {
    const table = match[1].replace(/[`"]/g, "");
    const name = match[2];
    if (name?.toLowerCase() === alias.toLowerCase() || table.split(".").pop()?.toLowerCase() === alias.toLowerCase())
      return table;
  }
  return null;
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length];
}

/** The closest real column name, when one is close enough to be a typo. */
export function closestColumn(name: string, columns: string[]): string | null {
  let best: string | null = null;
  let bestScore = Infinity;
  for (const candidate of columns) {
    const score = distance(name.toLowerCase(), candidate.toLowerCase());
    if (score < bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best && bestScore <= Math.max(1, Math.floor(name.length / 4)) ? best : null;
}

type ColumnItem = { label: string; detail?: string | null };

/** The table and its columns behind an unknown column, read as the active role. */
export function useColumnSuggestion(
  problem: EngineProblem | null,
  sql: string,
  database: string,
  role: string,
) {
  const ref = problem?.column_ref ?? null;
  const [alias, name] = ref?.includes(".") ? (ref.split(".").slice(-2) as [string, string]) : [null, ref];
  const table = alias ? tableForAlias(sql, alias) : (sql.match(/\bFROM\s+([\w.]+)/i)?.[1] ?? null);
  const columns = useQuery({
    queryKey: ["workspaces", "error-columns", database, role, table],
    enabled: Boolean(name && table && database),
    staleTime: 60_000,
    queryFn: () =>
      api.get<{ items: ColumnItem[] }>(
        `/query/completions?kind=column&database=${encodeURIComponent(database)}&role=${encodeURIComponent(role)}&table=${encodeURIComponent(table ?? "")}`,
      ),
  });
  const items = columns.data?.items ?? [];
  const suggestion = name ? closestColumn(name, items.map((item) => item.label)) : null;
  const detail = items.find((item) => item.label === suggestion)?.detail ?? null;
  return { table, name, suggestion, detail };
}

/** Plain words for the engine's message: "Column 'o.ammount' was not found in sales_db.orders". */
export function problemTitle(result: QueryResponse, problem: EngineProblem | null, table: string | null): string {
  // A LakeSpace engine error is shown in the engine's own words.
  if (result.engine_error?.message) return result.engine_error.message;
  if (problem?.column_ref)
    return `Column '${problem.column_ref}' was not found${table ? ` in ${table}` : ""}`;
  if (problem?.table_ref) {
    const schema = problem.table_schema ?? result.context_schema ?? null;
    return `Table '${problem.table_ref}' was not found${schema ? ` in ${schema}` : ""}`;
  }
  return queryErrorMessages(result)[0];
}

/**
 * A failed statement (frame 02p): one danger card that says what failed, where
 * and the likely fix, then the run's identity. A LakeSpace engine error shows
 * the engine's own message, fix and code; Copy error adds its SQLSTATE.
 */
export function QueryErrorView({
  result,
  role,
  queryId,
  problem,
  suggestion,
  table,
  onReplace,
  onAskFix,
  context,
  onRunFrom,
}: {
  result: QueryResponse;
  role: string;
  queryId: string | null;
  problem: EngineProblem | null;
  suggestion: string | null;
  table: string | null;
  onReplace: (() => void) | null;
  onAskFix: () => void;
  /** In a Run all (frame 02z): which query of how many, and why the rest ran or not. */
  context?: string;
  /** In a Run all: runs this statement and the ones after it again. */
  onRunFrom?: () => void;
}) {
  const messages = queryErrorMessages(result);
  const engine = result.engine_error ?? null;
  const where = problem ? `Line ${problem.line}, column ${problem.column}.` : null;
  const hint = [
    where,
    suggestion ? `Did you mean ${suggestion}?` : null,
    engine?.hint ? `Hint: ${engine.hint}` : null,
  ]
    .filter(Boolean)
    .join(" ");
  // A Run all failure (02z) names the database it ran in; a single run (02p) the error code.
  const database = problem?.table_schema ?? result.context_schema ?? null;
  const facts: Array<[string, string, boolean]> = [
    ...(queryId ? ([["Query ID", queryId, true]] as Array<[string, string, boolean]>) : []),
    ["Run as", role || "No role", true],
    ...(context && database
      ? ([["Database", database, true]] as Array<[string, string, boolean]>)
      : engine
        ? // The engine's code exactly as it sent it, so it can be searched in the docs.
          ([["Error code", engine.code, true]] as Array<[string, string, boolean]>)
        : problem?.code || result.error_code
          ? ([["Error code", errorCode(problem?.code ?? null, result.error_code ?? null, problem), false]] as Array<[string, string, boolean]>)
          : []),
  ];
  return (
    // A Run all failure (02z) uses ws_astro's spacing: 10 px gaps, 12/14 px padding.
    <div className={cn("flex flex-col", context ? "gap-2.5 px-3.5 py-3" : "gap-3 px-4 py-3.5")}>
      <div role="alert" className="flex gap-2.5 rounded-[10px] bg-status-danger-bg px-3.5 py-3">
        <CircleX aria-hidden className="mt-px size-4 shrink-0 text-status-danger" />
        <div className="flex min-w-0 flex-col gap-1">
          <div className="type-body-medium text-foreground">{problemTitle(result, problem, table)}</div>
          <div className="type-caption text-ink-secondary">
            {context ?? (hint || (messages.length > 1 ? messages.slice(1).join(" ") : messages[0]))}
          </div>
          <div className="flex flex-wrap gap-2 pt-1.5">
            {onReplace && suggestion ? (
              <Button size="sm" variant="secondary" onClick={onReplace}>
                <Check />
                Replace with {suggestion}
              </Button>
            ) : null}
            {context ? (
              <Button size="sm" variant="secondary" onClick={onAskFix}>
                <Sparkle />
                Fix with Astro
              </Button>
            ) : (
              <Button size="sm" variant="ghost" onClick={onAskFix}>
                <MessageSquare />
                Ask Astro to fix
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                void navigator.clipboard.writeText(engineErrorText(result) ?? messages.join("\n"));
                toast.success("Error copied");
              }}
            >
              <Copy />
              Copy error
            </Button>
            {onRunFrom ? (
              <Button size="sm" variant="ghost" onClick={onRunFrom}>
                <Play />
                Run from here
              </Button>
            ) : null}
          </div>
        </div>
      </div>
      <dl className={context ? "flex flex-wrap gap-x-4 p-0.5" : "flex flex-col"}>
        {facts.map(([label, value, mono]) => (
          <div key={label} className={cn("flex items-center", context ? "gap-1.5" : "h-7 gap-3")}>
            <dt className={context ? "type-caption text-muted-foreground" : "w-28 shrink-0 type-body text-muted-foreground"}>{label}</dt>
            <dd className={cn(mono ? "type-mono" : "type-body", context ? "text-ink-secondary" : "text-foreground")}>{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function errorCode(code: number | null, kind: string | null, problem: EngineProblem | null): string {
  const words = problem?.column_ref
    ? "unknown column"
    : problem?.table_ref
      ? "unknown table"
      : kind
        ? kind.replace(/_/g, " ")
        : null;
  if (code && words) return `${code} · ${words}`;
  return String(code ?? words ?? "");
}
