import { memo, useMemo, type MouseEvent as ReactMouseEvent } from "react";
import {
  ArrowDown,
  ArrowUp,
  Calendar,
  ChartColumn,
  Check,
  Copy,
  Ellipsis,
  Type,
} from "lucide-react";
import { toast } from "sonner";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import {
  columnDistribution,
  columnKind,
  formatNumber,
  type ColumnKind,
} from "./result-format";

type Cell = string | number | boolean | null;

function KindGlyph({ kind }: { kind: ColumnKind }) {
  if (kind === "date") return <Calendar aria-hidden className="size-3 shrink-0 text-muted-foreground" />;
  return (
    <span aria-hidden className="shrink-0 type-caption text-muted-foreground">
      {kind === "number" ? "#" : kind === "boolean" ? "⊙" : "Aa"}
    </span>
  );
}

function copy(text: string) {
  void navigator.clipboard.writeText(text);
  toast.success("Copied to clipboard");
}

const cellBox = "border-r border-divider px-2";

/**
 * The result grid (RULES 10, kit `resultGrid`): not a table. A row index, a
 * type glyph per column, light column dividers and a distribution strip with
 * the value range under each header. Numbers are right aligned with tabular
 * figures.
 */
export const ResultGrid = memo(function ResultGrid({
  columns,
  rows,
  allRows,
  firstRowNumber,
  sortColumn,
  sortDirection,
  onSort,
  onCellContextMenu,
  distribution = true,
  columnTypes,
}: {
  /** The engine type of each column, shown in the header's tooltip. */
  columnTypes?: string[];
  /** The value-range strip under the headers; off where space is tight. */
  distribution?: boolean;
  columns: string[];
  /** The rows on this page. */
  rows: Cell[][];
  /** Every returned row, for the distribution strip and column copy. */
  allRows: Cell[][];
  firstRowNumber: number;
  sortColumn: number | null;
  sortDirection: "asc" | "desc";
  onSort: (column: number, direction?: "asc" | "desc") => void;
  onCellContextMenu: (event: ReactMouseEvent, rowIndex: number, columnIndex: number) => void;
}) {
  const kinds = useMemo(() => columns.map((_, index) => columnKind(allRows, index)), [columns, allRows]);
  const distributions = useMemo(
    () => columns.map((_, index) => columnDistribution(allRows, index, kinds[index])),
    [columns, allRows, kinds],
  );

  return (
    <table className="w-full min-w-max border-separate border-spacing-0">
      <colgroup>
        <col className="w-10" />
        {kinds.map((kind, index) => (
          <col
            key={index}
            className={kind === "number" ? "w-[120px]" : kind === "date" ? "w-[116px]" : kind === "boolean" ? "w-[90px]" : "min-w-[160px]"}
          />
        ))}
      </colgroup>
      <thead className="sticky top-0 z-10 bg-subtle">
        <tr className="h-[30px]">
          <th scope="col" className={cn(cellBox, "text-right font-normal", !distribution && "border-b border-border")}>
            <ChartColumn aria-label="Row" className="ml-auto size-3 text-muted-foreground" />
          </th>
          {columns.map((column, index) => {
            const sorted = sortColumn === index;
            return (
              <th
                key={`${column}-${index}`}
                scope="col"
                title={columnTypes?.[index]}
                aria-sort={sorted ? (sortDirection === "asc" ? "ascending" : "descending") : undefined}
                className={cn(cellBox, "font-normal", !distribution && "border-b border-border")}
              >
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    title={`Sort by ${column}`}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => onSort(index)}
                  >
                    <KindGlyph kind={kinds[index]} />
                    <span className="truncate type-caption text-ink-secondary">{column}</span>
                    {columnTypes?.[index] ? <span className="sr-only">({columnTypes[index]})</span> : null}
                    {sorted ? (
                      sortDirection === "asc" ? (
                        <ArrowUp aria-hidden className="size-3 shrink-0 text-lake" />
                      ) : (
                        <ArrowDown aria-hidden className="size-3 shrink-0 text-lake" />
                      )
                    ) : null}
                  </button>
                  <ColumnMenu
                    column={column}
                    kind={kinds[index]}
                    sorted={sorted ? sortDirection : null}
                    onSort={(direction) => onSort(index, direction)}
                    onCopyColumn={() =>
                      copy(allRows.map((row) => (row[index] === null ? "NULL" : String(row[index]))).join("\n"))
                    }
                  />
                </div>
              </th>
            );
          })}
        </tr>
        {distribution ? (
        <tr className="h-10 [&>td]:h-10 [&>td]:max-h-10">
          <td className={cn(cellBox, "border-b border-border")} />
          {distributions.map((distribution, index) => {
            const peak = distribution.bins ? Math.max(...distribution.bins, 1) : 1;
            return (
              <td key={index} className={cn(cellBox, "border-b border-border pt-[5px] pb-0 align-top")}>
                <div aria-hidden className="flex h-[18px] items-end gap-0.5">
                  {distribution.bins?.map((count, bin) => (
                    <span
                      key={bin}
                      className="min-w-0 flex-1 rounded-[1px] bg-lake/30"
                      style={{ height: Math.max(2, (count / peak) * 18) }}
                    />
                  ))}
                </div>
                <div className="mt-px truncate type-caption text-muted-foreground tabular-nums">
                  {distribution.note}
                </div>
              </td>
            );
          })}
        </tr>
        ) : null}
      </thead>
      <tbody>
        {rows.map((row, rowIndex) => (
          <tr key={rowIndex} className="h-7 hover:bg-subtle">
            <td className={cn(cellBox, "border-b border-b-divider text-right type-caption text-muted-foreground tabular-nums")}>
              {firstRowNumber + rowIndex}
            </td>
            {row.map((cell, cellIndex) => {
              const kind = kinds[cellIndex];
              return (
                <td
                  key={cellIndex}
                  className={cn(
                    cellBox,
                    "max-w-[480px] truncate border-b border-b-divider type-body whitespace-nowrap",
                    kind === "number" && "text-right tabular-nums",
                    cell === null ? "text-disabled" : "text-foreground",
                  )}
                  onContextMenu={(event) => onCellContextMenu(event, firstRowNumber - 1 + rowIndex, cellIndex)}
                >
                  {cell === null ? "NULL" : kind === "number" ? formatNumber(cell) : String(cell)}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
});

/** A column's ⋯ menu (frame 02q): sort, copy the values or the name. */
function ColumnMenu({
  column,
  kind,
  sorted,
  onSort,
  onCopyColumn,
}: {
  column: string;
  kind: ColumnKind;
  sorted: "asc" | "desc" | null;
  onSort: (direction: "asc" | "desc") => void;
  onCopyColumn: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`Options for ${column}`}
          className="flex size-4 shrink-0 items-center justify-center rounded-xs text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-muted"
        >
          <Ellipsis className="size-3" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" sideOffset={6} className="w-[220px]">
        <DropdownMenuLabel className="truncate">
          {column} · {kind === "number" ? "Number" : kind === "date" ? "Date" : kind === "boolean" ? "Boolean" : "Text"}
        </DropdownMenuLabel>
        <DropdownMenuItem onSelect={() => onSort("asc")}>
          <ArrowUp className="size-3.5" />
          Sort ascending
          {sorted === "asc" ? <Check className="ml-auto size-3.5 text-lake" /> : null}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onSort("desc")}>
          <ArrowDown className="size-3.5" />
          Sort descending
          {sorted === "desc" ? <Check className="ml-auto size-3.5 text-lake" /> : null}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onCopyColumn}>
          <Copy className="size-3.5" />
          Copy column
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => copy(column)}>
          <Type className="size-3.5" />
          Copy name
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
