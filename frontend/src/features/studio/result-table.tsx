import { memo, useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Download, Search } from "lucide-react";
import { StatusBadge } from "@/components/ui/status-badge";
import { statusTone } from "@/components/ui/status-tone";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { TableBlock } from "@/features/assistant/types";
import { columnLabel, formatResultValue } from "./result-format";

/**
 * The one result grid in Studio: answers, interactive tables, artifacts and
 * dashboard tiles all use it.
 *
 * The grid is deliberately more than a dump of rows. A reader asked a
 * question; the table is the evidence. Sort, filter, and copy-out are what let
 * them interrogate it without leaving the conversation. The footer states the
 * engine's row cap only when the result reports it was capped: a complete
 * result must not look partial, and a capped one must not look complete.
 * Cells read as amounts and dates (`result-format`); sorting, filtering and
 * the CSV keep the values the engine returned.
 */

/** How a result's own status words read as a badge (L5: Above, Watch, Normal); other words use the shared lifecycle tones. */
const RESULT_TONES: Record<string, "success" | "warning" | "danger"> = {
  normal: "success", "on track": "success", within: "success", good: "success",
  watch: "warning", "at risk": "warning", near: "warning", warning: "warning",
  above: "danger", "over limit": "danger", breach: "danger", critical: "danger", late: "danger",
};
const resultTone = (value: string) => RESULT_TONES[value.trim().toLowerCase()] ?? statusTone(value);

const ENGINE_CAP_NOTE =
  "Capped at the engine's row limit for this query. Run the SQL above to see the full result.";

export const ResultTable = memo(function ResultTable({
  block,
  action,
  note = ENGINE_CAP_NOTE,
  emptyText = "The query returned no rows.",
  heading = true,
  filterable = true,
  badges = false,
  titleBar = true,
}: {
  block: TableBlock;
  /** A header action, such as Add to Dataviz when the server allows it. */
  action?: React.ReactNode;
  /** Footer under a populated table; null for rows that are not a query result. */
  note?: string | null;
  emptyText?: string;
  /** False where the surrounding card already names the result. */
  heading?: boolean;
  /** False where the page filters the rows itself. */
  filterable?: boolean;
  /** Draw a column named Status as status badges (an interactive answer's table). */
  badges?: boolean;
  /** False inside a chat answer's page (L5): no title, download or filter bar; the title stays the table's name. */
  titleBar?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<{
    column: number;
    dir: "asc" | "desc";
  } | null>(null);

  // The tool often sends an empty title, so a blank header is the failure mode
  // to guard: an empty string is not "no title", it is an unhelpful one.
  const title = block.title?.trim() || "Query result";

  const numericColumns = useMemo(
    () =>
      block.columns.map((_, columnIndex) => {
        const values = block.rows
          .map((row) => row[columnIndex])
          .filter((cell) => cell != null);
        return values.length > 0 && values.every(numeric);
      }),
    [block.columns, block.rows],
  );

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    let out = block.rows;
    if (needle) {
      out = out.filter((row) =>
        row.some(
          (cell, column) =>
            cell !== null &&
            (String(cell).toLowerCase().includes(needle) ||
              formatResultValue(cell, block.columns[column])
                .toLowerCase()
                .includes(needle)),
        ),
      );
    }
    if (sort) {
      const { column, dir } = sort;
      const sign = dir === "asc" ? 1 : -1;
      // Copy before sorting: the block is a prop and must not be mutated.
      out = [...out].sort((a, b) => sign * compareCells(a[column], b[column]));
    }
    return out;
  }, [block.columns, block.rows, query, sort]);

  const toggleSort = (column: number) => {
    setSort((current) => {
      if (!current || current.column !== column) return { column, dir: "asc" };
      if (current.dir === "asc") return { column, dir: "desc" };
      return null;
    });
  };

  const exportCsv = () => {
    const escape = (value: unknown) => {
      const text = value === null ? "" : String(value);
      return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const lines = [
      block.columns.map(escape).join(","),
      ...rows.map((row) => row.map(escape).join(",")),
    ];
    const blob = new Blob([lines.join("\n")], {
      type: "text/csv;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${slug(title)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const filtered = query.trim().length > 0;

  return (
    <div className="lakespace-chat-item overflow-hidden rounded-xl border bg-card">
      <div className={cn("flex min-h-10 flex-wrap items-center gap-2 border-b px-3 py-1.5", !titleBar && "hidden")}>
        {heading ? (
          <h3 className="min-w-0 flex-1 truncate type-body-medium">{title}</h3>
        ) : (
          <span className="flex-1" />
        )}
        {action}
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Download results as CSV"
              onClick={exportCsv}
            >
              <Download aria-hidden="true" className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Download CSV</TooltipContent>
        </Tooltip>
      </div>

      <div className={cn("flex items-center gap-2 border-b px-3 py-1.5", !filterable && "hidden")}>
        <Search
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted-foreground"
        />
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter rows"
          aria-label="Filter rows"
          className="h-7 px-2"
        />
        <span className="shrink-0 type-caption tabular-nums text-muted-foreground">
          {rows.length}
          {filtered ? ` / ${block.rows.length}` : ""} rows
        </span>
      </div>

      <div className="max-h-96 overflow-auto">
        <table className="w-full border-separate border-spacing-0 type-body" aria-label={titleBar ? undefined : title}>
          <thead className="sticky top-0 z-10 bg-card">
            <tr>
              {block.columns.map((column, i) => (
                <th
                  key={column}
                  scope="col"
                  aria-sort={
                    sort?.column === i
                      ? sort.dir === "asc"
                        ? "ascending"
                        : "descending"
                      : "none"
                  }
                  className="h-7.5 border-b border-border p-0 align-middle font-normal"
                >
                  <button
                    type="button"
                    title={column}
                    onClick={() => toggleSort(i)}
                    className={cn(
                      "flex h-7.5 w-full items-center gap-1 whitespace-nowrap px-2.5 type-caption text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none",
                      numericColumns[i]
                        ? "flex-row-reverse text-right"
                        : "text-left",
                    )}
                  >
                    {columnLabel(column)}
                    {sort?.column === i && sort.dir === "desc" ? (
                      <ArrowDown aria-hidden="true" className="size-3 shrink-0" />
                    ) : (
                      <ArrowUp
                        aria-hidden="true"
                        className={cn(
                          "size-3 shrink-0",
                          sort?.column !== i && "invisible",
                        )}
                      />
                    )}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rowIndex) => (
              <tr
                key={rowIndex}
                className="hover:bg-subtle last:[&>td]:border-b-0"
              >
                {row.map((cell, cellIndex) => (
                  <td
                    key={cellIndex}
                    className={cn(
                      "h-7 border-b border-divider px-2.5 py-1.5 align-middle",
                      numericColumns[cellIndex]
                        ? "whitespace-nowrap text-right tabular-nums"
                        : "text-left",
                    )}
                  >
                    {cell === null ? (
                      <span className="text-muted-foreground">null</span>
                    ) : badges && typeof cell === "string" && cell.length <= 24 && /^status$/i.test(block.columns[cellIndex].trim()) ? (
                      <StatusBadge tone={resultTone(cell)}>{cell}</StatusBadge>
                    ) : (
                      formatResultValue(cell, block.columns[cellIndex])
                    )}
                  </td>
                ))}
              </tr>
            ))}
            {!rows.length ? (
              <tr>
                <td
                  colSpan={block.columns.length}
                  className="px-3 py-6 text-center type-body text-muted-foreground"
                >
                  {query ? `No row matches "${query}".` : emptyText}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      {block.rows.length > 0 && note && (note !== ENGINE_CAP_NOTE || block.truncated) ? (
        <p className="border-t px-3 py-2 type-caption text-muted-foreground">{note}</p>
      ) : null}
    </div>
  );
});

/**
 * A number rendered right-aligned, so money and counts line up on the digit.
 * `null` is handled by the caller; a string that parses cleanly counts.
 */
function numeric(cell: string | number | null): boolean {
  if (typeof cell === "number") return true;
  if (typeof cell !== "string" || !cell.trim()) return false;
  return !Number.isNaN(Number(cell.replace(/[, _]/g, "")));
}

function compareCells(
  a: string | number | null,
  b: string | number | null,
): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  if (numeric(a) && numeric(b)) {
    return (
      Number(String(a).replace(/[, _]/g, "")) -
      Number(String(b).replace(/[, _]/g, ""))
    );
  }
  return String(a).localeCompare(String(b));
}

function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "result"
  );
}
