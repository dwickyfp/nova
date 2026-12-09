import { memo, useEffect, useMemo, useRef, useState } from "react";
import { ChartColumn, ChevronRight, Copy, Download, Table2 } from "./icons";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Markdown } from "@/features/assistant/markdown";
import { readToken } from "@/lib/read-token";
import { cn } from "@/lib/utils";
import { ChartVisualization } from "../chart-visualization";
import { ResultGrid } from "../result-grid";
import type { QueryResponse } from "../types";
import {
  framePage,
  needsScripts,
  OUTPUT_FRAME,
} from "./helpers";
import type { CellOutput, TablePayload } from "./types";

type GridCell = string | number | boolean | null;

const ORIGIN_LABEL: Record<string, string> = {
  local_duckdb: "Computed in DuckDB",
  lakespace: "Computed by LakeSpace",
  python_memory: "Python data in memory",
};

function toCsv(table: TablePayload): string {
  const escape = (value: unknown) => {
    const text = value === null || value === undefined ? "" : String(value);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [
    table.schema.map((c) => escape(c.name)).join(","),
    ...table.rows.map((row) => row.map(escape).join(",")),
  ].join("\n");
}

function rowCountLabel(table: TablePayload): string {
  const shown = table.rows.length;
  if (table.total_rows != null) {
    return table.total_rows === shown
      ? `${shown.toLocaleString("en-US")} ${shown === 1 ? "row" : "rows"}`
      : `First ${shown.toLocaleString("en-US")} of ${table.total_rows.toLocaleString("en-US")} rows`;
  }
  return table.truncated
    ? `First ${shown.toLocaleString("en-US")} rows, total not counted`
    : `${shown.toLocaleString("en-US")} rows`;
}

const TableOutput = memo(function TableOutput({
  table,
  name,
  actions,
}: {
  table: TablePayload;
  name?: string | null;
  actions?: React.ReactNode;
}) {
  const [view, setView] = useState<"table" | "chart">("table");
  const [sort, setSort] = useState<{ column: number; direction: "asc" | "desc" } | null>(null);
  const gridRows = useMemo(
    () =>
      table.rows.map((row) =>
        row.map((value): GridCell =>
          value === undefined || value === null
            ? null
            : typeof value === "object"
              ? String(value)
              : (value as GridCell),
        ),
      ),
    [table.rows],
  );
  const sortedRows = useMemo(() => {
    if (!sort) return gridRows;
    const factor = sort.direction === "asc" ? 1 : -1;
    return [...gridRows].sort((a, b) => {
      const left = a[sort.column];
      const right = b[sort.column];
      if (left === right) return 0;
      if (left === null) return 1;
      if (right === null) return -1;
      return (left < right ? -1 : 1) * factor;
    });
  }, [gridRows, sort]);
  const chartInput = useMemo(
    () =>
      ({
        success: true,
        columns: table.schema.map((c) => c.name),
        rows: table.rows,
        row_count: table.rows.length,
        affected_rows: 0,
        elapsed_ms: 0,
        original_sql: "",
        executed_sql: "",
        warnings: [],
      }) satisfies QueryResponse,
    [table],
  );

  function download() {
    const blob = new Blob([toCsv(table)], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${name || "result"}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }

  const iconButton =
    "size-[22px] bg-surface/90 shadow-xs [&_svg:not([class*='size-'])]:size-[13px]";
  const note = table.truncated || (table.total_rows != null && table.total_rows !== table.rows.length);

  // Frame 03: a result is the grid alone, in a bordered frame (radius 8) that
  // hugs its columns. Row count and time sit in the cell header; the view
  // switch and copy/download show on hover or focus, over the grid's corner.
  return (
    <div className="group/table relative flex max-w-full flex-col gap-1 self-start">
      <div
        className="absolute top-1 right-1 z-10 flex items-center gap-1 rounded-md opacity-0 transition-opacity group-hover/table:opacity-100 focus-within:opacity-100"
        title={ORIGIN_LABEL[table.origin] ?? "Result"}
      >
        {name ? <span className="sr-only">{name}</span> : null}
        {actions}
        <Button
          size="icon-sm"
          variant="secondary"
          className={iconButton}
          aria-label={view === "table" ? "Show as a chart" : "Show as a table"}
          aria-pressed={view === "chart"}
          title={view === "table" ? "Show as a chart" : "Show as a table"}
          onClick={() => setView(view === "table" ? "chart" : "table")}
        >
          {view === "table" ? <ChartColumn /> : <Table2 />}
        </Button>
        <Button
          size="icon-sm"
          variant="secondary"
          className={iconButton}
          aria-label="Copy rows as CSV"
          title="Copy rows as CSV"
          onClick={() => {
            void navigator.clipboard.writeText(toCsv(table));
            toast.success("Rows copied");
          }}
        >
          <Copy />
        </Button>
        <Button
          size="icon-sm"
          variant="secondary"
          className={iconButton}
          aria-label="Download rows as CSV"
          title="Download rows as CSV"
          onClick={download}
        >
          <Download />
        </Button>
      </div>
      {view === "table" ? (
        // Frame 03: the grid's own width is its column minimum, so the frame
        // hugs the columns instead of filling the cell, and is at least 420 px
        // wide; text columns take what the fixed ones leave (PLAN 168).
        <div className="max-h-96 max-w-full overflow-auto rounded-md border border-border bg-surface [&_table]:w-0">
          <ResultGrid
            columns={table.schema.map((column) => column.name)}
            rows={sortedRows}
            allRows={gridRows}
            firstRowNumber={1}
            sortColumn={sort?.column ?? null}
            sortDirection={sort?.direction ?? "asc"}
            onSort={(column, direction) =>
              setSort((current) => ({
                column,
                direction:
                  direction ?? (current?.column === column && current.direction === "asc" ? "desc" : "asc"),
              }))
            }
            onCellContextMenu={() => {}}
            distribution={false}
            minWidth={418}
            columnTypes={table.schema.map((column) => column.type)}
          />
          {table.rows.length === 0 ? (
            <p className="px-3 py-4 type-body text-muted-foreground">
              The query ran and returned no rows
            </p>
          ) : null}
        </div>
      ) : (
        <div className="h-96 w-[min(100cqw,720px)] overflow-hidden rounded-md border border-border bg-surface">
          <ChartVisualization queryResult={chartInput} builderInitiallyCollapsed />
        </div>
      )}
      {note ? (
        <p className="px-0.5 type-caption text-muted-foreground">
          {rowCountLabel(table)} · {ORIGIN_LABEL[table.origin] ?? "Result"}
          {view === "chart" ? ". The chart uses the rows shown in the table" : ""}
        </p>
      ) : null}
    </div>
  );
});

function ErrorOutput({ output }: { output: Extract<CellOutput, { type: "error" }> }) {
  const [open, setOpen] = useState(false);
  const hasTrace = output.traceback.length > 0;
  return (
    <div className="rounded-md border border-destructive/25 bg-destructive/5 px-3 py-2">
      <p className="font-mono text-sm break-words text-destructive">
        {output.ename}
        {output.evalue ? `: ${output.evalue}` : ""}
      </p>
      {hasTrace ? (
        <>
          <button
            type="button"
            className="mt-1 flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
          >
            <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} />
            Traceback
          </button>
          {open ? (
            <pre className="mt-2 max-h-80 overflow-auto font-mono text-xs leading-5 whitespace-pre text-foreground">
              {output.traceback.join("\n")}
            </pre>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/**
 * HTML and SVG produced by notebook code. It never runs in LakeSpace's page: it is
 * shown in a sandboxed frame with an opaque origin, under a policy that loads
 * nothing from the network. Markup without scripts gets no script permission
 * at all and is written into the frame directly. Interactive output (PyGWalker,
 * plotly) may run its own inline scripts, still without LakeSpace's origin, cookies
 * or any network access: it runs in {@link OUTPUT_FRAME}, which carries its
 * own policy, and is handed the page once the frame says it is ready.
 */
function SandboxedMarkup({ markup, title }: { markup: string; title: string }) {
  const foreground = readToken("--foreground", "#1e293b");
  const background = readToken("--card", "#ffffff");
  const border = readToken("--border", "#e0e5ec");
  const interactive = needsScripts(markup);
  const frame = useRef<HTMLIFrameElement | null>(null);
  const [height, setHeight] = useState<number | null>(null);
  const page = useMemo(
    () => framePage(markup, interactive, { foreground, background, border }),
    [markup, interactive, foreground, background, border],
  );

  useEffect(() => {
    if (!interactive) return;
    const onMessage = (event: MessageEvent) => {
      const target = frame.current?.contentWindow;
      if (!target || event.source !== target) return;
      const data = event.data as { lakespaceFrameHeight?: unknown; lakespaceFrameReady?: unknown } | null;
      if (data?.lakespaceFrameReady === true) {
        // The frame has an opaque origin, so it can only be addressed as "*".
        target.postMessage({ lakespaceFramePage: page }, "*");
        return;
      }
      const value = data?.lakespaceFrameHeight;
      if (typeof value === "number" && Number.isFinite(value)) {
        setHeight(Math.max(160, Math.min(900, Math.ceil(value))));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [interactive, page]);

  return (
    <iframe
      // A new page needs a fresh frame: the frame takes one page.
      key={interactive ? page : undefined}
      ref={frame}
      title={title}
      sandbox={interactive ? "allow-scripts allow-downloads" : ""}
      src={interactive ? OUTPUT_FRAME : undefined}
      srcDoc={interactive ? undefined : page}
      referrerPolicy="no-referrer"
      style={interactive ? { height: height ?? 480 } : undefined}
      className={cn(
        "w-full resize-y rounded-md border border-surface-border bg-card",
        !interactive && "h-64",
      )}
    />
  );
}

export function CellOutputs({
  outputs,
  tableActions,
}: {
  outputs: CellOutput[];
  tableActions?: (output: Extract<CellOutput, { type: "table" }>) => React.ReactNode;
}) {
  if (!outputs.length) return null;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {outputs.map((output, index) => {
        switch (output.type) {
          case "stream":
            return (
              <pre
                key={index}
                className={cn(
                  "max-h-96 overflow-auto type-mono break-words whitespace-pre-wrap",
                  output.name === "stderr" ? "text-warning-strong" : "text-foreground",
                )}
              >
                {output.text}
              </pre>
            );
          case "text":
            return (
              <pre
                key={index}
                className="max-h-96 overflow-auto type-mono break-words whitespace-pre-wrap text-foreground"
              >
                {output.text}
              </pre>
            );
          case "status":
            return (
              <p key={index} className="text-sm text-muted-foreground">
                {output.text}
              </p>
            );
          case "truncated":
            return (
              <p key={index} className="text-xs text-warning-strong">
                {output.text}
              </p>
            );
          case "error":
            return <ErrorOutput key={index} output={output} />;
          case "table":
            return (
              <TableOutput
                key={index}
                table={output.table}
                name={output.name}
                actions={tableActions?.(output)}
              />
            );
          case "image":
            return (
              <img
                key={index}
                alt="Cell output"
                src={`data:${output.mime === "image/jpeg" ? "image/jpeg" : "image/png"};base64,${output.data}`}
                className="max-h-[480px] max-w-full self-start rounded-md bg-white"
              />
            );
          case "svg":
            return <SandboxedMarkup key={index} markup={output.svg} title="SVG output" />;
          case "html":
            return <SandboxedMarkup key={index} markup={output.html} title="HTML output" />;
          case "markdown":
            return (
              <div key={index} className="text-sm">
                <Markdown offline>{output.text}</Markdown>
              </div>
            );
          default:
            return null;
        }
      })}
    </div>
  );
}
